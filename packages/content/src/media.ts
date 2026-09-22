// MEDIA: pictures an author uploads from the settings form. They live in the PUBLIC store (the
// CDN folder of the project) under `media/…` — a picture is a public asset like a module's css.
// The rules are pure data: what may go up, how big, and under which key.
const MEDIA_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
};

/** the largest picture the form accepts — bytes of the decoded file */
export const MAX_MEDIA_BYTES = 8 * 1024 * 1024;

export const MEDIA_PREFIX = 'media/';

/** raster images only: an svg can carry script, and no blog needs one uploaded */
export const isAllowedMediaType = (type: string): boolean => Object.hasOwn(MEDIA_TYPES, type);

/**
 * The object key of an upload: `media/<yyyy>/<mm>/<stamp>-<slug>.<ext>` — the stamp makes it
 * unique (so the CDN may cache it forever), the slug keeps the original name readable, the
 * extension follows the declared type, never the name.
 */
export function mediaObjectKey(name: string, type: string, now: Date = new Date()): string {
  const ext = MEDIA_TYPES[type];
  if (!ext) throw new Error(`media: unsupported type ${type}`);
  const base = name.replace(/\.[^.]*$/, '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'image';
  const stamp = now.getTime().toString(36);
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${MEDIA_PREFIX}${yyyy}/${mm}/${stamp}-${base}.${ext}`;
}

/** base64 (no data-url prefix) → bytes; a malformed payload is refused, not half-decoded */
export function decodeBase64(data: string): Uint8Array {
  const clean = data.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) throw new Error('media: payload is not base64');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
