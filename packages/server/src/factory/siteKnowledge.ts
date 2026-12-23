// WHAT THE SITE IS, as the factory gate reads it — kept for as long as it stays true: the code's
// EPOCH (the catalogs' ETags), the content's GENERATION, the site's catalogs merged, its roots and
// its content config, and what a previewed draft takes from drafts of the site's palettes.
import { AppError } from '@mosetta/core';
import { STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { EMPTY_SITE_MANIFEST, MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import { iconDataPath } from '@mosetta/content/paths';
import { ignoredQueryOf } from '@mosetta/content/queryPolicy';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import { siteIconPictureOf } from '@mosetta/content/siteIcon';
import type { ISiteIconPointer } from '@mosetta/content/siteIcon';
import type { IStoreConnector, StoreConnectors } from '@mosetta/stores';
import { LruCache } from '../internal/lruCache';
import type { IPreviewOverride } from '../previewOverride';
import type { ITileDescriptor, TTileDescriptors } from '../scriptEntries';
import { blueprintManifestOf, BlueprintManifestUnreadable } from '../siteComposition';
import type { IFactoryTileDescriptor } from '../siteComposition';
import { mergeSiteCatalogs, readDraftOverrides, readPreviewRootRenderer } from './catalogLoader';
import type { TNeededVersions } from './catalogLoader';
import { CoalesceGate } from './coalesceGate';

export { DISABLED_DISTRIBUTIONS_HEADER } from '../siteComposition';

/** the project's ignored query parameters as declared in its manifest (absent → defaults) */
export function ignoredQueryOfManifest(manifest: ISiteManifest | null): readonly string[] {
  const list = manifest?.config.ignoredQueryParams;
  return ignoredQueryOf(list !== undefined ? { cache: { ignoreQuery: list } } : null);
}

const ICON_TTL_MS = 30_000;
const SITE_CACHE_MAX = 32;
const MANIFEST_CACHE_MAX = 256;

function neededVersionsKey(needed: TNeededVersions | null | undefined): string {
  if (!needed) return '*';
  return [...needed.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pkg, vers]) => `${pkg}@${[...vers].sort().join(',')}`)
    .join(';');
}

interface IKeptManifest {
  readonly etag: string | null;
  readonly generation: string | null;
  readonly at: number;
  readonly manifest: ISiteManifest;
}

export interface ITileDescriptorQuery {
  readonly manager: StoreConnectors;
  readonly registry: readonly IStoreConnector[];
  readonly selector: string;
  readonly epoch: string;
  readonly override?: IPreviewOverride | null;
  readonly neededVersions?: TNeededVersions | null;
}

export interface ISiteManifestQuery {
  readonly manager: StoreConnectors;
  readonly selector: string;
  readonly useConditional: boolean;
  readonly now?: number;
}

export interface ISiteIconQuery {
  readonly manager: StoreConnectors;
  readonly selector: string;
  readonly generation: string | null;
  readonly now?: number;
}

export class SiteKnowledge {
  constructor(private readonly epochTtlMs: number = 0) {}

  private readonly descriptorTags = new Map<string, string>();

  private readonly lastEpochs = new Map<string, { at: number; epoch: string }>();

  private readonly manifests = new LruCache<string, IKeptManifest>(SITE_CACHE_MAX);

  private readonly siteTileDescriptors = new LruCache<string, { epoch: string; snap: IFactoryTileDescriptor }>(SITE_CACHE_MAX);

  private readonly lastCatalogBySite = new LruCache<string, TTileDescriptors>(SITE_CACHE_MAX);

  private readonly manifestCache = new LruCache<string, readonly ITileDescriptor[]>(MANIFEST_CACHE_MAX);

  private readonly iconPictures = new LruCache<string, { type: string; body: string | Uint8Array }>(SITE_CACHE_MAX);

  private readonly coalesce = new CoalesceGate(SITE_CACHE_MAX * 4);

  /** the catalog kept for a site (or a look of it) — the one its isolates were composed against */
  keptCatalog(at: string, epoch: string): TTileDescriptors {
    return this.lastCatalogBySite.get(`${at}\0${epoch}`) ?? {};
  }

  pageDraftOverridesOf(request: Request, manager: StoreConnectors): Promise<string | null> {
    return readDraftOverrides(request, manager);
  }

