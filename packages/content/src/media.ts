// MEDIA: pictures and videos an author uploads from a settings form. They live in the project's
// PUBLIC media store (its CDN folder) under `media/…` — a public asset like a module's css. The
// browser puts the file there itself, through an address the Worker signed for exactly that key,
// type and size (a video does not travel through a server action). The rules are pure data: what
// may go up, how big, and under which key.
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
export const MEDIA_UPLOAD_PATH = '/__distrojs__/media/upload';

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
  if (!ext) throw new Error(`media: unsupported type ${type}`);
  const base = name.replace(/\.[^.]*$/, '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'media';
  const stamp = now.getTime().toString(36);
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${MEDIA_PREFIX}${yyyy}/${mm}/${stamp}-${base}.${ext}`;
}
