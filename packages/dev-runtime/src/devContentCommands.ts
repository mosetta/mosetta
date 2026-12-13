// Managed-local content mutation state machine (zero Durable Objects or cloudflare:workers).
import {
  ContentError,
  ContentRepository,
  projectNamespaceOf,
  publishedPrefabProjection,
} from '@mosetta/content';
import type {
  TContentKind,
  TContentSchemas,
  IContentMutationPort,
  IContentMutationTarget,
  IContentPublicationCatalog,
  IContentReuseInput,
  IContentReuseResult,
  TContentMutationResult,
} from '@mosetta/content';
import type { IManagedPageOffer } from '@mosetta/host-platform/dev-palettes';
import type { ISiteIconAsk, ISiteIconResult } from '@mosetta/content/siteIconMutations';
import { commitDevContentPlan, devContentMutationFailure } from './devContentJournal';
import { collectPublicPublishedKeys, runInitialInventory } from './devContentInventory';
import {
  cloneJson,
  executeMutationAction,
  resolveMutationResource,
  resourceTargetDto,
  validateMutationShape,
} from './devContentMutations';
import type { IDevContentEnv } from './devContentProject';
import { resourceScope } from './devContentScopes';
import { executeSiteIconOperation } from './devContentSiteIcon';
import { DevDiskTransport, DevPlanningTransport } from './devContentTransport';
import type { IDevContentPersistence, IOperation, IState } from './devContentTransport';
import type { DevIconObjects } from './devIconObjects';
import { planDevPalettePages, reviewDevPalettePages } from './devManagedPaletteContent';
import type { IDevPaletteAccess, IDevPaletteBundle } from './devManagedPaletteContent';
import { DevContentFailure } from './errors';

/** No network, credential or caller-controlled policy is part of this local state machine. */
export class DevContentCommands implements IContentMutationPort {
  #tail: Promise<unknown> = Promise.resolve();

  private readonly persistence: IDevContentPersistence;

  private readonly root: string;

  private readonly env: IDevContentEnv & { readonly iconObjects?: Pick<DevIconObjects, 'fetch'> };

  private readonly schemas: TContentSchemas;

  private readonly catalogue: IContentPublicationCatalog;

  private readonly check: () => void;

