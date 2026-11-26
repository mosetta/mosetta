import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import {
  MAX_PUBLISHED_BYTES,
  contentBlobOf,
  createProjectMemorySchemas,
  endpointIssues,
  endpointSpecOf,
  isEndpointDoc,
  pageReferences,
  prefabAsPage,
  publishedFormOf,
  referenceIssues,
  unitOf,
} from '@mosetta/content';
import type { ContentSchemas, IModuleDescriptor, IPageDoc, IPrefabDoc } from '@mosetta/content';
import { MANIFEST_PATH } from '@mosetta/content/manifest';
import { PermissionCatalogue } from '@mosetta/content/access';
import { rootsEntryOf } from '@mosetta/content/roots';
import { mergeTileHosts } from '@mosetta/core';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { IStoreCapability, IStoreConnector } from '@mosetta/stores';
import {
  SqlContentManifest,
  SqlPersonalTaskSeeds,
  SqlProjectCreations,
  SqlProjectTemplateSources,
  projectPrefix,
  subdomainIssue,
} from '@mosetta/tenancy';
import type {
  IContentSeedEntity,
  IPerson,
  IProjectCreationReceipt,
  IProjectMediaStorageBinding,
  IProjectRecord,
  IProjectTemplateEntry,
  IResourceCatalogueSource,
  ISqlDatabase,
  ISqlStatement,
} from '@mosetta/tenancy';
import type { IRootSourceAdmission } from '../../bridges/sourcePolicyPort';
import { ProjectPermissionCatalogues } from '../../permissions/projectPermissions';
import { contentStoreBinding } from '../content/contentStore';
import { portableProjectMemoryForPlatformInitialization } from '../projectMemory/projectMemoryRuntime';
import type { IPortableProjectMemoryRuntime } from '../projectMemory/projectMemoryRuntime';
import { PlatformActor } from './platformActor';
import { readProjectTemplate, remapTemplateDocument } from './platformTemplate';

const BOOTSTRAP_PUT_CONCURRENCY = 8;

async function putBlobWave(
  store: IStoreCapability,
  items: readonly { readonly key: string; readonly bytes: Uint8Array }[],
  concurrency = BOOTSTRAP_PUT_CONCURRENCY,
): Promise<void> {
  if (!items.length) return;
  let cursor = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && cursor < items.length) {
      const item = items[cursor++];
      try {
        const response = await store.put(item.key, item.bytes, {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'public, max-age=31536000, immutable',
          ifNoneMatch: '*',
        });
        await response.arrayBuffer();
        if (!response.ok && response.status !== 412) throw new IdentityError('IDENTITY_UNAVAILABLE');
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const outcomes = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') throw outcome.reason;
  }
}

export interface IRootProjectInitializationPlan {
  readonly notes?: string;
  readonly resources?: readonly ({ readonly kind: 'web'; readonly url: string } | { readonly kind: 'github'; readonly fullName: string; readonly installationId: number })[];
  readonly task?: Readonly<Record<string, unknown>>;
}

export interface IRootProjectCreateRequest { readonly requestId: string; readonly subdomain: string; readonly initialization?: IRootProjectInitializationPlan }

export interface IRootProjectCreateInitializedRequest {
  readonly requestId: string; readonly subdomain: string;
  /** Root-normalized semantic caller intent, excluding generated timestamps/display metadata. */
  readonly intent: Readonly<Record<string, unknown>>;
}

export interface IRootProjectCreationContext {
  readonly createdAt: string; readonly person: IPerson; readonly projectId: string; readonly creationId: string;
}

export type TProjectInitializationBuilder = (context: IRootProjectCreationContext) => Promise<IRootProjectInitializationPlan>;

