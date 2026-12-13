import { CurrentIdentity, IdentityError } from '@mosetta/identity';
import { AccessPolicy } from '@mosetta/server-action/access';
import { ContentTransportError, requireContentReuseInput } from '@mosetta/content';
import type { TContentSchemas, IContentPublishedPrefab, IContentReuseInput, IContentReuseResult, IModuleDescriptor, IPrefabDoc } from '@mosetta/content';
import { SqlContentManifest, SqlProjectResourceCatalogues, SqlResourceReadGuard } from '@mosetta/tenancy';
import type { IResourceAuthorityCheck, IResourceOwnership, IResourceSourcePolicy, ISqlDatabase } from '@mosetta/tenancy';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../../bridges/sourcePolicyPort';
import { externalCatalogFetch, externalCodeProviders, externalReadStore } from '../../palettes/externalCodeStore';
import { enrichDescriptorsWithSettings, loadMergedPublicDescriptors } from '../../palettes/storeCatalogReader';
import { FixedCredentialStoreReadAuthority } from '../resourceStore';
import type { IResourceStorePrimary } from '../resourceStore';
import { rootResourceRuntime } from '../resourceRuntime';
import type { IRootResourceRuntimeConfig } from '../resourceRuntime';
import type { IPermissionCatalogueSnapshot, ProjectPermissionCatalogues } from '../../permissions/projectPermissions';
import { RootContentExecutor } from './contentExecutor';
import { handleAuthorizedUpgradeBatchCommand } from './upgradeBatchCommands';
import { contentStoreBinding } from './contentStore';
import { RootContentController } from './contentController';
import { managedReleaseCommand } from './managedPaletteCommands';

const REQUEST_CATALOGUE_REUSE_MS = 2_000;

/**
 * Request-local permission snapshot reuse for multi-step content mutations.
 * Fetches catalog index fresh once per request (bounded by snapshot expiry) instead of repeating
 * HTTP subrequests on every step, while live source generation, roles, scopes, and sessions still check.
 */
export function requestScopedPermissions(permissions: Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'>): Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'> {
  const kept = new Map<string, { readonly snapshot: IPermissionCatalogueSnapshot; readonly cachedAtMs: number }>();
  const inFlight = new Map<string, Promise<IPermissionCatalogueSnapshot>>();
  const cloneSnapshot = (snapshot: IPermissionCatalogueSnapshot): IPermissionCatalogueSnapshot => ({
    entries: snapshot.entries.map((entry) => ({ ...entry })),
    checkedAtMs: snapshot.checkedAtMs,
    expiresAtMs: snapshot.expiresAtMs,
  });
  return {
    read: (providers, disabled = []) => permissions.read(providers, disabled),
    async snapshot(providers, disabled = [], fresh = false) {
      const sources = providers.filter((provider) => provider.store === 'public-code' || provider.store === 'private-code');
      const key = JSON.stringify([sources, [...new Set(disabled)].sort()]);
      const now = Date.now();
      const held = kept.get(key);
      const ttlMs = held?.snapshot.expiresAtMs === null || held?.snapshot.expiresAtMs === undefined
        ? REQUEST_CATALOGUE_REUSE_MS
        : Math.max(0, Math.min(REQUEST_CATALOGUE_REUSE_MS, held.snapshot.expiresAtMs - held.snapshot.checkedAtMs));
      if (held && now >= held.cachedAtMs && now < held.cachedAtMs + ttlMs) {
        return cloneSnapshot(held.snapshot);
      }
      const pending = inFlight.get(key);
      if (pending) return cloneSnapshot(await pending);
      const loading = Promise.resolve(permissions.snapshot(providers, disabled, fresh))
        .then((loaded) => {
          kept.set(key, { snapshot: cloneSnapshot(loaded), cachedAtMs: Date.now() });
          return loaded;
        })
        .finally(() => {
          if (inFlight.get(key) === loading) inFlight.delete(key);
        });
      inFlight.set(key, loading);
      return cloneSnapshot(await loading);
    },
  };
}

function sameMetadata(left: object, right: object): boolean {
  const entries = (value: object): [string, unknown][] => Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries(left)) === JSON.stringify(entries(right));
}

