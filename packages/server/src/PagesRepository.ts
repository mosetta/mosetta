import { EMPTY_SITE_MANIFEST, MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import type { ISiteManifest, ISiteManifestConfig, ISiteManifestRoute } from '@mosetta/content/manifest';
import { versionPath } from '@mosetta/content/paths';
import { parseLanguages } from '@mosetta/content/i18n';
import type { ILanguages } from '@mosetta/content/i18n';
import { manifestPrefabLoader, projectNamespaceOf } from '@mosetta/content/units';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import type { IUnitSource } from '@mosetta/content/units';
import type { IPageMeta } from '@mosetta/content/articleLists';
import { StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IBlueprint } from './types';

/**
 * Published pages from the CONTENT STORE.
 *
 * The site's entire public index lives in one atomic `manifest.json`: routes (each pointing at an
 * immutable `blobs/<sha256>.json` or dev `versions/<rev>.json`), gone patterns, live prefabs,
 * roots, config, and icon pointer. A warm request costs one conditional GET of `manifest.json`
 * (`304`); a new manifest drops cached prefabs while keeping immutable document blobs bounded by
 * `DOCS_BUDGET_BYTES`.
 */

/** how long what was read is kept on the manifest ETag alone */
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
 * a new marker — the same bound as a render kept at the edge.
 */
const VOUCH_MAX_MS = 600_000;

/** parse languages from manifest.config (supports both `string[]` and `{ languages, defaultLanguage }`) */
function languagesOfConfig(config: ISiteManifestConfig): ILanguages {
  return Array.isArray(config.languages) ? parseLanguages(config) : parseLanguages(config.languages);
}

/** Cached public values for one project. Contains no RPC stubs or in-flight I/O. */
export class PublishedBlueprintCache {
  manifest: { at: number; value: ISiteManifest } | null = null;

  readonly docs = new Map<string, { doc: IBlueprint; bytes: number }>();

  docsBytes = 0;

  /** a page's own words, by blob key — kept apart from the document they came from */
  readonly metas = new Map<string, IPageMeta | null>();

  /** the JSON size of a revision document, by blob key — what a cache of pages weighs them by */
  readonly sizes = new Map<string, number>();

  // the project's prefabs as READ — values, never another request's promise in flight (its I/O
  // dies with that request, and a waiter would hang)
  readonly prefabs = new Map<string, IUnitSource | null>();

  /** the manifest ETag / vouched generation tag as last seen; null — none (everything is read anew) */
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

  /** manifest already loaded by `refresh()` during this request (even without an ETag) */
  private freshForRequest = false;

  /** deduplicates concurrent `loadManifest()` calls within this single request */
  private inflightManifest: { round: number; promise: Promise<ISiteManifest> } | null = null;

  constructor(opts: { providers: readonly IStoreConnector[]; fetch?: typeof fetch; ttlMs?: number; cache?: PublishedBlueprintCache }) {
    this.manager = new StoreConnectors(opts.providers, opts.fetch);
    this.ttlMs = opts.ttlMs ?? 0;
    this.cache = opts.cache ?? new PublishedBlueprintCache();
  }

  /**
   * The generation as the caller vouches for it on this request — the runner, which asks the
   * manifest itself on every request (ADR-0053). The same one keeps everything, for as long as the
   * reader lives; another one drops what the live site was read as. Nothing is asked here.
   * True — it was another generation: what was read is gone.
   */
  vouch(tag: string, now = Date.now()): boolean {
    this.freshForRequest = false;
    if (this.cache.generation?.tag === tag && now - this.cache.generation.at < VOUCH_MAX_MS) return false;
    this.drop();
    this.cache.generation = { tag, at: now };
    return true;
  }

  /**
   * Asks whether the live site changed since the last request: one conditional GET of
   * `manifest.json`. `304` keeps the cached manifest and prefabs; `200` replaces them in one shot.
   */
  async refresh(now = Date.now()): Promise<void> {
    this.freshForRequest = false;
    const handle = this.manager.pick('content', 'conditionalGet');
    if (!handle) {
      this.drop();
      this.cache.generation = null;
      return;
    }
    const known = this.cache.generation;
    const canRevalidate = known !== null && this.cache.manifest !== null && now - known.at < PIN_MAX_MS;
    try {
      const res = await handle.conditionalGet(MANIFEST_PATH, canRevalidate ? known.tag : null);
      if (res.status === 304 && canRevalidate) {
        await res.body?.cancel();
        return;
      }
      if (res.status === 404) {
        await res.body?.cancel();
        this.drop();
        this.cache.manifest = { at: now, value: EMPTY_SITE_MANIFEST };
        this.cache.generation = null;
        this.freshForRequest = true;
        return;
      }
      if (!res.ok) {
        await res.body?.cancel();
        this.cache.generation = null;
        return;
      }
      const etag = res.headers.get('ETag');
      const parsed = parseSiteManifest(await res.json());
      if (!parsed) {
        this.cache.generation = null;
        return;
      }
      if (etag !== null && canRevalidate && known.tag === etag) return;
      this.drop();
      this.cache.manifest = { at: now, value: parsed };
      this.cache.generation = etag !== null ? { tag: etag, at: now } : null;
      this.freshForRequest = true;
    } catch {
      this.cache.generation = null;
    }
  }

  /** what the live site was read as — all but the immutable document blobs, which never change */
  private drop(): void {
    this.cache.round += 1;
    this.cache.manifest = null;
    this.cache.prefabs.clear();
    this.inflightManifest = null;
  }

  /** what was read is kept: the manifest ETag/generation vouches for it, or the TTL does */
  private fresh(cached: { at: number } | null, now: number): boolean {
    return cached !== null && (this.cache.generation !== null || (this.ttlMs > 0 && now - cached.at < this.ttlMs));
  }

  private loadManifest(now: number): Promise<ISiteManifest> {
    if (this.freshForRequest && this.cache.manifest !== null) return Promise.resolve(this.cache.manifest.value);
    if (this.fresh(this.cache.manifest, now)) return Promise.resolve(this.cache.manifest!.value);
    const round = this.cache.round;
    if (this.inflightManifest && this.inflightManifest.round === round) return this.inflightManifest.promise;
    const handle = this.manager.pick('content', 'get');
    if (!handle) return Promise.resolve(this.cache.manifest?.value ?? EMPTY_SITE_MANIFEST);
    const fallback = this.cache.manifest?.value ?? EMPTY_SITE_MANIFEST;
    const promise = (async (): Promise<ISiteManifest> => {
      try {
        const res = await handle.get(MANIFEST_PATH);
        let parsed: ISiteManifest;
        if (res.status === 404) {
          await res.body?.cancel();
          parsed = EMPTY_SITE_MANIFEST;
        } else if (res.ok) {
          parsed = parseSiteManifest(await res.json()) ?? fallback;
        } else {
          await res.body?.cancel();
          return fallback;
        }
        if (round === this.cache.round) this.cache.manifest = { at: now, value: parsed };
        return parsed;
      } catch {
        return fallback; // store unreachable — better the previous manifest than a crash
      }
    })().finally(() => {
      if (this.inflightManifest?.promise === promise) this.inflightManifest = null;
    });
    this.inflightManifest = { round, promise };
    return promise;
  }

  /** the route table; while fresh the already-parsed one is returned */
  async routes(now = Date.now()): Promise<readonly ISiteManifestRoute[]> {
    return (await this.loadManifest(now)).routes;
  }

  /** the routes of pages deleted while live, from the manifest */
  async gone(now = Date.now()): Promise<readonly string[]> {
    return (await this.loadManifest(now)).gone;
  }

  /** the project's languages (manifest config); unreadable → the single default */
  async languages(now = Date.now()): Promise<ILanguages> {
    return languagesOfConfig((await this.loadManifest(now)).config);
  }

  /** the project's roots (ADR-0052), from the manifest */
  async roots(now = Date.now()): Promise<IBlueprintManifest> {
    return (await this.loadManifest(now)).roots;
  }

  /** the project's own namespace (manifest config) — its prefabs come from its content; null — none */
  async namespace(now = Date.now()): Promise<string | null> {
    return projectNamespaceOf((await this.loadManifest(now)).config);
  }

  /** a prefab of the project's own, at its live revision; unpublished or unknown → null */
  async prefab(name: string): Promise<IUnitSource | null> {
    const handle = this.manager.pick('content', 'get');
    if (!handle) return null;
    if (this.cache.generation && this.cache.prefabs.has(name)) return this.cache.prefabs.get(name) ?? null;
    const round = this.cache.round;
    const manifest = await this.loadManifest(Date.now());
    // a failed read throws and is not kept
    const unit = await manifestPrefabLoader(manifest, (key) => handle.get(key))(name);
    if (this.cache.generation && round === this.cache.round) this.cache.prefabs.set(name, unit);
    return unit;
  }

  private docKey(name: string, rev: number, blob?: string): string {
    if (blob) return blob;
    const matched = this.cache.manifest?.value.routes.find((r) => r.name === name && r.rev === rev);
    return matched?.blob ?? versionPath('pages', name, rev);
  }

  /**
   * A published page's own words (title, description, cover, date) — what an article list shows.
   * Only the meta is kept: a list of a thousand articles must not keep a thousand documents.
   */
  async meta(name: string, rev: number, blob?: string): Promise<IPageMeta | null> {
    const key = this.docKey(name, rev, blob);
    if (this.cache.metas.has(key)) return this.cache.metas.get(key) ?? null;
    const kept = this.cache.docs.get(key)?.doc;
    const doc = kept ?? (await this.read(key))?.doc ?? null;
    const raw = (doc as { meta?: unknown } | null)?.meta;
    const meta = raw && typeof raw === 'object' ? raw as IPageMeta : null;
    // a revision never changes: its meta is kept (unknown revisions are asked again)
    if (doc) bounded(this.cache.metas, key, meta, METAS_MAX);
    return meta;
  }

  /** a published revision's document — immutable, so kept while the budget allows */
  async doc(name: string, rev: number, blob?: string): Promise<IBlueprint | null> {
    const key = this.docKey(name, rev, blob);
    const known = this.cache.docs.get(key);
    if (known) {
      this.cache.docs.delete(key);
      this.cache.docs.set(key, known);
      return known.doc;
    }
    const read = await this.read(key);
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

  /** convenience helper: fetch a published route's document via its manifest blob key */
  page(route: ISiteManifestRoute): Promise<IBlueprint | null> {
    return this.doc(route.name, route.rev, route.blob);
  }

  /** the JSON size of a revision document read before; undefined — not read (or forgotten) */
  sizeOf(name: string, rev: number, blob?: string): number | undefined {
    return this.cache.sizes.get(this.docKey(name, rev, blob));
  }

  private async read(key: string): Promise<{ doc: IBlueprint; bytes: number } | null> {
    const handle = this.manager.pick('content', 'get');
    if (!handle) return null;
    const res = await handle.get(key);
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const text = await res.text();
    bounded(this.cache.sizes, key, text.length, METAS_MAX);
    return { doc: JSON.parse(text) as IBlueprint, bytes: text.length };
  }
}
