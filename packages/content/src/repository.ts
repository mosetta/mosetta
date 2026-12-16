import { ProjectAllowances } from '@mosetta/server-action/access';
import { DiInject, DiService, SingleDiToken } from '@mosetta/di';
import { ContentBaseError } from './errors';
import {
  IContentEntity,
  IContentMeta,
  IDraftSummary,
  ILoadedContent,
  ILoadedDraft,
  maxRevision,
  publishedFormOf,
} from './model';
import type { TContentKind, TPrefabType, TRevisionStatus } from './model';
import { draftPath, draftsPrefix, entityPath, listPrefix, metaPath, versionPath } from './paths';
import { rootsEntryOf } from './roots';
import type { IRootsEntryOptions } from './roots';
import { endpointSpecOf } from './endpoints';
import { CONTENT_TRANSPORT_TOKEN, ContentTransportError } from './transport';
import type { IContentTransport } from './transport';
import { draftRejection } from './policy';
import { draftTitleOf, revisionTitleOf } from './names';
import { ContentPublishSync } from './repositorySync';

export type TContentErrorCode = 'NOT_FOUND' | 'ALREADY_EXISTS' | 'NO_REVISION' | 'NO_DRAFT' | 'CONFLICT' | 'MEDIA' | 'LOCKED' | 'TOO_LARGE';

const CONTENT_ERROR_STATUS: Readonly<Record<TContentErrorCode, number>> = {
  NOT_FOUND: 404,
  NO_REVISION: 404,
  NO_DRAFT: 404,
  ALREADY_EXISTS: 409,
  CONFLICT: 409,
  MEDIA: 400,
  LOCKED: 423,
  TOO_LARGE: 413,
};

/** The largest document that may be PUBLISHED, as JSON. */
export const MAX_PUBLISHED_BYTES = 4 * 1024 * 1024;

export class ContentError extends ContentBaseError {
  readonly code: TContentErrorCode;

  constructor(code: TContentErrorCode, message: string) {
    super({
      appErrorType: code,
      message,
      status: CONTENT_ERROR_STATUS[code] ?? 400,
      exposure: 'public',
    });
    this.code = code;
  }
}

export const CONTENT_REPOSITORY_TOKEN = new SingleDiToken<ContentRepository>('@mosetta/content/repository');