export type TAssertPublishedMedia = (database: ISqlDatabase, projectId: string, document: unknown) => Promise<void>;

export interface IRootContentRuntime extends IRootResourceRuntimeConfig {
  readonly schemas: TContentSchemas;
  readonly fetch?: typeof fetch;
  readonly sourcePolicy?: IRootSourcePolicyPort | null;
  readonly assertPublishedMedia?: TAssertPublishedMedia;
}

function createCatalogueLoader(
  providers: readonly IStoreConnector[],
  send: typeof fetch,
): (refs?: readonly string[]) => Promise<readonly IModuleDescriptor[]> {
  const settingsCache = new Map<string, unknown>();
  const cachedByKey = new Map<string, Promise<readonly IModuleDescriptor[]>>();
  return (refs?: readonly string[]) => {
    const cacheKey = refs ? [...new Set(refs)].sort().join('\0') : '*';
    const existing = cachedByKey.get(cacheKey);
    if (existing) return existing;
    const promise = (async () => {
      const descriptors = await loadMergedPublicDescriptors<IModuleDescriptor>(providers, {
        refs,
        fetchImpl: send,
        allowMissingSecondary: true,
      });
      if (!descriptors) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return enrichDescriptorsWithSettings(providers, descriptors, {
        refs,
        fetchImpl: send,
        cache: settingsCache,
      });
    })().catch((error) => {
      cachedByKey.delete(cacheKey);
      throw error;
    });
    cachedByKey.set(cacheKey, promise);
    return promise;
  };
}

const CONTENT_VALIDATION_ORIGIN = 'https://content-validation.invalid';

function publicationCatalogue(project: Parameters<IRootContentRuntime['providers']>[0], providers: readonly IStoreConnector[], send: typeof fetch) {
  const external = externalCodeProviders(project, CONTENT_VALIDATION_ORIGIN).filter((provider) => provider.store === 'public-code');
  if (external.length === 0) return createCatalogueLoader(providers, send);
  const store = externalReadStore(providers, send);
  const catalogueFetch = externalCatalogFetch({ project, publicOrigin: CONTENT_VALIDATION_ORIGIN, store, fetch: send });
  return createCatalogueLoader([...providers, ...external], catalogueFetch);
}

interface IValidationDetailsContext {
  readonly projectId: string;
  readonly originalPass: string;
  readonly config: IRootContentRuntime;
  readonly sourcePolicy?: () => Promise<IResourceSourcePolicy>;
  readonly current: Awaited<ReturnType<typeof rootResourceRuntime>>['current'];
  readonly sessions: Awaited<ReturnType<typeof rootResourceRuntime>>['sessions'];
}

