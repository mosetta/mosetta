import { CapabilityError, safeStoreKey } from '@mosetta/stores';
import type { IStoreCapability, IListedObject, IPutMeta } from '@mosetta/stores';
import { isBlobPath, MANIFEST_PATH, manifestVisibleKeys, parseSiteManifest } from './manifest';
import { parseContentPath } from './policy';

const missing = () => new Response(null, { status: 404 });
const ICON_DATA_RE = /^icons\/[A-Za-z0-9_-]{1,128}\.json$/;
const PUBLIC_LIST_PREFIXES = ['blobs/', 'icons/', 'pages/', 'prefabs/', 'manifest'];

function mayBePublicKey(key: string): boolean {
  if (key === MANIFEST_PATH || isBlobPath(key) || ICON_DATA_RE.test(key)) return true;
  return parseContentPath(key)?.kind === 'version';
}

/**
 * A public render reads only `manifest.json` and the exact immutable blobs/icon referenced by it.
 * Drafts, unreferenced blobs, and raw metadata files are never exposed.
 */
export class PublishedContentCapability implements IStoreCapability {
  readonly #store: IStoreCapability;

  constructor(store: IStoreCapability) {
    this.#store = store;
  }

  private async visibleKeys(): Promise<Set<string>> {
    const response = await this.#store.get(MANIFEST_PATH);
    if (response.status === 404) {
      await response.body?.cancel();
      return new Set<string>();
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new CapabilityError('The published site manifest is unavailable');
    }
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      return new Set<string>();
    }
    const manifest = parseSiteManifest(raw);
    return manifest ? manifestVisibleKeys(manifest) : new Set<string>();
  }

  async get(key: string): Promise<Response> {
    safeStoreKey(key);
    if (key === MANIFEST_PATH) return this.#store.get(MANIFEST_PATH);
    if (!mayBePublicKey(key)) return missing();
    const allowed = await this.visibleKeys();
    return allowed.has(key) ? this.#store.get(key) : missing();
  }

  async conditionalGet(key: string, etag: string | null): Promise<Response> {
    safeStoreKey(key);
    if (key === MANIFEST_PATH) return this.#store.conditionalGet(MANIFEST_PATH, etag);
    if (!mayBePublicKey(key)) return missing();
    const allowed = await this.visibleKeys();
    return allowed.has(key) ? this.#store.conditionalGet(key, etag) : missing();
  }

  async list(prefix: string): Promise<IListedObject[]> {
    safeStoreKey(prefix, { allowEmpty: true, allowTrailingSlash: true });
    if (prefix && !PUBLIC_LIST_PREFIXES.some((root) => prefix.startsWith(root) || root.startsWith(prefix))) return [];
    const allowed = await this.visibleKeys();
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
