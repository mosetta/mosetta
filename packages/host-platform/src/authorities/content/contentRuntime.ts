import { CurrentIdentity, IdentityError } from '@mosetta/identity';
import type { ContentSchemas, IContentMutationPort, IContentTransport, IModuleDescriptor } from '@mosetta/content';
import { publishedPrefabProjection } from '@mosetta/content';
import { SqlProjectResourceCatalogues, SqlResourceReadGuard } from '@mosetta/tenancy';
import type { IResourceAuthorityCheck, IResourceSourcePolicy, ISqlDatabase } from '@mosetta/tenancy';
import { StoreCapabilityCore, StoreConnectors, tileHostsOf } from '@mosetta/stores';
import { mergeTileHosts } from '@mosetta/core';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../../bridges/sourcePolicyPort';
import { FixedCredentialStoreReadAuthority } from '../resourceStore';
import type { IResourceStorePrimary } from '../resourceStore';
import { rootResourceRuntime } from '../resourceRuntime';
import type { IRootResourceRuntimeConfig } from '../resourceRuntime';
import type { IPermissionCatalogueSnapshot, ProjectPermissionCatalogues } from '../../permissions/projectPermissions';
import { RootContentExecutor } from './contentExecutor';
import { ContentMutationReconciler, contentReconcilerStoreOpener } from './contentReconciler';
import { contentStoreBinding } from './contentStore';
import { RootContentController } from './contentController';

const REQUEST_CATALOGUE_REUSE_MS = 2_000;

/**
 * Request-local permission snapshot reuse for multi-step content mutations.
 * Fetches modules.json fresh once per request (bounded by snapshot expiry) instead of repeating
 * HTTP subrequests on every step, while MaterializedProjectAuthorization and DO SQL still check
 * live source generation, roles, scopes, and session revocations on every step.
 */
export function requestScopedPermissions(permissions: Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'>): Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'> {
  const kept = new Map<string, IPermissionCatalogueSnapshot>();
  return {
    read: (providers, disabled = []) => permissions.read(providers, disabled),
    async snapshot(providers, disabled = [], fresh = false) {
      const sources = providers.filter((provider) => provider.store === 'public-code' || provider.store === 'private-code');
      const key = JSON.stringify([sources, [...new Set(disabled)].sort()]);
      const now = Date.now();
      const held = kept.get(key);
      const reuseUntil = held
        ? (held.expiresAtMs === null ? held.checkedAtMs + REQUEST_CATALOGUE_REUSE_MS : Math.min(held.expiresAtMs, held.checkedAtMs + REQUEST_CATALOGUE_REUSE_MS))
        : 0;
      if (held && now >= held.checkedAtMs && now < reuseUntil) {
        return { entries: held.entries.map((entry) => ({ ...entry })), checkedAtMs: held.checkedAtMs, expiresAtMs: held.expiresAtMs };
      }
      const loaded = await permissions.snapshot(providers, disabled, fresh);
      kept.set(key, { entries: loaded.entries.map((entry) => ({ ...entry })), checkedAtMs: loaded.checkedAtMs, expiresAtMs: loaded.expiresAtMs });
      return loaded;
    },
  };
}

function sameMetadata(left: object, right: object): boolean {
  const entries = (value: object) => Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries(left)) === JSON.stringify(entries(right));
}

export type TAssertPublishedMedia = (database: ISqlDatabase, projectId: string, document: unknown) => Promise<void>;

export interface IRootContentRuntime extends IRootResourceRuntimeConfig {
  readonly schemas: ContentSchemas;
  readonly fetch?: typeof fetch;
  readonly sourcePolicy?: IRootSourcePolicyPort | null;
  readonly assertPublishedMedia?: TAssertPublishedMedia;
}

