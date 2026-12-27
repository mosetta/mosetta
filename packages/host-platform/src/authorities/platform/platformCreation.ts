import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { PermissionCatalogue } from '@mosetta/content/access';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { SqlPersonalTaskSeeds, SqlProjectCreations, SqlProjectTemplateSources, projectPrefix, subdomainIssue } from '@mosetta/tenancy';
import type { IProjectCreationReceipt, IProjectRecord, IResourceCatalogueSource } from '@mosetta/tenancy';
import type { IRootSourceAdmission } from '../../bridges/sourcePolicyPort';
import { ProjectPermissionCatalogues } from '../../permissions/projectPermissions';
import { contentStoreBinding } from '../content/contentStore';
import { portableProjectMemoryForPlatformInitialization } from '../projectMemory/projectMemoryRuntime';
import type { IPortableProjectMemoryRuntime } from '../projectMemory/projectMemoryRuntime';
import { PlatformActor } from './platformActor';
import { readProjectTemplate } from './platformTemplate';
import { omittedTemplatePageNames, workbenchTemplateEntries } from './platformWorkbenchSeed';
import {
  bootstrapProjectManifest,
  bufferedResponse,
  buildTemplateSeedBundle,
  canonicalJson,
  createGuardedDatabase,
  loadCatalogueDescriptors,
  normalizeCreateRequest,
  putBlobWave,
} from './platformCreationBootstrap';
import type {
  IPortableProjectCreationRuntime,
  IRootProjectCreateInitializedRequest,
  IRootProjectCreateRequest,
  IRootProjectCreationContext,
  IRootProjectInitializationPlan,
  TProjectInitializationBuilder,
  TRootProjectCreationResult,
} from './platformCreationBootstrap';

export type {
  IPortableProjectCreationRuntime,
  IRootProjectCreateInitializedRequest,
  IRootProjectCreateRequest,
  IRootProjectCreationContext,
  IRootProjectInitializationPlan,
  TProjectInitializationBuilder,
  TRootProjectCreationResult,
};

interface IInitializeProjectOptions {
  readonly project: IProjectRecord;
  readonly creationId: string;
  readonly createdAt: string;
  readonly personId: string;
  readonly init: IRootProjectInitializationPlan | undefined;
  readonly config: IPortableProjectMemoryRuntime;
  readonly step: <T>(name: string, operation: () => Promise<T>) => Promise<T>;
}

/** One request event. Only typed data/results leave Root; credentials and execution handles stay private. */
export class PortableRootProjectCreation {
  readonly #token: string;

  readonly #actor: PlatformActor;

  readonly #ledger: SqlProjectCreations;

  readonly #allowProgramSiteCreate: boolean;

  private readonly source: IRootSourceAdmission;

  private readonly runtime: IPortableProjectCreationRuntime;