/** Portable project creation runtime: all media, service-migration and per-project DB ports are injected. */
export interface IPortableProjectCreationRuntime extends IPortableProjectMemoryRuntime {
  /** Allocate managed media storage binding for a newly created project. */
  readonly createMediaBinding: (project: IProjectRecord, providers: readonly IStoreConnector[]) => Promise<IProjectMediaStorageBinding>;
  /** Assert that media referenced by a template document is published before publishing. */
  readonly assertPublishedMedia: (database: ISqlDatabase, projectId: string, document: unknown) => Promise<void>;
  /** Private internal DB migrations applied before marking ready=1. */
  readonly internalMigrations: Parameters<IDatabaseRpc['migrate']>[0];
  /** Server configuration only. These selectors are never accepted from a module request. */
  readonly templateEntities: readonly IProjectTemplateEntry[];
  readonly templateSubdomain: string;
  readonly configurationId: string;
  readonly storageBucket: string | null;
  readonly newcomerLimit: number;
  readonly schemas: ContentSchemas;
  readonly fetch: typeof fetch;
}

export type TRootProjectCreationResult = { readonly ok: true; readonly createdNow: boolean; readonly receipt: IProjectCreationReceipt }
  | { readonly ok: false; readonly code: 'CONFLICT' | 'SUBDOMAIN_TAKEN' | 'LIMIT_REACHED' | 'TEMPLATE_CHANGED' | 'CREATION_HELD' | 'PROJECT_DELETED' | 'PROJECT_RETIRED'; readonly receipt?: IProjectCreationReceipt };

function canonical(value: unknown): string {
  let visited = 0; const visit = (item: unknown, depth: number): unknown => {
    if (++visited > 100_000 || depth > 128 || typeof item === 'number' && !Number.isFinite(item)) throw new IdentityError('INVALID_REQUEST');
    if (Array.isArray(item)) return item.map((entry) => visit(entry, depth + 1));
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, visit(entry, depth + 1)]));
    return item;
  }; return JSON.stringify(visit(value, 0));
}

function normalized(input: IRootProjectCreateRequest): IRootProjectCreateRequest {
  if (!input || Object.keys(input).some((key) => !['requestId', 'subdomain', 'initialization'].includes(key)) || !/^[A-Za-z0-9_.-]{8,128}$/.test(input.requestId)
    || typeof input.subdomain !== 'string' || subdomainIssue(input.subdomain)) throw new IdentityError('INVALID_REQUEST');
  const init = input.initialization;
  const metadata = createProjectMemorySchemas(serverSchemaBuilder).inputs;
  if (init?.notes !== undefined && !metadata.createNotes.safeParse({ scopeId: 'common', text: init.notes }).success) throw new IdentityError('INVALID_REQUEST');
  if (init && (Object.keys(init).some((key) => !['notes', 'resources', 'task'].includes(key)) || init.notes !== undefined && (typeof init.notes !== 'string' || init.notes.length > 100_000)
    || init.resources !== undefined && (!Array.isArray(init.resources) || init.resources.length > 32) || init.task !== undefined && (!init.task || typeof init.task !== 'object' || Array.isArray(init.task)))) throw new IdentityError('INVALID_REQUEST');
  const task = init?.task ? { ...init.task } : undefined;
  // The broker may recompute these server fields. They are fixed once by the allocation receipt.
  if (task) {
    delete task.by; delete task.at; if (typeof task.task !== 'string' || !task.task.trim() || task.task.length > 40_000) throw new IdentityError('INVALID_REQUEST');
  }
  const resources = init?.resources?.map((one) => {
    if (!metadata.linkResource.safeParse({ scopeId: 'common', link: one }).success) throw new IdentityError('INVALID_REQUEST');
    if (one.kind === 'web' && Object.keys(one).every((key) => ['kind', 'url'].includes(key)) && typeof one.url === 'string') return { kind: 'web' as const, url: one.url };
    if (one.kind === 'github' && Object.keys(one).every((key) => ['kind', 'fullName', 'installationId'].includes(key)) && typeof one.fullName === 'string' && Number.isSafeInteger(one.installationId)) return { kind: 'github' as const, fullName: one.fullName, installationId: one.installationId };
    throw new IdentityError('INVALID_REQUEST');
  });
  const result: IRootProjectCreateRequest = { requestId: input.requestId, subdomain: input.subdomain, ...(init ? { initialization: { ...(init.notes !== undefined ? { notes: init.notes } : {}), ...(resources ? { resources } : {}), ...(task ? { task } : {}) } } : {}) };
  if (canonical(result).length > 256_000) throw new IdentityError('INVALID_REQUEST'); return JSON.parse(canonical(result)) as IRootProjectCreateRequest;
}