function createValidationDetailsDisclosure(ctx: IValidationDetailsContext) {
  return async (ownership: IResourceOwnership, original: IResourceAuthorityCheck, issues: readonly string[]): Promise<readonly string[] | undefined> => {
    if (!ctx.sourcePolicy || !original.sourcePolicy) return undefined;
    const checkpoint = (check: IResourceAuthorityCheck = original): void => {
      const now = Date.now();
      if (original.proof.expiresAt * 1000 <= now || original.sourceDeadlineMs <= now
        || (original.cacheable && original.decisionDeadlineMs <= now) || check.sourceDeadlineMs <= now
        || (check.cacheable && check.decisionDeadlineMs <= now)) throw new IdentityError('FORBIDDEN');
    };
    checkpoint();
    const freshSource = async (): Promise<IResourceSourcePolicy> => {
      checkpoint();
      const seal = await ctx.sourcePolicy!();
      checkpoint();
      if (!sameMetadata(seal, original.sourcePolicy!)) throw new IdentityError('FORBIDDEN');
      return seal;
    };
    const primary = new SqlResourceReadGuard(ctx.config.database, freshSource);
    const guarded: IResourceStorePrimary = {
      lookup: (targetProjectId, kind, lookupKey) => primary.lookup(targetProjectId, kind, lookupKey),
      list: (targetProjectId, kind) => primary.list(targetProjectId, kind),
      confirm: async (saved, check) => {
        checkpoint(check);
        if (!sameMetadata(check.proof, original.proof) || !sameMetadata(check.catalogue, original.catalogue)
          || check.ceilingDigest !== original.ceilingDigest) throw new IdentityError('FORBIDDEN');
        const limited = {
          ...check,
          sourceDeadlineMs: Math.min(check.sourceDeadlineMs, original.sourceDeadlineMs),
          cacheable: check.cacheable || original.cacheable,
          decisionDeadlineMs: Math.min(
            check.cacheable ? check.decisionDeadlineMs : Number.MAX_SAFE_INTEGER,
            original.cacheable ? original.decisionDeadlineMs : Number.MAX_SAFE_INTEGER,
          ),
        };
        const allowed = await primary.confirm(saved, limited);
        checkpoint(limited);
        return allowed;
      },
    };
    const read = await FixedCredentialStoreReadAuthority.bind(ctx.projectId, ctx.originalPass, ctx.config.verifier, ctx.current, guarded, new CurrentIdentity(ctx.sessions, ctx.sessions));
    const lease = await read.read(ownership);
    lease.checkpoint();
    checkpoint();
    return issues;
  };
}

async function readPrefabDoc(raw: StoreCapabilityCore, blobKey: string): Promise<IPrefabDoc | null> {
  const response = await raw.get(blobKey);
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  return await response.json() as IPrefabDoc;
}

async function collectPublishedPrefabs(
  entities: readonly Awaited<ReturnType<SqlContentManifest['listEntities']>>[number][],
  options: { readonly names?: readonly string[]; readonly raw: StoreCapabilityCore | null },
): Promise<IContentPublishedPrefab[]> {
  const byName = new Map(entities.map((entity) => [entity.name, entity]));
  const prefabs: IContentPublishedPrefab[] = [];
  for (const name of options.names ?? entities.map((entity) => entity.name)) {
    const entity = byName.get(name);
    const liveVersion = entity && entity.liveRev !== null ? entity.versions.find((v) => v.rev === entity.liveRev && v.status === 'published') : undefined;
    if (!entity || entity.liveRev === null || !liveVersion) continue;
    const doc = options.raw ? await readPrefabDoc(options.raw, liveVersion.blobKey) : undefined;
    if (options.raw && doc === null) continue;
    prefabs.push({ name, rev: entity.liveRev, ...(doc ? { doc } : {}) });
  }
  return prefabs;
}

async function readPublishedPrefabs(
  config: IRootContentRuntime,
  options: { readonly projectId: string; readonly actualProjectId: string; readonly originalPass: string; readonly input: IContentReuseInput; readonly bound?: IRootSourceAdmission },
): Promise<IContentReuseResult> {
  if (options.actualProjectId !== options.projectId) throw new IdentityError('INVALID_CONFIG');
  await config.verifier.verify(options.originalPass);
  if (options.bound) {
    if (options.bound.slot !== 'content' || !config.sourcePolicy) throw new IdentityError('FORBIDDEN');
    await config.sourcePolicy.check(options.bound);
  }
  const source = await new SqlProjectResourceCatalogues(config.database).source(options.actualProjectId);
  if (source.project.status !== 'active' || source.project.ready !== true) throw new IdentityError('FORBIDDEN');
  const provider = config.providers(source.project).find((one) => one.store === 'content');
  if (!provider) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const validated = requireContentReuseInput(options.input);
  const entities = await new SqlContentManifest(config.database).listEntities(options.actualProjectId, 'prefabs');
  const raw = validated.names ? new StoreCapabilityCore({ provider, mode: 'read' }, config.fetch ?? fetch.bind(globalThis)) : null;
  const prefabs = await collectPublishedPrefabs(entities, { names: validated.names, raw });
  const result: IContentReuseResult = { ok: true, namespace: source.project.namespace, prefabs };
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 16 * 1024 * 1024) {
    throw new ContentTransportError(413, 'Published prefab selection is too large');
  }
  return result;
}

