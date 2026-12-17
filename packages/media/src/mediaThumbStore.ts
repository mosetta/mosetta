import { PRIVATE_MEDIA_PREFIX } from '@mosetta/content/media';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { MediaRequestError, MediaUnavailableError } from './errors';
import { mediaBytesMatchType } from './mediaSignature';

export const MAX_THUMB_BYTES = 128 * 1024;
const THUMB_KEY_RE = /^thumbs\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.webp$/;

export interface IMediaThumbStore {
  put(thumbKey: string, bytes: Uint8Array): Promise<void>;
  get(thumbKey: string): Promise<Response | null>;
}

/** Builds the canonical private storage key for a media asset's lightweight WebP thumbnail. */
export function mediaThumbKeyOf(resourceId: string, incarnation: string): string {
  const key = `thumbs/${resourceId}/${incarnation}.webp`;
  if (!THUMB_KEY_RE.test(key)) {
    throw new MediaRequestError('Invalid media thumbnail key');
  }
  return key;
}

/** Decodes and validates a client-generated base64 WebP thumbnail (max 128 KiB, verified RIFF/WEBP magic bytes). */
export function decodeWebpThumbnail(base64: string): Uint8Array {
  const cleaned = base64.replace(/^data:image\/webp;base64,/i, '').trim();
  if (!cleaned || cleaned.length > Math.ceil((MAX_THUMB_BYTES * 4) / 3) + 8) {
    throw new MediaRequestError('Thumbnail exceeds maximum allowed size');
  }
  let bytes: Uint8Array;
  try {
    const raw = atob(cleaned);
    bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  } catch {
    throw new MediaRequestError('Thumbnail payload is not valid base64');
  }
  if (bytes.byteLength < 20 || bytes.byteLength > MAX_THUMB_BYTES || !mediaBytesMatchType(bytes, 'image/webp')) {
    throw new MediaRequestError('Thumbnail must be a valid WebP image under 128 KiB');
  }
  return bytes;
}

/** Portable Layer 3 thumbnail store backed by the project's existing private content store. */
export class StoreMediaThumbStore implements IMediaThumbStore {
  readonly #provider: IStoreConnector;

  readonly #fetchImpl: typeof fetch;

  constructor(provider: IStoreConnector, fetchImpl: typeof fetch = fetch.bind(globalThis)) {
    this.#provider = provider;
    this.#fetchImpl = fetchImpl;
  }

  async put(thumbKey: string, bytes: Uint8Array): Promise<void> {
    if (!THUMB_KEY_RE.test(thumbKey)) throw new MediaRequestError('Invalid media thumbnail key');
    const store = new StoreCapabilityCore({ provider: this.#provider, mode: 'read-write' }, this.#fetchImpl);
    const res = await store.put(PRIVATE_MEDIA_PREFIX + thumbKey, bytes, {
      contentType: 'image/webp',
      cacheControl: 'public, max-age=31536000, immutable',
    });
    await res.body?.cancel();
    if (!res.ok) {
      throw new MediaUnavailableError(`Failed to store media thumbnail (${res.status})`);
    }
  }

  async get(thumbKey: string): Promise<Response | null> {
    if (!THUMB_KEY_RE.test(thumbKey)) return null;
    const store = new StoreCapabilityCore({ provider: this.#provider, mode: 'read' }, this.#fetchImpl);
    const res = await store.get(PRIVATE_MEDIA_PREFIX + thumbKey);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    return res;
  }
}

export interface IMediaDimensionMeta {
  readonly width: number | null;
  readonly height: number | null;
  readonly aspectRatio: number | null;
}

/** Appends natural dimension headers to a media response when recorded in the library. */
export function applyMediaDimensionHeaders(headers: Headers, meta: IMediaDimensionMeta | null): void {
  if (!meta?.width || !meta?.height) return;
  headers.set('x-mosetta-media-width', String(meta.width));
  headers.set('x-mosetta-media-height', String(meta.height));
  headers.set('x-mosetta-media-aspect-ratio', String(meta.aspectRatio ?? meta.width / meta.height));
}

/** Builds an immutable WebP thumbnail HTTP response from a fetched thumb store response. */
export async function buildThumbResponse(
  res: Response,
  options: { readonly published: boolean; readonly head?: boolean; readonly meta: IMediaDimensionMeta | null },
): Promise<Response> {
  if (options.head) await res.body?.cancel();
  const headers = new Headers({
    'content-type': 'image/webp',
    'cache-control': options.published ? 'public, max-age=31536000, immutable' : 'private, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
  });
  applyMediaDimensionHeaders(headers, options.meta);
  return new Response(options.head ? null : res.body, { status: 200, headers });
}
