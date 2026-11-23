import { homeFrameOf, startedPage, prefabAsPage, pageAsPrefab } from '@mosetta/content';
import { replacedPage } from '@mosetta/content/pageEdits';
import type { IPageDoc, IPrefabDoc } from '@mosetta/content';
import { AccessPassPolicy, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { boundedContentValidationIssues, ContentError, ContentPublisher, ContentRepository, PublishValidationError, endpointSpecOf } from '@mosetta/content';
import type { ContentKind, ContentSchemas, IContentMeta, IContentMutationPort, IContentMutationTarget, IContentPublicationCatalog, TContentMutationResult } from '@mosetta/content';
import { metaPath, versionPath, draftPath, PUBLISHED_PREFIX, publishedKey, parsePublishedKey, GENERATION_PATH } from '@mosetta/content/paths';
import { EMPTY_ROOTS, ROOTS_PATH, parseRoots, rootsEntryOf, withRootsEntry } from '@mosetta/content/roots';
import { parseContentPath } from '@mosetta/content/policy';
import { SqlResourceExecution, SqlResourceInitializations, SqlResourceOwnership, SqlResourceReservations } from '@mosetta/tenancy';
import type { IResourceAuthorityCheck, IResourceMutation, IResourceOwnership, ISqlDatabase, ResourceReservationAuthority } from '@mosetta/tenancy';
import type { IStoreCapability } from '@mosetta/stores';
import { blockSchemas, treeSettingsIssues, settingsIssueLine } from '@mosetta/settings/check';
import type { ICatalogSettingsEntry } from '@mosetta/settings/check';
import { ContentPlanningTransport, contentRequestDigest } from './contentPlanning';
import type { IContentWritePlan } from './contentPlanning';
import { ContentExecutionIo } from './contentIo';
import { logTelemetry, safeErrorOf } from '../../platform/telemetry';

const MEDIA_SHARE_WAIT_MS = [300, 500, 750, 1000, 1250] as const;

type TAction = 'create' | 'fork' | 'save' | 'discard' | 'publish' | 'delete' | 'move';
export interface IRootContentStoreBinding {
  readonly projectId: string; readonly sourceKey: string; readonly sourceGeneration: number; open(gate: TContentPhysicalGate): IStoreCapability;
}
export type TContentPhysicalGate = (request: RequestInfo | URL, init: RequestInit | undefined, send: () => Promise<Response>) => Promise<Response>;
export interface IRootContentExecutorInput {
  readonly database: ISqlDatabase;
  readonly authority: ResourceReservationAuthority;
  /** Built from the same primary descriptor/generation as the fixed provider, never client metadata. */
  readonly binding: IRootContentStoreBinding;
  readonly schemas: ContentSchemas;
  readonly catalogue: IContentPublicationCatalog;
  readonly assertPublishedMedia?: (document: unknown) => Promise<void>;
  /** Read-only disclosure after definite cancellation. Absent or refused means generic failure. */
  readonly validationDetails?: (ownership: IResourceOwnership, original: IResourceAuthorityCheck, issues: readonly string[]) => Promise<readonly string[] | undefined>;
  /** Lazy self-healing hook invoked on reservation/lookup conflict to settle stale locks before failing. */
  readonly reconcileStale?: () => Promise<number>;
}

/** Private event-local Root implementation. Only its typed methods become an invocation RPC binding. */
export class RootContentExecutor implements IContentMutationPort {
  readonly #state: IRootContentExecutorInput;

  readonly #ownership: SqlResourceOwnership;

  readonly #reservations: SqlResourceReservations;

  readonly #initializations: SqlResourceInitializations;

  readonly #execution: SqlResourceExecution;

  constructor(input: IRootContentExecutorInput) {
    this.#state = input;
    this.#ownership = new SqlResourceOwnership(input.database);
    this.#reservations = new SqlResourceReservations(input.database, input.authority);
    this.#initializations = new SqlResourceInitializations(input.database, input.authority);
    this.#execution = new SqlResourceExecution(input.database, input.authority, Date.now, { reuseClaimedCheck: true });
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

  #document(kind: ContentKind, value: unknown): unknown {
    if (!value || typeof value !== 'object' || ['scopeId', 'accessVersion', 'locked', 'live', 'versions'].some((key) => Object.hasOwn(value, key))) throw new ContentError('CONFLICT', 'Invalid document');
    const valid = (kind === 'pages' ? this.#state.schemas.pageDoc : this.#state.schemas.prefabDoc).safeParse(value);
    if (!valid.success) throw new ContentError('CONFLICT', 'Invalid document');
    try {
      return JSON.parse(JSON.stringify(valid.data)) as unknown;
    } catch {
      throw new ContentError('CONFLICT', 'Invalid JSON');
    }
  }

  async #target(input: unknown): Promise<IResourceOwnership> {
    const target = input as IContentMutationTarget | null;
    if (!target || Object.keys(target).some((key) => !['resourceId', 'incarnation', 'accessVersion'].includes(key))
      || !AccessPassPolicy.text(target.resourceId, 512) || !AccessPassPolicy.text(target.incarnation, 512)
      || !Number.isSafeInteger(target.accessVersion) || target.accessVersion < 1) throw new ContentError('CONFLICT', 'Invalid target');
    const saved = await this.#ownership.read(this.#state.binding.projectId, target.resourceId);
    if (!saved || saved.state !== 'live') throw new ContentError('NOT_FOUND', 'Unknown resource');
    if (saved.incarnation !== target.incarnation || saved.accessVersion !== target.accessVersion) throw new ContentError('CONFLICT', 'Resource changed');
    return saved;
  }

  #location(ownership: IResourceOwnership): { kind: ContentKind; name: string } {
    const [kind, name, extra] = ownership.lookupKey.split('/');
    if (extra !== undefined || kind !== 'pages' && kind !== 'prefabs' || ownership.kind !== kind || !this.#state.schemas.entityName.safeParse(name).success) throw new ContentError('CONFLICT', 'Invalid ownership');
    return { kind, name };
  }

  async #run(action: TAction, input: Record<string, unknown>): Promise<TContentMutationResult<Record<string, unknown>>> {
    const started = Date.now();
    let operation: IResourceMutation | null = null;
    let savedTarget: IResourceOwnership | null = null;
    let handle: object | null = null;
    let io: ContentExecutionIo | null = null;
    let planning: ContentPlanningTransport | null = null;
    let logKind: ContentKind | null = null;
    let logName: string | null = null;
    let sealing = false;
    const created = action === 'create';
    try {
      const keys = action === 'create' ? ['kind', 'name', 'scopeId', 'document', 'type', 'preset'] : action === 'fork' ? ['target', 'source']
        : action === 'save' ? ['target', 'draftId', 'document', 'replacement'] : action === 'discard' ? ['target', 'draftId']
          : action === 'publish' ? ['target', 'draftId', 'title'] : action === 'move' ? ['target', 'scopeId', 'name'] : ['target'];
      if (!input || Object.keys(input).some((key) => !keys.includes(key))) return { ok: false, code: 'INVALID_INPUT' };
      let ownership: IResourceOwnership;
      if (created) {
        if (input.kind !== 'pages' && input.kind !== 'prefabs' || !this.#state.schemas.entityName.safeParse(input.name).success || !AccessPassPolicy.text(input.scopeId, 200)
          || input.type !== undefined && input.type !== 'page' && input.type !== 'unit') return { ok: false, code: 'INVALID_INPUT' };
        ownership = { projectId: this.#state.binding.projectId, resourceId: crypto.randomUUID(), incarnation: crypto.randomUUID(), accessVersion: 1,
          kind: input.kind, lookupKey: `${input.kind}/${input.name as string}`, scopeId: input.scopeId, state: 'live', activeOperationId: null };
        let existing = await this.#ownership.lookup(ownership.projectId, ownership.kind, ownership.lookupKey);
        if (existing?.activeOperationId && this.#state.reconcileStale) {
          const reconciled = await this.#state.reconcileStale();
          if (reconciled > 0) existing = await this.#ownership.lookup(ownership.projectId, ownership.kind, ownership.lookupKey);
        }
        if (existing) throw new ContentError('ALREADY_EXISTS', 'Resource exists');
      } else ownership = await this.#target(input.target);
      savedTarget = Object.freeze({ ...ownership });
      const { kind, name } = this.#location(ownership);
      logKind = kind;
      logName = name;
      const target = { resourceId: ownership.resourceId, incarnation: ownership.incarnation, accessVersion: ownership.accessVersion };
      const command: Record<string, unknown> = { action, target, kind, name };
      if (created) {
        command.scopeId = ownership.scopeId; command.type = input.type ?? (kind === 'prefabs' ? 'unit' : undefined);
      }
      if (action === 'create' || action === 'save') command.document = this.#document(kind, input.document);
      if (action === 'create' && input.preset !== undefined) {
        if (typeof input.preset !== 'boolean') return { ok: false, code: 'INVALID_INPUT' };
        command.preset = input.preset;
      }
      if (action === 'save' && input.replacement !== undefined) {
        if (typeof input.replacement !== 'boolean') return { ok: false, code: 'INVALID_INPUT' };
        command.replacement = input.replacement;
      }
      if (action === 'fork') {
        const source = input.source as { document?: unknown; revision?: unknown } | null;
        if (!source || Object.keys(source).some((key) => !['document', 'revision'].includes(key)) || Object.hasOwn(source, 'document') && Object.hasOwn(source, 'revision')) return { ok: false, code: 'INVALID_INPUT' };
        if (Object.hasOwn(source, 'document')) command.document = this.#document(kind, source.document);
        else if (source.revision !== undefined) {
          if (!Number.isSafeInteger(source.revision) || (source.revision as number) < 1) return { ok: false, code: 'INVALID_INPUT' }; command.revision = source.revision;
        }
      }
      if (['save', 'discard', 'publish'].includes(action)) {
        if (!this.#state.schemas.draftId.safeParse(input.draftId).success) return { ok: false, code: 'INVALID_INPUT' };
        command.draftId = input.draftId;
      }
      if (action === 'save' && (!Number.isSafeInteger((command.document as { seq?: unknown }).seq) || ((command.document as { seq: number }).seq < 1))) return { ok: false, code: 'INVALID_INPUT' };
      if (action === 'publish' && input.title !== undefined) {
        if (typeof input.title !== 'string' || input.title.length > 80) return { ok: false, code: 'INVALID_INPUT' }; command.title = input.title;
      }
      const moveName = typeof input.name === 'string' ? input.name : name;
      const destination = action === 'move' ? { scopeId: input.scopeId as string, lookupKey: `${kind}/${moveName}` } : null;
      if (destination && (!AccessPassPolicy.text(destination.scopeId, 200) || !this.#state.schemas.entityName.safeParse(input.name ?? name).success)) return { ok: false, code: 'INVALID_INPUT' };
      if (destination) command.move = destination;
      const commandDigest = await ProjectCataloguePolicy.hash(JSON.stringify(command));
      const operationId = crypto.randomUUID();
      const stagingRef = `__mosetta_mutations__/${operationId}/plan.json`;
      const intent = { operationId, projectId: ownership.projectId, ...target,
        operation: action === 'publish' || action === 'delete' || action === 'move' ? action : 'save' as const,
        payloadDigest: commandDigest, recovery: { stagingRef }, ...(destination ? { move: destination } : {}) };
      let reserved = created ? await this.#initializations.reserveNew({ ...ownership, scopeId: ownership.scopeId! }, intent) : await this.#reservations.reserve(intent);
      if (!reserved.ok && this.#state.reconcileStale) {
        const reconciled = await this.#state.reconcileStale();
        if (reconciled > 0) {
          reserved = created ? await this.#initializations.reserveNew({ ...ownership, scopeId: ownership.scopeId! }, intent) : await this.#reservations.reserve(intent);
        }
      }
      if (!reserved.ok && !created) {
        // An automatic canvas preview reload (media.share) briefly holds active_operation_id right after autosave.
        // Wait boundedly for that read-only share to finish instead of surfacing a spurious CONFLICT on Publish/Save.
        for (const delayMs of MEDIA_SHARE_WAIT_MS) {
          const holder = await this.#state.database.prepare(
            'SELECT m.operation, m.staging_ref, m.recovery_payload, m.state FROM resource_ownership r '
            + 'JOIN resource_mutations m ON m.operation_id = r.active_operation_id '
            + 'WHERE r.project_id = ? AND r.resource_id = ?',
          ).bind(ownership.projectId, ownership.resourceId).first<{ operation: string; staging_ref: string | null; recovery_payload: string | null; state: string }>();
          const isInFlightShare = holder?.state === 'reserved' && holder.operation === 'metadata'
            && holder.staging_ref === null && typeof holder.recovery_payload === 'string' && holder.recovery_payload.startsWith('{"previewToken":');
          if (!isInFlightShare) break;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          reserved = await this.#reservations.reserve(intent);
          if (reserved.ok) break;
        }
      }
      if (!reserved.ok) {
        logTelemetry('warn', 'content.mutation.conflict', { projectId: ownership.projectId, action, kind, name, operationId, durationMs: Date.now() - started });
        return { ok: false, code: 'CONFLICT' };
      }
      operation = reserved.mutation;
      if (operation.authority.catalogue.sourceKey !== this.#state.binding.sourceKey || operation.authority.catalogue.sourceGeneration !== this.#state.binding.sourceGeneration) throw new ContentError('CONFLICT', 'Content binding changed');
      handle = await this.#execution.claim(operation.operationId, operation.nonce, operation);
      if (!handle) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const executionIo = new ContentExecutionIo(this.#state.binding, this.#execution, handle);
      io = executionIo;
      const destinationPrefix = destination ? `${destination.lookupKey}/` : `${kind}/${name}/`;
      const projection = action === 'publish' || action === 'delete' || action === 'move';
      planning = new ContentPlanningTransport(() => executionIo.planning(), (key) => key.startsWith(`${kind}/${name}/`)
        || action === 'move' && key.startsWith(destinationPrefix)
        || projection && (key.startsWith(PUBLISHED_PREFIX) || key.startsWith('pages/gone/') || key === ROOTS_PATH || key === GENERATION_PATH), (read) => executionIo.catalogue(read));
      if (created) {
        if ((await planning.keys(`${kind}/${name}/`)).length) throw new ContentError('ALREADY_EXISTS', 'New resource has retained content');
        planning.requireAbsent(`${kind}/${name}/`);
      }
      const repository = new ContentRepository(planning);
      let meta: IContentMeta | null = null;
      if (!created) {
        meta = await repository.meta(kind, name);
        if (meta.scopeId !== ownership.scopeId || meta.accessVersion !== ownership.accessVersion) throw new ContentError('CONFLICT', 'Ownership projection disagrees');
        if (meta.locked) throw new ContentError('LOCKED', 'Platform resource');
      }
      const result: Record<string, unknown> = {};
      if (created) {
        result.target = target;
        let document = command.document;
        if (kind === 'pages' && command.preset === true) {
          const initial = await this.#preset(repository);
          const page = document as IPageDoc;
          const placed = initial ? startedPage(initial.blocks, page.children ?? []) : null;
          if (placed?.started) {
            document = { ...page, children: placed.children }; result.started = initial!.from;
          }
        }
        result.draftId = await repository.create(kind, name, this.#document(kind, document), ownership.scopeId!, command.type as 'page' | 'unit' | undefined);
      } else if (action === 'fork') {
        if (command.document !== undefined && endpointSpecOf(command.document)?.kind !== meta!.endpoint) throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
        const forked = command.document === undefined ? await repository.createDraft(kind, name, command.revision as number | undefined) : await repository.forkDraft(kind, name, command.document);
        if (endpointSpecOf(forked.doc)?.kind !== meta!.endpoint) throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
        planning.requireAbsent(draftPath(kind, name, forked.id)); result.draftId = forked.id;
      } else if (action === 'save') {
        const old = await repository.loadDraft<Record<string, unknown>>(kind, name, command.draftId as string);
        if (!Number.isSafeInteger(old.doc.seq) || (old.doc.seq as number) >= Number.MAX_SAFE_INTEGER) throw new ContentError('CONFLICT', 'Invalid stored sequence');
        if (endpointSpecOf(command.document)?.kind !== meta!.endpoint) throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
        let document = command.document;
        if (command.replacement === true) {
          const next = document as Record<string, unknown>;
          const fields = Object.fromEntries(['createdAt', 'title', 'baseRev'].filter((key) => Object.hasOwn(old.doc, key)).map((key) => [key, old.doc[key]]));
          const previous = kind === 'prefabs' ? prefabAsPage(old.doc as unknown as IPrefabDoc) : old.doc as unknown as IPageDoc;
          const proposed = kind === 'prefabs' ? prefabAsPage(next as unknown as IPrefabDoc) : next as unknown as IPageDoc;
          const page = { ...replacedPage(previous, { ...proposed, ...fields }), seq: next.seq as number };
          document = kind === 'prefabs' ? pageAsPrefab(page) : page;
        }
        await repository.saveDraft(kind, name, command.draftId as string, document);
      } else if (action === 'discard') await repository.discardDraft(kind, name, command.draftId as string);
      else if (action === 'publish') {
        const draft = await repository.loadDraft(kind, name, command.draftId as string);
        if (endpointSpecOf(draft.doc)?.kind !== meta!.endpoint) throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
        try {
          await this.#state.assertPublishedMedia?.(draft.doc);
        } catch (error) {
          if (error instanceof IdentityError && ['FORBIDDEN', 'INVALID_REQUEST'].includes(error.code)) throw new PublishValidationError(['Referenced media is not publishable']);
          throw error;
        }
        const publisher = new ContentPublisher(repository, { descriptors: () => planning!.catalog(() => this.#state.catalogue.descriptors()) }, planning,
          (page, descriptors) => treeSettingsIssues(page, blockSchemas(descriptors as readonly ICatalogSettingsEntry[])).map(settingsIssueLine));
        result.live = await publisher.publish(this.#state.schemas, { kind, name, draftId: command.draftId as string, title: command.title as string | undefined });
      } else if (action === 'delete') await repository.delete(kind, name);
      else {
        await this.#move(planning, repository, kind, name, meta!, destination!);
        result.target = { ...target, accessVersion: target.accessVersion + 1 };
      }
      planning.healthy();
      const plan = await planning.plan(commandDigest, result);
      const bytes = JSON.stringify(plan);
      if (new TextEncoder().encode(bytes).length > 16 * 1024 * 1024 || plan.writes.length > 120 || io.steps + 2 + plan.writes.length > 128) throw new ContentError('TOO_LARGE', 'Content plan is too large');
      const planDigest = await ProjectCataloguePolicy.hash(bytes);
      const stageCondition = { ifNoneMatch: '*' as const, contentType: 'application/json; charset=utf-8' };
      const stageRequestDigest = await contentRequestDigest('put', stagingRef, planDigest, stageCondition);
      sealing = true;
      await this.#execution.sealContentPlan(handle, { commandDigest, planDigest, stagingRef, stageRequestDigest,
        steps: plan.writes.map(({ method, key, bodyDigest, requestDigest }) => ({ method, key, bodyDigest, requestDigest })) });
      const stagedWrite = await io.planned(planDigest, -1, stageRequestDigest).put(stagingRef, bytes, stageCondition);
      const stagedOkay = stagedWrite.ok; await stagedWrite.arrayBuffer();
      if (!stagedOkay) throw new Error('Staging write failed');
      const stagedRead = await io.verification(planDigest).get(stagingRef);
      if (!stagedRead.ok) {
        await stagedRead.body?.cancel(); throw new Error('Staging read failed');
      }
      const actual = await stagedRead.text();
      const verified = JSON.parse(actual) as IContentWritePlan;
      if (verified.v !== 1 || verified.commandDigest !== commandDigest) throw new Error('Command binding mismatch');
      for (const [index, write] of verified.writes.entries()) {
        const bodyDigest = write.body === null ? null : await ProjectCataloguePolicy.hash(write.body);
        const requestDigest = await contentRequestDigest(write.method, write.key, bodyDigest, write.condition);
        if (bodyDigest !== write.bodyDigest || requestDigest !== write.requestDigest) throw new Error('Write bytes disagree with sealed plan');
        const store = io.planned(planDigest, index, requestDigest);
        const response = await (write.method === 'put' ? store.put(write.key, write.body!, write.condition) : store.delete(write.key));
        const okay = response.ok; await response.arrayBuffer();
        if (!okay) throw new Error('Content write failed');
      }
      await this.#execution.finish(handle); handle = null;
      if (!await this.#reservations.complete(operation.operationId, operation.nonce)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { ok: true, ...result };
    } catch (error) {
      const knownRefusal = !sealing && (error instanceof ContentError || error instanceof PublishValidationError) && !planning?.failed;
      const stepCount = io?.steps ?? 0;
      if (operation && knownRefusal) {
        try {
          if (handle) await (stepCount === 0 ? this.#execution.abortBeforeSteps(handle) : this.#execution.finish(handle));
          await this.#reservations.markUncertain(operation.operationId, operation.nonce);
          const cancelled = created ? await this.#initializations.abortBeforeWrites(operation.operationId, operation.nonce)
            : await this.#reservations.recover(operation.operationId, operation.nonce, false, 'Definite planning refusal; no sealed plan or mutating I/O');
          if (!cancelled) throw new IdentityError('IDENTITY_UNAVAILABLE');
        } catch (cancelError) {
          logTelemetry('error', 'content.mutation.cancel_failed', {
            projectId: this.#state.binding.projectId, action, kind: logKind, name: logName, operationId: operation.operationId,
            steps: stepCount, durationMs: Date.now() - started, error: safeErrorOf(error), cancelError: safeErrorOf(cancelError),
          });
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        logTelemetry('warn', 'content.mutation.refused', {
          projectId: this.#state.binding.projectId, action, kind: logKind, name: logName, operationId: operation.operationId,
          steps: stepCount, durationMs: Date.now() - started, error: safeErrorOf(error),
        });
      } else if (operation) {
        logTelemetry('error', 'content.mutation.uncertain', {
          projectId: this.#state.binding.projectId, action, kind: logKind, name: logName, operationId: operation.operationId,
          sealing, steps: stepCount, durationMs: Date.now() - started, error: safeErrorOf(error),
        });
        try {
          await this.#reservations.markUncertain(operation.operationId, operation.nonce);
        } catch { /* A persisted claim still blocks another executor. */ }
      } else {
        logTelemetry('warn', 'content.mutation.refused', {
          projectId: this.#state.binding.projectId, action, kind: logKind, name: logName, operationId: null,
          steps: stepCount, durationMs: Date.now() - started, error: safeErrorOf(error),
        });
      }
      if (error instanceof IdentityError) throw error;
      if (error instanceof PublishValidationError) {
        if (!knownRefusal) throw new IdentityError('IDENTITY_UNAVAILABLE');
        let issues: readonly string[] | undefined;
        if (operation && savedTarget && this.#state.validationDetails) {
          try {
            issues = await this.#state.validationDetails(savedTarget, operation.authority, boundedContentValidationIssues(error.issues));
          } catch { /* Disclosure failure never adds a read prerequisite to publication. */ }
        }
        return { ok: false, code: 'PUBLISH_VALIDATION', ...(issues ? { issues: boundedContentValidationIssues(issues) } : {}) };
      }
      if (error instanceof ContentError && ['NOT_FOUND', 'CONFLICT', 'LOCKED', 'ALREADY_EXISTS', 'NO_DRAFT', 'NO_REVISION', 'TOO_LARGE'].includes(error.code)) return { ok: false, code: error.code as 'CONFLICT' };
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async #preset(repository: ContentRepository): Promise<{ from: 'pagePreset' | 'home'; blocks: IPageDoc['children'] } | null> {
    const published = async (kind: ContentKind, name: string): Promise<IPageDoc | null> => {
      try {
        const loaded = await repository.load(kind, name);
        return kind === 'prefabs' ? prefabAsPage(loaded.doc as IPrefabDoc) : loaded.doc as IPageDoc;
      } catch (error) {
        if (error instanceof ContentError && ['NOT_FOUND', 'NO_REVISION'].includes(error.code)) return null;
        throw error;
      }
    };
    const preset = await published('prefabs', 'pagePreset');
    if (preset) return { from: 'pagePreset', blocks: preset.children ?? [] };
    const home = await published('pages', 'home');
    const frame = home ? homeFrameOf(home.children ?? []) : [];
    return frame.length ? { from: 'home', blocks: frame } : null;
  }

  async #roots(planning: ContentPlanningTransport) {
    const saved = await planning.read(ROOTS_PATH);
    if (saved !== null) return parseRoots(saved);
    let roots = EMPTY_ROOTS;
    for (const kind of ['pages', 'prefabs'] as const) for (const name of await planning.list(`${kind}/`)) {
      const meta = await planning.read(metaPath(kind, name)) as IContentMeta | null;
      if (meta?.live !== null && meta?.live !== undefined) roots = withRootsEntry(roots, kind, name, rootsEntryOf(kind, await planning.read(versionPath(kind, name, meta.live))));
    }
    return roots;
  }

  async #move(planning: ContentPlanningTransport, repository: ContentRepository, kind: ContentKind, name: string, meta: IContentMeta, move: { lookupKey: string; scopeId: string }): Promise<void> {
    const next = move.lookupKey.split('/')[1];
    if (next === name) await planning.write(metaPath(kind, name), { ...meta, scopeId: move.scopeId, accessVersion: meta.accessVersion + 1 });
    else {
      if ((await planning.keys(`${move.lookupKey}/`)).length) throw new ContentError('ALREADY_EXISTS', 'Destination has content');
      planning.requireAbsent(`${move.lookupKey}/`);
      const keys = await planning.keys(`${kind}/${name}/`);
      const routes = (await planning.keys(PUBLISHED_PREFIX)).map((key) => ({ key, route: parsePublishedKey(key.slice(PUBLISHED_PREFIX.length)) })).filter((one) => one.route?.name === name);
      for (const key of keys) {
        const parsed = parseContentPath(key);
        if (!parsed || !['meta', 'version', 'draft'].includes(parsed.kind)) throw new ContentError('CONFLICT', 'Unknown resource data');
        if (parsed.kind !== 'meta') await planning.writeBytes(`${move.lookupKey}/${key.slice(`${kind}/${name}/`.length)}`, (await planning.bytes(key))!);
      }
      await planning.write(metaPath(kind, next), { ...meta, scopeId: move.scopeId, accessVersion: meta.accessVersion + 1 });
      for (const { route } of routes) await planning.write(`${PUBLISHED_PREFIX}${publishedKey({ ...route!, name: next })}`, {});
      const live = meta.live === null ? null : (await repository.load(kind, name, meta.live)).doc;
      let roots = await this.#roots(planning);
      roots = withRootsEntry(roots, kind, name, null);
      if (live !== null) roots = withRootsEntry(roots, kind, next, rootsEntryOf(kind, live));
      await planning.write(ROOTS_PATH, roots);
      for (const { key } of routes) await planning.delete(key);
      for (const key of keys) await planning.delete(key);
    }
    await planning.write(GENERATION_PATH, { at: new Date().toISOString(), id: crypto.randomUUID() });
  }
}
