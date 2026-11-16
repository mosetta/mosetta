// the narrow `@mosetta/content/paths` entry, not the package barrel: the router monolith should
// receive the key grammar, not the content model/repository/schemas
import { CONFIG_PATH, GENERATION_PATH, GONE_PREFIX, parseGoneKey, PUBLISHED_PREFIX, parsePublishedKey, sortRoutes, versionPath } from '@mosetta/content/paths';
import { DEFAULT_LANGUAGES, parseLanguages } from '@mosetta/content/i18n';
import type { ILanguages } from '@mosetta/content/i18n';
import type { IPublishedRoute } from '@mosetta/content/paths';
import { contentPrefabLoader, projectNamespaceOf } from '@mosetta/content/units';
import { EMPTY_ROOTS, parseRoots, ROOTS_PATH } from '@mosetta/content/roots';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import type { IUnitSource } from '@mosetta/content/units';
import type { IPageMeta } from '@mosetta/content/articleLists';
import { StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IBlueprint } from './types';

/**
 * Published pages from the CONTENT STORE.
 *
 * The route table is a LISTING of publish markers `pages/published/…`: the route is encoded in
 * the key, so one `list` yields everything needed for matching, and no documents are read.
 * There is deliberately no index: it would have to be updated on every publish and would need
 * concurrent-publish race handling.
 *
 * Transport is the `content` provider from the context PROJECTION: in prod, publishing puts real
 * markers into the bucket; dev synthesizes the same listing from metas. FRESHNESS is the content's
 * generation marker (`refresh`, once per request): while it stays the same, the route table, the
 * config and the project's prefabs are kept — one conditional request instead of a listing, a
 * config read and two reads per prefab; a store without a marker (dev) is read anew every request.
 * Kept no longer than `PIN_MAX_MS` whatever the marker says — a writer that forgot it is seen then.
 * No provider with `list` — the repository honestly returns an empty table (the fallback branch
 * is chosen upstream — same mechanics as the SPA router's pages.json). A revision document is
 * immutable (published/archived), so it is cached forever — keyed `<name>@<rev>`.
 */
/** how long what was read is kept on the marker's word alone */
const PIN_MAX_MS = 60_000;

/**
 * How much published JSON the repository keeps of revision documents, least recently used out
 * first. A site isolate lives long and reads many pages (a crawler reads them all); without a
 * bound every revision ever read stayed, until the isolate ran out of memory. A document larger
 * than half of it is read anew each time rather than pushing everything else out.
 */
export const DOCS_BUDGET_BYTES = 8 * 1024 * 1024;
/** a map that forgets its oldest entry past `max` */
function bounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}

/** how many page metas (what an article list shows of a page) are kept */
const METAS_MAX = 4096;
/**
 * How long a vouched generation keeps what was read: the safety net for a store changed without
 * a new marker (a hand edit, a writer that failed to mark) — the same bound as a render kept at
 * the edge.
 */
const VOUCH_MAX_MS = 600_000;

/** Cached public values for one project. Contains no RPC stubs or in-flight I/O. */
export class PublishedBlueprintCache {
  listing: { at: number; routes: readonly IPublishedRoute[] } | null = null;

  readonly docs = new Map<string, { doc: IBlueprint; bytes: number }>();

  docsBytes = 0;

  /** a page's own words, by `<name>@<rev>` — kept apart from the document they came from */
  readonly metas = new Map<string, IPageMeta | null>();

  /** the JSON size of a revision document, by `<name>@<rev>` — what a cache of pages weighs them by */
  readonly sizes = new Map<string, number>();

  langs: { at: number; languages: ILanguages; namespace: string | null } | null = null;

  goneListing: { at: number; patterns: readonly string[] } | null = null;

  // the project's prefabs as READ — values, never another request's promise in flight (its I/O
  // dies with that request, and a waiter would hang)
  readonly prefabs = new Map<string, IUnitSource | null>();

  rootsFile: { at: number; file: IBlueprintManifest } | null = null;

  /** the generation marker as last seen; null — none (everything is read anew) */
  generation: { tag: string; at: number } | null = null;

  /**
   * Bumped by every drop. A read started before a drop must not land after it: what it read
   * belongs to the generation that was dropped (it is still returned to its own caller).
   */
  round = 0;
}

export class PublishedBlueprints {
  private readonly manager: StoreConnectors;

  private readonly ttlMs: number;

  private readonly cache: PublishedBlueprintCache;

