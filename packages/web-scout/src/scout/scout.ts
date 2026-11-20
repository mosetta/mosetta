// SCOUTING A SITE that is about to move here: what can be learned of it in a few seconds, while its
// owner answers the first questions — what it is built with, what pages it has, how it looks (its
// faces, its colours, whether it moves), where its words come from (feeds, a WordPress API) and
// where its code lives (a GitHub link). No browser for this part: the page's markup and its style
// sheets are read as text. What a person sees of it is the first sign that their site has been
// understood; what the assistant gets of it is the start of its work.

const PAGE_MAX = 1_500_000;
const SHEET_MAX = 600_000;
const SHEETS_READ = 4;
const LINKS_KEPT = 40;
const FETCH_MS = 8_000;

export interface IScoutFacts {
  /** the address as the site answered it (after its redirects) */
  readonly url: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly lang: string | null;
  /** what the site is built with, as far as its markup tells — Next.js, Tilda, WordPress, … */
  readonly platform: string | null;
  /** where it is hosted, as far as its answer tells — Vercel, Netlify, … */
  readonly host: string | null;
  /** its own pages, by path — from its sitemap, else its links */
  readonly pages: readonly string[];
  /** how many pages its sitemap names (null — it has none) */
  readonly sitemapPages: number | null;
  /** the faces its text is set in */
  readonly fonts: readonly string[];
  /** its most used colours, most used first */
  readonly colors: readonly string[];
  /** the colour its browser chrome is asked to wear */
  readonly themeColor: string | null;
  /** how many animations its style sheets define */
  readonly animations: number;
  /** pictures drawn by script (canvas) and videos on its first page */
  readonly canvases: number;
  readonly videos: number;
  /** its sections and headings, in order — the outline of its first page */
  readonly outline: readonly string[];
  /** feeds of its articles (RSS, Atom) */
  readonly feeds: readonly string[];
  /** a WordPress API it answers, if any */
  readonly wordpressApi: string | null;
  /** repositories it links to on GitHub */
  readonly github: readonly string[];
  /** the picture it gives for sharing */
  readonly image: string | null;
  readonly icon: string | null;
}

export class ScoutError extends Error {}

const decode = (text: string): string => text
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, '\'')
  .replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));

const attrOf = (tag: string, name: string): string | null => {
  const match = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return match ? decode(match[2] ?? match[3] ?? match[4] ?? '') : null;
};

const tagsOf = (html: string, name: string): string[] => html.match(new RegExp(`<${name}\\b[^>]*>`, 'gi')) ?? [];

const metaOf = (html: string, key: string): string | null => {
  for (const tag of tagsOf(html, 'meta')) {
    const named = (attrOf(tag, 'name') ?? attrOf(tag, 'property') ?? '').toLowerCase();
    if (named === key) return attrOf(tag, 'content');
  }
  return null;
};

