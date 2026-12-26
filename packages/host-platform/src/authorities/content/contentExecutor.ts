import { AppError } from '@mosetta/core';
import { boundedContentValidationIssues, ContentError, PublishValidationError } from '@mosetta/content';
import type { TContentKind, IContentMutationPort, IContentMutationTarget, TContentMutationResult } from '@mosetta/content';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IStoreCapability } from '@mosetta/stores';
import { SqlContentManifest } from '@mosetta/tenancy';
import type { IContentEntityRecord, IResourceAuthorityCheck, IResourceMutationIntent, IResourceOwnership } from '@mosetta/tenancy';
import { logTelemetry, safeErrorOf } from '../../platform/telemetry';
import {
  ACTION_KEYS,
  KNOWN_CONTENT_ERROR_CODES,
  checkpointAuthority,
  collectPagePublishIssues,
  loadContentPreset,
  loadContentTarget,
  mapManifestFailure,
  parseTargetActionInput,
  readContentBlob,
  validateContentDocument,
} from './contentExecutorHelpers';
import type { IContentActionHost, IRootContentExecutorInput, IRootContentStoreBinding, TContentAction, TContentPhysicalGate } from './contentExecutorHelpers';
import { executeCreateAction, executeForkAction, executePublishAction, executeSaveAction } from './contentPublish';
import type { ITargetActionContext } from './contentPublish';
import { isManagedRoute, managedRouteConflicts } from './managedRoutes';
import { syncSiteManifest } from './manifestSync';
import { assertNotReservedSiteRoute, ReservedRouteError } from './reservedRoutes';

export type TManagedContentAction = 'managedDetach' | 'managedCopy';

export type { IRootContentExecutorInput, IRootContentStoreBinding, TContentPhysicalGate };

/** Private event-local Root implementation over lock-free SQLite CAS and immutable R2 blobs. */
export class RootContentExecutor implements IContentMutationPort {
  readonly #state: IRootContentExecutorInput;

  readonly #manifests: SqlContentManifest;

  readonly #actionHost: IContentActionHost;

