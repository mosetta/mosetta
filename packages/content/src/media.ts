// MEDIA: pictures and videos an author uploads from a settings form. They live in the project's
// private staging bucket first. A signed PUT grants no public asset. Root separately verifies
// the actual stored bytes and fresh publication rights before streaming to its fixed media/ key.
// These types/rules carry no authorization claims, credentials or general store operations.
import { ContentInvariantError } from './errors';

const IMAGE_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
};

// played by the browser as uploaded: no transcoding, so only what every browser plays
const VIDEO_TYPES: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

export type TMediaKind = 'image' | 'video';

/** the largest picture accepted — bytes */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** the largest video accepted — bytes */
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

export const MEDIA_PREFIX = 'media/';

/** where the editor asks its host to sign an upload (the host answers it itself) */
export const MEDIA_UPLOAD_PATH = '/__mosetta__/media/upload';

/** raster images and web video only: an svg can carry script, and no page needs one uploaded */
export function mediaKindOf(type: string): TMediaKind | null {
  if (Object.hasOwn(IMAGE_TYPES, type)) return 'image';
  if (Object.hasOwn(VIDEO_TYPES, type)) return 'video';
  return null;
}

export const isAllowedMediaType = (type: string): boolean => mediaKindOf(type) !== null;

/** what the browser offers in the file picker for a kind */
export const acceptedTypes = (kind: TMediaKind): string => Object.keys(kind === 'image' ? IMAGE_TYPES : VIDEO_TYPES).join(',');

const megabytes = (bytes: number): string => `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`;

/** why a file cannot go up, in words for its author — or null when it can */
export function mediaIssue(type: string, size: number): string | null {
  const kind = mediaKindOf(type);
  if (!kind) return `${type || 'this file'} is not a picture (png, jpeg, gif, webp, avif) or a video (mp4, webm)`;
  if (!Number.isInteger(size) || size <= 0) return 'the file is empty';
  const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
  return size > limit ? `the ${kind} is ${megabytes(size)} — the limit is ${megabytes(limit)}` : null;
}

/**
 * The object key of an upload: `media/<yyyy>/<mm>/<stamp>-<slug>.<ext>` — the stamp makes it
 * unique (so the CDN may cache it forever), the slug keeps the original name readable, the
 * extension follows the declared type, never the name.
 */
