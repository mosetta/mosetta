// A SITE'S ICON — the picture its pages wear in a browser's tab unless a page names its own, and the
// site's face wherever it is listed. It is the site's own data, kept in its content:
//
//   icon.json           { "tag": "<12 hex>", "type": "image/svg+xml" }   — which icon the site has now
//   icons/<tag>.json    { "type": "…", "svg": "<svg…>" } | { "type": "…", "base64": "…" }  — the picture
//
// The site serves it itself at `/favicon.ico?i=<tag>` (the runner answers: an address that changes
// with the picture, so it may be kept), and its pages link to that address. An SVG is kept only made
// safe — shapes alone; any other picture as its bytes. Whoever may write the site's content sets it:
// the editor's own action (a tool of the site's assistants too), or whoever seeds a new site.
import { ContentBaseError } from './errors';
import { ICON_PATH, iconDataPath } from './paths';

/** what an SVG icon may weigh — a picture of a few shapes, never a page */
export const SVG_MAX = 20_000;
/** what any other picture kept as an icon may weigh, in bytes */
export const ICON_BYTES_MAX = 300_000;

const SVG_TYPE = 'image/svg+xml';

/** the pictures an icon may be, by content type — an `.ico` goes by either of its two names */
const PICTURE_TYPES: Readonly<Record<string, string>> = {
  'image/png': 'image/png',
  'image/x-icon': 'image/x-icon',
  'image/vnd.microsoft.icon': 'image/x-icon',
  'image/webp': 'image/webp',
  'image/gif': 'image/gif',
  'image/jpeg': 'image/jpeg',
};

/** which icon a site has now — the pointer its pages and its faces go by */
export interface ISiteIconPointer {
  readonly tag: string;
  readonly type: string;
}

/** the picture itself: an SVG as text (made safe), any other as its bytes in base64 */
export type TSiteIconPicture
  = | { readonly type: typeof SVG_TYPE; readonly svg: string }
  | { readonly type: string; readonly base64: string };

/** a picture that is no icon — the reason in words for whoever gave it (a person, a model) */
export class SiteIconError extends ContentBaseError {
  constructor(message: string) {
    super({
      appErrorType: 'SITE_ICON_INVALID',
      message,
      status: 400,
      exposure: 'public',
    });
  }
}

/** what keeping an icon needs of the site's content: JSON documents by path */
export interface ISiteIconDocuments {
  read(path: string): Promise<unknown>;
  write(path: string, json: unknown): Promise<void>;
  delete(path: string): Promise<void>;
}

// what an icon may not hold: anything that runs, reaches out or pulls another document in
const UNSAFE_SVG = new RegExp([
  '<!doctype', '<!entity', '<\\?(?!xml\\b)', '<script', '<foreignobject', '<iframe', '<object', '<embed', '<image', '<audio', '<video', '<animate[^>]*\\bhref',
  '\\son[a-z]+\\s*=', 'javascript:', 'vbscript:', '@import',
  // a reference to the icon's own parts (#id) only — the quote is part of the look-ahead, so it cannot be skipped
  '(?:xlink:)?href\\s*=\\s*(?!["\']?#)', 'url\\(\\s*(?!["\']?#)', 'data:',
].join('|'), 'i');

