// the narrow `@distrojs/content/paths` entry, not the package barrel: the router monolith should
// receive the key grammar, not the content model/repository/schemas
import { CONFIG_PATH, GONE_PREFIX, parseGoneKey, PUBLISHED_PREFIX, parsePublishedKey, sortRoutes, versionPath } from '@distrojs/content/paths';
import { DEFAULT_LANGUAGES, parseLanguages } from '@distrojs/content/i18n';
import type { ILanguages } from '@distrojs/content/i18n';
import type { IPublishedRoute } from '@distrojs/content/paths';
import type { IModuleTreeNodeDoc } from '@distrojs/content/units';
import type { IPageMeta } from '@distrojs/content/articleLists';
import { ProviderManager } from '@distrojs/provider';
import type { IProvider } from '@distrojs/provider';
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
 * markers into the bucket; dev synthesizes the same listing from metas. Freshness is a short TTL
 * (`ttlMs`, 0 = a fresh listing per request); an S3 listing has no ETag revalidation.
 * No provider with `list` — the repository honestly returns an empty table (the fallback branch
 * is chosen upstream — same mechanics as the SPA router's pages.json). A revision document is
 * immutable (published/archived), so it is cached forever — keyed `<name>@<rev>`.
 */
export class PublishedPagesRepository {
  private readonly manager: ProviderManager;

  private readonly ttlMs: number;

  private listing: { at: number; routes: readonly IPublishedRoute[] } | null = null;

  private readonly docs = new Map<string, IPage>();

  private langs: { at: number; languages: ILanguages } | null = null;

  private goneListing: { at: number; patterns: readonly string[] } | null = null;

  constructor(opts: { providers: readonly IProvider[]; fetch?: typeof fetch; ttlMs?: number }) {
    this.manager = new ProviderManager(opts.providers, opts.fetch);
    this.ttlMs = opts.ttlMs ?? 0;
  }

  /** the route table; within the TTL the already-parsed one is returned */
  async routes(now = Date.now()): Promise<readonly IPublishedRoute[]> {
    const cached = this.listing;
    if (cached && this.ttlMs > 0 && now - cached.at < this.ttlMs) return cached.routes;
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
    if (cached && this.ttlMs > 0 && now - cached.at < this.ttlMs) return cached.patterns;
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
    const cached = this.langs;
    if (cached && this.ttlMs > 0 && now - cached.at < this.ttlMs) return cached.languages;
    const handle = this.manager.pick('content', 'get');
    if (!handle) return DEFAULT_LANGUAGES;
    let languages = cached?.languages ?? DEFAULT_LANGUAGES;
    try {
      const res = await handle.get(CONFIG_PATH);
      languages = res.ok ? parseLanguages(await res.json()) : DEFAULT_LANGUAGES;
    } catch { /* store unreachable — the previous answer, same as routes() */ }
    this.langs = { at: now, languages };
    return languages;
  }

  /**
   * A LAYOUT: the live revision of the page `name`, found in the same route table (a layout is
   * a published page like any other). Unpublished or unknown → null, and the embedding page
   * renders without its frame.
   */
  async unit(name: string): Promise<{ root: IModuleTreeNodeDoc; rev: number } | null> {
    const route = (await this.routes()).find((r) => r.name === name);
    if (!route) return null;
    const doc = await this.doc(name, route.rev);
    return doc ? { root: doc as unknown as IModuleTreeNodeDoc, rev: route.rev } : null;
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
