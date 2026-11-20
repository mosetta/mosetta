import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { createProjectMemorySchemas } from '@mosetta/content';
import type { ContentSchemas, IModuleDescriptor } from '@mosetta/content';
import { metaPath } from '@mosetta/content/paths';
import { mergeTileHosts } from '@mosetta/core';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { SqlPersonalTaskSeeds, SqlProjectCreations, SqlProjectTemplateSources, projectPrefix, subdomainIssue } from '@mosetta/tenancy';
import type {
  IPerson,
  IProjectCreationReceipt,
  IProjectCreationResource,
  IProjectMediaStorageBinding,
  IProjectRecord,
  IProjectTemplateEntry,
  ISqlDatabase,
  ISqlStatement,
} from '@mosetta/tenancy';
import type { IRootSourceAdmission } from '../../bridges/sourcePolicyPort';
import { ProjectPermissionCatalogues } from '../../permissions/projectPermissions';
import { RootContentExecutor } from '../content/contentExecutor';
import { contentStoreBinding } from '../content/contentStore';
import { portableProjectMemoryForPlatformInitialization } from '../projectMemory/projectMemoryRuntime';
import type { IPortableProjectMemoryRuntime } from '../projectMemory/projectMemoryRuntime';
import { rootResourceRuntime } from '../resourceRuntime';
import { PlatformActor } from './platformActor';
import { readProjectTemplate, remapTemplateDocument } from './platformTemplate';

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

  constructor(originalPass: string, private readonly source: IRootSourceAdmission, private readonly runtime: IPortableProjectCreationRuntime) {
    if (!Array.isArray(runtime.templateEntities) || !runtime.templateEntities.length) throw new IdentityError('INVALID_CONFIG');
    if (!runtime.configurationId || !runtime.templateSubdomain || !Number.isSafeInteger(runtime.newcomerLimit) || runtime.newcomerLimit < 0 || !Number.isSafeInteger(runtime.ttlMs) || runtime.ttlMs < 0) throw new IdentityError('INVALID_CONFIG');
    this.source = structuredClone(source); this.runtime = { ...runtime, templateEntities: structuredClone(runtime.templateEntities) };
    this.#token = originalPass; this.#actor = new PlatformActor(originalPass, runtime.verifier, runtime.database, this.source, runtime.sourcePolicy);
    this.#ledger = new SqlProjectCreations(runtime.database, { authorize: async () => ({ proof: (await this.#actor.identity(true)).proof, sourcePolicy: this.source.seal }), io: (operation) => this.#actor.io(operation, true) });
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
    if (!input || Object.keys(input).some((key) => !['requestId', 'subdomain', 'intent'].includes(key)) || typeof builder !== 'function'
      || !input.intent || typeof input.intent !== 'object' || Array.isArray(input.intent)) throw new IdentityError('INVALID_REQUEST');
    normalized({ requestId: input.requestId, subdomain: input.subdomain });
    const encoded = canonical(input); if (encoded.length > 256_000) throw new IdentityError('INVALID_REQUEST');
    const wanted = JSON.parse(encoded) as IRootProjectCreateInitializedRequest;
    return await this.execute(wanted, builder);
  }

  private async execute(wanted: IRootProjectCreateRequest | IRootProjectCreateInitializedRequest,
    initialization: IRootProjectInitializationPlan | TProjectInitializationBuilder | undefined): Promise<TRootProjectCreationResult> {
    const digest = await ProjectCataloguePolicy.hash(canonical(wanted));
    const person = (await this.#actor.identity(true)).person;
    const previous = await this.#ledger.inspect(wanted.requestId); if (previous) return this.revisit(previous, digest);
    const template = await new SqlProjectTemplateSources(this.runtime.database, (operation) => this.#actor.io(operation, true)).select(this.runtime.templateSubdomain, this.runtime.templateEntities);
    const id = crypto.randomUUID(); const createdAt = new Date().toISOString();
    const project: IProjectRecord = { id, namespace: wanted.subdomain, subdomain: wanted.subdomain, status: 'active', ready: false, mode: 'shared', storage: { bucket: this.runtime.storageBucket, prefix: projectPrefix(id) }, createdAt };
    const mediaBinding = await this.runtime.createMediaBinding(project, this.runtime.providers(project));
    await this.#actor.identity(true);
    const sourceKey = await ProjectCataloguePolicy.hash(canonical([mediaBinding.physicalFingerprint, this.runtime.configurationId, template.source.sourceKey, template.source.sourceGeneration, this.runtime.templateEntities, project]));
    const creationId = crypto.randomUUID();
    const context: IRootProjectCreationContext = Object.freeze({ createdAt, projectId: id, creationId, person: Object.freeze({ id: person.id, via: person.via, login: person.login }) });
    const prepared = typeof initialization === 'function' ? await this.#actor.io(() => initialization(context), true) : initialization;
    // The builder can await Root-owned read/preflight ports. No target writes or quota claim exist yet.
    await this.#actor.identity(true);
    const plan = normalized({ requestId: wanted.requestId, subdomain: wanted.subdomain, ...(prepared ? { initialization: prepared } : {}) }).initialization;
    const allocation = await this.#ledger.allocate({ mediaBinding, id: creationId, requestId: wanted.requestId, requestDigest: digest, request: { ...wanted, context, ...(plan ? { initialization: plan } : {}) }, project, template, sourceKey, newcomerLimit: this.runtime.newcomerLimit });
    if (!allocation.ok) {
      if (allocation.code === 'REQUEST_EXISTS') {
        const found = await this.#ledger.inspect(wanted.requestId); if (found) return this.revisit(found, digest); throw new IdentityError('IDENTITY_UNAVAILABLE');
      } return { ok: false, code: allocation.code };
    }
    const handle = allocation.handle;
    const step = <T>(name: string, operation: () => Promise<T>, result: (value: T) => unknown = () => null) => this.#ledger.step(handle, name, digest, operation, result);
    // Post-sign sends consume the response while the step is claimed, including uncertain stream outcomes.
    const send: typeof fetch = (request, init) => step('http:' + String(init?.method ?? 'GET'), async () => {
      return buffered(await this.runtime.fetch(request, init));
    }, (response) => ({ status: response.status }));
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
      phase = 'resource-runtime';
      const permissions = new ProjectPermissionCatalogues(readFetch, Date.now, 0);
      // Bootstrap mutations never cache authorization decisions; ttlMs: 0 avoids a 10s decisionDeadlineMs cliff on multi-entity templates.
      const config: IPortableProjectMemoryRuntime = { ...this.runtime, database, permissions, ttlMs: 0 };
      let policyVerified = false;
      const resource = await rootResourceRuntime(config, id, this.#token, {
        reuseMaterializedSnapshot: true,
        sourcePolicy: async () => {
          if (!policyVerified) {
            await this.runtime.sourcePolicy.check(this.source);
            policyVerified = true;
          }
          return { slot: 'platform', ...this.source.seal };
        },
      });
      phase = 'config-put';
      const configBinding = contentStoreBinding(resource.source, this.runtime.providers, send);
      const store = configBinding.open((_request, _init, operation) => operation());
      const configured = await store.put('config.json', JSON.stringify({ namespace: project.namespace }), { contentType: 'application/json', ifNoneMatch: '*' });
      if (!configured.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const binding = contentStoreBinding(resource.source, this.runtime.providers, readFetch);
      let cachedDescriptors: Promise<readonly IModuleDescriptor[]> | null = null;
      const executor = new RootContentExecutor({ database, authority: resource.authority, binding, schemas: this.runtime.schemas, catalogue: { descriptors: () => {
        cachedDescriptors ??= step('read-catalogue', async () => {
          const stores = new StoreConnectors(resource.providers, readFetch);
          const hosts = await Promise.all(tileHostsOf(resource.providers).map(async (key) => {
            const selected = stores.pickIn(key, 'public-code', 'get'); if (!selected) throw new IdentityError('IDENTITY_UNAVAILABLE');
            const response = await selected.get('modules.json'); if (!response.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
            const value: unknown = await response.json(); if (!Array.isArray(value)) throw new IdentityError('IDENTITY_UNAVAILABLE');
            return { key, public: value as IModuleDescriptor[], private: [] };
          })); return [...mergeTileHosts(hosts).public.entities];
        });
        return cachedDescriptors;
      } }, assertPublishedMedia: (document) => this.runtime.assertPublishedMedia(database, id, document) });
      const toLock: IProjectCreationResource[] = [];
      for (const entity of snapshot.entities) {
        const document = remapTemplateDocument(entity.kind, entity.document, template.source.project.namespace, project.namespace);
        phase = `create:${entity.kind}/${entity.name}`;
        const made = await step('content-create', () => executor.create({ kind: entity.kind, name: entity.name, scopeId: 'common', document, ...(entity.type ? { type: entity.type } : {}) }), (value) => value);
        if (!made.ok) {
          console.error('RootProjectCreation entity create failed', phase, JSON.stringify(made));
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        phase = `publish:${entity.kind}/${entity.name}`;
        const published = await step('content-publish', () => executor.publish({ target: made.target, draftId: made.draftId }), (value) => value);
        if (!published.ok) {
          console.error('RootProjectCreation entity publish failed', phase, JSON.stringify(published));
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        if (entity.locked) toLock.push({ ...made.target, kind: entity.kind, lookupKey: entity.kind + '/' + entity.name });
      }
      // Lock pinned system entries only after all template routes are published so catch-all locked routes (e.g. /workbench/{...rest}) do not block sibling locked routes (/workbench/{kind}).
      for (const target of toLock) {
        phase = `lock:${target.lookupKey}`;
        await this.lockTemplateEntry(handle, digest, resource.source, target);
      }
      phase = 'initialize';
      await this.initialize(project, creationId, createdAt, person.id, plan, config, step);
      phase = 'complete';
      await this.#ledger.complete(handle);
      phase = 'inspect';
      const receipt = await this.#ledger.inspect(wanted.requestId); if (!receipt) throw new IdentityError('IDENTITY_UNAVAILABLE'); return { ok: true, createdNow: true, receipt };
    } catch (error) {
      console.error('RootProjectCreation failed', phase, error instanceof IdentityError ? error.code : error instanceof Error ? `${error.name}: ${error.message}` : String(error));
      await this.#ledger.uncertain(handle); throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Only trusted manifest-pinned locked system entries, while this new project is held. */
  private async lockTemplateEntry(handle: object, digest: string, source: Parameters<typeof contentStoreBinding>[0], target: IProjectCreationResource): Promise<void> {
    const binding = contentStoreBinding(source, this.runtime.providers, (request, init) => this.#ledger.step(handle, 'system-lock-http', digest, async () => {
      return buffered(await this.runtime.fetch(request, init));
    }, (response) => ({ status: response.status, target }), target));
    const store = binding.open((_request, _init, run) => run()); const name = target.lookupKey.slice(target.kind.length + 1); const path = metaPath(target.kind, name);
    const response = await store.get(path); const etag = response.headers.get('etag'); if (!response.ok || !etag) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const parsed = this.runtime.schemas.meta.safeParse(await response.json());
    if (!parsed.success || parsed.data.accessVersion !== target.accessVersion || parsed.data.scopeId !== 'common' || parsed.data.live === null || parsed.data.locked) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const locked = await store.put(path, JSON.stringify({ ...parsed.data, locked: true }), { ifMatch: etag, contentType: 'application/json' }); if (!locked.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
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
