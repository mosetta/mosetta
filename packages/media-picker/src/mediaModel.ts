import type { IMediaListItem, IMediaResourceTarget } from '@mosetta/content/media';
import { MediaPickerConflictError, MediaPickerRequestError } from './errors';

export const DEFAULT_MEDIA_PAGE_SIZE = 48;
export const MEDIA_DESCRIBE_PATH = '/__mosetta__/media/describe';
export const HOST_PROJECT_CAPABILITIES_PATH = '/__mosetta__/project';

export interface IMediaUsage {
  readonly kind: 'pages' | 'prefabs';
  readonly key: string;
  readonly scopeId: string;
  readonly draftId?: string;
  readonly draft: boolean;
  readonly published: boolean;
}

export interface IMediaMetadata {
  readonly title: string;
  readonly description: string;
  readonly width?: number;
  readonly height?: number;
  readonly durationMs?: number;
}

export interface IMediaItem extends IMediaListItem, IMediaMetadata {
  readonly originalName: string;
  readonly createdAt: number;
  readonly aspectRatio?: number;
  readonly thumbUrl?: string;
  readonly usages: readonly IMediaUsage[];
  /** A hidden reference blocks deletion without exposing its location. */
  readonly inUse: boolean;
  readonly historical: boolean;
}

export interface IMediaFilter {
  readonly query: string;
  readonly kind: string;
  readonly publication: string;
  readonly unused: boolean;
}

export interface IMediaListParams {
  readonly limit?: number;
  readonly cursor?: string | null;
  readonly query?: string;
  readonly kind?: string;
  readonly publication?: string;
  readonly unused?: boolean;
}

export interface IMediaPageResult {
  readonly items: readonly IMediaItem[];
  readonly totalCount: number;
  readonly nextCursor: string | null;
}

export interface IMediaAiDescribeResult {
  readonly available: boolean;
  readonly title?: string;
  readonly description?: string;
  readonly error?: string;
}

/** Optional metadata returned alongside a selected or uploaded media reference. */
export interface IMediaPickedMeta {
  readonly alt?: string;
  readonly width?: number;
  readonly height?: number;
  readonly mimeType?: string;
}

interface IMediaResponse {
  readonly items?: readonly IMediaItem[];
  readonly totalCount?: number;
  readonly nextCursor?: string | null;
  readonly item?: IMediaItem | null;
  readonly duplicate?: IMediaItem | null;
  readonly ok?: boolean;
  readonly error?: { readonly code?: string; readonly message?: string };
  readonly usages?: readonly IMediaUsage[];
}

const hostMediaCache = new Map<string, Promise<string | null>>();

/** Clears cached host media capability probes (useful in tests). */
export function resetHostMediaCapabilityCache(): void {
  hostMediaCache.clear();
}

/**
 * Probes once per origin whether the current host exposes Mosetta media doors.
 * Returns the media upload path (e.g. `/__mosetta__/media/upload`) or `null` in standalone environments.
 */
export function detectHostMediaCapability(): Promise<string | null> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return Promise.resolve(null);
  }
  const origin = window.location?.origin || 'default';
  const cached = hostMediaCache.get(origin);
  if (cached) return cached;

  const probe = (async (): Promise<string | null> => {
    try {
      const response = await fetch(HOST_PROJECT_CAPABILITIES_PATH, {
        method: 'GET',
        headers: { accept: 'application/json' },
      });
      if (!response.ok) return null;
      const body = await response.json().catch(() => null) as {
        readonly capabilities?: { readonly media?: unknown };
      } | null;
      const mediaPath = body?.capabilities?.media;
      return typeof mediaPath === 'string' && mediaPath.startsWith('/') ? mediaPath : null;
    } catch {
      // safe: standalone or offline environment falls back gracefully without throwing
      return null;
    }
  })();

  hostMediaCache.set(origin, probe);
  return probe;
}