@DiService(CONTENT_REPOSITORY_TOKEN)
export class ContentRepository {
  private readonly sync: ContentPublishSync;

  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN)
    private readonly transport: IContentTransport,
  ) {
    this.sync = new ContentPublishSync(transport);
  }

  /** every entity with its meta and drafts — the entities read side by side, not one after another */
  async list(kind: TContentKind): Promise<IContentEntity[]> {
    const names = await this.transport.list(listPrefix(kind));
    const entities = await Promise.all(names.map(async (name): Promise<IContentEntity | null> => {
      const [meta, drafts] = await Promise.all([
        this.transport.read(metaPath(kind, name)) as Promise<IContentMeta | null>,
        this.listDrafts(kind, name),
      ]);
      return meta ? { name, meta, drafts } : null;
    }));
    return entities.filter((e): e is IContentEntity => e !== null);
  }

  /** the entity's drafts: id + working fields (and a page's route), read side by side */
  async listDrafts(kind: TContentKind, name: string): Promise<IDraftSummary[]> {
    const ids = await this.transport.list(draftsPrefix(kind, name));
    const drafts = await Promise.all(ids.map(async (id): Promise<IDraftSummary | null> => {
      const doc = (await this.transport.read(draftPath(kind, name, id))) as (Partial<IDraftSummary> & { pattern?: unknown }) | null;
      if (!doc) return null;
      return {
        id,
        seq: Number.isInteger(doc.seq) ? doc.seq! : 1,
        createdAt: typeof doc.createdAt === 'string' ? doc.createdAt : '',
        ...(Number.isInteger(doc.baseRev) ? { baseRev: doc.baseRev } : {}),
        ...(typeof doc.title === 'string' ? { title: doc.title } : {}),
        ...(typeof doc.pattern === 'string' ? { pattern: doc.pattern } : {}),
      };
    }));
    return drafts.filter((d): d is IDraftSummary => d !== null);
  }

  /** the routes of the live pages, by page name — read off the publish markers, no document opened */
  livePatterns(): Promise<Map<string, string>> {
    return this.sync.livePatterns();
  }

  /** rev omitted -> live; only published/archived versions live on this axis */
  async load<TDoc>(kind: TContentKind, name: string, rev?: number): Promise<ILoadedContent<TDoc>> {
    const meta = await this.meta(kind, name);
    const revToLoad = rev ?? meta.live;
    if (revToLoad == null || !meta.versions[String(revToLoad)]) {
      throw new ContentError('NO_REVISION', `${kind}/${name} has no published revision ${revToLoad ?? '(none)'}`);
    }
    const doc = await this.transport.read(versionPath(kind, name, revToLoad));
    if (doc == null) {
      throw new ContentError('NO_REVISION', `${kind}/${name} revision ${revToLoad} file is missing`);
    }
    return { name, meta, rev: revToLoad, doc: doc as TDoc };
  }

  async loadDraft<TDoc>(kind: TContentKind, name: string, id: string): Promise<ILoadedDraft<TDoc>> {
    await this.meta(kind, name);
    const doc = await this.transport.read(draftPath(kind, name, id));
    if (doc == null) throw new ContentError('NO_DRAFT', `${kind}/${name} has no draft ${id}`);
    return { name, id, doc: doc as TDoc };
  }

  /** creates the entity: an empty publish history and the given doc as its first draft */
  async create(
    ...args: [kind: TContentKind, name: string, doc: unknown, scopeId: string, type?: TPrefabType]
  ): Promise<string> {
    const [kind, name, doc, scopeId, type] = args;
    if (!ProjectAllowances.isId(scopeId)) throw new ContentError('CONFLICT', 'a new resource requires a valid scope ID');
    const existing = await this.transport.read(metaPath(kind, name));
    if (existing) throw new ContentError('ALREADY_EXISTS', `${kind}/${name} already exists`);
    const endpoint = kind === 'pages' ? endpointSpecOf(doc)?.kind : undefined;
    const meta: IContentMeta = { scopeId, accessVersion: 1, live: null, versions: {}, ...(type ? { type } : {}), ...(endpoint ? { endpoint } : {}) };
    await this.transport.write(metaPath(kind, name), meta);
    return this.putFreshDraft(kind, name, doc as object);
  }

  /** Saves a draft, checking optimistic concurrency `seq = stored.seq + 1`. */
  async saveDraft(
    ...args: [kind: TContentKind, name: string, id: string, doc: unknown]
  ): Promise<void> {
    const [kind, name, id, doc] = args;
    await this.requireUnlocked(kind, name);
    const stored = await this.transport.read(draftPath(kind, name, id));
    const rejection = stored == null
      ? `${kind}/${name} draft ${id} is gone (discarded or published)`
      : draftRejection(stored, doc);
    if (rejection) throw new ContentError('CONFLICT', rejection);
    try {
      await this.transport.write(draftPath(kind, name, id), doc);
    } catch (caught) {
      if (caught instanceof ContentTransportError && caught.status === 412) {
        throw new ContentError('CONFLICT', `${kind}/${name} draft ${id}: ${caught.message}`);
      }
      throw caught;
    }
  }

  /** copies a PUBLISHED version (default: live) into a fresh draft */
  async createDraft(kind: TContentKind, name: string, fromRev?: number): Promise<{ id: string; doc: unknown }> {
    const meta = await this.requireUnlocked(kind, name);
    const sourceRev = fromRev ?? meta.live;
    if (sourceRev == null || !meta.versions[String(sourceRev)]) {
      throw new ContentError('NO_REVISION', `${kind}/${name} has no published revision ${sourceRev ?? '(none)'}`);
    }
    const source = await this.transport.read(versionPath(kind, name, sourceRev));
    if (source == null) {
      throw new ContentError('NO_REVISION', `${kind}/${name} revision ${sourceRev} file is missing`);
    }
    return this.putDraft(kind, name, { ...source, baseRev: sourceRev });
  }

  /** Writes the given doc as a new draft under a fresh identity (conflict-fork path). */
  async forkDraft(kind: TContentKind, name: string, doc: unknown): Promise<{ id: string; doc: unknown }> {
    await this.requireUnlocked(kind, name);
    return this.putDraft(kind, name, doc as object);
  }

  /** Promotes a draft into the next published version; `title` names the publication if given. */
  async publish(
    ...args: [kind: TContentKind, name: string, draftId: string, title?: string, rootsOptions?: IRootsEntryOptions]
  ): Promise<number> {
    const [kind, name, draftId, title, rootsOptions] = args;
    const meta = await this.requireUnlocked(kind, name);
    const { doc } = await this.loadDraft(kind, name, draftId);
    if (kind === 'pages') await this.refuseFrozenRoute(name, (doc as { pattern?: unknown }).pattern);
    const rev = (maxRevision(meta) ?? 0) + 1;
    const published = publishedFormOf(doc as object);
    const bytes = new TextEncoder().encode(JSON.stringify(published)).length;
    if (bytes > MAX_PUBLISHED_BYTES) {
      throw new ContentError('TOO_LARGE', `${kind}/${name}: the page is ${Math.ceil(bytes / 1024)} KiB — a published page may be at most ${MAX_PUBLISHED_BYTES / 1024} KiB; split it into several pages`);
    }
    await this.transport.write(versionPath(kind, name, rev), published);
    const versions: Record<string, TRevisionStatus> = { ...meta.versions, [String(rev)]: 'published' };
    if (meta.live != null && meta.live !== rev) versions[String(meta.live)] = 'archived';
    const named = revisionTitleOf(title);
    const names = named ? { ...meta.names, [String(rev)]: named } : meta.names;
    await this.transport.write(metaPath(kind, name), { ...meta, live: rev, versions, ...(names ? { names } : {}) });
    await this.transport.delete(draftPath(kind, name, draftId));
    if (kind === 'pages') {
      const { pattern } = doc as { pattern?: unknown };
      await this.sync.syncMarkers(name, { pattern, rev });
      if (typeof pattern === 'string') await this.sync.clearGone(pattern);
    }
    await this.sync.syncRoots(kind, name, rootsEntryOf(kind, published, rootsOptions));
    await this.sync.markGeneration();
    return rev;
  }

  /** Marks a new generation without publishing so live readers reload cleanly. */
  refreshLiveSite(): Promise<boolean> {
    return this.sync.markGeneration();
  }

  async discardDraft(kind: TContentKind, name: string, id: string): Promise<void> {
    await this.meta(kind, name);
    await this.transport.delete(draftPath(kind, name, id));
  }

  /** removes the entity with its whole history (the provider deletes the entity folder) */
  async delete(kind: TContentKind, name: string): Promise<void> {
    const meta = await this.requireUnlocked(kind, name);
    let gone: string | null = null;
    if (kind === 'pages' && meta.live != null) {
      const live = (await this.transport.read(versionPath(kind, name, meta.live))) as { pattern?: unknown } | null;
      if (typeof live?.pattern === 'string') gone = live.pattern;
    }
    await this.transport.delete(entityPath(kind, name));
    if (kind === 'pages') {
      await this.sync.syncMarkers(name, null);
      if (gone !== null) await this.sync.markGoneIfUnheld(gone);
    }
    await this.sync.syncRoots(kind, name, null);
    await this.sync.markGeneration();
  }

  private async requireUnlocked(kind: TContentKind, name: string): Promise<IContentMeta> {
    const meta = await this.meta(kind, name);
    if (meta.locked) throw new ContentError('LOCKED', `${kind}/${name} belongs to the platform and cannot be changed`);
    return meta;
  }

  private async refuseFrozenRoute(name: string, pattern: unknown): Promise<void> {
    const holder = await this.sync.findLockedRouteHolder(name, pattern);
    if (holder) throw new ContentError('LOCKED', `${String(pattern)} belongs to the platform's page ${holder}`);
  }

  async meta(kind: TContentKind, name: string): Promise<IContentMeta> {
    const meta = (await this.transport.read(metaPath(kind, name))) as IContentMeta | null;
    if (!meta) throw new ContentError('NOT_FOUND', `${kind}/${name} does not exist`);
    if (!ProjectAllowances.isId(meta.scopeId) || !Number.isSafeInteger(meta.accessVersion) || meta.accessVersion < 1) {
      throw new ContentError('CONFLICT', `${kind}/${name} needs an explicit resource scope migration`);
    }
    return meta;
  }

  private putFreshDraft(kind: TContentKind, name: string, doc: object): Promise<string> {
    return this.putDraft(kind, name, doc).then(({ id }) => id);
  }

  private async putDraft(kind: TContentKind, name: string, doc: object): Promise<{ id: string; doc: unknown }> {
    const id = crypto.randomUUID();
    const stamped = { ...doc, seq: 1, createdAt: new Date().toISOString(), title: draftTitleOf(id) };
    await this.transport.write(draftPath(kind, name, id), stamped);
    return { id, doc: stamped };
  }
}