  constructor(
    ...args: [
      originalPass: string,
      source: IRootSourceAdmission,
      runtime: IPortableProjectCreationRuntime,
      options?: { readonly allowProgramSiteCreate?: boolean },
    ]
  ) {
    const [originalPass, source, runtime, options] = args;
    if (!Array.isArray(runtime.templateEntities) || !runtime.templateEntities.length) throw new IdentityError('INVALID_CONFIG');
    if (!runtime.configurationId || !runtime.templateSubdomain || !Number.isSafeInteger(runtime.newcomerLimit)
      || runtime.newcomerLimit < 0 || !Number.isSafeInteger(runtime.ttlMs) || runtime.ttlMs < 0) {
      throw new IdentityError('INVALID_CONFIG');
    }
    this.#allowProgramSiteCreate = options?.allowProgramSiteCreate === true;
    const interactive = !this.#allowProgramSiteCreate;
    this.source = structuredClone(source);
    this.runtime = { ...runtime, templateEntities: structuredClone(runtime.templateEntities) };
    this.#token = originalPass;
    this.#actor = new PlatformActor(originalPass, runtime.verifier, runtime.database, this.source, runtime.sourcePolicy);
    this.#ledger = new SqlProjectCreations(
      runtime.database,
      { authorize: async () => ({ proof: (await this.#actor.identity(interactive)).proof, sourcePolicy: this.source.seal }), io: (operation) => this.#actor.io(operation, interactive) },
      { allowProgramSiteCreate: this.#allowProgramSiteCreate },
    );
  }

  inspect(requestId: string): Promise<IProjectCreationReceipt | null> {
    if (!/^[A-Za-z0-9_.-]{8,128}$/.test(requestId)) throw new IdentityError('INVALID_REQUEST');
    return this.#ledger.inspect(requestId);
  }

  private revisit(receipt: IProjectCreationReceipt, digest: string): TRootProjectCreationResult {
    if (receipt.requestDigest !== digest) return { ok: false, code: 'CONFLICT' };
    if (receipt.state !== 'completed') return { ok: false, code: 'CREATION_HELD', receipt };
    if (receipt.project?.retired) return { ok: false, code: 'PROJECT_RETIRED', receipt };
    if (!receipt.project) return { ok: false, code: 'PROJECT_DELETED', receipt };
    return { ok: true, createdNow: false, receipt };
  }

  async create(input: IRootProjectCreateRequest): Promise<TRootProjectCreationResult> {
    if (input && typeof input.subdomain === 'string' && subdomainIssue(input.subdomain)) {
      return { ok: false, code: 'INVALID_SUBDOMAIN' };
    }
    const wanted = normalizeCreateRequest(input);
    return await this.execute(wanted, wanted.initialization);
  }

  /** Root-only callback. Never a module RPC method, JSON authority or a cached invocation function. */
  async createInitialized(input: IRootProjectCreateInitializedRequest, builder: TProjectInitializationBuilder): Promise<TRootProjectCreationResult> {
    await this.#actor.identity(true);
    if (!input || Object.keys(input).some((key) => !['requestId', 'subdomain', 'intent'].includes(key)) || typeof builder !== 'function'
      || !input.intent || typeof input.intent !== 'object' || Array.isArray(input.intent)) throw new IdentityError('INVALID_REQUEST');
    if (typeof input.subdomain === 'string' && subdomainIssue(input.subdomain)) {
      return { ok: false, code: 'INVALID_SUBDOMAIN' };
    }
    normalizeCreateRequest({ requestId: input.requestId, subdomain: input.subdomain });
    const encoded = canonicalJson(input);
    if (encoded.length > 256_000) throw new IdentityError('INVALID_REQUEST');
    const wanted = JSON.parse(encoded) as IRootProjectCreateInitializedRequest;
    return await this.execute(wanted, builder);
  }

  private async execute(
    wanted: IRootProjectCreateRequest | IRootProjectCreateInitializedRequest,
    initialization: IRootProjectInitializationPlan | TProjectInitializationBuilder | undefined,
  ): Promise<TRootProjectCreationResult> {
    const interactive = !this.#allowProgramSiteCreate;
    const digest = await ProjectCataloguePolicy.hash(canonicalJson(wanted));
    const person = (await this.#actor.identity(interactive)).person;
    const previous = await this.#ledger.inspect(wanted.requestId);
    if (previous) return this.revisit(previous, digest);
    const omitted = omittedTemplatePageNames(this.runtime.configurationId);
    const template = await new SqlProjectTemplateSources(this.runtime.database, (operation) => this.#actor.io(operation, interactive))
      .select(
        this.runtime.templateSubdomain,
        workbenchTemplateEntries(this.runtime),
        omitted ? { includeManagedPages: { exclude: omitted } } : undefined,
      );
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const templatePalettes = template.source.project.palettes ?? [];
    const templateServedPalettes = template.source.project.servedPalettes ?? [];
    const templatePaletteOwners = template.source.project.paletteOwners;
    const project: IProjectRecord = {
      id, namespace: wanted.subdomain, subdomain: wanted.subdomain, status: 'active', ready: false, mode: 'shared',
      storage: { bucket: this.runtime.storageBucket, prefix: projectPrefix(id) }, createdAt,
      ...(templatePalettes.length ? { palettes: [...templatePalettes] } : {}),
      ...(templateServedPalettes.length ? { servedPalettes: [...templateServedPalettes] } : {}),
      ...(templatePaletteOwners && Object.keys(templatePaletteOwners).length ? { paletteOwners: { ...templatePaletteOwners } } : {}),
    };
    const mediaBinding = await this.runtime.createMediaBinding(project, this.runtime.providers(project));
    const sourceKey = await ProjectCataloguePolicy.hash(canonicalJson([
      mediaBinding.physicalFingerprint, this.runtime.configurationId, template.source.sourceKey,
      template.source.sourceGeneration, this.runtime.templateEntities, project,
    ]));
    const creationId = crypto.randomUUID();
    const context: IRootProjectCreationContext = Object.freeze({ createdAt, projectId: id, creationId, person: Object.freeze({ id: person.id, via: person.via, login: person.login }) });
    const prepared = typeof initialization === 'function' ? await this.#actor.io(() => initialization(context), true) : initialization;
    const plan = normalizeCreateRequest({ requestId: wanted.requestId, subdomain: wanted.subdomain, ...(prepared ? { initialization: prepared } : {}) }).initialization;
    const allocation = await this.#ledger.allocate({
      mediaBinding, id: creationId, requestId: wanted.requestId, requestDigest: digest,
      request: { ...wanted, context, ...(plan ? { initialization: plan } : {}) }, project, template, sourceKey, newcomerLimit: this.runtime.newcomerLimit,
    });
    if (!allocation.ok) {
      if (allocation.code === 'REQUEST_EXISTS') {
        const found = await this.#ledger.inspect(wanted.requestId);
        if (found) return this.revisit(found, digest);
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      return { ok: false, code: allocation.code };
    }
    return this.runAllocatedCreation({
      handle: allocation.handle, wanted, digest, project, template, sourceKey, creationId, createdAt, personId: person.id, plan,
    });
  }

  private async runAllocatedCreation(options: {
    readonly handle: Parameters<SqlProjectCreations['complete']>[0];
    readonly wanted: IRootProjectCreateRequest | IRootProjectCreateInitializedRequest;
    readonly digest: string;
    readonly project: IProjectRecord;
    readonly template: Awaited<ReturnType<SqlProjectTemplateSources['select']>>;
    readonly sourceKey: string;
    readonly creationId: string;
    readonly createdAt: string;
    readonly personId: string;
    readonly plan: IRootProjectInitializationPlan | undefined;
  }): Promise<TRootProjectCreationResult> {
    const { handle, wanted, digest, project, template, sourceKey, creationId, createdAt, personId, plan } = options;
    const step = <T>(name: string, operation: () => Promise<T>, result: (value: T) => unknown = () => null): Promise<T> => (
      this.#ledger.step(handle, name, digest, operation, result)
    );
    const readFetch: typeof fetch = async (request, init) => {
      this.#actor.checkpoint();
      return bufferedResponse(await this.runtime.fetch(request, init));
    };
    const database = createGuardedDatabase(this.runtime.database, () => this.#actor.checkpoint());
    let phase = 'read-template';
    try {
      const snapshot = await step('read-template', () => readProjectTemplate(template, this.runtime.schemas, this.runtime.providers, readFetch));
      phase = 'seal-template';
      await this.#ledger.sealTemplate(handle, snapshot.entities.map(({ document: _document, ...entity }) => entity), snapshot.digest);
      phase = 'read-catalogue';
      const source: IResourceCatalogueSource = { project, sourceKey, sourceGeneration: 2, revision: 0 };
      const descriptors = await step('read-catalogue', () => loadCatalogueDescriptors(this.runtime.providers(project), readFetch));
      phase = 'validate-template';
      const { seedEntities, blobs } = await buildTemplateSeedBundle({
        snapshot, descriptors, templateNamespace: template.source.project.namespace, project, database,
        runtime: this.runtime, onPhase: (nextPhase) => {
          phase = nextPhase;
        },
      });
      const store = contentStoreBinding(source, this.runtime.providers, readFetch).open((_request, _init, operation) => operation());
      phase = 'bootstrap-blobs';
      await step('bootstrap-blobs', () => putBlobWave(store, [...blobs.entries()].map(([key, bytes]) => ({ key, bytes }))));
      phase = 'bootstrap-content';
      await step('bootstrap-content', () => bootstrapProjectManifest(database, store, { project, seedEntities }), () => ({ entities: seedEntities.length }));
      const permissions = new ProjectPermissionCatalogues(readFetch, Date.now, 0);
      const config: IPortableProjectMemoryRuntime = { ...this.runtime, database, permissions, ttlMs: 0 };
      phase = 'initialize';
      await this.initialize({ project, creationId, createdAt, personId, init: plan, config, step });
      phase = 'complete';
      const programAllowances = this.#allowProgramSiteCreate
        ? PermissionCatalogue.fromDescriptors(descriptors).entries()
          .filter((entry) => entry.name !== 'site.remove')
          .map((entry) => ({ projectId: project.id, permission: entry.name, scopeId: entry.target === 'project' ? '*' : 'common' }))
        : undefined;
      await this.#ledger.complete(handle, programAllowances);
      phase = 'inspect';
      const receipt = await this.#ledger.inspect(wanted.requestId);
      if (!receipt) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { ok: true, createdNow: true, receipt };
    } catch (error) {
      console.error('RootProjectCreation failed', phase, error instanceof IdentityError ? error.code : error instanceof Error ? `${error.name}: ${error.message}` : String(error));
      await this.#ledger.uncertain(handle);
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private async initialize(options: IInitializeProjectOptions): Promise<void> {
    const { project, creationId, createdAt, personId, init, config, step } = options;
    const guardedInternalDatabase = (targetProjectId: string): IDatabaseRpc | null => {
      const stub = this.runtime.internalDatabase(targetProjectId);
      if (!stub) return null;
      return {
        query: (sql, params) => step('metadata-query', () => stub.query(sql, params)),
        batch: (statements) => step('metadata-batch', () => stub.batch(statements)),
        migrate: (migrations) => step('metadata-migrate', async () => {
          const applied = await stub.migrate(migrations);
          if (!Array.isArray(applied) || applied.some((name) => !migrations.some((migration) => migration.name === name)) || new Set(applied).size !== applied.length) {
            throw new IdentityError('IDENTITY_UNAVAILABLE');
          }
          return applied;
        }),
      };
    };
    const internal = guardedInternalDatabase(project.id);
    if (!internal) throw new IdentityError('INVALID_CONFIG');
    await internal.migrate(this.runtime.internalMigrations);
    if (!init) return;
    if (init.notes !== undefined || init.resources?.length) {
      const memory = await portableProjectMemoryForPlatformInitialization(project.id, this.#token, { ...config, internalDatabase: guardedInternalDatabase }, this.source);
      if (init.notes !== undefined) {
        const result = await step('notes', () => memory.createNotes({ scopeId: 'common', text: init.notes! }));
        if (!result.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      for (const link of init.resources ?? []) {
        const result = await step('resource', () => memory.linkResource({ scopeId: 'common', link }));
        if (!result.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
    }
    if (init.task) {
      const proof = (await this.#actor.identity(true)).proof;
      const seeds = new SqlPersonalTaskSeeds(
        config.database,
        { personId, sessionId: proof.sessionId, expiresAtMs: proof.expiresAt * 1000, sourcePolicy: this.source.seal },
        (operation) => this.#actor.io(operation, true),
      );
      await step('task', () => seeds.leave(project.id, creationId, { ...init.task, by: personId, at: createdAt }));
    }
  }
}
