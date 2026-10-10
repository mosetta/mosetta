// the narrow `@mosetta/content/paths` entry, not the package barrel: the router monolith should
// receive the key grammar, not the content model/repository/schemas
import { CONFIG_PATH, GENERATION_PATH, GONE_PREFIX, parseGoneKey, PUBLISHED_PREFIX, parsePublishedKey, sortRoutes, versionPath } from '@mosetta/content/paths';
import { DEFAULT_LANGUAGES, parseLanguages } from '@mosetta/content/i18n';
import type { ILanguages } from '@mosetta/content/i18n';
import type { IPublishedRoute } from '@mosetta/content/paths';
import { contentPrefabLoader, projectNamespaceOf } from '@mosetta/content/units';
import { EMPTY_ROOTS, parseRoots, ROOTS_PATH } from '@mosetta/content/roots';
import type { IRootsFile } from '@mosetta/content/roots';
import type { IUnitSource } from '@mosetta/content/units';
import type { IPageMeta } from '@mosetta/content/articleLists';
import { ProviderManager } from '@mosetta/provider';
import type { IProvider } from '@mosetta/provider';
import type { IPage } from './types';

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

export class PublishedPagesRepository {
  private readonly manager: ProviderManager;

  private readonly ttlMs: number;

  private listing: { at: number; routes: readonly IPublishedRoute[] } | null = null;

  private readonly docs = new Map<string, IPage>();

  private langs: { at: number; languages: ILanguages; namespace: string | null } | null = null;

  private goneListing: { at: number; patterns: readonly string[] } | null = null;

  private readonly prefabs = new Map<string, Promise<IUnitSource | null>>();

  private rootsFile: { at: number; file: IRootsFile } | null = null;

  /** the generation marker as last seen; null — none (everything is read anew) */
  private generation: { tag: string; at: number } | null = null;

  constructor(opts: { providers: readonly IProvider[]; fetch?: typeof fetch; ttlMs?: number }) {
    this.manager = new ProviderManager(opts.providers, opts.fetch);
    this.ttlMs = opts.ttlMs ?? 0;
  }

  /**
   * The generation as the caller vouches for it on this request — the runner, which asks the
   * marker itself on every request (ADR-0053). The same one keeps everything, for as long as the
   * reader lives; another one drops what the live site was read as. Nothing is asked here.
   * True — it was another generation: what was read is gone.
   */
  vouch(tag: string, now = Date.now()): boolean {
    if (this.generation?.tag === tag) return false;
    this.drop();
    this.generation = { tag, at: now };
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
        const known = this.generation?.tag ?? null;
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
    const kept = tag !== null && this.generation?.tag === tag && now - this.generation.at < PIN_MAX_MS;
    if (kept) return;
    this.drop();
    this.generation = tag === null ? null : { tag, at: now };
  }

  /** what the live site was read as — all but the revision documents, which never change */
  private drop(): void {
    this.listing = null;
    this.goneListing = null;
    this.langs = null;
    this.rootsFile = null;
    this.prefabs.clear();
  }

  /** what was read is kept: the generation marker vouches for it, or the TTL does */
  private fresh(cached: { at: number } | null, now: number): boolean {
    return cached !== null && (this.generation !== null || (this.ttlMs > 0 && now - cached.at < this.ttlMs));
  }

  /** the route table; while fresh the already-parsed one is returned */
  async routes(now = Date.now()): Promise<readonly IPublishedRoute[]> {
    const cached = this.listing;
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
    this.listing = { at: now, routes };
    return routes;
  }

  /** the routes of pages deleted while live (`pages/gone/…`), within the same TTL; unreadable → none */
  async gone(now = Date.now()): Promise<readonly string[]> {
    const cached = this.goneListing;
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
    this.goneListing = { at: now, patterns };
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
  async roots(now = Date.now()): Promise<IRootsFile> {
    const cached = this.rootsFile;
    if (this.fresh(cached, now)) return cached!.file;
    const handle = this.manager.pick('content', 'get');
    if (!handle) return EMPTY_ROOTS;
    let file = cached?.file ?? EMPTY_ROOTS;
    try {
      const res = await handle.get(ROOTS_PATH);
      file = res.ok ? parseRoots(await res.json()) : EMPTY_ROOTS;
    } catch { /* store unreachable — the previous answer, same as routes() */ }
    this.rootsFile = { at: now, file };
    return file;
  }

  /** the project's own namespace (content `config.json`) — its prefabs come from its content; null — none */
  async namespace(now = Date.now()): Promise<string | null> {
    return (await this.config(now)).namespace;
  }

  private async config(now: number): Promise<{ languages: ILanguages; namespace: string | null }> {
    const cached = this.langs;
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
    this.langs = { at: now, languages, namespace };
    return this.langs;
  }

  /** a prefab of the project's own, at its live revision; unpublished or unknown → null */
  async prefab(name: string): Promise<IUnitSource | null> {
    const handle = this.manager.pick('content', 'get');
    if (!handle) return null;
    let pending = this.generation ? this.prefabs.get(name) : undefined;
    if (!pending) {
      pending = contentPrefabLoader((key) => handle.get(key))(name);
      this.prefabs.set(name, pending);
      // a failed read is not kept
      pending.catch(() => this.prefabs.delete(name));
    }
    return pending;
  }

  /** a published page's own words (title, description, cover, date) — what an article list shows */
  async meta(name: string, rev: number): Promise<IPageMeta | null> {
    const doc = await this.doc(name, rev);
    const meta = (doc as { meta?: unknown } | null)?.meta;
    return meta && typeof meta === 'object' ? meta : null;
  }

  /** a published revision's document — immutable, so fetched exactly once */
  async doc(name: string, rev: number): Promise<IPage | null> {
    const key = `${name}@${rev}`;
    const known = this.docs.get(key);
    if (known) return known;
    const handle = this.manager.pick('content', 'get');
    if (!handle) return null;
    const res = await handle.get(versionPath('pages', name, rev));
    if (!res.ok) return null;
    const doc = (await res.json()) as IPage;
    this.docs.set(key, doc);
    return doc;
  }
}