async function buffered(response: Response): Promise<Response> {
  const limit = 16 * 1024 * 1024; const advertised = Number(response.headers.get('content-length'));
  if (Number.isFinite(advertised) && advertised > limit) {
    await response.body?.cancel(); throw new IdentityError('IDENTITY_UNAVAILABLE');
  }
  if (!response.body) return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let total = 0;
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break; total += part.value.byteLength; if (total > limit) throw new IdentityError('IDENTITY_UNAVAILABLE'); chunks.push(part.value);
    }
  } catch (error) {
    await reader.cancel(); throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total); let offset = 0; for (const chunk of chunks) {
    bytes.set(chunk, offset); offset += chunk.length;
  }
  return new Response([101, 204, 205, 304].includes(response.status) ? null : bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** One request event. Only typed data/results leave Root; credentials and execution handles stay private. */
export class PortableRootProjectCreation {
  readonly #token: string;

  readonly #actor: PlatformActor;

  readonly #ledger: SqlProjectCreations;

  readonly #allowProgramSiteCreate: boolean;

  constructor(
    originalPass: string,
    private readonly source: IRootSourceAdmission,
    private readonly runtime: IPortableProjectCreationRuntime,
    options?: { readonly allowProgramSiteCreate?: boolean },
  ) {
    if (!Array.isArray(runtime.templateEntities) || !runtime.templateEntities.length) throw new IdentityError('INVALID_CONFIG');
    if (!runtime.configurationId || !runtime.templateSubdomain || !Number.isSafeInteger(runtime.newcomerLimit) || runtime.newcomerLimit < 0 || !Number.isSafeInteger(runtime.ttlMs) || runtime.ttlMs < 0) throw new IdentityError('INVALID_CONFIG');
    this.#allowProgramSiteCreate = options?.allowProgramSiteCreate === true;
    const interactive = !this.#allowProgramSiteCreate;
    this.source = structuredClone(source); this.runtime = { ...runtime, templateEntities: structuredClone(runtime.templateEntities) };
    this.#token = originalPass; this.#actor = new PlatformActor(originalPass, runtime.verifier, runtime.database, this.source, runtime.sourcePolicy);
    this.#ledger = new SqlProjectCreations(
      runtime.database,
      { authorize: async () => ({ proof: (await this.#actor.identity(interactive)).proof, sourcePolicy: this.source.seal }), io: (operation) => this.#actor.io(operation, interactive) },
      { allowProgramSiteCreate: this.#allowProgramSiteCreate },
    );
  }

  inspect(requestId: string): Promise<IProjectCreationReceipt | null> {
    if (!/^[A-Za-z0-9_.-]{8,128}$/.test(requestId)) throw new IdentityError('INVALID_REQUEST'); return this.#ledger.inspect(requestId);
  }

  private revisit(receipt: IProjectCreationReceipt, digest: string): TRootProjectCreationResult {
    if (receipt.requestDigest !== digest) return { ok: false, code: 'CONFLICT' };
    if (receipt.state !== 'completed') return { ok: false, code: 'CREATION_HELD', receipt };
    if (receipt.project?.retired) return { ok: false, code: 'PROJECT_RETIRED', receipt };
    if (!receipt.project) return { ok: false, code: 'PROJECT_DELETED', receipt }; return { ok: true, createdNow: false, receipt };
  }

  async create(input: IRootProjectCreateRequest): Promise<TRootProjectCreationResult> {
    const wanted = normalized(input); return await this.execute(wanted, wanted.initialization);
  }

  /** Root-only callback. Never a module RPC method, JSON authority or a cached invocation function. */
  async createInitialized(input: IRootProjectCreateInitializedRequest, builder: TProjectInitializationBuilder): Promise<TRootProjectCreationResult> {
    await this.#actor.identity(true);
    if (!input || Object.keys(input).some((key) => !['requestId', 'subdomain', 'intent'].includes(key)) || typeof builder !== 'function'
      || !input.intent || typeof input.intent !== 'object' || Array.isArray(input.intent)) throw new IdentityError('INVALID_REQUEST');
    normalized({ requestId: input.requestId, subdomain: input.subdomain });
    const encoded = canonical(input); if (encoded.length > 256_000) throw new IdentityError('INVALID_REQUEST');
    const wanted = JSON.parse(encoded) as IRootProjectCreateInitializedRequest;
    return await this.execute(wanted, builder);
  }

  private async execute(wanted: IRootProjectCreateRequest | IRootProjectCreateInitializedRequest,
    initialization: IRootProjectInitializationPlan | TProjectInitializationBuilder | undefined): Promise<TRootProjectCreationResult> {
    const interactive = !this.#allowProgramSiteCreate;
    const digest = await ProjectCataloguePolicy.hash(canonical(wanted));
    const person = (await this.#actor.identity(interactive)).person;
    const previous = await this.#ledger.inspect(wanted.requestId); if (previous) return this.revisit(previous, digest);
    const template = await new SqlProjectTemplateSources(this.runtime.database, (operation) => this.#actor.io(operation, interactive)).select(this.runtime.templateSubdomain, this.runtime.templateEntities);
    const id = crypto.randomUUID(); const createdAt = new Date().toISOString();
    const project: IProjectRecord = { id, namespace: wanted.subdomain, subdomain: wanted.subdomain, status: 'active', ready: false, mode: 'shared', storage: { bucket: this.runtime.storageBucket, prefix: projectPrefix(id) }, createdAt };
    const mediaBinding = await this.runtime.createMediaBinding(project, this.runtime.providers(project));
    const sourceKey = await ProjectCataloguePolicy.hash(canonical([mediaBinding.physicalFingerprint, this.runtime.configurationId, template.source.sourceKey, template.source.sourceGeneration, this.runtime.templateEntities, project]));
    const creationId = crypto.randomUUID();
    const context: IRootProjectCreationContext = Object.freeze({ createdAt, projectId: id, creationId, person: Object.freeze({ id: person.id, via: person.via, login: person.login }) });
    const prepared = typeof initialization === 'function' ? await this.#actor.io(() => initialization(context), true) : initialization;
    // The builder can await Root-owned read/preflight ports. No target writes or quota claim exist yet.
    const plan = normalized({ requestId: wanted.requestId, subdomain: wanted.subdomain, ...(prepared ? { initialization: prepared } : {}) }).initialization;
    const allocation = await this.#ledger.allocate({ mediaBinding, id: creationId, requestId: wanted.requestId, requestDigest: digest, request: { ...wanted, context, ...(plan ? { initialization: plan } : {}) }, project, template, sourceKey, newcomerLimit: this.runtime.newcomerLimit });
    if (!allocation.ok) {
      if (allocation.code === 'REQUEST_EXISTS') {
        const found = await this.#ledger.inspect(wanted.requestId); if (found) return this.revisit(found, digest); throw new IdentityError('IDENTITY_UNAVAILABLE');
      } return { ok: false, code: allocation.code };
    }
    const handle = allocation.handle;
    const step = <T>(name: string, operation: () => Promise<T>, result: (value: T) => unknown = () => null) => this.#ledger.step(handle, name, digest, operation, result);
    const readFetch: typeof fetch = async (request, init) => {
      this.#actor.checkpoint();
      return buffered(await this.runtime.fetch(request, init));
    };
    const database = this.guardedDatabase();
    let phase = 'read-template';
    try {
      const snapshot = await step('read-template', () => readProjectTemplate(template, this.runtime.schemas, this.runtime.providers, readFetch));
      phase = 'seal-template';
      await this.#ledger.sealTemplate(handle, snapshot.entities.map(({ document: _document, ...entity }) => entity), snapshot.digest);
      phase = 'read-catalogue';
      const source: IResourceCatalogueSource = { project, sourceKey, sourceGeneration: 2, revision: 0 };
      const providers = this.runtime.providers(project);
      const descriptors = await step('read-catalogue', async () => {
        const stores = new StoreConnectors(providers, readFetch);
        const hosts = await Promise.all(tileHostsOf(providers).map(async (key) => {
          const selected = stores.pickIn(key, 'public-code', 'get'); if (!selected) throw new IdentityError('IDENTITY_UNAVAILABLE');
          const response = await selected.get('modules.json');
          if (!response.ok) {
            await response.body?.cancel(); throw new IdentityError('IDENTITY_UNAVAILABLE');
          }
          const value: unknown = await response.json(); if (!Array.isArray(value)) throw new IdentityError('IDENTITY_UNAVAILABLE');
          return { key, public: value as IModuleDescriptor[], private: [] };
        }));
        return [...mergeTileHosts(hosts).public.entities];
      });
      phase = 'validate-template';
      const knownDescriptors = new Set(descriptors.map((descriptor) => descriptor.id));
      const compiledSchemas = blockSchemas(descriptors);
      const templatePrefabs = new Set(snapshot.entities.filter((entity) => entity.kind === 'prefabs').map((entity) => entity.name));
      const seenPatterns = new Set<string>();
      const seedEntities: IContentSeedEntity[] = [];
      const blobs = new Map<string, Uint8Array>();
      const forbiddenDocKeys = ['scopeId', 'accessVersion', 'locked', 'live', 'versions'];
      for (const entity of snapshot.entities) {
        phase = `validate:${entity.kind}/${entity.name}`;
        const remapped = remapTemplateDocument(entity.kind, entity.document, template.source.project.namespace, project.namespace);
        if (!remapped || typeof remapped !== 'object' || forbiddenDocKeys.some((key) => Object.hasOwn(remapped, key))) {
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        const valid = (entity.kind === 'pages' ? this.runtime.schemas.pageDoc : this.runtime.schemas.prefabDoc).safeParse(remapped);
        if (!valid.success) {
          console.error('RootProjectCreation entity schema invalid', phase);
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        const published = publishedFormOf(JSON.parse(JSON.stringify(valid.data)) as object);
        const blob = contentBlobOf(published);
        if (blob.bytes.byteLength > MAX_PUBLISHED_BYTES) {
          console.error('RootProjectCreation entity exceeds MAX_PUBLISHED_BYTES', phase);
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        try {
          await this.runtime.assertPublishedMedia(database, id, published);
        } catch (error) {
          if (error instanceof IdentityError && ['FORBIDDEN', 'INVALID_REQUEST'].includes(error.code)) {
            throw new IdentityError('IDENTITY_UNAVAILABLE');
          }
          throw error;
        }
        const edited: IPageDoc = entity.kind === 'prefabs' ? prefabAsPage(published as IPrefabDoc) : published as IPageDoc;
        const address = entity.kind === 'pages' && isEndpointDoc(published);
        const issues: string[] = [];
        if (address) {
          issues.push(...endpointIssues(edited));
        } else {
          const refs = pageReferences(edited);
          issues.push(...referenceIssues(refs, knownDescriptors, entity.kind, entity.name));
          issues.push(...treeSettingsIssues(edited, compiledSchemas).map(settingsIssueLine));
          if (entity.kind === 'pages') {
            const missingPrefabs = refs
              .map(unitOf)
              .filter((unit) => unit !== null && unit.namespace === project.namespace && !templatePrefabs.has(unit.name))
              .map((unit) => `the prefab ${unit!.name} is not published`);
            issues.push(...missingPrefabs);
          }
        }
        if ((published as IPageDoc).previewOverride) {
          issues.push('previewOverride is not allowed in published content');
        }
        const pattern = entity.kind === 'pages' ? (published as { pattern?: unknown }).pattern : undefined;
        if (entity.kind === 'pages' && typeof pattern === 'string') {
          if (seenPatterns.has(pattern)) issues.push(`pattern ${pattern} is already live`);
          seenPatterns.add(pattern);
        }
        if (issues.length) {
          console.error('RootProjectCreation entity validation failed', phase, JSON.stringify(issues));
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        const type = entity.type ?? (entity.kind === 'prefabs' ? 'unit' : undefined);
        const endpoint = entity.kind === 'pages' ? endpointSpecOf(published)?.kind : undefined;
        blobs.set(blob.key, blob.bytes);
        seedEntities.push({
          resourceId: crypto.randomUUID(),
          incarnation: crypto.randomUUID(),
          scopeId: 'common',
          kind: entity.kind,
          name: entity.name,
          liveRev: 1,
          nextRev: 2,
          locked: Boolean(entity.locked),
          type: type ?? null,
          endpoint: endpoint ?? null,
          versions: [{
            rev: 1,
            status: 'published',
            blobKey: blob.key,
            blobSha256: blob.sha256,
            pattern: typeof pattern === 'string' ? pattern : null,
            rootsEntry: rootsEntryOf(entity.kind, published),
          }],
        });
      }
      const store = contentStoreBinding(source, this.runtime.providers, readFetch).open((_request, _init, operation) => operation());
      phase = 'bootstrap-blobs';
      await step('bootstrap-blobs', () => putBlobWave(store, [...blobs.entries()].map(([key, bytes]) => ({ key, bytes }))));
      phase = 'bootstrap-content';
      await step('bootstrap-content', async () => {
        // Brand-new ready=0 project is invisible to external traffic and editors: seed SQLite in 1 batch and publish manifest.json once.
        const manifests = new SqlContentManifest(database);
        const manifest = await manifests.seedInitial({
          projectId: project.id,
          generation: crypto.randomUUID(),
          revision: 1,
          config: { namespace: project.namespace },
          entities: seedEntities,
        });
        const putRes = await store.put(MANIFEST_PATH, JSON.stringify(manifest), {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'no-cache',
          ifNoneMatch: '*',
        });
        const ok = putRes.ok;
        const etag = putRes.headers.get('etag');
        await putRes.arrayBuffer();
        if (!ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
        await manifests.markManifestSynced(project.id, manifest.revision, etag);
      }, () => ({ entities: seedEntities.length }));
      const permissions = new ProjectPermissionCatalogues(readFetch, Date.now, 0);
      // Bootstrap mutations never cache authorization decisions; ttlMs: 0 avoids a 10s decisionDeadlineMs cliff on multi-entity templates.
      const config: IPortableProjectMemoryRuntime = { ...this.runtime, database, permissions, ttlMs: 0 };
      phase = 'initialize';
      await this.initialize(project, creationId, createdAt, person.id, plan, config, step);
      phase = 'complete';
      const programAllowances = this.#allowProgramSiteCreate
        ? PermissionCatalogue.fromDescriptors(descriptors).entries()
          .filter((entry) => entry.name !== 'site.remove')
          .map((entry) => ({
            projectId: project.id,
            permission: entry.name,
            scopeId: entry.target === 'project' ? '*' : 'common',
          }))
        : undefined;
      await this.#ledger.complete(handle, programAllowances);
      phase = 'inspect';
      const receipt = await this.#ledger.inspect(wanted.requestId); if (!receipt) throw new IdentityError('IDENTITY_UNAVAILABLE'); return { ok: true, createdNow: true, receipt };
    } catch (error) {
      console.error('RootProjectCreation failed', phase, error instanceof IdentityError ? error.code : error instanceof Error ? `${error.name}: ${error.message}` : String(error));
      await this.#ledger.uncertain(handle); throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private guardedDatabase(): ISqlDatabase {
    const raw = this.runtime.database; const statements = new WeakMap<ISqlStatement, { sql: string; params: readonly unknown[] }>();
    const statement = (sql: string, params: readonly unknown[] = []): ISqlStatement => {
      const one: ISqlStatement = {
        bind: (...values) => statement(sql, values),
        first: <T>() => {
          this.#actor.checkpoint(); return raw.prepare(sql).bind(...params).first<T>();
        },
        all: <T>() => {
          this.#actor.checkpoint(); return raw.prepare(sql).bind(...params).all<T>();
        },
        run: () => {
          this.#actor.checkpoint(); return raw.prepare(sql).bind(...params).run();
        },
      }; statements.set(one, { sql, params }); return one;
    };
    return {
      prepare: (sql) => statement(sql),
      batch: (pending) => {
        this.#actor.checkpoint();
        return raw.batch(pending.map((one) => {
          const value = statements.get(one); if (!value) throw new IdentityError('FORBIDDEN'); return raw.prepare(value.sql).bind(...value.params);
        }));
      },
    };
  }

  private async initialize(project: IProjectRecord, creationId: string, createdAt: string, personId: string, init: IRootProjectInitializationPlan | undefined,
    config: IPortableProjectMemoryRuntime, step: <T>(name: string, operation: () => Promise<T>) => Promise<T>): Promise<void> {
    const guardedInternalDatabase = (targetProjectId: string): IDatabaseRpc | null => {
      const stub = this.runtime.internalDatabase(targetProjectId);
      if (!stub) return null;
      return {
        query: (sql, params) => step('metadata-query', () => stub.query(sql, params)),
        batch: (statements) => step('metadata-batch', () => stub.batch(statements)),
        migrate: (migrations) => step('metadata-migrate', async () => {
          const applied = await stub.migrate(migrations);
          if (!Array.isArray(applied) || applied.some((name) => !migrations.some((migration) => migration.name === name)) || new Set(applied).size !== applied.length) throw new IdentityError('IDENTITY_UNAVAILABLE');
          return applied;
        }),
      };
    };
    // Service reads never create schemas. Prepare both private ledgers while creation still holds ready=0.
    const internal = guardedInternalDatabase(project.id);
    if (!internal) throw new IdentityError('INVALID_CONFIG');
    await internal.migrate(this.runtime.internalMigrations);
    if (!init) return;
    if (init.notes !== undefined || init.resources?.length) {
      const memory = await portableProjectMemoryForPlatformInitialization(project.id, this.#token, { ...config, internalDatabase: guardedInternalDatabase }, this.source);
      if (init.notes !== undefined) {
        const result = await step('notes', () => memory.createNotes({ scopeId: 'common', text: init.notes! })); if (!result.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      for (const link of init.resources ?? []) {
        const result = await step('resource', () => memory.linkResource({ scopeId: 'common', link })); if (!result.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
    }
    if (init.task) {
      const proof = (await this.#actor.identity(true)).proof; const seeds = new SqlPersonalTaskSeeds(config.database, { personId, sessionId: proof.sessionId, expiresAtMs: proof.expiresAt * 1000, sourcePolicy: this.source.seal }, (operation) => this.#actor.io(operation, true));
      await step('task', () => seeds.leave(project.id, creationId, { ...init.task, by: personId, at: createdAt }));
    }
  }
}