/** an SVG made safe to keep and show as an icon — null: it is none, or holds what must not be there */
export function cleanSvg(text: string): string | null {
  const svg = text.trim()
    .replace(/^<\?xml[^>]*\?>\s*/i, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  if (!svg || svg.length > SVG_MAX || !/^<svg[\s>]/i.test(svg) || !/<\/svg>$/i.test(svg)) return null;
  if (UNSAFE_SVG.test(svg)) return null;
  // shown as a file it needs its namespace — a model often leaves it out
  return /^<svg[^>]*\sxmlns=/i.test(svg) ? svg : svg.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
}

const TAG_RE = /^[0-9a-f]{12}$/;

/** the site's own address of its icon: it names the picture, so a browser may keep what it got */
export const siteIconAddress = (tag: string): string => `/favicon.ico?i=${tag}`;

/** the tag an icon's address names — null: the address asks for whatever icon the site has */
export const siteIconTagOf = (url: URL): string | null => {
  const tag = url.searchParams.get('i');
  return tag && TAG_RE.test(tag) ? tag : null;
};

/** the pointer a document holds — null: the site has no icon of its own */
export function siteIconPointerOf(doc: unknown): ISiteIconPointer | null {
  const held = doc as { tag?: unknown; type?: unknown } | null;
  return typeof held?.tag === 'string' && TAG_RE.test(held.tag) && typeof held.type === 'string' && (held.type === SVG_TYPE || Object.hasOwn(PICTURE_TYPES, held.type))
    ? { tag: held.tag, type: held.type }
    : null;
}

/** the picture a document holds, as it is served — null: none, or not one an icon may be */
export function siteIconPictureOf(doc: unknown): { readonly type: string; readonly body: string | Uint8Array } | null {
  const held = doc as { type?: unknown; svg?: unknown; base64?: unknown } | null;
  if (held?.type === SVG_TYPE && typeof held.svg === 'string') {
    // made safe again on the way out: what is served is never trusted to what was stored
    const svg = cleanSvg(held.svg);
    return svg ? { type: SVG_TYPE, body: svg } : null;
  }
  if (typeof held?.type !== 'string' || !Object.hasOwn(PICTURE_TYPES, held.type) || typeof held.base64 !== 'string') return null;
  try {
    return { type: held.type, body: Uint8Array.from(atob(held.base64), (c) => c.charCodeAt(0)) };
  } catch {
    // fallback: corrupted base64 icon payload is treated as missing
    return null;
  }
}

function base64Of(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** an SVG as an icon's picture — refused when it holds more than shapes */
export function svgIcon(text: string): TSiteIconPicture {
  const svg = cleanSvg(text);
  if (!svg) throw new SiteIconError(`not an icon a site may keep: an SVG up to ${SVG_MAX} characters, with shapes only — no scripts, links, pictures or fonts from elsewhere`);
  return { type: SVG_TYPE, svg };
}

/** a picture's bytes as an icon's picture, by the type it was said to be (or its address's ending) */
export function pictureIcon(bytes: Uint8Array, contentType: string, from = ''): TSiteIconPicture {
  if (!bytes.byteLength || bytes.byteLength > ICON_BYTES_MAX) throw new SiteIconError(`the picture is empty or larger than ${ICON_BYTES_MAX / 1000} KB`);
  const said = contentType.split(';')[0].trim().toLowerCase();
  if (said === SVG_TYPE || /\.svg(?:[?#]|$)/i.test(from)) return svgIcon(new TextDecoder().decode(bytes));
  const type = PICTURE_TYPES[said] ?? (/\.ico(?:[?#]|$)/i.test(from) ? 'image/x-icon' : null);
  if (!type) throw new SiteIconError(`${from || said || 'this file'} is no picture an icon can be (png, ico, webp, gif, jpeg, svg)`);
  return { type, base64: base64Of(bytes) };
}

/** a picture at a public address as an icon's picture */
export async function fetchedIcon(url: string, fetchImpl: typeof fetch = fetch): Promise<TSiteIconPicture> {
  if (!/^https:\/\//i.test(url)) throw new SiteIconError('an https address of a picture');
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; mosetta; +https://mosetta.org)', accept: 'image/*' }, redirect: 'follow' });
  } catch {
    throw new SiteIconError(`${url} could not be read`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new SiteIconError(`${url} answered ${res.status}`);
  }
  if (Number(res.headers.get('content-length') ?? '0') > ICON_BYTES_MAX) {
    await res.body?.cancel();
    throw new SiteIconError(`the picture at ${url} is larger than ${ICON_BYTES_MAX / 1000} KB`);
  }
  return pictureIcon(new Uint8Array(await res.arrayBuffer()), res.headers.get('content-type') ?? '', url);
}

const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** the site's icon as its content says it now — null: none of its own */
export async function readSiteIcon(documents: Pick<ISiteIconDocuments, 'read'>): Promise<ISiteIconPointer | null> {
  return siteIconPointerOf(await documents.read(ICON_PATH).catch(() => null));
}

/**
 * The picture kept as the site's icon: named by its own bytes (the same picture, the same address),
 * the pointer turned to it, the picture it replaced gone. The site's readers learn of it with the
 * next content generation — the caller marks one.
 */
export async function writeSiteIcon(documents: ISiteIconDocuments, picture: TSiteIconPicture): Promise<ISiteIconPointer> {
  const words = 'svg' in picture ? picture.svg : picture.base64;
  const tag = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${picture.type}\n${words}`))).slice(0, 12);
  const before = await readSiteIcon(documents);
  await documents.write(iconDataPath(tag), picture);
  const pointer: ISiteIconPointer = { tag, type: picture.type };
  await documents.write(ICON_PATH, pointer);
  if (before && before.tag !== tag) await documents.delete(iconDataPath(before.tag)).catch(() => undefined);
  return pointer;
}

/** the site goes back to no icon of its own */
export async function removeSiteIcon(documents: ISiteIconDocuments): Promise<void> {
  const before = await readSiteIcon(documents);
  if (!before) return;
  await documents.delete(ICON_PATH);
  await documents.delete(iconDataPath(before.tag)).catch(() => undefined);
}