  constructor(
    ...[persistence, root, env, schemas, catalogue, check]: [
      persistence: IDevContentPersistence,
      root: string,
      env: IDevContentEnv & { readonly iconObjects?: Pick<DevIconObjects, 'fetch'> },
      schemas: TContentSchemas,
      catalogue: IContentPublicationCatalog,
      check: () => void,
    ]
  ) {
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
    return this.serial(() => {
      this.check();
      return collectPublicPublishedKeys(this.state(), this.env, this.check);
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
    return this.serial(() => runInitialInventory({
      persistence: this.persistence,
      root: this.root,
      env: this.env,
      schemas: this.schemas,
      check: this.check,
    }));
  }

  /** Local WRITE authority only. The caller never supplies paths or a write plan. */
  siteIcon(raw: ISiteIconAsk): Promise<ISiteIconResult> {
    return this.serial(() => {
      this.check();
      const state = this.state();
      return executeSiteIconOperation(raw, {
        persistence: this.persistence,
        root: this.root,
        env: this.env,
        check: this.check,
        state,
      });
    });
  }

  /** Trusted read adapter only; a target is metadata and never proof of a mutation right. */
  target(kind: TContentKind, name: string): Promise<IContentMutationTarget | null> {
    return this.serial(() => {
      this.check();
      const state = this.state();
      const resource = state.resources.find((one) => one.state === 'live' && one.kind === kind && one.name === name);
      return Promise.resolve(resource ? resourceTargetDto(resource) : null);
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

  private state(): IState {
    const value = this.persistence.read();
    if (!value?.initialized || value.root !== this.root || value.active) {
      throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
    }
    return value;
  }

  managedDetach(input: Record<string, unknown>): Promise<TContentMutationResult<Record<string, unknown>>> {
    return this.run('managedDetach', input);
  }

  managedCopy(input: Record<string, unknown>): Promise<TContentMutationResult<Record<string, unknown>>> {
    return this.run('managedCopy', input);
  }

  reviewPalettePages(bundle: IDevPaletteBundle): Promise<IManagedPageOffer> {
    return this.serial(() => {
      this.check();
      const state = this.state();
      const transport = new DevPlanningTransport(new DevDiskTransport({ env: this.env, check: this.check }));
      return reviewDevPalettePages({ env: this.env, state, transport, schemas: this.schemas }, bundle);
    });
  }

  applyPalettePages(bundle: IDevPaletteBundle, access: IDevPaletteAccess & { selection?: unknown; dryRun?: boolean }): Promise<number> {
    return this.serial(async () => {
      this.check();
      const state = this.state();
      const transport = new DevPlanningTransport(new DevDiskTransport({ env: this.env, check: this.check }));
      const resources = await planDevPalettePages({ env: this.env, state, transport, schemas: this.schemas }, { bundle, access, selection: access.selection });
      const [resource] = resources;
      if (!resource || access.dryRun) return resources.length;
      const action = 'palettePages';
      const operation: IOperation = { id: crypto.randomUUID(), action, target: resourceTargetDto(resource), state: 'planning', progress: 0 };
      state.operations.push(operation);
      state.active = operation.id;
      await commitDevContentPlan({ persistence: this.persistence, check: this.check, action, input: {}, resource, state, operation, transport });
      return resources.length;
    });
  }

  private run(action: string, raw: unknown): Promise<TContentMutationResult<Record<string, unknown>>> {
    return this.serial(async () => {
      this.check();
      const state = this.state();
      let operation: IOperation | null = null;
      let transport: DevPlanningTransport | null = null;
      let created = false;
      try {
        const input = cloneJson(raw) as Record<string, unknown>;
        if (!validateMutationShape(action, input, this.schemas)) return { ok: false, code: 'INVALID_INPUT' };
        const resolved = await resolveMutationResource({ action, input, state, schemas: this.schemas, env: this.env });
        if (!resolved.ok) return { ok: false, code: 'INVALID_INPUT' };
        const resource = resolved.resource;
        created = resolved.created;
        operation = { id: crypto.randomUUID(), action, target: resourceTargetDto(resource), state: 'planning', progress: 0 };
        state.operations.push(operation);
        state.active = operation.id;
        if (created) state.resources.push(resource);
        this.persistence.write(state);
        transport = new DevPlanningTransport(new DevDiskTransport({ env: this.env, check: this.check }));
        const repository = new ContentRepository(transport);
        if (created && (await transport.keys(`${resource.kind}/${resource.name}/`)).length) {
          throw new ContentError('ALREADY_EXISTS', 'Retained content exists');
        }
        const meta = created ? null : await repository.meta(resource.kind, resource.name);
        if (meta && (meta.scopeId !== resourceScope(resource) || meta.accessVersion !== resource.accessVersion)) {
          throw new ContentError('CONFLICT', 'Local ownership projection changed');
        }
        if (meta?.locked && action !== 'managedDetach' && action !== 'managedCopy') throw new ContentError('LOCKED', 'Platform resource');
        const result = await executeMutationAction({
          action,
          input,
          resource,
          state,
          transport,
          repository,
          meta,
          schemas: this.schemas,
          catalogue: this.catalogue,
          env: this.env,
        });
        await commitDevContentPlan({ persistence: this.persistence, check: this.check, action, input, resource, state, operation, transport });
        return { ok: true, ...result };
      } catch (error) {
        // fallback: classify ContentError / PublishValidationError vs uncertain failure in handleMutationFailure.
        return devContentMutationFailure(error, { persistence: this.persistence, check: this.check, state, operation, transport, created });
      }
    });
  }
}