/** Constructed for one host event. No Root primary/RPC transport is retained in an isolate cache. */
export function rootContentController(projectId: string, config: IRootContentRuntime, source?: IRootSourceAdmission): RootContentController {
  const bound = source ? JSON.parse(JSON.stringify(source)) as IRootSourceAdmission : undefined;
  return new RootContentController(projectId, async (actualProjectId, originalPass): Promise<RootContentExecutor> => {
    if (actualProjectId !== projectId) throw new IdentityError('INVALID_CONFIG');
    let sourcePolicyChecked: Promise<IResourceSourcePolicy> | null = null;
    const sourcePolicy = bound ? () => {
      if (bound.slot !== 'content' || !config.sourcePolicy) throw new IdentityError('FORBIDDEN');
      sourcePolicyChecked ??= config.sourcePolicy.check(bound)
        .then(() => ({ slot: bound.slot, ...bound.seal }))
        .catch((error) => {
          sourcePolicyChecked = null;
          throw error;
        });
      return sourcePolicyChecked;
    } : undefined;
    const scopedConfig = { ...config, permissions: requestScopedPermissions(config.permissions) };
    const { source: resolvedSource, authority, providers, current, sessions } = await rootResourceRuntime(scopedConfig, projectId, originalPass, {
      sourcePolicy,
      reuseMaterializedSnapshot: true,
    });
    if (resolvedSource.project.ready !== true) throw new IdentityError('FORBIDDEN');
    const send = config.fetch ?? fetch.bind(globalThis);
    return new RootContentExecutor({
      database: config.database,
      authority,
      binding: contentStoreBinding(resolvedSource, config.providers, send),
      schemas: config.schemas,
      ...(config.assertPublishedMedia ? { assertPublishedMedia: (document) => config.assertPublishedMedia!(config.database, actualProjectId, document) } : {}),
      assertCopyRead: async (ownership, check) => {
        const caller = await current.read(check.proof, actualProjectId, { fresh: true });
        if (!ownership.scopeId || !new AccessPolicy(actualProjectId, caller.scopeIds).can(caller, 'content.read', ownership.scopeId)) {
          throw new IdentityError('FORBIDDEN');
        }
      },
      validationDetails: createValidationDetailsDisclosure({ projectId, originalPass, config, sourcePolicy, current, sessions }),
      catalogue: { descriptors: publicationCatalogue(resolvedSource.project, providers, send) },
    });
  }, {
    reuse: (actualProjectId, originalPass, input) => readPublishedPrefabs(config, { projectId, actualProjectId, originalPass, input, bound }),
    upgradeBatches: (actualProjectId, originalPass, command) => handleAuthorizedUpgradeBatchCommand(config, { projectId, actualProjectId, originalPass, command, bound }),
    managedRelease: async (originalPass, action, input) => {
      const resourcePolicy = bound ? async (): Promise<IResourceSourcePolicy> => {
        if (bound.slot !== 'content' || !config.sourcePolicy) throw new IdentityError('FORBIDDEN');
        await config.sourcePolicy.check(bound);
        return { slot: bound.slot, ...bound.seal };
      } : undefined;
      // The read-only plan also checks the bound content authority.
      if (action === 'managedReleasePlan' || action === 'managedReleaseOffer') await resourcePolicy?.();
      const root = await rootResourceRuntime(config, projectId, originalPass, { sourcePolicy: resourcePolicy, reuseMaterializedSnapshot: true });
      if (!root.source.project.ready) throw new IdentityError('FORBIDDEN');
      return managedReleaseCommand({
        database: config.database, root, fetch: config.fetch ?? fetch.bind(globalThis),
        assertPublishedMedia: config.assertPublishedMedia
          ? (document) => config.assertPublishedMedia!(config.database, projectId, document) : undefined,
      }, action, input);
    },
  });
}