  constructor(opts: { providers: readonly IStoreConnector[]; fetch?: typeof fetch; ttlMs?: number; cache?: PublishedBlueprintCache }) {
    this.manager = new StoreConnectors(opts.providers, opts.fetch);
    this.ttlMs = opts.ttlMs ?? 0;
    this.cache = opts.cache ?? new PublishedBlueprintCache();
  }

  /**
   * The generation as the caller vouches for it on this request — the runner, which asks the
   * marker itself on every request (ADR-0053). The same one keeps everything, for as long as the
   * reader lives; another one drops what the live site was read as. Nothing is asked here.
   * True — it was another generation: what was read is gone.
   */
  vouch(tag: string, now = Date.now()): boolean {
    if (this.cache.generation?.tag === tag && now - this.cache.generation.at < VOUCH_MAX_MS) return false;
    this.drop();
    this.cache.generation = { tag, at: now };
    return true;
  }

  /**
   * Asks whether the live site changed since the last request: the generation marker, conditionally.
   * Changed, unreadable or absent → what was kept is dropped and read anew when asked.
   */
  async refresh(now = Date.now()): Promise<void> {
    const handle = this.manager.pick('content', 'conditionalGet');
    let tag: string | null = null;
    if (handle) {
      try {
        const known = this.cache.generation?.tag ?? null;
        const res = await handle.conditionalGet(GENERATION_PATH, known);
        const etag = res.headers.get('ETag');
        if (res.status === 304 && known) tag = known;
        else if (res.ok && !etag) tag = `body:${await res.text()}`;
        else if (res.ok) tag = etag;
        if (!res.bodyUsed) await res.body?.cancel();
      } catch {
        tag = null;
      }
    }
    const kept = tag !== null && this.cache.generation?.tag === tag && now - this.cache.generation.at < PIN_MAX_MS;
    if (kept) return;
    this.drop();
    this.cache.generation = tag === null ? null : { tag, at: now };
  }

  /** what the live site was read as — all but the revision documents, which never change */
  private drop(): void {
    this.cache.round += 1;
    this.cache.listing = null;
    this.cache.goneListing = null;
    this.cache.langs = null;
    this.cache.rootsFile = null;
    this.cache.prefabs.clear();
  }

  /** what was read is kept: the generation marker vouches for it, or the TTL does */
  private fresh(cached: { at: number } | null, now: number): boolean {
    return cached !== null && (this.cache.generation !== null || (this.ttlMs > 0 && now - cached.at < this.ttlMs));
  }

  /** the route table; while fresh the already-parsed one is returned */
  async routes(now = Date.now()): Promise<readonly IPublishedRoute[]> {
    const round = this.cache.round;
    const cached = this.cache.listing;
    if (this.fresh(cached, now)) return cached!.routes;
    const handle = this.manager.pick('content', 'list');
    if (!handle) return cached?.routes ?? [];
    let objects;
    try {
      objects = await handle.list(PUBLISHED_PREFIX);
    } catch {
      return cached?.routes ?? []; // store unreachable — better the previous table than a crash
    }
    const routes = sortRoutes(
      objects
        .map((o) => parsePublishedKey(o.key.slice(PUBLISHED_PREFIX.length)))
        .filter((r): r is IPublishedRoute => r !== null),
    );
    if (round === this.cache.round) this.cache.listing = { at: now, routes };
    return routes;
  }

  /** the routes of pages deleted while live (`pages/gone/…`), within the same TTL; unreadable → none */
  async gone(now = Date.now()): Promise<readonly string[]> {
    const round = this.cache.round;
    const cached = this.cache.goneListing;
    if (this.fresh(cached, now)) return cached!.patterns;
    const handle = this.manager.pick('content', 'list');
    if (!handle) return [];
    let patterns: string[];
    try {
      patterns = (await handle.list(GONE_PREFIX))
        .map((o) => parseGoneKey(o.key.slice(GONE_PREFIX.length)))
        .filter((p): p is string => p !== null);
    } catch {
      return cached?.patterns ?? [];
    }
    if (round === this.cache.round) this.cache.goneListing = { at: now, patterns };
    return patterns;
  }

  /** the project's languages (content `config.json`); unreadable → the single default, within the same TTL */
  async languages(now = Date.now()): Promise<ILanguages> {
    return (await this.config(now)).languages;
  }

