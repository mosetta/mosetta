// Layer 2 public content trust-boundary invariant:
// - Exposes ONLY `manifest.json`, `icons/<manifest.icon.tag>.json`, and `blobs/<sha256>.json`
//   explicitly listed in `manifest.json` (plus read-only virtual projections derived strictly from
//   that manifest for legacy readers). Drafts, arbitrary paths, and unlisted blobs are unreachable (404).
import { CapabilityError, safeStoreKey } from '@mosetta/stores';
import type { IStoreCapability, IListedObject, IPutMeta } from '@mosetta/stores';
import { isBlobPath, MANIFEST_PATH, manifestVisibleKeys, parseSiteManifest } from './manifest';
import type { ISiteManifest } from './manifest';
import { CONFIG_PATH, GENERATION_PATH, GONE_PREFIX, goneKey, ICON_PATH, PUBLISHED_PREFIX, publishedKey } from './paths';
import { parseContentPath } from './policy';
import { publishedSitemapPages, SITEMAP_PROJECTION_PATH } from './sitemap';
import type { ISitemapDocument } from './sitemap';
import { ROOTS_PATH } from './roots';

const missing = () => new Response(null, { status: 404 });
const ICON_DATA_RE = /^icons\/[A-Za-z0-9_-]{1,128}\.json$/;
const PUBLIC_LIST_PREFIXES = ['blobs/', 'icons/', 'pages/', 'prefabs/', 'manifest'];
const VIRTUAL_FILES = new Set([CONFIG_PATH, GENERATION_PATH, ICON_PATH, ROOTS_PATH, SITEMAP_PROJECTION_PATH]);

function mayBePublicKey(key: string): boolean {
  if (key === MANIFEST_PATH || VIRTUAL_FILES.has(key) || isBlobPath(key) || ICON_DATA_RE.test(key)) return true;
  const target = parseContentPath(key);
  return target?.kind === 'version' || target?.kind === 'meta';
}

/**
 * A public render reads only `manifest.json` and the exact immutable blobs/icon referenced by it.
 * Drafts, unreferenced blobs, and raw metadata files are never exposed.
 * Legacy virtual paths (`generation.json`, `roots.json`, `config.json`, `icon.json`, `pages/published/*`,
 * `pages/gone/*`, live `versions/<rev>.json`, live `meta`) are projected strictly from `manifest.json`
 * so already-released SSR isolates continue reading the single manifest with zero legacy R2 objects.
 */
export class PublishedContentCapability implements IStoreCapability {
  readonly #store: IStoreCapability;

  constructor(store: IStoreCapability) {
    this.#store = store;
  }

