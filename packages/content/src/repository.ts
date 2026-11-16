import { ProjectAllowances } from '@mosetta/server-action/access';
// The content state machine over a content transport, on TWO axes:
//   drafts/<id>  ──publish──▶ versions/<n> published (= live, exactly one) ──next publish──▶ archived
// Versions are immutable publish history; drafts are a flat set of working copies under random
// ids, listed by prefix and NEVER recorded in the meta (a meta entry per draft would make the
// meta a shared write hotspot between concurrent editors). Every mutation here checks the meta
// or the stored draft first, and the dev provider independently enforces the same rules on its
// side of the trust boundary.
import { DiInject, DiService, SingleDiToken } from '@mosetta/di';
import {
  ContentKind,
  IContentEntity,
  IContentMeta,
  IDraftSummary,
  ILoadedContent,
  ILoadedDraft,
  maxRevision,
  PrefabType,
  publishedFormOf,
  RevisionStatus,
} from './model';
import { draftPath, draftsPrefix, entityPath, GENERATION_PATH, goneKey, listPrefix, metaPath, parsePublishedKey, PUBLISHED_PREFIX, publishedKey, underFrozenRoute, versionPath } from './paths';
import { EMPTY_ROOTS, parseRoots, ROOTS_PATH, rootsEntryOf, withRootsEntry } from './roots';
import { endpointSpecOf } from './endpoints';
import type { IRootsEntry, IBlueprintManifest } from './roots';
import { CONTENT_TRANSPORT_TOKEN, ContentTransportError } from './transport';
import { draftRejection } from './policy';
import { draftTitleOf, revisionTitleOf } from './names';
// import type: the name sits in a DECORATED signature — emitDecoratorMetadata under
// isolatedModules refuses a value-import there (TS1272); di uses explicit tokens, no metadata
import type { IContentTransport } from './transport';

export type ContentErrorCode = 'NOT_FOUND' | 'ALREADY_EXISTS' | 'NO_REVISION' | 'NO_DRAFT' | 'CONFLICT' | 'MEDIA' | 'LOCKED' | 'TOO_LARGE';

/**
 * The largest document that may be PUBLISHED, as JSON. A site renders its pages in one isolate of
 * about 128 MB: a document of 6 MB (30 000 nodes) took 5–6 s to render, one of 12 MB ran the
 * isolate out of memory every other request. A draft may grow past it; publishing it is refused.
 */
export const MAX_PUBLISHED_BYTES = 4 * 1024 * 1024;

export class ContentError extends Error {
  constructor(
    readonly code: ContentErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const CONTENT_REPOSITORY_TOKEN = new SingleDiToken<ContentRepository>('CONTENT_REPOSITORY_TOKEN');

@DiService(CONTENT_REPOSITORY_TOKEN)
export class ContentRepository {
  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN)
    private readonly transport: IContentTransport,
  ) {}