  /**
   * The project's roots (`roots.json`, ADR-0052): what every published page and prefab needs of
   * the code — the site isolate's module set starts from it. Unreadable or absent → no entry
   * (the set is learned by recomposition instead), within the same freshness as the routes.
   */
  async roots(now = Date.now()): Promise<IBlueprintManifest> {
    const round = this.cache.round;
    const cached = this.cache.rootsFile;
    if (this.fresh(cached, now)) return cached!.file;
    const handle = this.manager.pick('content', 'get');
    if (!handle) return EMPTY_ROOTS;
    let file = cached?.file ?? EMPTY_ROOTS;
    try {
      const res = await handle.get(ROOTS_PATH);
      file = res.ok ? parseRoots(await res.json()) : EMPTY_ROOTS;
    } catch { /* store unreachable — the previous answer, same as routes() */ }
    if (round === this.cache.round) this.cache.rootsFile = { at: now, file };
    return file;
  }

  /** the project's own namespace (content `config.json`) — its prefabs come from its content; null — none */
  async namespace(now = Date.now()): Promise<string | null> {
    return (await this.config(now)).namespace;
  }

  private async config(now: number): Promise<{ languages: ILanguages; namespace: string | null }> {
    const round = this.cache.round;
    const cached = this.cache.langs;
    if (this.fresh(cached, now)) return cached!;
    const handle = this.manager.pick('content', 'get');
    if (!handle) return { languages: DEFAULT_LANGUAGES, namespace: null };
    let languages = cached?.languages ?? DEFAULT_LANGUAGES;
    let namespace = cached?.namespace ?? null;
    try {
      const res = await handle.get(CONFIG_PATH);
      const config: unknown = res.ok ? await res.json() : null;
      languages = parseLanguages(config);
      namespace = projectNamespaceOf(config);
    } catch { /* store unreachable — the previous answer, same as routes() */ }
    const read = { at: now, languages, namespace };
    if (round === this.cache.round) this.cache.langs = read;
    return read;
  }

  /** a prefab of the project's own, at its live revision; unpublished or unknown → null */
  async prefab(name: string): Promise<IUnitSource | null> {
    const handle = this.manager.pick('content', 'get');
    if (!handle) return null;
    if (this.cache.generation && this.cache.prefabs.has(name)) return this.cache.prefabs.get(name) ?? null;
    const round = this.cache.round;
    // a failed read throws and is not kept
    const unit = await contentPrefabLoader((key) => handle.get(key))(name);
    if (this.cache.generation && round === this.cache.round) this.cache.prefabs.set(name, unit);
    return unit;
  }

  /**
   * A published page's own words (title, description, cover, date) — what an article list shows.
   * Only the meta is kept: a list of a thousand articles must not keep a thousand documents.
   */
  async meta(name: string, rev: number): Promise<IPageMeta | null> {
    const key = `${name}@${rev}`;
    if (this.cache.metas.has(key)) return this.cache.metas.get(key) ?? null;
    const kept = this.cache.docs.get(key)?.doc;
    const doc = kept ?? (await this.read(name, rev))?.doc ?? null;
    const raw = (doc as { meta?: unknown } | null)?.meta;
    const meta = raw && typeof raw === 'object' ? raw as IPageMeta : null;
    // a revision never changes: its meta is kept (unknown revisions are asked again)
    if (doc) bounded(this.cache.metas, key, meta, METAS_MAX);
    return meta;
  }

  /** a published revision's document — immutable, so kept while the budget allows */
  async doc(name: string, rev: number): Promise<IBlueprint | null> {
    const key = `${name}@${rev}`;
    const known = this.cache.docs.get(key);
    if (known) {
      this.cache.docs.delete(key);
      this.cache.docs.set(key, known);
      return known.doc;
    }
    const read = await this.read(name, rev);
    if (!read) return null;
    if (read.bytes <= DOCS_BUDGET_BYTES / 2) {
      this.cache.docsBytes -= this.cache.docs.get(key)?.bytes ?? 0;
      this.cache.docs.set(key, read);
      this.cache.docsBytes += read.bytes;
      while (this.cache.docsBytes > DOCS_BUDGET_BYTES) {
        const [oldest, entry] = this.cache.docs.entries().next().value!;
        this.cache.docs.delete(oldest);
        this.cache.docsBytes -= entry.bytes;
      }
    }
    return read.doc;
  }

  /** the JSON size of a revision document read before; undefined — not read (or forgotten) */
  sizeOf(name: string, rev: number): number | undefined {
    return this.cache.sizes.get(`${name}@${rev}`);
  }

  private async read(name: string, rev: number): Promise<{ doc: IBlueprint; bytes: number } | null> {
    const handle = this.manager.pick('content', 'get');
    if (!handle) return null;
    const res = await handle.get(versionPath('pages', name, rev));
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const text = await res.text();
    bounded(this.cache.sizes, `${name}@${rev}`, text.length, METAS_MAX);
    return { doc: JSON.parse(text) as IBlueprint, bytes: text.length };
  }
}

