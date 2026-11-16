import { CapabilityError, safeStoreKey } from '@mosetta/stores';
import type { IStoreCapability, IListedObject, IPutMeta } from '@mosetta/stores';
import { parseContentPath, IMMUTABLE, metaRejection } from './policy';
import { metaPath, parsePublishedKey, PUBLISHED_PREFIX, GONE_PREFIX } from './paths';
import type { ContentKind, IContentMeta } from './model';

const PUBLIC_FILES = new Set(['config.json', 'roots.json', 'generation.json', 'icon.json']);
const missing = () => new Response(null, { status: 404 });

/** A public render reads published content only, never personal or editor documents. */
export class PublishedContentCapability implements IStoreCapability {
  readonly #store: IStoreCapability;

  constructor(store: IStoreCapability) {
    this.#store = store;
  }

  private async meta(kind: ContentKind, name: string): Promise<IContentMeta | null> {
    const response = await this.#store.get(metaPath(kind, name));
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new CapabilityError('The published content metadata is unavailable');
    }
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      return null;
    }
    return metaRejection(null, value) === null ? value as IContentMeta : null;
  }

  private async visible(key: string): Promise<boolean> {
    if (PUBLIC_FILES.has(key) || /^icons\/[^/]+\.json$/.test(key)) return true;
    if (key.startsWith(GONE_PREFIX)) return !!key.slice(GONE_PREFIX.length) && !key.slice(GONE_PREFIX.length).includes('/');
    if (key.startsWith(PUBLISHED_PREFIX)) {
      // Route markers contain only public routing data. Documents are checked against metadata.
      return parsePublishedKey(key.slice(PUBLISHED_PREFIX.length)) !== null;
    }
    const target = parseContentPath(key);
    if (!target || target.kind !== 'meta' && target.kind !== 'version') return false;
    const meta = await this.meta(target.collection, target.name);
    if (!meta) return false;
    return target.kind === 'version' ? Number.isSafeInteger(target.rev) && IMMUTABLE.has(meta.versions[String(target.rev)] ?? '')
      : Number.isSafeInteger(meta.live) && meta.live! > 0 && meta.versions[String(meta.live)] === 'published';
  }

  async get(key: string): Promise<Response> {
    safeStoreKey(key);
    const target = parseContentPath(key);
    if (target?.kind === 'meta') {
      const meta = await this.meta(target.collection, target.name);
      if (!meta || !Number.isSafeInteger(meta.live) || meta.live! < 1 || meta.versions[String(meta.live)] !== 'published') return missing();
      return Response.json({
        live: meta.live, versions: { [meta.live!]: 'published' },
        ...(['page', 'unit'].includes(meta.type ?? '') ? { type: meta.type } : {}),
        ...(['handler', 'action'].includes(meta.endpoint ?? '') ? { endpoint: meta.endpoint } : {}),
      });
    }
    return await this.visible(key) ? this.#store.get(key) : missing();
  }

  async conditionalGet(key: string, etag: string | null): Promise<Response> {
    safeStoreKey(key);
    if (PUBLIC_FILES.has(key) || /^icons\/[^/]+\.json$/.test(key)) return this.#store.conditionalGet(key, etag);
    // Metadata is a projection; its raw-store ETag must not validate a different representation.
    const target = parseContentPath(key);
    if (target?.kind === 'meta') return this.get(key);
    return await this.visible(key) ? this.#store.conditionalGet(key, etag) : missing();
  }

  async list(prefix: string): Promise<IListedObject[]> {
    safeStoreKey(prefix, { allowEmpty: true, allowTrailingSlash: true });
    if (prefix && !['pages/', 'prefabs/', 'icons/'].some((root) => prefix.startsWith(root))) return [];
    const listed = await this.#store.list(prefix);
    const visible: IListedObject[] = [];
    // Metadata checks stay within this invocation, without retaining RPC handles in a shared cache.
    for (const entry of listed) {
      safeStoreKey(entry.key);
      if (!entry.key.startsWith(prefix)) continue;
      if (await this.visible(entry.key)) {
        // A raw metadata ETag/size does not describe its public projection.
        visible.push(parseContentPath(entry.key)?.kind === 'meta' ? { key: entry.key, size: 0, etag: '' } : entry);
      }
    }
    return visible;
  }

  put(_key: string, _body: string | Uint8Array, _meta?: IPutMeta): Promise<Response> {
    throw new CapabilityError('Published content is read-only');
  }

  delete(_key: string): Promise<Response> {
    throw new CapabilityError('Published content is read-only');
  }
}