  constructor(input: IRootContentExecutorInput) {
    this.#state = input;
    this.#manifests = new SqlContentManifest(input.database);
    this.#actionHost = {
      state: input,
      manifests: this.#manifests,
      validateDocument: (kind, value) => validateContentDocument(this.#state.schemas, kind, value),
      authorize: (intent, ownership) => this.#authorize(intent, ownership),
      openStore: (check) => this.#openStore(check),
      openSyncStore: () => this.#openSyncStore(),
      readBlob: (store, blobKey) => readContentBlob(store, blobKey),
      loadTarget: (target) => loadContentTarget(this.#manifests, this.#state.binding.projectId, target),
      loadPreset: (store) => loadContentPreset(this.#manifests, this.#state.binding.projectId, store),
      pagePublishIssues: (options) => collectPagePublishIssues(this.#state.database, this.#manifests, options),
    };
  }

  create(input: Parameters<IContentMutationPort['create']>[0]): ReturnType<IContentMutationPort['create']> {
    return this.#run('create', input) as ReturnType<IContentMutationPort['create']>;
  }

  fork(input: Parameters<IContentMutationPort['fork']>[0]): ReturnType<IContentMutationPort['fork']> {
    return this.#run('fork', input) as ReturnType<IContentMutationPort['fork']>;
  }

  save(input: Parameters<IContentMutationPort['save']>[0]): ReturnType<IContentMutationPort['save']> {
    return this.#run('save', input);
  }

  discard(input: Parameters<IContentMutationPort['discard']>[0]): ReturnType<IContentMutationPort['discard']> {
    return this.#run('discard', input);
  }

  publish(input: Parameters<IContentMutationPort['publish']>[0]): ReturnType<IContentMutationPort['publish']> {
    return this.#run('publish', input) as ReturnType<IContentMutationPort['publish']>;
  }

  delete(input: Parameters<IContentMutationPort['delete']>[0]): ReturnType<IContentMutationPort['delete']> {
    return this.#run('delete', input);
  }

  move(input: Parameters<IContentMutationPort['move']>[0]): ReturnType<IContentMutationPort['move']> {
    return this.#run('move', input) as ReturnType<IContentMutationPort['move']>;
  }

  async managed(action: TManagedContentAction, input: Record<string, unknown>): Promise<TContentMutationResult<Record<string, unknown>>> {
    const allowedKeys = action === 'managedDetach' ? ['target'] : ['target', 'name', 'pattern'];
    if (Object.keys(input).some((key) => !allowedKeys.includes(key))) return { ok: false, code: 'INVALID_INPUT' };
    try {
      const projectId = this.#state.binding.projectId;
      const entity = await this.#actionHost.loadTarget(input.target);
      const { resourceId, incarnation, accessVersion, scopeId } = entity.ownership;
      const target = { resourceId, incarnation, accessVersion };
      const payloadDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ action, target, name: input.name, pattern: input.pattern }));
      const check = await this.#authorize({
        operationId: crypto.randomUUID(), projectId, ...target,
        operation: 'save', payloadDigest, recovery: { payload: '{}' },
      }, entity.ownership);
      if (!entity.paletteOrigin || !scopeId) return { ok: false, code: 'CONFLICT' };
      if (action === 'managedDetach') {
        const result = await this.#manifests.detachPalette(check, { projectId, ...target });
        return result.ok ? result : mapManifestFailure(result);
      }
      return await this.#copyManaged({ entity, scopeId, check, input });
    } catch (error) {
      if (error instanceof IdentityError || error instanceof ReservedRouteError) throw error;
      if (error instanceof ContentError && KNOWN_CONTENT_ERROR_CODES.has(error.code)) return { ok: false, code: error.code as 'CONFLICT' };
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async #copyManaged(options: {
    readonly entity: IContentEntityRecord;
    readonly scopeId: string;
    readonly check: IResourceAuthorityCheck;
    readonly input: Record<string, unknown>;
  }): Promise<TContentMutationResult<Record<string, unknown>>> {
    const { entity, scopeId, check, input } = options;
    if (!this.#state.assertCopyRead) throw new IdentityError('FORBIDDEN');
    await this.#state.assertCopyRead(entity.ownership, check);
    const pattern = input.pattern;
    if (entity.kind === 'pages') assertNotReservedSiteRoute(pattern);
    if (entity.kind === 'pages' && !isManagedRoute(pattern) || entity.kind === 'prefabs' && pattern !== undefined) {
      return { ok: false, code: 'INVALID_INPUT' };
    }
    if (typeof pattern === 'string') {
      const entities = await this.#manifests.listEntities(this.#state.binding.projectId, 'pages');
      if (managedRouteConflicts(entities)(pattern)) return { ok: false, code: 'CONFLICT' };
    }
    const version = entity.versions.find((record) => record.rev === entity.liveRev);
    if (!version) return { ok: false, code: 'NO_REVISION' };
    const document = await this.#actionHost.readBlob(this.#openStore(check), version.blobKey);
    if (!document || typeof document !== 'object') return { ok: false, code: 'NO_REVISION' };
    return executeCreateAction(this.#actionHost, {
      kind: entity.kind, name: input.name, scopeId, type: entity.type ?? undefined,
      document: { ...document, ...(pattern === undefined ? {} : { pattern }) },
    }, { onTrace: () => undefined });
  }

  async #authorize(intent: IResourceMutationIntent, ownership: IResourceOwnership): Promise<IResourceAuthorityCheck> {
    const challenge = { intent, ownership };
    const check = this.#state.authority.consume(await this.#state.authority.prepare(challenge), challenge);
    if (check.catalogue.sourceKey !== this.#state.binding.sourceKey
      || check.catalogue.sourceGeneration !== this.#state.binding.sourceGeneration) {
      throw new ContentError('CONFLICT', 'Content binding changed');
    }
    checkpointAuthority(check);
    return check;
  }

  #openStore(check: IResourceAuthorityCheck): IStoreCapability {
    return this.#state.binding.open((_request, _init, send) => {
      checkpointAuthority(check);
      return send();
    });
  }

  #openSyncStore(): IStoreCapability {
    return this.#state.binding.open((_request, _init, send) => send());
  }

  async #dispatchSimpleAction(
    action: 'discard' | 'delete' | 'move',
    ctx: { readonly projectId: string; readonly target: IContentMutationTarget; readonly check: IResourceAuthorityCheck; readonly parsed: ReturnType<typeof parseTargetActionInput> & {} },
  ): Promise<TContentMutationResult<Record<string, unknown>>> {
    if (action === 'discard') {
      const committed = await this.#manifests.discardDraft(ctx.check, { projectId: ctx.projectId, ...ctx.target, draftId: ctx.parsed.draftId! });
      return committed.ok ? { ok: true } : mapManifestFailure(committed);
    }
    if (action === 'delete') {
      const committed = await this.#manifests.deleteEntity(ctx.check, { projectId: ctx.projectId, ...ctx.target, generation: crypto.randomUUID() });
      if (!committed.ok) return mapManifestFailure(committed);
      if (committed.wasLive) await syncSiteManifest(this.#openSyncStore(), this.#manifests, ctx.projectId, committed.revision);
      return { ok: true };
    }
    const committed = await this.#manifests.moveEntity(ctx.check, {
      projectId: ctx.projectId, ...ctx.target, scopeId: ctx.parsed.destination!.scopeId,
      ...(ctx.parsed.moveName !== undefined ? { name: ctx.parsed.moveName } : {}),
      generation: crypto.randomUUID(),
    });
    if (!committed.ok) return mapManifestFailure(committed);
    if (committed.wasLive) await syncSiteManifest(this.#openSyncStore(), this.#manifests, ctx.projectId, committed.revision);
    return { ok: true, target: { ...ctx.target, accessVersion: committed.accessVersion } };
  }

  async #executeTargetAction(
    action: Exclude<TContentAction, 'create'>,
    input: Record<string, unknown>,
    onTrace: (info: { readonly kind: TContentKind; readonly name: string; readonly ownership?: IResourceOwnership; readonly check?: IResourceAuthorityCheck }) => void,
  ): Promise<TContentMutationResult<Record<string, unknown>>> {
    const projectId = this.#state.binding.projectId;
    const entity = await this.#actionHost.loadTarget(input.target);
    const ownership = entity.ownership;
    const target: IContentMutationTarget = { resourceId: ownership.resourceId, incarnation: ownership.incarnation, accessVersion: ownership.accessVersion };
    onTrace({ kind: entity.kind, name: entity.name, ownership });

    const parsed = parseTargetActionInput(this.#actionHost, entity, { action, input });
    if (!parsed) return { ok: false, code: 'INVALID_INPUT' };
    const payloadDigest = await ProjectCataloguePolicy.hash(JSON.stringify({
      action, target, kind: entity.kind, name: entity.name,
      ...(parsed.draftId ? { draftId: parsed.draftId } : {}),
      ...(parsed.destination ? { move: parsed.destination } : {}),
    }));
    const intent: IResourceMutationIntent = {
      operationId: crypto.randomUUID(), projectId, ...target,
      operation: action === 'publish' || action === 'delete' || action === 'move' ? action : 'save',
      payloadDigest, recovery: { payload: '{}' },
      ...(parsed.destination ? { move: parsed.destination } : {}),
    };
    const check = await this.#authorize(intent, ownership);
    onTrace({ kind: entity.kind, name: entity.name, ownership, check });
    if (entity.locked) throw new ContentError('LOCKED', 'Platform resource');

    if (action === 'discard' || action === 'delete' || action === 'move') {
      return this.#dispatchSimpleAction(action, { projectId, target, check, parsed });
    }
    const store = this.#openStore(check);
    const ctx: ITargetActionContext = { host: this.#actionHost, projectId, entity, target, check, parsed, input };
    if (action === 'fork') return executeForkAction(ctx, store);
    return action === 'save' ? executeSaveAction(ctx, store) : executePublishAction(ctx, store);
  }

  async #formatPublishValidation(
    error: PublishValidationError,
    savedTarget: IResourceOwnership | null,
    authorityCheck: IResourceAuthorityCheck | null,
  ): Promise<TContentMutationResult<Record<string, unknown>>> {
    let issues: readonly string[] | undefined;
    if (authorityCheck && savedTarget && this.#state.validationDetails) {
      try {
        issues = await this.#state.validationDetails(savedTarget, authorityCheck, boundedContentValidationIssues(error.issues));
      } catch {
        // safe: disclosure failure never adds a read prerequisite to publication
      }
    }
    return { ok: false, code: 'PUBLISH_VALIDATION', ...(issues ? { issues: boundedContentValidationIssues(issues) } : {}) };
  }

  async #run(action: TContentAction, input: Record<string, unknown>): Promise<TContentMutationResult<Record<string, unknown>>> {
    const started = Date.now();
    const projectId = this.#state.binding.projectId;
    let savedTarget: IResourceOwnership | null = null;
    let authorityCheck: IResourceAuthorityCheck | null = null;
    let logKind: TContentKind | null = null;
    let logName: string | null = null;
    const onTrace = (info: { readonly kind: TContentKind; readonly name: string; readonly ownership?: IResourceOwnership; readonly check?: IResourceAuthorityCheck }): void => {
      logKind = info.kind;
      logName = info.name;
      if (info.ownership) savedTarget = Object.freeze({ ...info.ownership });
      if (info.check) authorityCheck = info.check;
    };

    try {
      if (!input || Object.keys(input).some((key) => !ACTION_KEYS[action].includes(key))) return { ok: false, code: 'INVALID_INPUT' };
      return action === 'create'
        ? await executeCreateAction(this.#actionHost, input, { onTrace })
        : await this.#executeTargetAction(action, input, onTrace);
    } catch (error) {
      logTelemetry('warn', 'content.mutation.refused', { projectId, action, kind: logKind, name: logName, durationMs: Date.now() - started, error: safeErrorOf(error) });
      if (error instanceof IdentityError || error instanceof ReservedRouteError) throw error;
      if (error instanceof PublishValidationError) {
        return this.#formatPublishValidation(error, savedTarget, authorityCheck);
      }
      if (AppError.isAppError(error, 'INVALID_PAGE_ROUTE')) {
        return { ok: false, code: 'INVALID_INPUT' };
      }
      if (error instanceof ContentError && KNOWN_CONTENT_ERROR_CODES.has(error.code)) {
        return { ok: false, code: error.code as 'CONFLICT' };
      }
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
