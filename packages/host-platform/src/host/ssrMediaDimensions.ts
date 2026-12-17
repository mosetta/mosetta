// Zero-CLS SSR HTML enrichment: attaches natural width, height, and zero-specificity aspect-ratio
// rules to project media <img> tags that lack explicit dimensions.

export interface ISsrMediaDimensions {
  readonly resourceId: string;
  readonly width: number;
  readonly height: number;
  readonly aspectRatio: number;
}

const IMG_TAG_RE = /<img\b[^>]*>/gi;
const SRC_ATTR_RE = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i;
const HAS_WIDTH_RE = /\bwidth\s*=/i;
const HAS_HEIGHT_RE = /\bheight\s*=/i;
const CANONICAL_RESOURCE_RE = /^\/__mosetta__\/media\/resource\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/[a-f0-9-]{36}(?:\?.*)?$/i;
const MEDIA_UUID_IN_URL_RE = /\/media\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\//i;

export type TMediaDimensionsResolver = (lookup: {
  readonly resourceIds: readonly string[];
  readonly publicUrls: readonly string[];
}) => Promise<ReadonlyMap<string, ISsrMediaDimensions>>;

interface IMediaImgMatch {
  readonly full: string;
  readonly start: number;
  readonly end: number;
  readonly src: string;
  readonly resourceId: string | null;
  readonly publicUrl: string | null;
}

function extractResourceId(src: string): string | null {
  const canon = CANONICAL_RESOURCE_RE.exec(src);
  if (canon) return canon[1].toLowerCase();
  const urlUuid = MEDIA_UUID_IN_URL_RE.exec(src);
  return urlUuid ? urlUuid[1].toLowerCase() : null;
}

function parseMediaImgMatch(match: RegExpMatchArray): IMediaImgMatch | null {
  const tag = match[0];
  if (match.index === undefined || (HAS_WIDTH_RE.test(tag) && HAS_HEIGHT_RE.test(tag))) return null;
  const srcMatch = SRC_ATTR_RE.exec(tag);
  const src = srcMatch ? (srcMatch[1] || srcMatch[2] || '') : '';
  if (!src) return null;
  const resourceId = extractResourceId(src);
  const publicUrl = /^https?:\/\//i.test(src) ? src : null;
  if (!resourceId && !publicUrl) return null;
  return { full: tag, start: match.index, end: match.index + tag.length, src, resourceId, publicUrl };
}

function extractMediaImgMatches(html: string): IMediaImgMatch[] {
  const matches: IMediaImgMatch[] = [];
  for (const match of html.matchAll(IMG_TAG_RE)) {
    const parsed = parseMediaImgMatch(match);
    if (parsed) matches.push(parsed);
  }
  return matches;
}

function enrichImgTag(tag: string, dims: ISsrMediaDimensions): string {
  const additions: string[] = [];
  if (!HAS_WIDTH_RE.test(tag)) additions.push(`width="${dims.width}"`);
  if (!HAS_HEIGHT_RE.test(tag)) additions.push(`height="${dims.height}"`);
  additions.push(`data-mosetta-media="${dims.resourceId}"`);
  const insert = ' ' + additions.join(' ');
  if (tag.endsWith('/>')) return `${tag.slice(0, -2)}${insert} />`;
  return `${tag.slice(0, -1)}${insert}>`;
}

/**
 * Enriches SSR HTML `<img>` tags referencing project media with natural `width`/`height` attributes
 * and a zero-specificity `<style>` block setting `aspect-ratio` and `height:auto` so layout never shifts (0 CLS).
 */
export async function injectSsrMediaDimensions(
  html: string,
  resolveDimensions: TMediaDimensionsResolver,
): Promise<string> {
  if (!html.includes('<img')) return html;
  const candidates = extractMediaImgMatches(html);
  if (candidates.length === 0) return html;

  const resourceIds = candidates.map((c) => c.resourceId).filter((v): v is string => v !== null);
  const publicUrls = candidates.map((c) => c.publicUrl).filter((v): v is string => v !== null);
  const resolved = await resolveDimensions({ resourceIds, publicUrls });
  if (resolved.size === 0) return html;

  const applied = new Map<string, ISsrMediaDimensions>();
  let out = '';
  let cursor = 0;
  for (const item of candidates) {
    const dims = (item.resourceId ? resolved.get(item.resourceId) : undefined)
      ?? (item.publicUrl ? resolved.get(item.publicUrl) : undefined);
    if (!dims) continue;
    out += html.slice(cursor, item.start) + enrichImgTag(item.full, dims);
    cursor = item.end;
    applied.set(dims.resourceId, dims);
  }
  if (applied.size === 0) return html;
  out += html.slice(cursor);

  const rules = [
    ':where(img[data-mosetta-media]){height:auto}',
    ...[...applied.values()].map((d) => `:where(img[data-mosetta-media="${d.resourceId}"]){aspect-ratio:${d.width}/${d.height}}`),
  ].join('');
  const styleTag = `<style data-mosetta-media-cls>${rules}</style>`;
  const headClose = out.indexOf('</head>');
  return headClose !== -1 ? out.slice(0, headClose) + styleTag + out.slice(headClose) : styleTag + out;
}

/** Applies 0-CLS media dimensions to an HTML Response while preserving status and headers. */
export async function withSsrMediaDimensions(
  response: Response,
  resolveDimensions: TMediaDimensionsResolver | null | undefined,
  skip = false,
): Promise<Response> {
  if (skip || !resolveDimensions || response.status !== 200) return response;
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/html')) return response;
  const html = await response.text();
  try {
    const enriched = await injectSsrMediaDimensions(html, resolveDimensions);
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    return new Response(enriched, { status: response.status, headers });
  } catch {
    // safe: never fail SSR HTML delivery if optional dimension enrichment errors
    return new Response(html, { status: response.status, headers: response.headers });
  }
}
