import {
  ContentError,
  ContentRepository,
  projectNamespaceOf,
  publishedPrefabProjection,
} from '@mosetta/content';
import type {
  TContentKind,
  TContentSchemas,
  IContentMeta,
  IContentMutationPort,
  IContentMutationTarget,
  IContentPublicationCatalog,
  IContentReuseInput,
  IContentReuseResult,
  TContentMutationResult,
} from '@mosetta/content';
import { metaPath } from '@mosetta/content/paths';
import { metaRejection, publishedKeysFrom } from '@mosetta/content/policy';
import { SiteIconError } from '@mosetta/content/siteIcon';
import { siteIconAskOf } from '@mosetta/content/siteIconMutations';
import type { ISiteIconAsk, ISiteIconResult } from '@mosetta/content/siteIconMutations';
import type { IContentEnv } from '@mosetta/server/devContent';
import type { DevIconObjects } from './devIconObjects';
import {
  executeContentAction,
  isValidMutationInput,
  resolveMutationResource,
  resourceTargetOf,
} from './devContentMutations';
import {
  applyPlannedWrites,
  applyPostCommitResourceUpdate,
  finalizeMutationError,
  reserveOperation,
} from './devContentOperations';
import { DevDiskTransport, DevPlanningTransport } from './devContentTransport';
import type {
  IDevContentOperation,
  IDevContentPersistence,
  IDevContentResource,
  IDevContentState,
  TDevContentMutationAction,
} from './devContentTypes';
import { planSiteIconMutation } from './devSiteIcon';
import { deepClone } from './devShared';
import { DevContentFailure } from './errors';

type TDevContentCommandsArgs = [
  persistence: IDevContentPersistence,
  root: string,
  env: IContentEnv & { readonly iconObjects?: Pick<DevIconObjects, 'fetch'> },
  schemas: TContentSchemas,
  catalogue: IContentPublicationCatalog,
  check: () => void,
];

/** No network, credential or caller-controlled policy is part of this local state machine. */
export class DevContentCommands implements IContentMutationPort {
  #tail: Promise<unknown> = Promise.resolve();

  private readonly persistence: IDevContentPersistence;

  private readonly root: string;

  private readonly env: IContentEnv & { readonly iconObjects?: Pick<DevIconObjects, 'fetch'> };

  private readonly schemas: TContentSchemas;

  private readonly catalogue: IContentPublicationCatalog;

  private readonly check: () => void;

  constructor(...[persistence, root, env, schemas, catalogue, check]: TDevContentCommandsArgs) {
    this.persistence = persistence;
    this.root = root;
    this.env = env;
    this.schemas = schemas;
    this.catalogue = catalogue;
    this.check = check;
  }

  async publishedPrefabs(input: IContentReuseInput): Promise<IContentReuseResult> {
    this.check();
    this.state();
    const transport = new DevDiskTransport({ env: this.env, check: this.check });
    return publishedPrefabProjection(transport, projectNamespaceOf(await transport.read('config.json')), input);
  }

  /** Only persisted live resources may contribute public routes; drafts are never scanned. */
  publicPublished(): Promise<string[]> {
    return this.serial(async () => {
      this.check();
      const state = this.state();
      const disk = new DevDiskTransport({ env: this.env, check: this.check });
      const entities = [];
      for (const resource of state.resources) {
        if (resource.state !== 'live' || resource.kind !== 'pages') continue;
        const meta = await disk.read(metaPath('pages', resource.name)) as IContentMeta | null;
        if (!meta || meta.scopeId !== 'common' || meta.accessVersion !== resource.accessVersion || metaRejection(null, meta) || meta.live === null) continue;
        const doc = await disk.read(`pages/${resource.name}/versions/${meta.live}.json`) as { pattern?: unknown } | null;
        entities.push({ name: resource.name, meta, doc });
      }
      return publishedKeysFrom(entities);
    });
  }

