import { pathInLanguage } from '@mosetta/content/i18n';
import type { ILanguages } from '@mosetta/content/i18n';

export { pathInLanguage };

// WHAT A SEARCH ENGINE AND A SHARE CARD READ — derived from the page's own words (its meta), its
// route and the project's languages, against the project's PUBLIC ORIGIN: the pages may be served
// through a client's proxy (their domain rewrites /blog to us), so every absolute address a crawler
// keeps — canonical, alternates, og:url, the sitemap — names that origin, never the host the
// request reached us on.

/**
 * The project's public origin, as the trust boundary knows it (the Worker's config), handed to
 * the render in a header nobody else may set. Absent (dev, tests) → the request's own origin.
 */
export const PUBLIC_ORIGIN_HEADER = 'x-mosetta-public-origin';

export function publicOriginOf(request: Request): string {
  const declared = (request.headers.get(PUBLIC_ORIGIN_HEADER) ?? '').replace(/\/+$/, '');
  return /^https?:\/\/[^/]+$/.test(declared) ? declared : new URL(request.url).origin;
}


/**
 * The icon the site's pages wear unless a page names its own — handed to the render in a header
 * nobody outside may set: the site's own icon (its content keeps it, the runner says its address on
 * the site — `/favicon.ico?i=<tag>`), else the host's default (an https address of a picture, or an
 * SVG as a `data:` address); absent — a page wears only its own, if any.
 */
export const SITE_ICON_HEADER = 'x-mosetta-site-icon';

const ICON_RE = /^(?:https:\/\/[^\s"'<>]{1,2040}|data:image\/svg\+xml,[^\s"'<>]{1,4000}|\/favicon\.ico\?i=[0-9a-f]{12})$/;

/** an icon's address, when it may stand in a link tag — else null */
export const iconAddressOf = (value: unknown): string | null => (typeof value === 'string' && ICON_RE.test(value.trim()) ? value.trim() : null);

export function siteIconOf(request: Request): string | null {
  return iconAddressOf(request.headers.get(SITE_ICON_HEADER));
}

export interface ISeoMeta {
  readonly title?: string;
  /** the page's own icon — else the site's */
  readonly icon?: string;
  readonly description?: string;
  readonly image?: string;
  readonly date?: string;
  readonly noindex?: boolean;
}

export interface ISeoInput {
  readonly publicOrigin: string;
  /** the request's path without its language prefix — what the route matched */
  readonly pathname: string;
  readonly lang: string;
  readonly languages: ILanguages;
  readonly meta: ISeoMeta | undefined;
  /** a draft or revision preview: never indexed, nothing else said */
  readonly preview: boolean;
  /** the icon the site's pages wear (siteIconOf) — a page's own comes first */
  readonly icon?: string | null;
}

export interface IHeadTag {
  /** the head channel's key — a block writing the same key replaces the tag; attribute names
   *  are the renderer's (`hrefLang` — react writes it as `hreflang`) */
  readonly key: string;
  readonly tag: 'link' | 'meta';
  readonly attributes: Record<string, string>;
}

export function seoHeadTags(input: ISeoInput): IHeadTag[] {
  const href = iconAddressOf(input.meta?.icon) ?? iconAddressOf(input.icon);
  const icon: IHeadTag[] = href ? [{ key: 'seo:icon', tag: 'link', attributes: { rel: 'icon', href } }] : [];
  if (input.preview) return [{ key: 'seo:robots', tag: 'meta', attributes: { name: 'robots', content: 'noindex, nofollow' } }, ...icon];
  const { publicOrigin, pathname, lang, languages } = input;
  const meta = input.meta ?? {};
  const url = (l: string) => `${publicOrigin}${pathInLanguage(pathname, l, languages)}`;
  const canonical = url(lang);
  const tags: IHeadTag[] = [...icon, { key: 'seo:canonical', tag: 'link', attributes: { rel: 'canonical', href: canonical } }];
  if (meta.noindex) tags.push({ key: 'seo:robots', tag: 'meta', attributes: { name: 'robots', content: 'noindex' } });
  if (languages.languages.length > 1) {
    for (const l of languages.languages) tags.push({ key: `seo:alternate:${l}`, tag: 'link', attributes: { rel: 'alternate', hrefLang: l, href: url(l) } });
    tags.push({ key: 'seo:alternate:x-default', tag: 'link', attributes: { rel: 'alternate', hrefLang: 'x-default', href: url(languages.defaultLanguage) } });
  }
  const og = (property: string, content: string | undefined) => {
    if (content) tags.push({ key: `seo:${property}`, tag: 'meta', attributes: { property, content } });
  };
  og('og:type', meta.date ? 'article' : 'website');
  og('og:url', canonical);
  og('og:title', meta.title);
  og('og:description', meta.description);
  og('og:image', meta.image);
  og('og:locale', lang);
  if (meta.date) og('article:published_time', meta.date);
  tags.push({ key: 'seo:twitter:card', tag: 'meta', attributes: { name: 'twitter:card', content: meta.image ? 'summary_large_image' : 'summary' } });
  return tags;
}

export interface ISitemapPage {
  /** a concrete route (no parameters) */
  readonly pattern: string;
  readonly date?: string;
}

const xml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** every page in every language, each naming its siblings in the other languages */
export function sitemapXml(publicOrigin: string, pages: readonly ISitemapPage[], languages: ILanguages): string {
  const multi = languages.languages.length > 1;
  const entries = pages.flatMap((page) => languages.languages.map((lang) => {
    const loc = `${publicOrigin}${pathInLanguage(page.pattern, lang, languages)}`;
    const alternates = multi
      ? languages.languages.map((l) => `\n    <xhtml:link rel="alternate" hreflang="${xml(l)}" href="${xml(`${publicOrigin}${pathInLanguage(page.pattern, l, languages)}`)}"/>`).join('')
      : '';
    const lastmod = page.date ? `\n    <lastmod>${xml(page.date)}</lastmod>` : '';
    return `  <url>\n    <loc>${xml(loc)}</loc>${lastmod}${alternates}\n  </url>`;
  }));
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${multi ? ' xmlns:xhtml="http://www.w3.org/1999/xhtml"' : ''}>\n${entries.join('\n')}\n</urlset>\n`;
}

export function robotsTxt(publicOrigin: string): string {
  return `User-agent: *\nAllow: /\n\nSitemap: ${publicOrigin}/sitemap.xml\n`;
}

/** a published page belongs in the sitemap: a concrete route, rendered on the server, not hidden, not a layout */
export function isIndexable(pattern: string, doc: { ssr?: unknown; meta?: { noindex?: unknown } } | null): boolean {
  if (!doc || doc.ssr !== true || doc.meta?.noindex === true) return false;
  return !pattern.includes('{') && !pattern.includes('?') && !pattern.startsWith('/_');
}

/** how long a site's robots, sitemap and gone answers may be kept */
export const SEO_CACHE_CONTROL = 'public, max-age=300';

/** a page deleted while live: its route answers 410 with this — engines drop it instead of retrying */
export const GONE_HTML = '<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Gone</title></head>'
  + '<body><h1>This page is gone</h1><p>It was removed and will not come back.</p></body></html>';
