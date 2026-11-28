import { HtmlText } from '../page/htmlText';
import { SiteAddressValidator } from './siteAddress';

/** GitHub top-level paths that belong to GitHub itself rather than a user's repository. */
const GITHUB_OWN_PATHS = new Set([
  'features', 'about', 'pricing', 'sponsors', 'topics', 'marketplace', 'orgs', 'settings',
  'site', 'login', 'join', 'enterprise', 'explore', 'collections', 'trending', 'readme',
  'security', 'customer-stories', 'solutions', 'resources', 'apps',
]);

const GENERIC_FONTS = new Set([
  'inherit', 'initial', 'serif', 'sans-serif', 'monospace', 'system-ui', 'ui-sans-serif',
  'ui-serif', 'ui-monospace', 'cursive', 'fantasy', '-apple-system', 'blinkmacsystemfont',
  'segoe ui', 'helvetica', 'arial', 'helvetica neue', 'roboto', 'menlo', 'monaco',
  'consolas', 'courier new', 'sfmono-regular', 'emoji', 'apple color emoji',
  'segoe ui emoji', 'noto color emoji', 'var',
]);

const PLAIN_COLORS = new Set(['#000000', '#ffffff']);

function formatHex(r: number, g: number, b: number): string {
  const toHex = (value: number): string => Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function firstNonGenericFont(fontList: string): string | undefined {
  return fontList
    .split(',')
    .map((entry) => entry.trim())
    .find((entry) => !GENERIC_FONTS.has(entry.replace(/['"]/g, '').toLowerCase()));
}

/** Pure HTML and CSS analysis helpers used when scouting a site. */
export class SiteAnalyzer {
  /** Detects the platform or framework a site is built with — first match wins. */
  static detectPlatform(html: string, generator: string | null): string | null {
    const g = (generator ?? '').toLowerCase();
    const marks: readonly [string, RegExp | boolean][] = [
      ['WordPress', g.includes('wordpress') || /wp-content\/|wp-includes\//.test(html)],
      ['Tilda', g.includes('tilda') || /tildacdn\.com|data-tilda-/i.test(html)],
      ['Webflow', g.includes('webflow') || /data-wf-site|website-files\.com/i.test(html)],
      ['Wix', g.includes('wix') || /wixstatic\.com|static\.parastorage\.com/i.test(html)],
      ['Squarespace', g.includes('squarespace') || /squarespace\.com|static1\.squarespace/i.test(html)],
      ['Framer', g.includes('framer') || /framerusercontent\.com|data-framer-/i.test(html)],
      ['Shopify', /cdn\.shopify\.com|Shopify\.theme/i.test(html)],
      ['Ghost', g.includes('ghost')],
      ['Hugo', g.includes('hugo')],
      ['Gatsby', g.includes('gatsby') || /___gatsby/.test(html)],
      ['Astro', g.includes('astro') || /astro-island|data-astro-/i.test(html)],
      ['Next.js', /\/_next\/static\/|__NEXT_DATA__|next-route-announcer/.test(html)],
      ['Nuxt', /\/_nuxt\/|__NUXT__/.test(html)],
      ['SvelteKit', /__sveltekit|\/_app\/immutable\//.test(html)],
      ['Vite (React or Vue)', /\/assets\/index-[\w-]+\.js/.test(html)],
    ];
    const matched = marks.find(([, found]) => found === true || (found instanceof RegExp && found.test(html)));
    return matched?.[0] ?? (generator || null);
  }

  /** Detects the hosting provider from HTTP response headers. */
  static detectHost(headers: Headers): string | null {
    if (headers.has('x-vercel-id')) return 'Vercel';
    if (headers.has('x-nf-request-id')) return 'Netlify';
    const server = (headers.get('server') ?? '').toLowerCase();
    if (server.includes('github.com')) return 'GitHub Pages';
    if (headers.has('x-amz-cf-id')) return 'AWS CloudFront';
    if (headers.has('fly-request-id')) return 'Fly.io';
    if (server === 'cloudflare') return 'Cloudflare';
    return null;
  }

  /** Extracts primary font families from CSS rules, custom properties, `@font-face`, and Google Fonts links. */
  static extractFonts(css: string, html: string): string[] {
    const counts = new Map<string, number>();
    const vars = SiteAnalyzer.collectCssVars(css);
    const resolve = (value: string): string => value.replace(
      /var\(\s*(--[\w-]+)[^)]*\)/g,
      (whole, name: string) => vars.get(name) ?? whole,
    );
    const add = (name: string, weight = 1): void => {
      const clean = name.trim().replace(/^['"]|['"]$/g, '').trim();
      if (!clean || clean.startsWith('var(') || GENERIC_FONTS.has(clean.toLowerCase()) || /^__/.test(clean) || clean.length > 40) {
        return;
      }
      counts.set(clean, (counts.get(clean) ?? 0) + weight);
    };

    for (const match of css.matchAll(/font-family\s*:\s*([^;}{]+)/gi)) {
      const first = firstNonGenericFont(resolve(match[1]));
      if (first) add(first);
    }
    for (const match of css.matchAll(/(?:^|[}\s,])(?:html|body)\s*{[^}]*font-family\s*:\s*([^;}]+)/gi)) {
      const first = firstNonGenericFont(resolve(match[1]));
      if (first) add(first, 10);
    }
    for (const match of css.matchAll(/@font-face\s*{[^}]*font-family\s*:\s*([^;}]+)/gi)) {
      add(match[1], 2);
    }
    SiteAnalyzer.collectGoogleFonts(html, add);

    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name)
      .slice(0, 4);
  }

  /** Extracts the most-used `#rrggbb` colors in CSS, keeping pure black and white last. */
  static extractColors(css: string): string[] {
    const counts = new Map<string, number>();
    const add = (color: string): void => {
      counts.set(color, (counts.get(color) ?? 0) + 1);
    };
    for (const match of css.matchAll(/#([0-9a-f]{3}|[0-9a-f]{6})\b/gi)) {
      const h = match[1].toLowerCase();
      add(h.length === 3 ? `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}` : `#${h}`);
    }
    for (const match of css.matchAll(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/gi)) {
      add(formatHex(Number(match[1]), Number(match[2]), Number(match[3])));
    }
    return [...counts.entries()]
      .sort((a, b) => (PLAIN_COLORS.has(a[0]) ? 1 : 0) - (PLAIN_COLORS.has(b[0]) ? 1 : 0) || b[1] - a[1])
      .map(([color]) => color)
      .slice(0, 8);
  }

  /** Extracts up to 24 `h1`–`h3` headings in document order. */
  static extractOutline(html: string): string[] {
    const out: string[] = [];
    for (const match of html.matchAll(/<(h[1-3])\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      const label = /aria-label\s*=\s*"([^"]+)"/i.exec(match[2])?.[1];
      const raw = HtmlText.decodeEntities(match[2].replace(/<[^>]+>/g, ' ')).trim();
      const rawWords = label
        ? HtmlText.decodeEntities(label)
        : /^(\S\s+)+\S$/u.test(raw)
          ? raw.split(/\s{2,}/).map((word) => word.replace(/\s+/g, '')).join(' ')
          : HtmlText.stripTags(match[2]);
      const words = rawWords.slice(0, 80);
      if (words) out.push(`${match[1].toLowerCase()}: ${words}`);
      if (out.length >= 24) break;
    }
    return out;
  }

  static extractGithubRepos(html: string): string[] {
    const repos = [...html.matchAll(/https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)/g)]
      .filter((match) => !GITHUB_OWN_PATHS.has(match[1].toLowerCase()))
      .map((match) => `https://github.com/${match[1]}/${match[2].replace(/\.git$/, '')}`);
    return [...new Set(repos)].slice(0, 5);
  }

  static extractFeeds(links: readonly string[], baseUrl: URL): string[] {
    const feeds = links
      .filter((link) => /alternate/i.test(HtmlText.extractAttribute(link, 'rel') ?? '')
        && /(rss|atom)\+xml/i.test(HtmlText.extractAttribute(link, 'type') ?? ''))
      .map((link) => SiteAddressValidator.tryResolve(HtmlText.extractAttribute(link, 'href') ?? '', baseUrl)?.toString())
      .filter((resolved): resolved is string => Boolean(resolved));
    return [...new Set(feeds)].slice(0, 3);
  }

  static extractLinkHref(
    links: readonly string[],
    baseUrl: URL,
    predicate: (rel: string, type: string) => boolean,
  ): string | null {
    const found = links.find((link) => predicate(
      (HtmlText.extractAttribute(link, 'rel') ?? '').toLowerCase(),
      (HtmlText.extractAttribute(link, 'type') ?? '').toLowerCase(),
    ));
    const href = found ? HtmlText.extractAttribute(found, 'href') : null;
    return href ? SiteAddressValidator.tryResolve(href, baseUrl)?.toString() ?? null : null;
  }

  static extractInlineCss(html: string): string {
    const styleBlocks = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((match) => match[1]).join('\n');
    const styleAttrs = HtmlText.findTags(html, '[a-z][a-z0-9-]*')
      .map((tag) => HtmlText.extractAttribute(tag, 'style') ?? '')
      .filter(Boolean)
      .join(';');
    return `${styleBlocks}\n${styleAttrs}`;
  }

  static extractStylesheetUrls(html: string, baseUrl: URL, limit: number): URL[] {
    return HtmlText.findTags(html, 'link')
      .filter((link) => /stylesheet/i.test(HtmlText.extractAttribute(link, 'rel') ?? ''))
      .map((link) => SiteAddressValidator.tryResolve(HtmlText.extractAttribute(link, 'href') ?? '', baseUrl))
      .filter((resolved): resolved is URL => resolved !== null)
      .slice(0, limit);
  }

  static countAnimations(css: string): number {
    return (css.match(/@(?:-webkit-)?keyframes\s+[\w-]+/g) ?? []).length;
  }

  private static collectCssVars(css: string): Map<string, string> {
    const vars = new Map<string, string>();
    for (const match of css.matchAll(/(--[\w-]+)\s*:\s*([^;}{]+)/g)) {
      if (!vars.has(match[1])) vars.set(match[1], match[2]);
    }
    return vars;
  }

  private static collectGoogleFonts(html: string, add: (name: string, weight?: number) => void): void {
    for (const link of HtmlText.findTags(html, 'link')) {
      const href = HtmlText.extractAttribute(link, 'href') ?? '';
      const families = /fonts\.googleapis\.com\/css2?\?([^"' ]+)/.exec(href)?.[1];
      if (!families) continue;
      for (const param of families.split('&').filter((part) => part.startsWith('family='))) {
        try {
          add(decodeURIComponent(param.slice(7).split(':')[0].replace(/\+/g, ' ')), 3);
        } catch {
          // fallback: malformed percent-encoding in third-party font query is skipped
        }
      }
    }
  }
}

/** @deprecated Use `SiteAnalyzer.detectPlatform` instead. */
export function platformOf(html: string, generator: string | null): string | null {
  return SiteAnalyzer.detectPlatform(html, generator);
}

/** @deprecated Use `SiteAnalyzer.detectHost` instead. */
export function hostOf(headers: Headers): string | null {
  return SiteAnalyzer.detectHost(headers);
}

/** @deprecated Use `SiteAnalyzer.extractFonts` instead. */
export function fontsOf(css: string, html: string): string[] {
  return SiteAnalyzer.extractFonts(css, html);
}

/** @deprecated Use `SiteAnalyzer.extractColors` instead. */
export function colorsOf(css: string): string[] {
  return SiteAnalyzer.extractColors(css);
}

/** @deprecated Use `SiteAnalyzer.extractOutline` instead. */
export function outlineOf(html: string): string[] {
  return SiteAnalyzer.extractOutline(html);
}