  /** The site's catalogs, read once per code epoch and merged across every code source. */
  async tileDescriptorFor(query: ITileDescriptorQuery): Promise<IFactoryTileDescriptor | null> {
    const { manager, registry, selector, epoch, override = null, neededVersions = null } = query;
    const at = override ? `${selector}|${override.key}` : selector;
    const catalogKey = `${at}\0${epoch}`;
    const versionsKey = neededVersionsKey(neededVersions);
    const cacheKey = `${at}\0${versionsKey}`;
    const readFresh = (): IFactoryTileDescriptor | undefined => {
      const wildcard = this.siteTileDescriptors.get(`${at}\0*`);
      const kept = wildcard?.epoch === epoch ? wildcard : this.siteTileDescriptors.get(cacheKey);
      if (kept?.epoch !== epoch) return undefined;
      if (!this.lastCatalogBySite.has(catalogKey)) this.lastCatalogBySite.set(catalogKey, kept.snap.catalog);
      return kept.snap;
    };
    return this.coalesce.run(`desc:${cacheKey}\0${epoch}`, async () => {
      const merged = await mergeSiteCatalogs({ manager, registry, selector, override, neededVersions, manifestCache: this.manifestCache });
      if (!merged) return this.siteTileDescriptors.peek(cacheKey)?.snap ?? null;
      if (!merged.incompleteOverlay) {
        this.siteTileDescriptors.set(cacheKey, { epoch, snap: merged.snap });
        const prev = this.lastCatalogBySite.peek(catalogKey);
        this.lastCatalogBySite.set(catalogKey, prev ? { ...prev, ...merged.snap.catalog } : merged.snap.catalog);
      }
      return merged.snap;
    }, readFresh);
  }

  /** Reads the site's atomic `manifest.json` once per request, preserving cached truth on failure. */
  async siteManifestFor(query: ISiteManifestQuery): Promise<{ readonly generation: string | null; readonly manifest: ISiteManifest | null }> {
    const { manager, selector, useConditional, now = Date.now() } = query;
    return this.coalesce.run(`manifest:${selector}|${useConditional ? 'c' : 'u'}`, async () => {
      const kept = this.manifests.peek(selector);
      const cget = useConditional ? manager.pick('content', 'conditionalGet') : null;
      const get = cget ? null : manager.pick('content', 'get');
      if (!cget && !get) return { generation: null, manifest: EMPTY_SITE_MANIFEST };
      let res: Response;
      try {
        res = cget ? await cget.conditionalGet(MANIFEST_PATH, kept?.etag ?? null) : await get!.get(MANIFEST_PATH);
      } catch {
        // fallback: unreachable content store serves the previously cached manifest
        return { generation: null, manifest: kept?.manifest ?? null };
      }
      return this.handleManifestResponse(res, { selector, useConditional, now, kept });
    });
  }

  private async handleManifestResponse(
    res: Response,
    state: { readonly selector: string; readonly useConditional: boolean; readonly now: number; readonly kept: IKeptManifest | undefined },
  ): Promise<{ readonly generation: string | null; readonly manifest: ISiteManifest | null }> {
    const shortcut = await this.handleNonOkManifest(res, state);
    if (shortcut) return shortcut;
    let raw: unknown;
    try {
      raw = await res.json();
    } catch {
      // fallback: malformed JSON serves previous manifest rather than caching invalid state
      console.warn(`[mosetta factory gate] manifest unreadable (malformed json) — ${state.kept ? 'the previous one serves' : 'nothing to serve from'}`);
      return { generation: null, manifest: state.kept?.manifest ?? null };
    }
    const parsed = parseSiteManifest(raw);
    if (!parsed) {
      console.warn(`[mosetta factory gate] manifest unreadable (invalid schema) — ${state.kept ? 'the previous one serves' : 'nothing to serve from'}`);
      return { generation: null, manifest: state.kept?.manifest ?? null };
    }
    const etag = res.headers.get('ETag');
    const generation = state.useConditional ? (etag ?? (parsed.generation || null)) : null;
    if (generation !== null) this.manifests.set(state.selector, { etag, generation, at: state.now, manifest: parsed });
    return { generation, manifest: parsed };
  }

  private async handleNonOkManifest(
    res: Response,
    state: { readonly selector: string; readonly useConditional: boolean; readonly kept: IKeptManifest | undefined },
  ): Promise<{ readonly generation: string | null; readonly manifest: ISiteManifest | null } | null> {
    if (res.status === 304 && state.kept) {
      await res.body?.cancel();
      return { generation: state.kept.generation, manifest: state.kept.manifest };
    }
    if (res.status === 404) {
      await res.body?.cancel();
      if (state.useConditional) this.manifests.delete(state.selector);
      return { generation: null, manifest: EMPTY_SITE_MANIFEST };
    }
    if (!res.ok) {
      await res.body?.cancel();
      console.warn(`[mosetta factory gate] manifest unreadable (${MANIFEST_PATH}: ${res.status}) — ${state.kept ? 'the previous one serves' : 'nothing to serve from'}`);
      return { generation: null, manifest: state.kept?.manifest ?? null };
    }
    return null;
  }

