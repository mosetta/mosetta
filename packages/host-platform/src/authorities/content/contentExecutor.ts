import {
  boundedContentValidationIssues,
  ContentError,
  contentBlobOf,
  draftTitleOf,
  endpointIssues,
  endpointSpecOf,
  homeFrameOf,
  isEndpointDoc,
  MAX_PUBLISHED_BYTES,
  pageAsPrefab,
  pageReferences,
  prefabAsPage,
  publishedFormOf,
  PublishValidationError,
  referenceIssues,
  revisionTitleOf,
  startedPage,
  unitOf,
} from '@mosetta/content';
import type {
  ContentKind,
  ContentSchemas,
  IContentMutationPort,
  IContentMutationTarget,
  IContentPublicationCatalog,
  IPageDoc,
  IPrefabDoc,
  TContentMutationResult,
} from '@mosetta/content';
import { replacedPage } from '@mosetta/content/pageEdits';
import { underFrozenRoute } from '@mosetta/content/paths';
import { rootsEntryOf } from '@mosetta/content/roots';
import { AccessPassPolicy, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { ICatalogSettingsEntry } from '@mosetta/settings/check';
import type { IStoreCapability } from '@mosetta/stores';
import { SqlContentManifest } from '@mosetta/tenancy';
import type {
  IContentEntityRecord,
  IResourceAuthorityCheck,
  IResourceMutationIntent,
  IResourceOwnership,
  ISqlDatabase,
  ResourceReservationAuthority,
  TContentManifestFailure,
} from '@mosetta/tenancy';
import { logTelemetry, safeErrorOf } from '../../platform/telemetry';
import { putImmutableBlob, syncSiteManifest } from './manifestSync';

type TAction = 'create' | 'fork' | 'save' | 'discard' | 'publish' | 'delete' | 'move';

export interface IRootContentStoreBinding {
  readonly projectId: string;
  readonly sourceKey: string;
  readonly sourceGeneration: number;
  open(gate: TContentPhysicalGate): IStoreCapability;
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
}

const ACTION_KEYS: Readonly<Record<TAction, readonly string[]>> = {
  create: ['kind', 'name', 'scopeId', 'document', 'type', 'preset'],
  fork: ['target', 'source'],
  save: ['target', 'draftId', 'document', 'replacement'],
  discard: ['target', 'draftId'],
  publish: ['target', 'draftId', 'title'],
  move: ['target', 'scopeId', 'name'],
  delete: ['target'],
};

const KNOWN_ERROR_CODES = new Set(['NOT_FOUND', 'CONFLICT', 'LOCKED', 'ALREADY_EXISTS', 'NO_DRAFT', 'NO_REVISION', 'TOO_LARGE']);

function mapManifestFailure(failure: TContentManifestFailure): TContentMutationResult<Record<string, unknown>> {
  if (failure.code === 'FORBIDDEN') throw new IdentityError('FORBIDDEN');
  if (failure.code === 'EXISTS') return { ok: false, code: 'ALREADY_EXISTS' };
  return { ok: false, code: failure.code };
}

/** Private event-local Root implementation over lock-free SQLite CAS and immutable R2 blobs. */
export class RootContentExecutor implements IContentMutationPort {
  readonly #state: IRootContentExecutorInput;

  readonly #manifests: SqlContentManifest;

  constructor(input: IRootContentExecutorInput) {
    this.#state = input;
    this.#manifests = new SqlContentManifest(input.database);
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
    if (!value || typeof value !== 'object' || ['scopeId', 'accessVersion', 'locked', 'live', 'versions'].some((key) => Object.hasOwn(value, key))) {
      throw new ContentError('CONFLICT', 'Invalid document');
    }
    const valid = (kind === 'pages' ? this.#state.schemas.pageDoc : this.#state.schemas.prefabDoc).safeParse(value);
    if (!valid.success) throw new ContentError('CONFLICT', 'Invalid document');
    try {
      return JSON.parse(JSON.stringify(valid.data)) as unknown;
    } catch {
      throw new ContentError('CONFLICT', 'Invalid JSON');
    }
  }

  #checkpoint(check: IResourceAuthorityCheck): void {
    const now = Date.now();
    if (check.proof.expiresAt * 1000 <= now) throw new IdentityError('INVALID_PASS');
    if (check.sourceDeadlineMs <= now || (check.cacheable && check.decisionDeadlineMs <= now)) {
      throw new IdentityError('FORBIDDEN');
    }
  }

  async #authorize(intent: IResourceMutationIntent, ownership: IResourceOwnership): Promise<IResourceAuthorityCheck> {
    const challenge = { intent, ownership };
    const check = this.#state.authority.consume(await this.#state.authority.prepare(challenge), challenge);
    if (check.catalogue.sourceKey !== this.#state.binding.sourceKey
      || check.catalogue.sourceGeneration !== this.#state.binding.sourceGeneration) {
      throw new ContentError('CONFLICT', 'Content binding changed');
    }
    this.#checkpoint(check);
    return check;
  }

  #openStore(check: IResourceAuthorityCheck): IStoreCapability {
    return this.#state.binding.open((_request, _init, send) => {
      this.#checkpoint(check);
      return send();
    });
  }

  #openSyncStore(): IStoreCapability {
    return this.#state.binding.open((_request, _init, send) => send());
  }

  async #readBlob(store: IStoreCapability, blobKey: string): Promise<unknown> {
    const res = await store.get(blobKey);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    try {
      return await res.json() as unknown;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async #target(input: unknown): Promise<IContentEntityRecord> {
    const target = input as IContentMutationTarget | null;
    if (!target || Object.keys(target).some((key) => !['resourceId', 'incarnation', 'accessVersion'].includes(key))
      || !AccessPassPolicy.text(target.resourceId, 512) || !AccessPassPolicy.text(target.incarnation, 512)
      || !Number.isSafeInteger(target.accessVersion) || target.accessVersion < 1) {
      throw new ContentError('CONFLICT', 'Invalid target');
    }
    const entity = await this.#manifests.readEntityById(this.#state.binding.projectId, target.resourceId);
    if (!entity || entity.deleted || entity.ownership.state !== 'live') {
      throw new ContentError('NOT_FOUND', 'Unknown resource');
    }
    if (entity.ownership.incarnation !== target.incarnation || entity.ownership.accessVersion !== target.accessVersion) {
      throw new ContentError('CONFLICT', 'Resource changed');
    }
    return entity;
  }

  async #preset(store: IStoreCapability): Promise<{ from: 'pagePreset' | 'home'; blocks: IPageDoc['children'] } | null> {
    const loadLive = async (kind: ContentKind, name: string): Promise<IPageDoc | null> => {
      const entity = await this.#manifests.readEntity(this.#state.binding.projectId, kind, name);
      if (!entity || entity.liveRev === null) return null;
      const version = entity.versions.find((v) => v.rev === entity.liveRev);
      if (!version) return null;
      const doc = await this.#readBlob(store, version.blobKey);
      if (!doc || typeof doc !== 'object') return null;
      return kind === 'prefabs' ? prefabAsPage(doc as IPrefabDoc) : doc as IPageDoc;
    };
    const preset = await loadLive('prefabs', 'pagePreset');
    if (preset) return { from: 'pagePreset', blocks: preset.children ?? [] };
    const home = await loadLive('pages', 'home');
    const frame = home ? homeFrameOf(home.children ?? []) : [];
    return frame.length ? { from: 'home', blocks: frame } : null;
  }

  async #projectNamespace(projectId: string): Promise<string | null> {
    const head = await this.#manifests.readHead(projectId);
    if (typeof head?.config.namespace === 'string' && head.config.namespace.length > 0) {
      return head.config.namespace;
    }
    const row = await this.#state.database.prepare('SELECT namespace FROM projects WHERE id = ?')
      .bind(projectId)
      .first<{ namespace: string }>();
    return row?.namespace ?? null;
  }

  async #pagePublishIssues(
    projectId: string,
    name: string,
    livePattern: string | null,
    refs: readonly string[],
  ): Promise<string[]> {
    const issues: string[] = [];
    const [namespace, allPrefabs, allPages] = await Promise.all([
      this.#projectNamespace(projectId),
      this.#manifests.listEntities(projectId, 'prefabs'),
      this.#manifests.listEntities(projectId, 'pages'),
    ]);
    if (namespace) {
      const livePrefabs = new Set(allPrefabs.filter((p) => p.liveRev !== null).map((p) => p.name));
      const ownPrefabs = refs.map(unitOf).filter((u) => u !== null && u.namespace === namespace);
      for (const unit of ownPrefabs) {
        if (!livePrefabs.has(unit!.name)) issues.push(`the prefab ${unit!.name} is not published`);
      }
    }
    if (livePattern !== null) {
      for (const other of allPages) {
        if (other.name === name || other.liveRev === null) continue;
        const otherLive = other.versions.find((v) => v.rev === other.liveRev);
        if (!otherLive?.pattern) continue;
        if (other.locked && underFrozenRoute(livePattern, otherLive.pattern)) {
          throw new ContentError('LOCKED', `${livePattern} belongs to the platform's page ${other.name}`);
        }
        if (otherLive.pattern === livePattern) {
          issues.push(`pattern ${livePattern} is already live on page ${other.name}`);
        }
      }
    }
    return issues;
  }

  async #run(action: TAction, input: Record<string, unknown>): Promise<TContentMutationResult<Record<string, unknown>>> {
    const started = Date.now();
    const projectId = this.#state.binding.projectId;
    let savedTarget: IResourceOwnership | null = null;
    let authorityCheck: IResourceAuthorityCheck | null = null;
    let logKind: ContentKind | null = null;
    let logName: string | null = null;

    try {
      if (!input || Object.keys(input).some((key) => !ACTION_KEYS[action].includes(key))) {
        return { ok: false, code: 'INVALID_INPUT' };
      }

      if (action === 'create') {
        if ((input.kind !== 'pages' && input.kind !== 'prefabs')
          || !this.#state.schemas.entityName.safeParse(input.name).success
          || !AccessPassPolicy.text(input.scopeId, 200)
          || (input.type !== undefined && input.type !== 'page' && input.type !== 'unit')
          || (input.preset !== undefined && typeof input.preset !== 'boolean')) {
          return { ok: false, code: 'INVALID_INPUT' };
        }
        const kind: ContentKind = input.kind;
        const name = input.name as string;
        const scopeId = input.scopeId;
        logKind = kind;
        logName = name;
        let document = this.#document(kind, input.document);
        const ownership: IResourceOwnership = {
          projectId,
          resourceId: crypto.randomUUID(),
          incarnation: crypto.randomUUID(),
          accessVersion: 1,
          kind,
          lookupKey: `${kind}/${name}`,
          scopeId,
          state: 'live',
        };
        savedTarget = Object.freeze({ ...ownership });
        const payloadDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ action, kind, name, scopeId }));
        const intent: IResourceMutationIntent = {
          operationId: crypto.randomUUID(),
          projectId,
          resourceId: ownership.resourceId,
          incarnation: ownership.incarnation,
          accessVersion: 1,
          operation: 'save',
          payloadDigest,
          recovery: { payload: '{}' },
        };
        authorityCheck = await this.#authorize(intent, ownership);

        const existing = await this.#manifests.readEntity(projectId, kind, name);
        if (existing) return { ok: false, code: 'ALREADY_EXISTS' };

        const store = this.#openStore(authorityCheck);
        let startedFrom: 'pagePreset' | 'home' | undefined;
        if (kind === 'pages' && input.preset === true) {
          const initial = await this.#preset(store);
          const page = document as IPageDoc;
          const placed = initial ? startedPage(initial.blocks, page.children ?? []) : null;
          if (placed?.started) {
            document = this.#document(kind, { ...page, children: placed.children });
            startedFrom = initial!.from;
          }
        }

        const draftId = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        const draftTitle = draftTitleOf(draftId);
        const stamped = { ...(document as object), seq: 1, createdAt, title: draftTitle };
        const endpoint = kind === 'pages' ? endpointSpecOf(stamped)?.kind ?? null : null;
        const patternValue = (stamped as { pattern?: unknown }).pattern;
        const pattern = kind === 'pages' && typeof patternValue === 'string' ? patternValue : null;
        const prefabType = kind === 'prefabs' ? (input.type ?? 'unit') : null;

        const blob = await putImmutableBlob(store, stamped);
        const committed = await this.#manifests.create(authorityCheck, {
          projectId,
          resourceId: ownership.resourceId,
          incarnation: ownership.incarnation,
          scopeId,
          kind,
          name,
          type: prefabType,
          endpoint,
          initialDraft: {
            draftId,
            blobKey: blob.key,
            blobSha256: blob.sha256,
            createdAt,
            title: draftTitle,
            pattern,
          },
        });
        if (!committed.ok) return mapManifestFailure(committed);
        const target: IContentMutationTarget = {
          resourceId: committed.ownership.resourceId,
          incarnation: committed.ownership.incarnation,
          accessVersion: committed.ownership.accessVersion,
        };
        return { ok: true, target, draftId, ...(startedFrom ? { started: startedFrom } : {}) };
      }

      // Non-create actions operate on an existing target resource.
      const entity = await this.#target(input.target);
      const ownership = entity.ownership;
      const { kind, name } = entity;
      savedTarget = Object.freeze({ ...ownership });
      logKind = kind;
      logName = name;
      const target: IContentMutationTarget = {
        resourceId: ownership.resourceId,
        incarnation: ownership.incarnation,
        accessVersion: ownership.accessVersion,
      };

      // Validate action inputs before authorization so invalid inputs return INVALID_INPUT cleanly.
      let saveDoc: unknown;
      let forkSource: { document?: unknown; revision?: number } | undefined;
      let draftId: string | undefined;
      let publishTitle: string | undefined;
      let destination: { readonly scopeId: string; readonly lookupKey: string } | undefined;
      let moveName: string | undefined;

      if (action === 'save') {
        if (!this.#state.schemas.draftId.safeParse(input.draftId).success) return { ok: false, code: 'INVALID_INPUT' };
        if (input.replacement !== undefined && typeof input.replacement !== 'boolean') return { ok: false, code: 'INVALID_INPUT' };
        draftId = input.draftId as string;
        saveDoc = this.#document(kind, input.document);
        const seq = (saveDoc as { seq?: unknown }).seq;
        if (!Number.isSafeInteger(seq) || (seq as number) < 1) return { ok: false, code: 'INVALID_INPUT' };
      } else if (action === 'discard') {
        if (!this.#state.schemas.draftId.safeParse(input.draftId).success) return { ok: false, code: 'INVALID_INPUT' };
        draftId = input.draftId as string;
      } else if (action === 'publish') {
        if (!this.#state.schemas.draftId.safeParse(input.draftId).success) return { ok: false, code: 'INVALID_INPUT' };
        if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 80)) return { ok: false, code: 'INVALID_INPUT' };
        draftId = input.draftId as string;
        publishTitle = input.title;
      } else if (action === 'fork') {
        const source = input.source as { document?: unknown; revision?: unknown } | null;
        if (!source || Object.keys(source).some((key) => !['document', 'revision'].includes(key))
          || (Object.hasOwn(source, 'document') && Object.hasOwn(source, 'revision'))) {
          return { ok: false, code: 'INVALID_INPUT' };
        }
        if (Object.hasOwn(source, 'document')) {
          forkSource = { document: this.#document(kind, source.document) };
        } else if (source.revision !== undefined) {
          if (!Number.isSafeInteger(source.revision) || (source.revision as number) < 1) return { ok: false, code: 'INVALID_INPUT' };
          forkSource = { revision: source.revision as number };
        } else {
          forkSource = {};
        }
      } else if (action === 'move') {
        const nextName = typeof input.name === 'string' ? input.name : name;
        if (!AccessPassPolicy.text(input.scopeId, 200) || !this.#state.schemas.entityName.safeParse(input.name ?? name).success) {
          return { ok: false, code: 'INVALID_INPUT' };
        }
        destination = { scopeId: input.scopeId, lookupKey: `${kind}/${nextName}` };
        moveName = typeof input.name === 'string' && input.name !== name ? input.name : undefined;
      }

      const payloadDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ action, target, kind, name, ...(draftId ? { draftId } : {}), ...(destination ? { move: destination } : {}) }));
      const intent: IResourceMutationIntent = {
        operationId: crypto.randomUUID(),
        projectId,
        ...target,
        operation: action === 'publish' || action === 'delete' || action === 'move' ? action : 'save',
        payloadDigest,
        recovery: { payload: '{}' },
        ...(destination ? { move: destination } : {}),
      };
      authorityCheck = await this.#authorize(intent, ownership);

      if (entity.locked) throw new ContentError('LOCKED', 'Platform resource');

      if (action === 'discard') {
        const committed = await this.#manifests.discardDraft(authorityCheck, {
          projectId,
          ...target,
          draftId: draftId!,
        });
        if (!committed.ok) return mapManifestFailure(committed);
        return { ok: true };
      }

      if (action === 'delete') {
        const committed = await this.#manifests.deleteEntity(authorityCheck, {
          projectId,
          ...target,
          generation: crypto.randomUUID(),
        });
        if (!committed.ok) return mapManifestFailure(committed);
        if (committed.wasLive) {
          await syncSiteManifest(this.#openSyncStore(), this.#manifests, projectId, committed.revision);
        }
        return { ok: true };
      }

      if (action === 'move') {
        const committed = await this.#manifests.moveEntity(authorityCheck, {
          projectId,
          ...target,
          scopeId: destination!.scopeId,
          ...(moveName !== undefined ? { name: moveName } : {}),
          generation: crypto.randomUUID(),
        });
        if (!committed.ok) return mapManifestFailure(committed);
        if (committed.wasLive) {
          await syncSiteManifest(this.#openSyncStore(), this.#manifests, projectId, committed.revision);
        }
        return { ok: true, target: { ...target, accessVersion: committed.accessVersion } };
      }

      const store = this.#openStore(authorityCheck);

      if (action === 'fork') {
        let baseDoc: Record<string, unknown>;
        let baseRev: number | null = null;
        if (forkSource!.document !== undefined) {
          if ((endpointSpecOf(forkSource!.document)?.kind ?? null) !== entity.endpoint) {
            throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
          }
          baseDoc = forkSource!.document as Record<string, unknown>;
          baseRev = Number.isInteger(baseDoc.baseRev) && (baseDoc.baseRev as number) >= 1 ? (baseDoc.baseRev as number) : null;
        } else {
          const revToLoad = forkSource!.revision ?? entity.liveRev;
          const version = revToLoad != null ? entity.versions.find((v) => v.rev === revToLoad) : undefined;
          if (!version) throw new ContentError('NO_REVISION', `${kind}/${name} has no published revision ${revToLoad ?? '(none)'}`);
          const loaded = await this.#readBlob(store, version.blobKey);
          if (!loaded || typeof loaded !== 'object') throw new ContentError('NO_REVISION', `${kind}/${name} revision ${version.rev} blob is missing`);
          if ((endpointSpecOf(loaded)?.kind ?? null) !== entity.endpoint) {
            throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
          }
          baseDoc = { ...(loaded as Record<string, unknown>), baseRev: version.rev };
          baseRev = version.rev;
        }
        const nextDraftId = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        const draftTitle = draftTitleOf(nextDraftId);
        const stamped = { ...baseDoc, seq: 1, createdAt, title: draftTitle };
        const patternValue = (stamped as { pattern?: unknown }).pattern;
        const pattern = kind === 'pages' && typeof patternValue === 'string' ? patternValue : null;
        const blob = await putImmutableBlob(store, stamped);
        const committed = await this.#manifests.forkDraft(authorityCheck, {
          projectId,
          ...target,
          draftId: nextDraftId,
          baseRev,
          blobKey: blob.key,
          blobSha256: blob.sha256,
          createdAt,
          title: draftTitle,
          pattern,
        });
        if (!committed.ok) return mapManifestFailure(committed);
        return { ok: true, draftId: nextDraftId };
      }

      if (action === 'save') {
        const oldDraft = entity.drafts.find((d) => d.draftId === draftId);
        if (!oldDraft) throw new ContentError('NO_DRAFT', `${kind}/${name} has no draft ${draftId}`);
        if (!Number.isSafeInteger(oldDraft.seq) || oldDraft.seq >= Number.MAX_SAFE_INTEGER) {
          throw new ContentError('CONFLICT', 'Invalid stored sequence');
        }
        if ((endpointSpecOf(saveDoc)?.kind ?? null) !== entity.endpoint) {
          throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
        }
        const nextSeq = (saveDoc as { seq: number }).seq;
        if (nextSeq !== oldDraft.seq + 1) {
          throw new ContentError('CONFLICT', `Draft seq ${nextSeq} does not follow stored seq ${oldDraft.seq}`);
        }
        let finalDoc = saveDoc;
        if (input.replacement === true) {
          const oldDoc = await this.#readBlob(store, oldDraft.blobKey) as Record<string, unknown> | null;
          if (!oldDoc || typeof oldDoc !== 'object') throw new ContentError('NO_DRAFT', `${kind}/${name} draft ${draftId} blob is missing`);
          const next = saveDoc as Record<string, unknown>;
          const fields = Object.fromEntries(
            ['createdAt', 'title', 'baseRev']
              .filter((key) => Object.hasOwn(oldDoc, key))
              .map((key) => [key, oldDoc[key]]),
          );
          const previous = kind === 'prefabs' ? prefabAsPage(oldDoc as unknown as IPrefabDoc) : oldDoc as unknown as IPageDoc;
          const proposed = kind === 'prefabs' ? prefabAsPage(next as unknown as IPrefabDoc) : next as unknown as IPageDoc;
          const page = { ...replacedPage(previous, { ...proposed, ...fields }), seq: nextSeq };
          finalDoc = kind === 'prefabs' ? pageAsPrefab(page) : page;
        }
        const title = typeof (finalDoc as { title?: unknown }).title === 'string' ? (finalDoc as { title: string }).title : undefined;
        const pattern = kind === 'pages' && typeof (finalDoc as { pattern?: unknown }).pattern === 'string'
          ? (finalDoc as { pattern: string }).pattern
          : undefined;
        const blob = await putImmutableBlob(store, finalDoc);
        const committed = await this.#manifests.saveDraft(authorityCheck, {
          projectId,
          ...target,
          draftId: draftId!,
          expectedSeq: nextSeq - 1,
          blobKey: blob.key,
          blobSha256: blob.sha256,
          ...(title !== undefined ? { title } : {}),
          ...(pattern !== undefined ? { pattern } : {}),
        });
        if (!committed.ok) return mapManifestFailure(committed);
        return { ok: true };
      }

      // action === 'publish'
      const draft = entity.drafts.find((d) => d.draftId === draftId);
      if (!draft) throw new ContentError('NO_DRAFT', `${kind}/${name} has no draft ${draftId}`);
      const stored = await this.#readBlob(store, draft.blobKey);
      if (!stored || typeof stored !== 'object') throw new ContentError('NO_DRAFT', `${kind}/${name} draft ${draftId} blob is missing`);
      if ((endpointSpecOf(stored)?.kind ?? null) !== entity.endpoint) {
        throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
      }
      try {
        await this.#state.assertPublishedMedia?.(stored);
      } catch (error) {
        if (error instanceof IdentityError && ['FORBIDDEN', 'INVALID_REQUEST'].includes(error.code)) {
          throw new PublishValidationError(['Referenced media is not publishable']);
        }
        throw error;
      }

      const published = publishedFormOf(stored);
      const issues: string[] = [];
      const shape = (kind === 'prefabs' ? this.#state.schemas.prefabDoc : this.#state.schemas.pageDoc).safeParse(published);
      if (!shape.success) {
        issues.push(...shape.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`));
      }
      const edited: IPageDoc = kind === 'prefabs' ? prefabAsPage(published as IPrefabDoc) : published as IPageDoc;
      const address = kind === 'pages' && isEndpointDoc(published);
      const refs = address ? [] : pageReferences(edited);
      if (address) {
        issues.push(...endpointIssues(edited));
      } else {
        const descriptors = await this.#state.catalogue.descriptors();
        const known = new Set(descriptors.map((descriptor) => descriptor.id));
        issues.push(...referenceIssues(refs, known, kind, name));
        issues.push(...treeSettingsIssues(edited, blockSchemas(descriptors as readonly ICatalogSettingsEntry[])).map(settingsIssueLine));
      }
      const fromDrafts = (published as IPageDoc).previewOverride;
      if (fromDrafts) {
        issues.push(`this page shows blocks from drafts (${fromDrafts}) — release them, then take the released version in each block's version menu`);
      }

      let livePattern: string | null = null;
      if (kind === 'pages') {
        const pattern = (published as { pattern?: unknown }).pattern;
        livePattern = typeof pattern === 'string' ? pattern : null;
        issues.push(...await this.#pagePublishIssues(projectId, name, livePattern, refs));
      }

      if (issues.length > 0) throw new PublishValidationError(issues);

      const candidate = contentBlobOf(published);
      if (candidate.bytes.byteLength > MAX_PUBLISHED_BYTES) {
        throw new ContentError('TOO_LARGE', `${kind}/${name}: published document exceeds ${MAX_PUBLISHED_BYTES / 1024} KiB`);
      }

      const blob = await putImmutableBlob(store, published);
      const named = revisionTitleOf(publishTitle);
      const committed = await this.#manifests.publish(authorityCheck, {
        projectId,
        ...target,
        blobKey: blob.key,
        blobSha256: blob.sha256,
        pattern: livePattern,
        rootsEntry: rootsEntryOf(kind, published),
        generation: crypto.randomUUID(),
        draftId: draftId!,
        title: named,
        ...(kind === 'pages' ? { endpoint: endpointSpecOf(published)?.kind ?? null } : {}),
      });
      if (!committed.ok) return mapManifestFailure(committed);

      await syncSiteManifest(this.#openSyncStore(), this.#manifests, projectId, committed.revision);
      return { ok: true, live: committed.rev };
    } catch (error) {
      logTelemetry('warn', 'content.mutation.refused', {
        projectId,
        action,
        kind: logKind,
        name: logName,
        durationMs: Date.now() - started,
        error: safeErrorOf(error),
      });
      if (error instanceof IdentityError) throw error;
      if (error instanceof PublishValidationError) {
        let issues: readonly string[] | undefined;
        if (authorityCheck && savedTarget && this.#state.validationDetails) {
          try {
            issues = await this.#state.validationDetails(savedTarget, authorityCheck, boundedContentValidationIssues(error.issues));
          } catch { /* Disclosure failure never adds a read prerequisite to publication. */ }
        }
        return { ok: false, code: 'PUBLISH_VALIDATION', ...(issues ? { issues: boundedContentValidationIssues(issues) } : {}) };
      }
      if (error instanceof ContentError && KNOWN_ERROR_CODES.has(error.code)) {
        return { ok: false, code: error.code as 'CONFLICT' };
      }
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