  private async readManifest(): Promise<ISiteManifest | null> {
    const response = await this.#store.get(MANIFEST_PATH);
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new CapabilityError('The published site manifest is unavailable');
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      // fallback: malformed manifest JSON is treated as absent
      return null;
    }
    return parseSiteManifest(raw);
  }

  private generationEtag(manifest: ISiteManifest): string {
    return `"manifest:${manifest.generation || String(manifest.revision)}"`;
  }

  private projectVirtual(manifest: ISiteManifest, key: string, etag: string | null): Response | null {
    if (key === GENERATION_PATH) {
      const tag = this.generationEtag(manifest);
      if (etag !== null && etag === tag) return new Response(null, { status: 304, headers: { etag: tag } });
      return Response.json({ id: manifest.generation, revision: manifest.revision }, { headers: { etag: tag } });
    }
    if (key === ROOTS_PATH) return Response.json(manifest.roots);
    if (key === CONFIG_PATH) return Response.json(manifest.config);
    if (key === ICON_PATH) return manifest.icon ? Response.json(manifest.icon) : missing();
    return null;
  }

  private projectMeta(manifest: ISiteManifest, collection: 'pages' | 'prefabs', name: string): Response {
    if (collection === 'pages') {
      const route = manifest.routes.find((one) => one.name === name);
      if (!route) return missing();
      return Response.json({
        live: route.rev,
        versions: { [route.rev]: 'published' },
        ...(route.endpoint ? { endpoint: route.endpoint } : {}),
      });
    }
    const prefab = manifest.prefabs[name];
    if (!prefab) return missing();
    return Response.json({
      live: prefab.rev,
      versions: { [prefab.rev]: 'published' },
      ...(prefab.type ? { type: prefab.type } : {}),
      ...(prefab.endpoint ? { endpoint: prefab.endpoint } : {}),
    });
  }

  private async readProjected(key: string, etag: string | null): Promise<Response> {
    const manifest = await this.readManifest();
    if (!manifest) return missing();
    if (key === SITEMAP_PROJECTION_PATH) {
      const pages = await publishedSitemapPages(manifest.routes, async (route) => {
        const response = await this.#store.get(route.blob);
        if (!response.ok) {
          await response.body?.cancel();
          return null;
        }
        return await response.json() as ISitemapDocument;
      });
      return Response.json({ version: 1, generation: manifest.generation, pages });
    }
    const virtual = this.projectVirtual(manifest, key, etag);
    if (virtual) return virtual;

    const allowed = manifestVisibleKeys(manifest);
    if (allowed.has(key)) {
      return etag === null ? this.#store.get(key) : this.#store.conditionalGet(key, etag);
    }

    const target = parseContentPath(key);
    if (!target) return missing();
    if (target.kind === 'meta') return this.projectMeta(manifest, target.collection, target.name);
    if (target.kind === 'version') {
      const blob = target.collection === 'pages'
        ? manifest.routes.find((one) => one.name === target.name && one.rev === target.rev)?.blob
        : (manifest.prefabs[target.name]?.rev === target.rev ? manifest.prefabs[target.name].blob : undefined);
      if (!blob) return missing();
      return etag === null ? this.#store.get(blob) : this.#store.conditionalGet(blob, etag);
    }
    return missing();
  }

  async get(key: string): Promise<Response> {
    safeStoreKey(key);
    if (key === MANIFEST_PATH) return this.#store.get(MANIFEST_PATH);
    if (!mayBePublicKey(key)) return missing();
    return this.readProjected(key, null);
  }

  async conditionalGet(key: string, etag: string | null): Promise<Response> {
    safeStoreKey(key);
    if (key === MANIFEST_PATH) return this.#store.conditionalGet(MANIFEST_PATH, etag);
    if (!mayBePublicKey(key)) return missing();
    return this.readProjected(key, etag);
  }

  async list(prefix: string): Promise<IListedObject[]> {
    safeStoreKey(prefix, { allowEmpty: true, allowTrailingSlash: true });
    if (prefix && !PUBLIC_LIST_PREFIXES.some((root) => prefix.startsWith(root) || root.startsWith(prefix))) return [];
    const manifest = await this.readManifest();
    if (!manifest) return [];
    if (prefix === PUBLISHED_PREFIX) {
      return manifest.routes.map((route) => ({ key: `${PUBLISHED_PREFIX}${publishedKey(route)}`, size: 0, etag: '' }));
    }
    if (prefix === GONE_PREFIX) {
      return manifest.gone.map((pattern) => ({ key: goneKey(pattern), size: 0, etag: '' }));
    }
    const allowed = manifestVisibleKeys(manifest);
    const visible: IListedObject[] = [];
    for (const key of allowed) {
      if (key.startsWith(prefix)) visible.push({ key, size: 0, etag: '' });
    }
    return visible.sort((a, b) => a.key.localeCompare(b.key));
  }

  put(_key: string, _body: string | Uint8Array, _meta?: IPutMeta): Promise<Response> {
    throw new CapabilityError('Published content is read-only');
  }

  delete(_key: string): Promise<Response> {
    throw new CapabilityError('Published content is read-only');
  }
}