  /** The project's roots from `manifest.json`, kept for the content generation they were read at. */
  async blueprintManifestFor(manager: StoreConnectors, selector: string, generation: string | null): Promise<IBlueprintManifest | null> {
    const kept = this.manifests.peek(selector);
    if (generation && kept && kept.generation === generation) return kept.manifest.roots;
    const get = manager.pick('content', 'get');
    if (!get) return { v: 1, pages: {}, prefabs: {} };
    try {
      return await blueprintManifestOf({ get: (key) => get.get(key) });
    } catch (caught) {
      if (!AppError.isAppError<BlueprintManifestUnreadable>(caught, 'BLUEPRINT_MANIFEST_UNREADABLE')) throw caught;
      console.warn(`[mosetta factory gate] blueprint manifest unreadable (${caught.message}) — ${kept ? 'the previous ones serve' : 'nothing to serve from'}`);
      return kept?.manifest.roots ?? null;
    }
  }

  /** The query parameters the project's pages do not see — from `manifest.json` config. */
  async ignoredQueryFor(manager: StoreConnectors, selector: string, generation: string | null): Promise<readonly string[]> {
    const kept = this.manifests.peek(selector);
    if (generation && kept && kept.generation === generation) return ignoredQueryOfManifest(kept.manifest);
    const { manifest } = await this.siteManifestFor({ manager, selector, useConditional: false });
    return ignoredQueryOfManifest(manifest);
  }

  /** The site's own icon from `manifest.json`: which picture its pages wear. */
  async siteIconFor(query: ISiteIconQuery): Promise<ISiteIconPointer | null> {
    const { manager, selector, generation, now = Date.now() } = query;
    const kept = this.manifests.peek(selector);
    if (kept && (generation ? kept.generation === generation : kept.generation === null && now - kept.at < ICON_TTL_MS)) {
      return kept.manifest.icon;
    }
    const { manifest } = await this.siteManifestFor({ manager, selector, useConditional: false, now });
    return manifest?.icon ?? null;
  }

  /** The picture of a site's icon, by its tag — null when none exists under it. */
  async siteIconPictureFor(manager: StoreConnectors, selector: string, tag: string): Promise<{ type: string; body: string | Uint8Array } | null> {
    const key = `${selector}|${tag}`;
    const kept = this.iconPictures.peek(key);
    if (kept) return kept;
    const get = manager.pick('content', 'get');
    if (!get) return null;
    try {
      const res = await get.get(iconDataPath(tag));
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const picture = siteIconPictureOf(await res.json().catch(() => null));
      if (!picture) return null;
      this.iconPictures.set(key, picture);
      return picture;
    } catch {
      // fallback: unreadable icon object falls through to host default icon or 404
      return null;
    }
  }

  previewRootRenderer(manager: StoreConnectors, url: URL, catalog: TTileDescriptors): Promise<string | null> {
    return readPreviewRootRenderer(manager, url, catalog);
  }

  async blueprintGenerationFor(manager: StoreConnectors, selector: string): Promise<string | null> {
    return (await this.siteManifestFor({ manager, selector, useConditional: true })).generation;
  }

  /** The provider's generation epoch derived from conditional ETags of its public and private catalogs. */
  async tileGenerationFor(manager: StoreConnectors, sources: readonly string[]): Promise<string> {
    const sourcesKey = sources.join('\0');
    const readFresh = (): string | undefined => {
      if (this.epochTtlMs <= 0) return undefined;
      const held = this.lastEpochs.get(sourcesKey);
      return held && Date.now() - held.at < this.epochTtlMs ? held.epoch : undefined;
    };
    return this.coalesce.run(`epoch:${sourcesKey}`, async () => {
      const epoch = await this.askTileGeneration(manager, sources);
      this.lastEpochs.set(sourcesKey, { at: Date.now(), epoch });
      return epoch;
    }, readFresh);
  }

  async askTileGeneration(manager: StoreConnectors, sources: readonly string[]): Promise<string> {
    const tags = await Promise.all(sources.flatMap((source) => [
      this.descriptorTag(manager, source, 'private-code'),
      this.descriptorTag(manager, source, 'public-code'),
    ]));
    if (tags.every((tag) => !tag)) return `t${Math.floor(Date.now() / 30_000)}`;
    return tags.map((tag) => tag ?? '').join('+');
  }

  async descriptorTag(manager: StoreConnectors, source: string, store: 'private-code' | 'public-code'): Promise<string | null> {
    const handle = manager.pickIn(source, store, 'conditionalGet');
    if (!handle) return null;
    const at = handle.urlFor(STORE_INDEX_KEY);
    const known = this.descriptorTags.get(at) ?? null;
    try {
      const res = await handle.conditionalGet(STORE_INDEX_KEY, known);
      if (res.status === 304 && known) return known;
      const tag = res.ok ? res.headers.get('ETag') : null;
      await res.body?.cancel();
      if (tag) this.descriptorTags.set(at, tag);
      return tag;
    } catch {
      // fallback: provider unreachable — caller falls back to the TTL bucket
      return null;
    }
  }
}
