import { Errors } from '@mosetta/core';
import { ScoutError } from '../errors';
import { HtmlText } from '../page/htmlText';
import { SiteAddressValidator } from './siteAddress';
import { SiteAnalyzer } from './siteAnalyzer';

const PAGE_MAX = 1_500_000;
const SHEET_MAX = 600_000;
const SHEETS_READ = 4;
const LINKS_KEPT = 40;
const DEFAULT_FETCH_MS = 8_000;

const SCOUT_HEADERS: Readonly<Record<string, string>> = {
  'user-agent': 'Mozilla/5.0 (compatible; mosetta-scout/1.0; +https://mosetta.org)',
  accept: 'text/html,text/css,application/xml;q=0.9,*/*;q=0.5',
};

export interface IScoutFacts {
  /** The address as the site answered it (after redirects). */
  readonly url: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly lang: string | null;
  /** What the site is built with, as far as its markup tells — Next.js, Tilda, WordPress, … */
  readonly platform: string | null;
  /** Where it is hosted, as far as its response headers tell — Vercel, Netlify, … */
  readonly host: string | null;
  /** Its own pages, by path — from its sitemap, else its links. */
  readonly pages: readonly string[];
  /** How many pages its sitemap names (`null` when it has none). */
  readonly sitemapPages: number | null;
  /** The font families its text is set in. */
  readonly fonts: readonly string[];
  /** Its most-used colors, most-used first. */
  readonly colors: readonly string[];
  /** The color its browser chrome is asked to wear. */
  readonly themeColor: string | null;
  /** How many `@keyframes` animations its stylesheets define. */
  readonly animations: number;
  /** Canvas and video counts on the first page. */
  readonly canvases: number;
  readonly videos: number;
  /** Its sections and headings, in order — the outline of its first page. */
  readonly outline: readonly string[];
  /** Feeds of its articles (RSS, Atom). */
  readonly feeds: readonly string[];
  /** A WordPress API it advertises, if any. */
  readonly wordpressApi: string | null;
  /** Repositories it links to on GitHub. */
  readonly github: readonly string[];
  /** The sharing cover image (`og:image`), resolved to an absolute URL. */
  readonly image: string | null;
  readonly icon: string | null;
}

export interface IWebScoutClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

interface IFetchTextResult {
  readonly text: string;
  readonly res: Response;
}

interface IFetchAttempt {
  readonly result: IFetchTextResult | null;
  readonly error?: Error;
}

/**
 * Fetches a site's first page, sitemap, and stylesheets over HTTP and distills structured
 * migration facts without requiring a browser.
 */
export class WebScoutClient {
  private readonly fetchImpl: typeof fetch;

  private readonly timeoutMs: number;

  constructor(options: IWebScoutClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_MS;
  }

  async scout(typed: string): Promise<IScoutFacts> {
    const asked = SiteAddressValidator.parse(typed);
    const pageAttempt = await this.fetchText(asked.toString(), PAGE_MAX);
    if (!pageAttempt.result) {
      throw ScoutError.unreachable(asked.host, pageAttempt.error);
    }

    const { text: html, res } = pageAttempt.result;
    const baseUrl = new URL(res.url || asked.toString());
    const sitemapAttempt = await this.fetchText(new URL('/sitemap.xml', baseUrl).toString(), PAGE_MAX);
    const { pages, sitemapPages } = this.collectPages(html, sitemapAttempt.result?.text ?? null, baseUrl);
    const css = await this.collectCss(html, baseUrl);

    const links = HtmlText.findTags(html, 'link');
    const ogImage = HtmlText.findMeta(html, 'og:image');
    const htmlTag = HtmlText.findTags(html, 'html')[0] ?? '';
    const rawTitle = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '';

    return {
      url: baseUrl.toString(),
      title: HtmlText.stripTags(rawTitle) || null,
      description: HtmlText.findMeta(html, 'description') ?? HtmlText.findMeta(html, 'og:description'),
      lang: HtmlText.extractAttribute(htmlTag, 'lang'),
      platform: SiteAnalyzer.detectPlatform(html, HtmlText.findMeta(html, 'generator')),
      host: SiteAnalyzer.detectHost(res.headers),
      pages,
      sitemapPages,
      fonts: SiteAnalyzer.extractFonts(css, html),
      colors: SiteAnalyzer.extractColors(css),
      themeColor: HtmlText.findMeta(html, 'theme-color'),
      animations: SiteAnalyzer.countAnimations(css),
      canvases: HtmlText.findTags(html, 'canvas').length,
      videos: HtmlText.findTags(html, 'video').length,
      outline: SiteAnalyzer.extractOutline(html),
      feeds: SiteAnalyzer.extractFeeds(links, baseUrl),
      wordpressApi: SiteAnalyzer.extractLinkHref(links, baseUrl, (rel) => rel === 'https://api.w.org/'),
      github: SiteAnalyzer.extractGithubRepos(html),
      image: ogImage ? SiteAddressValidator.tryResolve(ogImage, baseUrl)?.toString() ?? null : null,
      icon: SiteAnalyzer.extractLinkHref(links, baseUrl, (rel) => rel.split(/\s+/).includes('icon')) ?? null,
    };
  }

  private async fetchText(url: string, max: number): Promise<IFetchAttempt> {
    try {
      const res = await this.fetchImpl(url, {
        headers: { ...SCOUT_HEADERS },
        redirect: 'follow',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return { result: null };
      }
      const text = (await res.text()).slice(0, max);
      return { result: { text, res } };
    } catch (caught) {
      return { result: null, error: Errors.toError(caught) };
    }
  }

  private collectPages(
    html: string,
    sitemapText: string | null,
    baseUrl: URL,
  ): { readonly pages: readonly string[]; readonly sitemapPages: number | null } {
    const bare = (host: string): string => host.replace(/^www\./, '');
    const isOwn = (candidate: URL | null): candidate is URL => candidate !== null
      && bare(candidate.host) === bare(baseUrl.host)
      && /^https?:$/.test(candidate.protocol);

    const fromSitemap = sitemapText !== null
      ? [...sitemapText.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)]
        .map((match) => SiteAddressValidator.tryResolve(HtmlText.decodeEntities(match[1]), baseUrl))
        .filter(isOwn)
      : [];
    const fromLinks = HtmlText.findTags(html, 'a')
      .map((tag) => SiteAddressValidator.tryResolve(HtmlText.extractAttribute(tag, 'href') ?? '', baseUrl))
      .filter(isOwn);
    const chosen = fromSitemap.length > 0 ? fromSitemap : fromLinks;
    const pages = [...new Set(chosen.map((item) => item.pathname.replace(/\/+$/, '') || '/'))].slice(0, LINKS_KEPT);
    return { pages, sitemapPages: sitemapText !== null ? fromSitemap.length : null };
  }

  private async collectCss(html: string, baseUrl: URL): Promise<string> {
    const sheetUrls = SiteAnalyzer.extractStylesheetUrls(html, baseUrl, SHEETS_READ);
    const sheets = await Promise.all(sheetUrls.map((sheetUrl) => this.fetchText(sheetUrl.toString(), SHEET_MAX)));
    return [
      SiteAnalyzer.extractInlineCss(html),
      ...sheets.map((attempt) => attempt.result?.text ?? ''),
    ].join('\n');
  }
}

/** @deprecated Use `new WebScoutClient({ fetchImpl }).scout(typed)` instead. */
export function scoutSite(typed: string, fetchImpl: typeof fetch = fetch): Promise<IScoutFacts> {
  return new WebScoutClient({ fetchImpl }).scout(typed);
}