const textOf = (html: string): string => decode(html.replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** what a site's markup says it is built with — the first mark found wins */
export function platformOf(html: string, generator: string | null): string | null {
  const g = (generator ?? '').toLowerCase();
  const marks: [string, RegExp | boolean][] = [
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
  return marks.find(([, found]) => found === true || (found instanceof RegExp && found.test(html)))?.[0] ?? (generator || null);
}

/** where a site is hosted, as far as its answer's headers tell */
export function hostOf(headers: Headers): string | null {
  if (headers.has('x-vercel-id')) return 'Vercel';
  if (headers.has('x-nf-request-id')) return 'Netlify';
  if ((headers.get('server') ?? '').toLowerCase().includes('github.com')) return 'GitHub Pages';
  if (headers.has('x-amz-cf-id')) return 'AWS CloudFront';
  if (headers.has('fly-request-id')) return 'Fly.io';
  if ((headers.get('server') ?? '').toLowerCase() === 'cloudflare') return 'Cloudflare';
  return null;
}

// github.com/<these>/… are GitHub's own pages, not somebody's repository
const GITHUB_OWN_PATHS = new Set(['features', 'about', 'pricing', 'sponsors', 'topics', 'marketplace', 'orgs', 'settings', 'site', 'login', 'join', 'enterprise', 'explore', 'collections', 'trending', 'readme', 'security', 'customer-stories', 'solutions', 'resources', 'apps']);

const GENERIC_FONTS = new Set(['inherit', 'initial', 'serif', 'sans-serif', 'monospace', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'cursive', 'fantasy', '-apple-system', 'blinkmacsystemfont', 'segoe ui', 'helvetica', 'arial', 'helvetica neue', 'roboto', 'menlo', 'monaco', 'consolas', 'courier new', 'sfmono-regular', 'emoji', 'apple color emoji', 'segoe ui emoji', 'noto color emoji', 'var']);

/** the faces a style sheet sets text in, the site's own first (not the fallbacks every sheet names) */
export function fontsOf(css: string, html: string): string[] {
  const counts = new Map<string, number>();
  // faces named through custom properties (`font-family: var(--font-mono)`) are what the property holds
  const vars = new Map<string, string>();
  for (const match of css.matchAll(/(--[\w-]+)\s*:\s*([^;}{]+)/g)) if (!vars.has(match[1])) vars.set(match[1], match[2]);
  const resolve = (value: string): string => value.replace(/var\(\s*(--[\w-]+)[^)]*\)/g, (whole, name: string) => vars.get(name) ?? whole);
  const add = (name: string, weight = 1): void => {
    const clean = name.trim().replace(/^['"]|['"]$/g, '').trim();
    if (!clean || clean.startsWith('var(') || GENERIC_FONTS.has(clean.toLowerCase()) || /^__/.test(clean) || clean.length > 40) return;
    counts.set(clean, (counts.get(clean) ?? 0) + weight);
  };
  for (const match of css.matchAll(/font-family\s*:\s*([^;}{]+)/gi)) {
    const first = resolve(match[1]).split(',').map((f) => f.trim()).find((f) => !GENERIC_FONTS.has(f.replace(/['"]/g, '').toLowerCase()));
    if (first) add(first);
  }
  // the face the body is set in counts most: it is the site's voice
  for (const match of css.matchAll(/(?:^|[}\s,])(?:html|body)\s*{[^}]*font-family\s*:\s*([^;}]+)/gi)) {
    const first = resolve(match[1]).split(',').map((f) => f.trim()).find((f) => !GENERIC_FONTS.has(f.replace(/['"]/g, '').toLowerCase()));
    if (first) add(first, 10);
  }
  for (const match of css.matchAll(/@font-face\s*{[^}]*font-family\s*:\s*([^;}]+)/gi)) add(match[1], 2);
  for (const link of tagsOf(html, 'link')) {
    const href = attrOf(link, 'href') ?? '';
    const families = /fonts\.googleapis\.com\/css2?\?([^"' ]+)/.exec(href)?.[1];
    if (families) for (const f of families.split('&').filter((p) => p.startsWith('family='))) add(decodeURIComponent(f.slice(7).split(':')[0].replace(/\+/g, ' ')), 3);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name).slice(0, 4);
}

const hex = (r: number, g: number, b: number): string => `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;

/** the colours a style sheet uses most, as #rrggbb — pure black and white left for last */
export function colorsOf(css: string): string[] {
  const counts = new Map<string, number>();
  const add = (color: string): void => {
    counts.set(color, (counts.get(color) ?? 0) + 1);
  };
  for (const match of css.matchAll(/#([0-9a-f]{3}|[0-9a-f]{6})\b/gi)) {
    const h = match[1].toLowerCase();
    add(h.length === 3 ? `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}` : `#${h}`);
  }
  for (const match of css.matchAll(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/gi)) add(hex(Number(match[1]), Number(match[2]), Number(match[3])));
  const plain = new Set(['#000000', '#ffffff']);
  return [...counts.entries()].sort((a, b) => (plain.has(a[0]) ? 1 : 0) - (plain.has(b[0]) ? 1 : 0) || b[1] - a[1]).map(([c]) => c).slice(0, 8);
}

/** the outline of a page: its h1–h3 in order, a few words each */
export function outlineOf(html: string): string[] {
  const out: string[] = [];
  for (const match of html.matchAll(/<(h[1-3])\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    // a heading set letter by letter (each in its own element, for an effect): the letters close up,
    // the words keep the wider gaps between them
    // (an effect that does it names the words in aria-label, as a screen reader is to read them)
    const label = /aria-label\s*=\s*"([^"]+)"/i.exec(match[2])?.[1];
    const raw = decode(match[2].replace(/<[^>]+>/g, ' ')).trim();
    let words = label ? decode(label) : /^(\S\s+)+\S$/u.test(raw) ? raw.split(/\s{2,}/).map((w) => w.replace(/\s+/g, '')).join(' ') : textOf(match[2]);
    words = words.slice(0, 80);
    if (words) out.push(`${match[1].toLowerCase()}: ${words}`);
    if (out.length >= 24) break;
  }
  return out;
}

async function fetchText(url: string, max: number, fetchImpl: typeof fetch): Promise<{ text: string; res: Response } | null> {
  try {
    const res = await fetchImpl(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; mosetta-scout/1.0; +https://mosetta.org)', accept: 'text/html,text/css,application/xml;q=0.9,*/*;q=0.5' },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const text = (await res.text()).slice(0, max);
    return { text, res };
  } catch {
    return null;
  }
}

/** a person's address as a web address: a bare host gets https */
export function siteAddress(typed: string): URL {
  const trimmed = typed.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    throw new ScoutError('not a web address');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ScoutError('not a web address');
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[|0\.)/.test(url.hostname) || !url.hostname.includes('.')) throw new ScoutError('not a public web address');
  return url;
}

/** what a site's first page, its sitemap and its style sheets tell of it */
export async function scoutSite(typed: string, fetchImpl: typeof fetch = fetch): Promise<IScoutFacts> {
  const asked = siteAddress(typed);
  const page = await fetchText(asked.toString(), PAGE_MAX, fetchImpl);
  if (!page) throw new ScoutError(`${asked.host} did not answer`);
  const { text: html, res } = page;
  const url = new URL(res.url || asked.toString());
  const absolute = (href: string): URL | null => {
    try {
      return new URL(href, url);
    } catch {
      return null;
    }
  };

  // its own pages: the sitemap's, else the links of the first page
  const sitemap = await fetchText(new URL('/sitemap.xml', url).toString(), PAGE_MAX, fetchImpl);
  const bare = (host: string): string => host.replace(/^www\./, '');
  const own = (u: URL | null): u is URL => u !== null && bare(u.host) === bare(url.host) && /^https?:$/.test(u.protocol);
  const fromSitemap = sitemap ? [...sitemap.text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => absolute(decode(m[1]))).filter(own) : [];
  const fromLinks = tagsOf(html, 'a').map((a) => absolute(attrOf(a, 'href') ?? '')).filter(own);
  const paths = [...new Set((fromSitemap.length ? fromSitemap : fromLinks).map((u) => u.pathname.replace(/\/+$/, '') || '/'))].slice(0, LINKS_KEPT);

  // its style: the sheets it links (a few) and its own inline styles
  const sheetHrefs = tagsOf(html, 'link').filter((l) => /stylesheet/i.test(attrOf(l, 'rel') ?? '')).map((l) => absolute(attrOf(l, 'href') ?? '')).filter((u): u is URL => u !== null).slice(0, SHEETS_READ);
  const sheets = await Promise.all(sheetHrefs.map((u) => fetchText(u.toString(), SHEET_MAX, fetchImpl)));
  const inline = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n');
  const styleAttrs = tagsOf(html, '[a-z][a-z0-9-]*').map((t) => attrOf(t, 'style') ?? '').filter(Boolean).join(';');
  const css = [inline, styleAttrs, ...sheets.map((s) => s?.text ?? '')].join('\n');

  const links = tagsOf(html, 'link');
  const linkOf = (test: (rel: string, type: string) => boolean): string | null => {
    const found = links.find((l) => test((attrOf(l, 'rel') ?? '').toLowerCase(), (attrOf(l, 'type') ?? '').toLowerCase()));
    const href = found ? attrOf(found, 'href') : null;
    return href ? absolute(href)?.toString() ?? null : null;
  };
  const feeds = links.filter((l) => /alternate/i.test(attrOf(l, 'rel') ?? '') && /(rss|atom)\+xml/i.test(attrOf(l, 'type') ?? ''))
    .map((l) => absolute(attrOf(l, 'href') ?? '')?.toString()).filter((u): u is string => Boolean(u));
  const github = [...new Set([...html.matchAll(/https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)/g)]
    .filter((m) => !GITHUB_OWN_PATHS.has(m[1].toLowerCase()))
    .map((m) => `https://github.com/${m[1]}/${m[2].replace(/\.git$/, '')}`))].slice(0, 5);
  const image = metaOf(html, 'og:image');
  const htmlTag = tagsOf(html, 'html')[0] ?? '';

  return {
    url: url.toString(),
    title: textOf(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '') || null,
    description: metaOf(html, 'description') ?? metaOf(html, 'og:description'),
    lang: attrOf(htmlTag, 'lang'),
    platform: platformOf(html, metaOf(html, 'generator')),
    host: hostOf(res.headers),
    pages: paths,
    sitemapPages: sitemap ? fromSitemap.length : null,
    fonts: fontsOf(css, html),
    colors: colorsOf(css),
    themeColor: metaOf(html, 'theme-color'),
    animations: (css.match(/@(?:-webkit-)?keyframes\s+[\w-]+/g) ?? []).length,
    canvases: tagsOf(html, 'canvas').length,
    videos: tagsOf(html, 'video').length,
    outline: outlineOf(html),
    feeds: [...new Set(feeds)].slice(0, 3),
    wordpressApi: linkOf((rel) => rel === 'https://api.w.org/'),
    github,
    image: image ? absolute(image)?.toString() ?? null : null,
    icon: linkOf((rel) => rel.split(/\s+/).includes('icon')) ?? null,
  };
}
