// WHAT THE SITE IS, as the factory gate reads it — kept for as long as it stays true: the code's
// EPOCH (the catalogs' ETags, asked at most every `epochTtlMs`), the content's GENERATION (its
// marker), the site's catalogs merged (per code epoch), its roots and its content config (per
// content generation), and what a previewed draft takes from drafts of the site's palettes.
// A store that fails is never kept as the site's truth: what was read before serves, and the next
// request reads again.
import { ssrFullIdOf } from '../router/closure';
import { blueprintManifestOf, BlueprintManifestUnreadable } from '../siteComposition';
import { toolLeadOf } from '../versionAlignment';
import type { IFactoryTileDescriptor } from '../siteComposition';
import { mergeTileHosts } from '../tileHosts';

// the header a host names a project's disconnected distributions in (ADR-0059) — read per request
export { DISABLED_DISTRIBUTIONS_HEADER } from '../siteComposition';
import { tileDescriptorsOf, fullGraphOf } from '../scriptEntries';
import type { ITileDescriptor, TTileDescriptors } from '../scriptEntries';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import { ignoredQueryOf } from '@mosetta/content/queryPolicy';
import { parsePreviewToken, previewDocPath } from '../previewToken';
import { BLOCK_ORIGIN_HEADER } from '@mosetta/server-action/core';
import { descriptorOffers } from '../siteEndpoints';
import { draftSourceOf, overlayOf, overridesOf } from '../previewOverride';
import type { IPreviewOverride } from '../previewOverride';
import { tileHostsOf, StoreConnectors, publicBaseOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { iconDataPath } from '@mosetta/content/paths';
import { EMPTY_SITE_MANIFEST, MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import { siteIconPictureOf } from '@mosetta/content/siteIcon';
import type { ISiteIconPointer } from '@mosetta/content/siteIcon';

/** the project's ignored query parameters as declared in its manifest (absent → defaults) */
export function ignoredQueryOfManifest(manifest: ISiteManifest | null): readonly string[] {
  const list = manifest?.config.ignoredQueryParams;
  return ignoredQueryOf(list !== undefined ? { cache: { ignoreQuery: list } } : null);
}


/** how long a site's icon is believed where the store keeps no generation marker */
const ICON_TTL_MS = 30_000;

export class SiteKnowledge {
  constructor(private readonly epochTtlMs: number = 0) {}

  /** the catalog kept for a site (or a look of it) — the one its isolates were composed against */
  keptCatalog(at: string): TTileDescriptors {
    return this.siteTileDescriptors.get(at)?.snap.catalog ?? {};
  }

  // ETags of the two catalogs, per store — together the provider's generation (see tileGenerationFor)
  private readonly descriptorTags = new Map<string, string>();

  // the generation as last asked, and when — reused within `epochTtlMs` (0: asked every request)
  private lastEpoch: { at: number; epoch: string } | null = null;

  // the site's atomic manifest as last seen, per selector (ETag / generation + parsed manifest)
  private readonly manifests = new Map<string, { readonly etag: string | null; readonly generation: string | null; readonly at: number; readonly manifest: ISiteManifest }>();

  /** the public catalog parsed, per selector, for the code epoch it was read at */
  private readonly siteTileDescriptors = new Map<string, { epoch: string; snap: IFactoryTileDescriptor }>();

  /**
   * The blocks a page draft takes from drafts of the site's palettes (ADR-0076) — of the draft a
   * request previews (its token), or the draft a server action is called from (its origin) — or
   * null: no draft, none taken. Read anew every time: a draft changes under its id.
   */
  async pageDraftOverridesOf(request: Request, manager: StoreConnectors): Promise<string | null> {
    const url = new URL(request.url);
    const reads = request.method === 'GET' || request.method === 'HEAD';
    const origin = reads ? null : request.headers.get(BLOCK_ORIGIN_HEADER);
    const token = reads ? url.searchParams.get('previewToken') : origin ? new URLSearchParams(origin).get('preview') : null;
    const target = token ? parsePreviewToken(token) : null;
    if (!target || target.kind !== 'pages' || target.rev !== undefined) return null;
    const content = manager.pick('content', 'get');
    if (!content) return null;
    try {
      const res = await content.get(previewDocPath(target));
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const doc = await res.json() as { previewOverride?: unknown };
      return typeof doc.previewOverride === 'string' && doc.previewOverride ? doc.previewOverride : null;
    } catch {
      return null;
    }
  }

  /**
   * The site's catalogs, read once per code epoch: every code source's public and private one,
   * merged (ADR-0070 — a namespace is one source's, a package the first source's that has it).
   * A store that FAILED is not "there is no catalog": what was read before serves, and nothing is
   * kept, so the next request reads again (a failure kept for the whole epoch made every page ship
   * without its boot scripts until the next deploy); with nothing read before — null.
   */
  async tileDescriptorFor(manager: StoreConnectors, registry: readonly IStoreConnector[], selector: string, epoch: string, override: IPreviewOverride | null = null): Promise<IFactoryTileDescriptor | null> {
    // a look with overrides is a catalog of its own: the site's, its drafts laid over
    const at = override ? `${selector}|${override.key}` : selector;
    const kept = this.siteTileDescriptors.get(at);
    if (kept && kept.epoch === epoch) return kept.snap;
    const read = async (source: string, store: 'public-code' | 'private-code'): Promise<ITileDescriptor[] | null> => {
      const handle = manager.pickIn(source, store, 'get');
      if (!handle) return [];
      try {
        const res = await handle.get('modules.json');
        if (res.ok) {
          const parsed: unknown = await res.json();
          return Array.isArray(parsed) ? parsed as ITileDescriptor[] : null;
        }
        await res.body?.cancel();
        return res.status === 404 ? [] : null;
      } catch {
        return null;
      }
    };
    // a draft is laid over its palette (ADR-0076): what its rules name, nothing else of it
    const draftOf = new Map((override?.rules ?? []).map((rule) => [draftSourceOf(rule.namespace, rule.draft), rule]));
    const sources = tileHostsOf(registry);
    const parts = await Promise.all(sources.map(async (key): Promise<{ key: string; public: ITileDescriptor[] | null; private: ITileDescriptor[] | null; over?: string }> => {
      const [pub, priv] = await Promise.all([read(key, 'public-code'), read(key, 'private-code')]);
      const draft = draftOf.get(key);
      if (!draft || pub === null || priv === null) return { key, public: pub, private: priv };
      return { key, ...overlayOf(override!, draft.namespace, draft.draft, { public: pub, private: priv }), over: draft.namespace };
    }));
    if (parts.some((part) => part.public === null || part.private === null)) return kept?.snap ?? null;
    const merged = mergeTileHosts(parts.map((part) => ({ key: part.key, public: part.public!, private: part.private!, ...(part.over ? { over: part.over } : {}) })));
    for (const warning of merged.warnings) console.warn(`[mosetta factory gate] ${selector}: ${warning}`);
    const catalog = tileDescriptorsOf(merged.public.entities);
    const overlays = parts.filter((part) => part.over);
    const snap: IFactoryTileDescriptor = {
      entities: merged.public.entities,
      catalog,
      graph: fullGraphOf(catalog),
      sources: sources.map((key) => ({ key, publicBase: publicBaseOf(registry, key), ...(draftOf.has(key) ? { overlay: true } : {}) })),
      privateTileHostOf: merged.private.tileHostOf,
      privateCatalog: tileDescriptorsOf(merged.private.entities),
      // what each server module offers, as its build described it
      offers: new Map(merged.private.entities.flatMap((entity) => {
        const offers = descriptorOffers(entity);
        return offers ? [[entity.id, offers] as const] : [];
      })),
      ...(override ? { overrides: overridesOf(overlays.map((part) => ({ public: part.public! }))) } : {}),
    };
    // a draft not there (evicted, not written yet) is read again next time
    if (overlays.some((part) => !part.public!.length)) return snap;
    this.siteTileDescriptors.set(at, { epoch, snap });
    if (this.siteTileDescriptors.size > 8) this.siteTileDescriptors.delete(this.siteTileDescriptors.keys().next().value!);
    return snap;
  }

  /**
   * Reads the site's atomic `manifest.json` once per request (conditionally when `useConditional`
   * is true). `304` reuses the cached manifest; `404` answers an empty site; a store failure
   * (5xx / network error / malformed JSON) serves the previously cached manifest if one exists or
   * `null` (so the caller returns 503 rather than caching a failure as truth).
   */
  async siteManifestFor(
    manager: StoreConnectors,
    selector: string,
    useConditional: boolean,
    now = Date.now(),
  ): Promise<{ readonly generation: string | null; readonly manifest: ISiteManifest | null }> {
    const kept = this.manifests.get(selector);
    const cget = useConditional ? manager.pick('content', 'conditionalGet') : null;
    const get = cget ? null : manager.pick('content', 'get');
    if (!cget && !get) return { generation: null, manifest: EMPTY_SITE_MANIFEST };
    let res: Response;
    try {
      res = cget ? await cget.conditionalGet(MANIFEST_PATH, kept?.etag ?? null) : await get!.get(MANIFEST_PATH);
    } catch {
      return { generation: null, manifest: kept?.manifest ?? null };
    }
    if (res.status === 304 && kept) {
      await res.body?.cancel();
      return { generation: kept.generation, manifest: kept.manifest };
    }
    if (res.status === 404) {
      await res.body?.cancel();
      if (useConditional) this.manifests.delete(selector);
      return { generation: null, manifest: EMPTY_SITE_MANIFEST };
    }
    if (!res.ok) {
      await res.body?.cancel();
      console.warn(`[mosetta factory gate] manifest unreadable (${MANIFEST_PATH}: ${res.status}) — ${kept ? 'the previous one serves' : 'nothing to serve from'}`);
      return { generation: null, manifest: kept?.manifest ?? null };
    }
    const etag = res.headers.get('ETag');
    let raw: unknown;
    try {
      raw = await res.json();
    } catch {
      console.warn(`[mosetta factory gate] manifest unreadable (malformed json) — ${kept ? 'the previous one serves' : 'nothing to serve from'}`);
      return { generation: null, manifest: kept?.manifest ?? null };
    }
    const parsed = parseSiteManifest(raw);
    if (!parsed) {
      console.warn(`[mosetta factory gate] manifest unreadable (invalid schema) — ${kept ? 'the previous one serves' : 'nothing to serve from'}`);
      return { generation: null, manifest: kept?.manifest ?? null };
    }
    const generation = useConditional ? (etag ?? (parsed.generation || null)) : null;
    if (generation !== null) {
      this.manifests.set(selector, { etag, generation, at: now, manifest: parsed });
      if (this.manifests.size > 8) this.manifests.delete(this.manifests.keys().next().value!);
    }
    return { generation, manifest: parsed };
  }

  /**
   * The project's roots from `manifest.json`, kept for the content generation they were read at.
   * A store that FAILED serves the previous roots if available, else `null` (503).
   */
  async blueprintManifestFor(manager: StoreConnectors, selector: string, generation: string | null): Promise<IBlueprintManifest | null> {
    const kept = this.manifests.get(selector);
    if (generation && kept && kept.generation === generation) return kept.manifest.roots;
    const get = manager.pick('content', 'get');
    if (!get) return { v: 1, pages: {}, prefabs: {} };
    try {
      return await blueprintManifestOf({ get: (key) => get.get(key) });
    } catch (e) {
      if (!(e instanceof BlueprintManifestUnreadable)) throw e;
      console.warn(`[mosetta factory gate] blueprint manifest unreadable (${e.message}) — ${kept ? 'the previous ones serve' : 'nothing to serve from'}`);
      return kept?.manifest.roots ?? null;
    }
  }

  /**
   * The query parameters the project's pages do not see — from `manifest.json` config, read once
   * per content generation. Unreadable → the defaults.
   */
  async ignoredQueryFor(manager: StoreConnectors, selector: string, generation: string | null): Promise<readonly string[]> {
    const kept = this.manifests.get(selector);
    if (generation && kept && kept.generation === generation) return ignoredQueryOfManifest(kept.manifest);
    const { manifest } = await this.siteManifestFor(manager, selector, false);
    return ignoredQueryOfManifest(manifest);
  }

  // the icons' pictures, by site and tag — a tag names its picture for good
  private readonly iconPictures = new Map<string, { type: string; body: string | Uint8Array }>();

  /**
   * The site's own icon from `manifest.json`: which picture its pages wear.
   * Read once per content generation; no generation known — once in ICON_TTL_MS.
   */
  async siteIconFor(manager: StoreConnectors, selector: string, generation: string | null, now = Date.now()): Promise<ISiteIconPointer | null> {
    const kept = this.manifests.get(selector);
    if (kept && (generation ? kept.generation === generation : kept.generation === null && now - kept.at < ICON_TTL_MS)) {
      return kept.manifest.icon;
    }
    const { manifest } = await this.siteManifestFor(manager, selector, false, now);
    return manifest?.icon ?? null;
  }

  /** the picture of a site's icon, by its tag — null: the site keeps none under it */
  async siteIconPictureFor(manager: StoreConnectors, selector: string, tag: string): Promise<{ type: string; body: string | Uint8Array } | null> {
    const key = `${selector}|${tag}`;
    const kept = this.iconPictures.get(key);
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
      if (this.iconPictures.size > 8) this.iconPictures.delete(this.iconPictures.keys().next().value!);
      return picture;
    } catch {
      return null;
    }
  }

  /** the engine of a previewed draft's own root (a project with nothing published names none) */
  async previewRootRenderer(manager: StoreConnectors, url: URL, catalog: TTileDescriptors): Promise<string | null> {
    const target = parsePreviewToken(url.searchParams.get('previewToken') ?? '');
    const get = manager.pick('content', 'get');
    if (!target || !get) return null;
    try {
      const res = await get.get(previewDocPath(target));
      if (!res.ok) return null;
      const doc = (await res.json()) as { reference?: unknown; root?: { reference?: unknown } };
      return ssrFullIdOf(toolLeadOf(catalog)(target.kind === 'prefabs' ? doc.root?.reference : doc.reference));
    } catch {
      return null;
    }
  }

  /**
   * The content's generation tag from a conditional GET of `manifest.json`: its ETag (or
   * `manifest.generation`), or null when the store keeps none or cannot be read.
   */
  async blueprintGenerationFor(manager: StoreConnectors, selector: string): Promise<string | null> {
    return (await this.siteManifestFor(manager, selector, true)).generation;
  }

  /**
   * The freshness epoch is the PROVIDER'S GENERATION, not the page collection version.
   *
   * Previously this probed the dev server's `pages-version` counter: publishing a page declared
   * artifacts stale, and an artifact rebuild invalidated all page isolates. Now the signal is
   * taken from where it actually lives — the provider's two catalogs, each via a conditional ETag
   * request:
   * - the private aggregate (`modules.json` of private code): server and ssr descriptors;
   * - the public catalog (`modules.json` of public code): the entities and their integrities a
   *   page ships in its envelope. A browser-only module (an editor panel, a client block) is
   *   absent from the private aggregate, so a deploy that changes only it would leave the
   *   private ETag as it was — and a cached isolate or page would keep pinning the old bytes.
   * No ETag at all (the provider does not serve one) — the old fallback: a TTL bucket.
   */
  async tileGenerationFor(manager: StoreConnectors, sources: readonly string[]): Promise<string> {
    const now = Date.now();
    if (this.epochTtlMs > 0 && this.lastEpoch && now - this.lastEpoch.at < this.epochTtlMs) return this.lastEpoch.epoch;
    const epoch = await this.askTileGeneration(manager, sources);
    this.lastEpoch = { at: now, epoch };
    return epoch;
  }

  /** the code's epoch: the ETags of every source's catalogs (ADR-0070) — a release into any of them is a new one */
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
    // keyed by where the catalog lies: two sources (or two sites' hosts) never share a tag
    const at = handle.urlFor('modules.json');
    const known = this.descriptorTags.get(at) ?? null;
    try {
      const res = await handle.conditionalGet('modules.json', known);
      if (res.status === 304 && known) return known;
      const tag = res.ok ? res.headers.get('ETag') : null;
      await res.body?.cancel();
      if (tag) this.descriptorTags.set(at, tag);
      return tag;
    } catch {
      return null; // provider unreachable — the caller falls back to the TTL bucket
    }
  }
}