  /** every entity with its meta and drafts — the entities read side by side, not one after another */
  async list(kind: ContentKind): Promise<IContentEntity[]> {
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
  async listDrafts(kind: ContentKind, name: string): Promise<IDraftSummary[]> {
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
  async livePatterns(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const key of await this.transport.keys(PUBLISHED_PREFIX)) {
      const route = parsePublishedKey(key.slice(PUBLISHED_PREFIX.length));
      if (route) out.set(route.name, route.pattern);
    }
    return out;
  }

  /** rev omitted → live; only published/archived versions live on this axis */
  async load<TDoc>(kind: ContentKind, name: string, rev?: number): Promise<ILoadedContent<TDoc>> {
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

  async loadDraft<TDoc>(kind: ContentKind, name: string, id: string): Promise<ILoadedDraft<TDoc>> {
    await this.meta(kind, name);
    const doc = await this.transport.read(draftPath(kind, name, id));
    if (doc == null) throw new ContentError('NO_DRAFT', `${kind}/${name} has no draft ${id}`);
    return { name, id, doc: doc as TDoc };
  }

  /** creates the entity: an empty publish history and the given doc as its first draft */
  async create(kind: ContentKind, name: string, doc: unknown, scopeId: string, type?: PrefabType): Promise<string> {
    if (!ProjectAllowances.isId(scopeId)) throw new ContentError('CONFLICT', 'a new resource requires a valid scope ID');
    const existing = await this.transport.read(metaPath(kind, name));
    if (existing) throw new ContentError('ALREADY_EXISTS', `${kind}/${name} already exists`);
    // an address is one for good: the listing tells it from a page by its meta
    const endpoint = kind === 'pages' ? endpointSpecOf(doc)?.kind : undefined;
    const meta: IContentMeta = { scopeId, accessVersion: 1, live: null, versions: {}, ...(type ? { type } : {}), ...(endpoint ? { endpoint } : {}) };
    // meta first: the provider's enforcement admits draft writes only for entities it knows
    await this.transport.write(metaPath(kind, name), meta);
    return this.putFreshDraft(kind, name, doc as object);
  }

  /**
   * The save is the CONFLICT gate: the doc must carry `seq = stored.seq + 1`. Checked HERE, before
   * the write, whatever store sits behind the transport: a plain object store (R2 over S3) writes
   * whatever it is given, and only the dev store refused a broken chain itself (412). Without the
   * check a save into a draft discarded or published meanwhile silently brought it back, and two
   * tabs overwrote each other. A draft that is gone answers CONFLICT too — the editor offers to
   * fork the working copy. (Read-then-write: the window between them is the store's to close,
   * with a conditional write, once a transport offers one.)
   */
  async saveDraft(kind: ContentKind, name: string, id: string, doc: unknown): Promise<void> {
    await this.requireUnlocked(kind, name);
    const stored = await this.transport.read(draftPath(kind, name, id));
    const rejection = stored == null
      ? `${kind}/${name} draft ${id} is gone (discarded or published)`
      : draftRejection(stored, doc);
    if (rejection) throw new ContentError('CONFLICT', rejection);
    try {
      await this.transport.write(draftPath(kind, name, id), doc);
    } catch (e) {
      if (e instanceof ContentTransportError && e.status === 412) {
        throw new ContentError('CONFLICT', `${kind}/${name} draft ${id}: ${e.message}`);
      }
      throw e;
    }
  }

  /** copies a PUBLISHED version (default: live) into a fresh draft */
  async createDraft(kind: ContentKind, name: string, fromRev?: number): Promise<{ id: string; doc: unknown }> {
    const meta = await this.requireUnlocked(kind, name);
    const sourceRev = fromRev ?? meta.live;
    if (sourceRev == null || !meta.versions[String(sourceRev)]) {
      throw new ContentError('NO_REVISION', `${kind}/${name} has no published revision ${sourceRev ?? '(none)'}`);
    }
    const source = await this.transport.read(versionPath(kind, name, sourceRev));
    if (source == null) {
      throw new ContentError('NO_REVISION', `${kind}/${name} revision ${sourceRev} file is missing`);
    }
    return this.putDraft(kind, name, { ...(source), baseRev: sourceRev });
  }

  /**
   * Writes the GIVEN doc as a new draft under a fresh identity — the conflict modal's "fork"
   * button: the local working copy (undo stacks and lineage included) survives under its own id.
   */
  async forkDraft(kind: ContentKind, name: string, doc: unknown): Promise<{ id: string; doc: unknown }> {
    await this.requireUnlocked(kind, name);
    return this.putDraft(kind, name, doc as object);
  }

  /**
   * Promotes a draft into the NEXT published version; the previous live becomes archived, the
   * draft is deleted — it has become a version. Working fields (seq, undo stacks, …) are stripped:
   * a published version is pure content.
   */
  /** the draft becomes the next revision; `title` — the name the publication goes by, if any */
  async publish(kind: ContentKind, name: string, draftId: string, title?: string): Promise<number> {
    const meta = await this.requireUnlocked(kind, name);
    const { doc } = await this.loadDraft(kind, name, draftId);
    if (kind === 'pages') await this.refuseFrozenRoute(name, (doc as { pattern?: unknown }).pattern);
    const rev = (maxRevision(meta) ?? 0) + 1;
    const published = publishedFormOf(doc as object);
    const bytes = new TextEncoder().encode(JSON.stringify(published)).length;
    if (bytes > MAX_PUBLISHED_BYTES) {
      throw new ContentError('TOO_LARGE', `${kind}/${name}: the page is ${Math.ceil(bytes / 1024)} KiB — a published page may be at most ${MAX_PUBLISHED_BYTES / 1024} KiB; split it into several pages`);
    }
    // the version file first: the rev is unknown to the meta, so the store admits the write;
    // the meta write below is what makes it immutable
    await this.transport.write(versionPath(kind, name, rev), published);
    const versions: Record<string, RevisionStatus> = { ...meta.versions, [String(rev)]: 'published' };
    if (meta.live != null && meta.live !== rev) versions[String(meta.live)] = 'archived';
    const named = revisionTitleOf(title);
    const names = named ? { ...meta.names, [String(rev)]: named } : meta.names;
    await this.transport.write(metaPath(kind, name), { ...meta, live: rev, versions, ...(names ? { names } : {}) });
    await this.transport.delete(draftPath(kind, name, draftId));
    if (kind === 'pages') {
      const { pattern } = doc as { pattern?: unknown };
      await this.syncMarkers(name, { pattern, rev });
      // the route lives again: it is no longer gone
      if (typeof pattern === 'string') await this.transport.delete(goneKey(pattern));
    }
    await this.syncRoots(kind, name, rootsEntryOf(kind, publishedFormOf(doc as object)));
    await this.markGeneration();
    return rev;
  }

  /**
   * The project's roots (ADR-0052) follow the live site: the entity's entry is set (published) or
   * removed (deleted). A store that keeps no such file — dev derives it — refuses, and that is
   * fine: the file is a hint the site isolate starts from, never what a render depends on.
   */
  private async syncRoots(kind: ContentKind, name: string, entry: IRootsEntry | null): Promise<void> {
    try {
      let stored: unknown;
      try {
        stored = await this.transport.read(ROOTS_PATH);
      } catch {
        return; // the file cannot be read now: left as it is rather than overwritten blind
      }
      // a store without the file yet: the whole live site first — a file naming one entity would
      // tell every site isolate that nothing else is published
      const current = stored == null ? await this.deriveRoots() : parseRoots(stored);
      await this.transport.write(ROOTS_PATH, withRootsEntry(current, kind, name, entry));
    } catch {
      // the store derives the file itself (dev), or refuses it — the hint is not kept here
    }
  }

  /** the roots of the live site as the store holds it: every entity's live revision */
  private async deriveRoots(): Promise<IBlueprintManifest> {
    let file = EMPTY_ROOTS;
    for (const kind of ['pages', 'prefabs'] as const) {
      for (const entity of await this.transport.list(listPrefix(kind))) {
        const meta = await this.transport.read(metaPath(kind, entity)) as IContentMeta | null;
        if (meta?.live == null) continue;
        const doc = await this.transport.read(versionPath(kind, entity, meta.live));
        if (doc != null) file = withRootsEntry(file, kind, entity, rootsEntryOf(kind, doc));
      }
    }
    return file;
  }

  /**
   * The live site changed: a new generation marker (GENERATION_PATH), so readers drop what they
   * kept. A store that keeps none (dev, which reads everything anew anyway) refuses it — no matter.
   */
  private async markGeneration(): Promise<boolean> {
    try {
      await this.transport.write(GENERATION_PATH, { at: new Date().toISOString(), id: crypto.randomUUID() });
      return true;
    } catch {
      return false; // no marker kept — readers read anew on every request
    }
  }

  /**
   * A new generation marker without a publish: whatever readers kept of the live site — a page's
   * render, the route table, the site's isolate — is read anew. The remedy for a change made to
   * the store by hand. False — the store keeps no marker (dev): nothing is kept there anyway.
   */
  refreshLiveSite(): Promise<boolean> {
    return this.markGeneration();
  }

  /**
   * The route table is a listing of publish MARKERS (`pages/published/<pattern>~<name>~<rev>`,
   * see paths.ts): the live revision of a page owns exactly one. The new marker lands before the
   * stale ones go, so a concurrent request never sees the page routeless. A store that derives
   * the listing itself (dev) treats these writes as no-ops.
   */
  private async syncMarkers(name: string, live: { pattern: unknown; rev: number } | null): Promise<void> {
    const wanted = live && typeof live.pattern === 'string' ? `${PUBLISHED_PREFIX}${publishedKey({ pattern: live.pattern, name, rev: live.rev })}` : null;
    if (wanted) await this.transport.write(wanted, {});
    const stale = (await this.transport.keys(PUBLISHED_PREFIX))
      .filter((key) => key !== wanted && parsePublishedKey(key.slice(PUBLISHED_PREFIX.length))?.name === name);
    for (const key of stale) await this.transport.delete(key);
  }

  async discardDraft(kind: ContentKind, name: string, id: string): Promise<void> {
    await this.meta(kind, name);
    await this.transport.delete(draftPath(kind, name, id));
  }

  /** removes the entity with its whole history (the provider deletes the entity folder) */
  async delete(kind: ContentKind, name: string): Promise<void> {
    const meta = await this.requireUnlocked(kind, name);
    // a LIVE page leaves its route GONE — unless another live page answers at it
    let gone: string | null = null;
    if (kind === 'pages' && meta.live != null) {
      const live = (await this.transport.read(versionPath(kind, name, meta.live))) as { pattern?: unknown } | null;
      if (typeof live?.pattern === 'string') gone = live.pattern;
    }
    await this.transport.delete(entityPath(kind, name));
    if (kind === 'pages') {
      await this.syncMarkers(name, null);
      if (gone !== null) {
        const heldElsewhere = (await this.transport.keys(PUBLISHED_PREFIX))
          .some((key) => parsePublishedKey(key.slice(PUBLISHED_PREFIX.length))?.pattern === gone);
        if (!heldElsewhere) await this.transport.write(goneKey(gone), {});
      }
    }
    await this.syncRoots(kind, name, null);
    await this.markGeneration();
  }

  /** the meta of an entity the editors may change — a frozen one answers LOCKED */
  private async requireUnlocked(kind: ContentKind, name: string): Promise<IContentMeta> {
    const meta = await this.meta(kind, name);
    if (meta.locked) throw new ContentError('LOCKED', `${kind}/${name} belongs to the platform and cannot be changed`);
    return meta;
  }

  /**
   * A frozen page's route is its own: another page publishing at it — or anywhere under it, when
   * the frozen page answers for a subtree (underFrozenRoute) — would take its place.
   */
  private async refuseFrozenRoute(name: string, pattern: unknown): Promise<void> {
    if (typeof pattern !== 'string') return;
    const holders = (await this.transport.keys(PUBLISHED_PREFIX))
      .map((key) => parsePublishedKey(key.slice(PUBLISHED_PREFIX.length)))
      .filter((route) => route !== null && route.name !== name && underFrozenRoute(pattern, route.pattern));
    for (const route of holders) {
      const meta = (await this.transport.read(metaPath('pages', route!.name))) as IContentMeta | null;
      if (meta?.locked) throw new ContentError('LOCKED', `${pattern} belongs to the platform's page ${route!.name}`);
    }
  }

  async meta(kind: ContentKind, name: string): Promise<IContentMeta> {
    const meta = (await this.transport.read(metaPath(kind, name))) as IContentMeta | null;
    if (!meta) throw new ContentError('NOT_FOUND', `${kind}/${name} does not exist`);
    if (!ProjectAllowances.isId(meta.scopeId) || !Number.isSafeInteger(meta.accessVersion) || meta.accessVersion < 1) {
      throw new ContentError('CONFLICT', `${kind}/${name} needs an explicit resource scope migration`);
    }
    return meta;
  }

  /** a fresh draft from a doc that carries no lineage of its own */
  private putFreshDraft(kind: ContentKind, name: string, doc: object): Promise<string> {
    return this.putDraft(kind, name, doc).then(({ id }) => id);
  }

  /**
   * Stamps a fresh identity and chain start (random id — creation needs no coordination), and a
   * NAME of two words drawn from the id: a draft is known by words, never by its id (a copy of a
   * named draft gets words of its own, so two drafts never go by the same ones by accident)
   */
  private async putDraft(kind: ContentKind, name: string, doc: object): Promise<{ id: string; doc: unknown }> {
    const id = crypto.randomUUID();
    const stamped = { ...doc, seq: 1, createdAt: new Date().toISOString(), title: draftTitleOf(id) };
    await this.transport.write(draftPath(kind, name, id), stamped);
    return { id, doc: stamped };
  }
}