/** Constructed for one host event. No Root primary/RPC transport is retained in an isolate cache. */
export function rootContentController(projectId: string, config: IRootContentRuntime, source?: IRootSourceAdmission): RootContentController {
  const bound = source ? JSON.parse(JSON.stringify(source)) as IRootSourceAdmission : undefined;
  return new RootContentController(projectId, async (actualProjectId, originalPass): Promise<IContentMutationPort> => {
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
    const { source, authority, providers, current, sessions } = await rootResourceRuntime(scopedConfig, projectId, originalPass, {
      sourcePolicy,
      reuseMaterializedSnapshot: true,
    });
    if (source.project.ready !== true) throw new IdentityError('FORBIDDEN');
    const send = config.fetch ?? fetch.bind(globalThis);
    const reconciler = new ContentMutationReconciler({
      database: config.database,
      openStore: contentReconcilerStoreOpener(config.database, config.providers, send),
    });
    let cachedDescriptors: Promise<readonly IModuleDescriptor[]> | null = null;
    return new RootContentExecutor({ database: config.database, authority, binding: contentStoreBinding(source, config.providers, send), schemas: config.schemas,
      reconcileStale: async () => (await reconciler.reconcile({ projectId: actualProjectId })).reconciled,
      ...(config.assertPublishedMedia ? { assertPublishedMedia: (document) => config.assertPublishedMedia!(config.database, actualProjectId, document) } : {}),
      validationDetails: async (ownership, original, issues) => {
        if (!sourcePolicy || !original.sourcePolicy) return undefined;
        const checkpoint = (check: IResourceAuthorityCheck = original) => {
          const now = Date.now();
          if (original.proof.expiresAt * 1000 <= now || original.sourceDeadlineMs <= now
            || original.cacheable && original.decisionDeadlineMs <= now || check.sourceDeadlineMs <= now
            || check.cacheable && check.decisionDeadlineMs <= now) throw new IdentityError('FORBIDDEN');
        };
        checkpoint();
        const freshSource = async (): Promise<IResourceSourcePolicy> => {
          checkpoint();
          const seal = await sourcePolicy();
          checkpoint();
          if (!sameMetadata(seal, original.sourcePolicy!)) throw new IdentityError('FORBIDDEN');
          return seal;
        };
        const primary = new SqlResourceReadGuard(config.database, freshSource);
        const guarded: IResourceStorePrimary = {
          lookup: (projectId, kind, lookupKey) => primary.lookup(projectId, kind, lookupKey),
          list: (projectId, kind) => primary.list(projectId, kind),
          confirm: async (saved, check) => {
            checkpoint(check);
            if (!sameMetadata(check.proof, original.proof) || !sameMetadata(check.catalogue, original.catalogue)
              || check.ceilingDigest !== original.ceilingDigest) throw new IdentityError('FORBIDDEN');
            const limited = { ...check, sourceDeadlineMs: Math.min(check.sourceDeadlineMs, original.sourceDeadlineMs),
              cacheable: check.cacheable || original.cacheable,
              decisionDeadlineMs: Math.min(check.cacheable ? check.decisionDeadlineMs : Number.MAX_SAFE_INTEGER,
                original.cacheable ? original.decisionDeadlineMs : Number.MAX_SAFE_INTEGER) };
            const allowed = await primary.confirm(saved, limited);
            checkpoint(limited);
            return allowed;
          },
        };
        const read = await FixedCredentialStoreReadAuthority.bind(projectId, originalPass, config.verifier, current, guarded, new CurrentIdentity(sessions, sessions));
        const lease = await read.read(ownership);
        lease.checkpoint(); checkpoint();
        return issues;
      },
      catalogue: { descriptors: () => {
        cachedDescriptors ??= (async () => {
          const stores = new StoreConnectors(providers, send);
          const hosts = await Promise.all(tileHostsOf(providers).map(async (key) => {
            const handle = stores.pickIn(key, 'public-code', 'get');
            if (!handle) throw new IdentityError('IDENTITY_UNAVAILABLE');
            const response = await handle.get('modules.json');
            if (!response.ok) {
              await response.body?.cancel(); throw new IdentityError('IDENTITY_UNAVAILABLE');
            }
            const descriptors = await response.json() as unknown;
            if (!Array.isArray(descriptors)) throw new IdentityError('IDENTITY_UNAVAILABLE');
            return { key, public: descriptors as IModuleDescriptor[], private: [] };
          }));
          return [...mergeTileHosts(hosts).public.entities];
        })().catch((error) => {
          cachedDescriptors = null;
          throw error;
        });
        return cachedDescriptors;
      } } });
  }, async (actualProjectId, originalPass, input) => {
    if (actualProjectId !== projectId) throw new IdentityError('INVALID_CONFIG');
    await config.verifier.verify(originalPass);
    if (bound) {
      if (bound.slot !== 'content' || !config.sourcePolicy) throw new IdentityError('FORBIDDEN');
      await config.sourcePolicy.check(bound);
    }
    const source = await new SqlProjectResourceCatalogues(config.database).source(actualProjectId);
    if (source.project.status !== 'active' || source.project.ready !== true) throw new IdentityError('FORBIDDEN');
    const providers = config.providers(source.project);
    const provider = providers.find((one) => one.store === 'content');
    if (!provider) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const raw = new StoreCapabilityCore({ provider, mode: 'read' }, config.fetch ?? fetch.bind(globalThis));
    const transport: IContentTransport = {
      read: async (key) => {
        const response = await raw.get(key);
        if (response.status === 404) {
          await response.body?.cancel();
          return null;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        return response.json() as Promise<unknown>;
      },
      list: async (prefix) => [...new Set((await raw.list(prefix)).map((one) => one.key.slice(prefix.length).split('/')[0]))],
      keys: async (prefix) => (await raw.list(prefix)).map((one) => one.key),
      write: () => Promise.reject(new IdentityError('FORBIDDEN')), delete: () => Promise.reject(new IdentityError('FORBIDDEN')),
    };
    return publishedPrefabProjection(transport, source.project.namespace, input);
  });
}