  assertQuiescent(): void {
    this.check();
    this.state();
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(run);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  /** Only the explicit CLI profile may initially inventory its own source files. No later auto-adoption. */
  initialize(): Promise<void> {
    return this.serial(async () => {
      let state = this.persistence.read();
      if (state) {
        if (state.v !== 1 || state.root !== this.root || !state.initialized || state.active) {
          throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
        }
        return;
      }
      state = { v: 1, root: this.root, initialized: false, resources: [], operations: [], active: 'initial-inventory' };
      this.persistence.write(state);
      const transport = new DevDiskTransport({ env: this.env, check: this.check });
      for (const kind of ['pages', 'prefabs'] as const) {
        for (const name of await transport.list(`${kind}/`)) {
          if (!this.schemas.entityName.safeParse(name).success) {
            throw new DevContentFailure(503, 'LOCAL_INVENTORY_REQUIRED');
          }
          const meta = await transport.read(metaPath(kind, name)) as IContentMeta | null;
          if (!meta || meta.scopeId !== 'common' || !Number.isSafeInteger(meta.accessVersion) || meta.accessVersion < 1) {
            throw new DevContentFailure(503, 'LOCAL_INVENTORY_REQUIRED');
          }
          state.resources.push({
            resourceId: crypto.randomUUID(),
            incarnation: crypto.randomUUID(),
            accessVersion: meta.accessVersion,
            kind,
            name,
            state: 'live',
          });
        }
      }
      state.initialized = true;
      state.active = null;
      this.persistence.write(state);
    });
  }

  /** Local WRITE authority only. The caller never supplies paths or a write plan. */
  siteIcon(raw: ISiteIconAsk): Promise<ISiteIconResult> {
    return this.serial(async () => {
      this.check();
      const state = this.state();
      const ask = siteIconAskOf(raw);
      if (!ask) throw new DevContentFailure(400, 'INVALID_REQUEST');
      const operation = reserveOperation({
        state,
        persistence: this.persistence,
        action: 'site-icon',
        target: { resourceId: 'fixed-site-icon', incarnation: this.root, accessVersion: 1 },
      });
      const transport = new DevPlanningTransport(new DevDiskTransport({ env: this.env, check: this.check }));
      try {
        const result = await planSiteIconMutation(transport, ask, this.check);
        await applyPlannedWrites({ state, operation, transport, persistence: this.persistence, check: this.check });
        operation.state = 'completed';
        state.active = null;
        this.persistence.write(state);
        return result;
      } catch (error) {
        const definite = operation.state === 'planning' && (error instanceof SiteIconError || error instanceof ContentError) && !transport.failed;
        operation.state = definite ? 'cancelled' : 'uncertain';
        state.active = definite ? null : operation.id;
        try {
          this.persistence.write(state);
        } catch {
          // fallback: the prior active reservation still blocks every writer
        }
        throw new DevContentFailure(definite ? 400 : 503, definite ? 'INVALID_ICON' : 'LOCAL_CONTENT_UNCERTAIN');
      }
    });
  }

  /** Trusted read adapter only; a target is metadata and never proof of a mutation right. */
  target(kind: TContentKind, name: string): Promise<IContentMutationTarget | null> {
    return this.serial(() => {
      this.check();
      const state = this.state();
      const resource = state.resources.find((one) => one.state === 'live' && one.kind === kind && one.name === name);
      return Promise.resolve(resource ? resourceTargetOf(resource) : null);
    });
  }

  create(input: Parameters<IContentMutationPort['create']>[0]): ReturnType<IContentMutationPort['create']> {
    return this.run('create', input) as ReturnType<IContentMutationPort['create']>;
  }

  fork(input: Parameters<IContentMutationPort['fork']>[0]): ReturnType<IContentMutationPort['fork']> {
    return this.run('fork', input) as ReturnType<IContentMutationPort['fork']>;
  }

  save(input: Parameters<IContentMutationPort['save']>[0]): ReturnType<IContentMutationPort['save']> {
    return this.run('save', input);
  }

  discard(input: Parameters<IContentMutationPort['discard']>[0]): ReturnType<IContentMutationPort['discard']> {
    return this.run('discard', input);
  }

  publish(input: Parameters<IContentMutationPort['publish']>[0]): ReturnType<IContentMutationPort['publish']> {
    return this.run('publish', input) as ReturnType<IContentMutationPort['publish']>;
  }

  delete(input: Parameters<IContentMutationPort['delete']>[0]): ReturnType<IContentMutationPort['delete']> {
    return this.run('delete', input);
  }

  move(input: Parameters<IContentMutationPort['move']>[0]): ReturnType<IContentMutationPort['move']> {
    return this.run('move', input) as ReturnType<IContentMutationPort['move']>;
  }

  private state(): IDevContentState {
    const value = this.persistence.read();
    if (!value?.initialized || value.root !== this.root || value.active) {
      throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
    }
    return value;
  }

  private async verifyPreconditions(
    repository: ContentRepository,
    resource: IDevContentResource,
  ): Promise<IContentMeta> {
    const meta = await repository.meta(resource.kind, resource.name);
    if (meta.scopeId !== 'common' || meta.accessVersion !== resource.accessVersion) {
      throw new ContentError('CONFLICT', 'Local ownership projection changed');
    }
    if (meta.locked) throw new ContentError('LOCKED', 'Platform resource');
    return meta;
  }

  private run(action: TDevContentMutationAction, raw: unknown): Promise<TContentMutationResult<Record<string, unknown>>> {
    return this.serial(async () => {
      this.check();
      const state = this.state();
      let operation: IDevContentOperation | null = null;
      let transport: DevPlanningTransport | null = null;
      let created = false;
      try {
        const input = deepClone(raw);
        if (!isValidMutationInput(action, input, this.schemas)) return { ok: false, code: 'INVALID_INPUT' };
        const resolved = resolveMutationResource({ action, input, state, schemas: this.schemas });
        if (!resolved) return { ok: false, code: 'INVALID_INPUT' };
        const { resource } = resolved;
        created = resolved.created;
        operation = reserveOperation({
          state,
          persistence: this.persistence,
          action,
          target: resourceTargetOf(resource),
          createdResource: created ? resource : undefined,
        });
        transport = new DevPlanningTransport(new DevDiskTransport({ env: this.env, check: this.check }));
        const repository = new ContentRepository(transport);
        if (created && (await transport.keys(`${resource.kind}/${resource.name}/`)).length) {
          throw new ContentError('ALREADY_EXISTS', 'Retained content exists');
        }
        const meta = created ? null : await this.verifyPreconditions(repository, resource);
        const result = await executeContentAction({
          action, input, state, resource, meta, transport, repository, schemas: this.schemas, catalogue: this.catalogue,
        });
        await applyPlannedWrites({ state, operation, transport, persistence: this.persistence, check: this.check });
        applyPostCommitResourceUpdate(action, resource, input);
        operation.state = 'completed';
        state.active = null;
        this.persistence.write(state);
        return { ok: true, ...result };
      } catch (error) {
        // fallback: finalizeMutationError classifies domain refusals vs uncertain-state throws
        return finalizeMutationError({
          error, state, operation, transport, persistence: this.persistence, check: this.check, created,
        });
      }
    });
  }
}