/** Project-relative transport for `/__mosetta__/media/library` and AI describe. */
export class MediaLibraryClient {
  private static async request(body: object, signal?: AbortSignal): Promise<IMediaResponse> {
    const response = await fetch('/__mosetta__/media/library', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const data = await response.json().catch(() => null) as IMediaResponse | null;
    if (!response.ok || !data) {
      const message = data?.error?.message ?? 'Could not open project media. Try again.';
      if (response.status === 409 && data?.error?.code === 'MEDIA_IN_USE' && data.usages) {
        throw new MediaPickerConflictError(message, { usages: data.usages });
      }
      throw new MediaPickerRequestError(message, response.status);
    }
    return data;
  }

  static async listPage(params: IMediaListParams = {}, signal?: AbortSignal): Promise<IMediaPageResult> {
    const body: Record<string, unknown> = { action: 'list', limit: params.limit ?? DEFAULT_MEDIA_PAGE_SIZE };
    if (params.cursor) body.cursor = params.cursor;
    if (params.query?.trim()) body.query = params.query.trim();
    if (params.kind) body.kind = params.kind;
    if (params.publication) body.publication = params.publication;
    if (params.unused) body.unused = true;
    const data = await this.request(body, signal);
    if (!data.items) throw new MediaPickerRequestError('The project did not return a media list.');
    return {
      items: data.items,
      totalCount: typeof data.totalCount === 'number' ? data.totalCount : data.items.length,
      nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
    };
  }

  static async get(resourceId: string, signal?: AbortSignal): Promise<IMediaItem | null> {
    const data = await this.request({ action: 'get', resourceId }, signal);
    if (data.item !== undefined) return data.item;
    if (data.items) return data.items.find((row) => row.resourceId === resourceId) ?? null;
    return null;
  }

  static async checkDuplicate(sha256: string, signal?: AbortSignal): Promise<IMediaItem | null> {
    try {
      const data = await this.request({ action: 'checkDuplicate', sha256 }, signal);
      return data.duplicate ?? null;
    } catch {
      // safe: duplicate lookup is best-effort and must never block uploading
      return null;
    }
  }

  static async saveMeta(
    { resourceId, incarnation }: IMediaResourceTarget,
    metadata: IMediaMetadata,
    thumbBase64?: string | null,
  ): Promise<IMediaItem | null> {
    const data = await this.request({
      action: 'saveMeta',
      resourceId,
      incarnation,
      metadata,
      ...(thumbBase64 ? { thumbBase64 } : {}),
    });
    if (!data.ok) throw new MediaPickerRequestError('The media metadata could not be saved.');
    return data.item ?? null;
  }

  static async change(
    { resourceId, incarnation }: IMediaResourceTarget,
    change: { action: 'edit'; metadata: IMediaMetadata } | { action: 'delete' },
  ): Promise<void> {
    const result = await this.request({ ...change, resourceId, incarnation });
    if (!result.ok) throw new MediaPickerRequestError('The media change could not be saved.');
  }

  static async aiAvailable(signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await fetch(MEDIA_DESCRIBE_PATH, { method: 'GET', signal });
      if (!res.ok) return false;
      const body = await res.json().catch(() => null) as { available?: unknown } | null;
      return body?.available === true;
    } catch {
      // safe: AI describe availability fails closed so the button stays hidden
      return false;
    }
  }

  static async describeWithAi(
    imageDataUrl: string,
    filename?: string,
    signal?: AbortSignal,
  ): Promise<IMediaAiDescribeResult> {
    try {
      const res = await fetch(MEDIA_DESCRIBE_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageDataUrl, ...(filename ? { filename } : {}) }),
        signal,
      });
      const data = await res.json().catch(() => null) as {
        available?: boolean;
        status?: string;
        title?: string;
        description?: string;
        message?: string;
      } | null;
      if (!res.ok || !data) return { available: true, error: 'Could not describe this image right now.' };
      if (data.available === false || data.status === 'unavailable') return { available: false };
      if (data.status === 'error' || (!data.title && !data.description)) {
        return { available: true, error: data.message ?? 'Could not describe this image right now.' };
      }
      return { available: true, title: data.title, description: data.description };
    } catch {
      // safe: AI description errors never block uploading
      return { available: true, error: 'Could not describe this image right now.' };
    }
  }
}

export { MediaCatalog } from './mediaCatalog';
