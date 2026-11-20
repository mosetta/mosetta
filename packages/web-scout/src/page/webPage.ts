// A WEB PAGE AS AN ASSISTANT READS IT: an article of somebody's site, to be carried over — its
// words as a little markdown (headings, paragraphs, lists, quotes, tables, links, pictures), what its
// head says about it (title, description, cover, language), and its pictures with their real
// addresses. No DOM here (a Worker has none): the markup is walked tag by tag, the parts no reader
// reads (scripts, menus, footers, forms) are left out, and the article — or the page's main part —
// is what is read.

export interface IWebPage {
  readonly url: string;
  readonly title: string | null;
  readonly description: string | null;
  /** the cover the page gives for sharing (og:image) */
  readonly image: string | null;
  readonly lang: string | null;
  /** the words, as markdown */
  readonly text: string;
  readonly images: readonly { readonly src: string; readonly alt: string }[];
}

/** what a reader never reads — a branch under one of these is left out whole */
const SKIPPED = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'nav', 'footer', 'header', 'form', 'button', 'select', 'textarea', 'aside', 'dialog', 'head']);
const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'wbr', 'area', 'base', 'col', 'embed', 'track']);
const BLOCKS = new Set(['p', 'div', 'section', 'article', 'main', 'li', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'figure', 'figcaption', 'ul', 'ol', 'table', 'dl', 'dt', 'dd']);
const TEXT_MAX = 60_000;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•' };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function attributesOf(raw: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const m of raw.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    attributes[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attributes;
}

/** an address as the page meant it — absolute; a Next.js image proxy (`/_next/image?url=…`) as the picture itself */
export function absoluteUrl(href: string, base: string): string | null {
  try {
    const url = new URL(href, base);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.pathname.endsWith('/_next/image') && url.searchParams.get('url')) return absoluteUrl(url.searchParams.get('url')!, url.toString());
    return url.toString();
  } catch {
    return null;
  }
}

/** the part of the page worth reading: its article, else its main part, else its body */
function regionOf(html: string): string {
  for (const tag of ['article', 'main', 'body']) {
    const start = html.search(new RegExp(`<${tag}[\\s>]`, 'i'));
    const end = html.toLowerCase().lastIndexOf(`</${tag}>`);
    if (start >= 0 && end > start) return html.slice(start, end);
  }
  return html;
}

function headOf(html: string): { title: string | null; description: string | null; image: string | null; lang: string | null } {
  const meta = (key: string): string | null => {
    for (const m of html.matchAll(/<meta\s([^>]+)>/gi)) {
      const a = attributesOf(m[1]);
      if ((a.property ?? a.name ?? '').toLowerCase() === key && a.content) return a.content.trim();
    }
    return null;
  };
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  return {
    title: meta('og:title') ?? (title ? decodeEntities(title).replace(/\s+/g, ' ').trim() : null),
    description: meta('description') ?? meta('og:description'),
    image: meta('og:image'),
    lang: /<html[^>]*\slang\s*=\s*["']?([a-zA-Z-]+)/i.exec(html)?.[1] ?? null,
  };
}

/** the page's words and pictures, as an assistant carrying an article over reads them */
export function readablePage(html: string, url: string): IWebPage {
  const head = headOf(html);
  const region = regionOf(html);
  const blocks: string[] = [];
  const images: { src: string; alt: string }[] = [];
  const seen = new Set<string>();
  let line = '';
  let prefix = '';
  let skipping = 0;
  let pre = false;
  const lists: { ordered: boolean; n: number }[] = [];
  const links: (string | null)[] = [];
  let quote = 0;

  const flush = (): void => {
    const text = pre ? line.replace(/^\n+|\n+$/g, '') : line.replace(/\s+/g, ' ').trim();
    line = '';
    if (!text) return; // a list item's mark waits for the paragraph inside it
    blocks.push(pre ? `\`\`\`\n${text}\n\`\`\`` : `${'> '.repeat(quote)}${prefix}${text}`);
    prefix = '';
  };

  for (const m of region.matchAll(/<!--[\s\S]*?-->|<(\/)?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)/g)) {
    const [, closing, rawTag, rawAttributes, text] = m;
    if (text !== undefined) {
      if (!skipping) line += pre ? decodeEntities(text) : decodeEntities(text).replace(/\s+/g, ' ');
      continue;
    }
    if (!rawTag) continue;
    const tag = rawTag.toLowerCase();
    if (SKIPPED.has(tag)) {
      if (VOID.has(tag) || (rawAttributes ?? '').trimEnd().endsWith('/')) continue;
      skipping = Math.max(0, skipping + (closing ? -1 : 1));
      continue;
    }
    if (skipping) continue;
    const attributes = closing ? {} : attributesOf(rawAttributes ?? '');
    if (tag === 'br') {
      line += pre ? '\n' : '  \n';
      continue;
    }
    if (tag === 'img') {
      const src = absoluteUrl(attributes.src || attributes['data-src'] || '', url);
      if (src) {
        const alt = (attributes.alt ?? '').replace(/\s+/g, ' ').trim();
        line += ` ![${alt}](${src}) `;
        if (!seen.has(src)) {
          seen.add(src);
          images.push({ src, alt });
        }
      }
      continue;
    }
    if (tag === 'a') {
      if (closing) {
        const href = links.pop();
        if (href) line += `](${href})`;
      } else {
        const href = attributes.href && !attributes.href.startsWith('#') ? absoluteUrl(attributes.href, url) : null;
        links.push(href);
        if (href) line += '[';
      }
      continue;
    }
    if (tag === 'strong' || tag === 'b') {
      line += '**';
      continue;
    }
    if (tag === 'em' || tag === 'i') {
      line += '*';
      continue;
    }
    if (tag === 'code' && !pre) {
      line += '`';
      continue;
    }
    if (tag === 'td' || tag === 'th') {
      if (!closing) line += ' | ';
      continue;
    }
    if (!BLOCKS.has(tag)) continue;
    flush();
    if (tag === 'ul' || tag === 'ol') {
      if (closing) lists.pop();
      else lists.push({ ordered: tag === 'ol', n: 0 });
      continue;
    }
    if (tag === 'blockquote') {
      quote = Math.max(0, quote + (closing ? -1 : 1));
      continue;
    }
    if (tag === 'pre') {
      pre = !closing;
      continue;
    }
    if (closing) continue;
    if (/^h[1-6]$/.test(tag)) prefix = `${'#'.repeat(Number(tag[1]))} `;
    else if (tag === 'li') {
      const list = lists[lists.length - 1];
      const indent = '  '.repeat(Math.max(0, lists.length - 1));
      prefix = list?.ordered ? `${indent}${++list.n}. ` : `${indent}- `;
    }
  }
  flush();
  let markdown = blocks.join('\n\n').replace(/\[\s*\]\([^)]*\)/g, '').replace(/\*\*\s*\*\*/g, '');
  if (markdown.length > TEXT_MAX) markdown = `${markdown.slice(0, TEXT_MAX)}\n\n… (cut: the page goes on for ${markdown.length - TEXT_MAX} more characters)`;
  return { url, ...head, image: head.image ? absoluteUrl(head.image, url) : null, text: markdown, images };
}