export function mediaObjectKey(name: string, type: string, now: Date = new Date()): string {
  const ext = IMAGE_TYPES[type] ?? VIDEO_TYPES[type];
  if (!ext) throw new ContentInvariantError('MEDIA_UNSUPPORTED_TYPE', `media: unsupported type ${type}`);
  const base = name.replace(/\.[^.]*$/, '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'media';
  const stamp = now.getTime().toString(36);
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${MEDIA_PREFIX}${yyyy}/${mm}/${stamp}-${base}.${ext}`;
}

/** A PUT only fills private staging. Publication is a separate, freshly authorized operation. */
export const MEDIA_FINALIZE_PATH = '/__mosetta__/media/finalize';
export const MEDIA_TICKET_LIFETIME_MS = 5 * 60 * 1000;

export interface IMediaUploadInput {
  readonly scopeId: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  /** SHA-256 of the file bytes, lowercase hex; the storage engine must verify it. */
  readonly sha256: string;
}
export interface IMediaUploadTicket {
  readonly ticket: string;
  readonly expiresAtMs: number;
  readonly upload: { readonly method: 'PUT'; readonly url: string; readonly headers: Readonly<Record<string, string>> };
}
export interface IMediaPublished { readonly url: string }
/** Per-event private Root port; no store operations, credentials or authorization claims. */
export interface IMediaUploadPort {
  issue(input: IMediaUploadInput): Promise<IMediaUploadTicket>;
  finalize(input: { readonly ticket: string }): Promise<IMediaPublished>;
}

export const MEDIA_COMPLETE_PATH = '/__mosetta__/media/complete';
export const MEDIA_PUBLISH_PATH = '/__mosetta__/media/publish';
export const MEDIA_SHARE_PATH = '/__mosetta__/media/share';
/** Authenticated project media listing endpoint used for content sync and deduplication. */
export const MEDIA_LIST_PATH = '/__mosetta__/media/list';
export const MEDIA_RESOURCE_PATH = '/__mosetta__/media/resource/';
/** Reserved to Root, even when a deployment uses its existing private working bucket. */
export const PRIVATE_MEDIA_PREFIX = '__mosetta_media__/';

export interface IMediaResourceTarget { readonly resourceId: string; readonly incarnation: string }
export interface IMediaSaved extends IMediaResourceTarget { readonly reference: string; readonly size: number; readonly type: string }
export interface IMediaListInput {
  readonly sha256?: string;
  readonly limit?: number;
}
export interface IMediaListItem extends IMediaResourceTarget {
  readonly reference: string;
  readonly scopeId: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly sha256: string;
  readonly published: boolean;
  readonly publicUrl?: string;
}
export interface IMediaListResult {
  readonly items: readonly IMediaListItem[];
}
export interface IMediaResourcePort {
  issue(input: IMediaUploadInput): Promise<IMediaUploadTicket>;
  complete(input: { readonly ticket: string }): Promise<IMediaSaved>;
  publish(input: IMediaResourceTarget): Promise<IMediaPublished>;
  /** Root controller only. A media lease is an explicit technical read transfer, never identity. */
  read(input: IMediaResourceTarget & { readonly range?: string; readonly head?: boolean; readonly grant?: string }): Promise<Response>;
  /** The Root reads the actual target document; callers cannot supply a reference whitelist. */
  share(input: { readonly previewToken: string; readonly expiresAtMs: number }): Promise<{ readonly grant: string | null }>;
  /** Lists caller-readable saved media assets in the current project, optionally filtered by SHA-256. */
  list?(input: IMediaListInput): Promise<IMediaListResult>;
}
const MEDIA_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const EMBEDDED_MEDIA_RESOURCE_RE = /\/__mosetta__\/media\/resource\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?![a-f0-9-/])/gi;
export const isMediaTarget = (value: IMediaResourceTarget): boolean => Boolean(value && MEDIA_UUID.test(value.resourceId) && MEDIA_UUID.test(value.incarnation));
export const mediaReference = (value: IMediaResourceTarget): string => {
  if (!isMediaTarget(value)) throw new ContentInvariantError('MEDIA_INVALID_REFERENCE', 'Invalid media reference');
  return `${MEDIA_RESOURCE_PATH}${value.resourceId}/${value.incarnation}`;
};
/** Only an exact canonical relative reference; arbitrary URLs and embedded text are not capabilities. */
export function parseMediaReference(value: string): IMediaResourceTarget | null {
  if (typeof value !== 'string' || !value.startsWith(MEDIA_RESOURCE_PATH)) return null;
  const parts = value.slice(MEDIA_RESOURCE_PATH.length).split('/');
  const target = { resourceId: parts[0], incarnation: parts[1] };
  return parts.length === 2 && isMediaTarget(target) ? target : null;
}

function collectStringMediaReferences(value: string, refs: Map<string, IMediaResourceTarget>): void {
  const exact = parseMediaReference(value);
  if (exact) {
    refs.set(mediaReference(exact), exact);
    if (refs.size > 128) throw new ContentInvariantError('MEDIA_TOO_MANY_REFERENCES', 'Too many media references');
    return;
  }
  if (!value.toLowerCase().includes(MEDIA_RESOURCE_PATH)) return;
  for (const match of value.matchAll(EMBEDDED_MEDIA_RESOURCE_RE)) {
    const target: IMediaResourceTarget = { resourceId: match[1].toLowerCase(), incarnation: match[2].toLowerCase() };
    refs.set(mediaReference(target), target);
    if (refs.size > 128) throw new ContentInvariantError('MEDIA_TOO_MANY_REFERENCES', 'Too many media references');
  }
}

/** JSON documents only, bounded independently from their transport's byte limit. Extracts both exact and embedded `/__mosetta__/media/resource/<id>/<inc>` references (including Markdown, HTML, and query-string variants). */
export function mediaReferences(document: unknown): IMediaResourceTarget[] {
  const refs = new Map<string, IMediaResourceTarget>(); let visited = 0;
  function visit(value: unknown, depth: number): void {
    if (++visited > 100_000 || depth > 128) throw new ContentInvariantError('MEDIA_SCAN_LIMIT', 'Media reference scan limit');
    if (typeof value === 'string') {
      collectStringMediaReferences(value, refs);
    } else if (Array.isArray(value)) for (const child of value) visit(child, depth + 1);
    else if (value && typeof value === 'object') for (const child of Object.values(value)) visit(child, depth + 1);
  }
  visit(document, 0); if (refs.size > 128) throw new ContentInvariantError('MEDIA_TOO_MANY_REFERENCES', 'Too many media references'); return [...refs.values()];
}
