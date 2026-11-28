import { HtmlText } from './htmlText';

export interface IWebPageImage {
  readonly src: string;
  readonly alt: string;
}

export interface IWebPage {
  readonly url: string;
  readonly title: string | null;
  readonly description: string | null;
  /** The cover image the page advertises for sharing (`og:image`). */
  readonly image: string | null;
  readonly lang: string | null;
  /** The page's readable words as markdown. */
  readonly text: string;
  readonly images: readonly IWebPageImage[];
}

interface IPageHead {
  readonly title: string | null;
  readonly description: string | null;
  readonly image: string | null;
  readonly lang: string | null;
}

interface IListState {
  readonly ordered: boolean;
  count: number;
}

/** Subtrees skipped entirely because readers do not read them. */
const SKIPPED_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe',
  'nav', 'footer', 'header', 'form', 'button', 'select', 'textarea', 'aside', 'dialog', 'head',
]);

const VOID_TAGS = new Set([
  'br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'wbr', 'area', 'base', 'col', 'embed', 'track',
]);

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'main', 'li', 'blockquote', 'pre',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'figure', 'figcaption', 'ul', 'ol', 'table', 'dl', 'dt', 'dd',
]);

const TOKEN_RE = /<!--[\s\S]*?-->|<(\/)?([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)/g;
const TEXT_MAX = 60_000;

class HtmlMarkdownState {
  readonly blocks: string[] = [];

  readonly images: IWebPageImage[] = [];

  private readonly seenImages = new Set<string>();

  private readonly lists: IListState[] = [];

  private readonly links: (string | null)[] = [];

  private line = '';

  private prefix = '';

  private skipping = 0;

  private pre = false;

  private quote = 0;

  constructor(private readonly baseUrl: string) {}

  consumeToken(match: RegExpExecArray | RegExpMatchArray): void {
    const [, closing, rawTag, rawAttributes, text] = match;
    if (text !== undefined) {
      if (!this.skipping) {
        const decoded = HtmlText.decodeEntities(text);
        this.line += this.pre ? decoded : decoded.replace(/\s+/g, ' ');
      }
      return;
    }
    if (!rawTag) return;
    this.handleTag(rawTag.toLowerCase(), Boolean(closing), rawAttributes ?? '');
  }

  finalize(): { readonly text: string; readonly images: readonly IWebPageImage[] } {
    this.flush();
    let markdown = this.blocks
      .join('\n\n')
      .replace(/\[\s*\]\([^)]*\)/g, '')
      .replace(/\*\*\s*\*\*/g, '');
    if (markdown.length > TEXT_MAX) {
      const remaining = markdown.length - TEXT_MAX;
      markdown = `${markdown.slice(0, TEXT_MAX)}\n\n… (cut: the page goes on for ${remaining} more characters)`;
    }
    return { text: markdown, images: this.images };
  }

  private handleTag(tag: string, closing: boolean, rawAttributes: string): void {
    if (SKIPPED_TAGS.has(tag)) {
      if (!VOID_TAGS.has(tag) && !rawAttributes.trimEnd().endsWith('/')) {
        this.skipping = Math.max(0, this.skipping + (closing ? -1 : 1));
      }
      return;
    }
    if (this.skipping) return;

    const attributes = closing ? {} : HtmlText.parseAttributes(rawAttributes);
    if (this.handleInlineTag(tag, closing, attributes)) return;
    if (!BLOCK_TAGS.has(tag)) return;
    this.handleBlockTag(tag, closing);
  }

  private handleInlineTag(tag: string, closing: boolean, attributes: Record<string, string>): boolean {
    if (tag === 'br') {
      this.line += this.pre ? '\n' : '  \n';
      return true;
    }
    if (tag === 'img') {
      this.handleImage(attributes);
      return true;
    }
    if (tag === 'a') {
      this.handleLink(closing, attributes);
      return true;
    }
    if (tag === 'strong' || tag === 'b') {
      this.line += '**';
      return true;
    }
    if (tag === 'em' || tag === 'i') {
      this.line += '*';
      return true;
    }
    if (tag === 'code' && !this.pre) {
      this.line += '`';
      return true;
    }
    if (tag === 'td' || tag === 'th') {
      if (!closing) this.line += ' | ';
      return true;
    }
    return false;
  }

  private handleImage(attributes: Record<string, string>): void {
    const src = HtmlText.resolveAbsoluteUrl(attributes.src || attributes['data-src'] || '', this.baseUrl);
    if (!src) return;
    const alt = (attributes.alt ?? '').replace(/\s+/g, ' ').trim();
    this.line += ` ![${alt}](${src}) `;
    if (!this.seenImages.has(src)) {
      this.seenImages.add(src);
      this.images.push({ src, alt });
    }
  }

  private handleLink(closing: boolean, attributes: Record<string, string>): void {
    if (closing) {
      const href = this.links.pop();
      if (href) this.line += `](${href})`;
      return;
    }
    const rawHref = attributes.href;
    const href = rawHref && !rawHref.startsWith('#')
      ? HtmlText.resolveAbsoluteUrl(rawHref, this.baseUrl)
      : null;
    this.links.push(href);
    if (href) this.line += '[';
  }

  private handleBlockTag(tag: string, closing: boolean): void {
    this.flush();
    if (tag === 'ul' || tag === 'ol') {
      if (closing) this.lists.pop();
      else this.lists.push({ ordered: tag === 'ol', count: 0 });
      return;
    }
    if (tag === 'blockquote') {
      this.quote = Math.max(0, this.quote + (closing ? -1 : 1));
      return;
    }
    if (tag === 'pre') {
      this.pre = !closing;
      return;
    }
    if (closing) return;
    if (/^h[1-6]$/.test(tag)) {
      this.prefix = `${'#'.repeat(Number(tag[1]))} `;
    } else if (tag === 'li') {
      const list = this.lists[this.lists.length - 1];
      const indent = '  '.repeat(Math.max(0, this.lists.length - 1));
      this.prefix = list?.ordered ? `${indent}${++list.count}. ` : `${indent}- `;
    }
  }

  private flush(): void {
    const text = this.pre
      ? this.line.replace(/^\n+|\n+$/g, '')
      : this.line.replace(/\s+/g, ' ').trim();
    this.line = '';
    if (!text) return;
    this.blocks.push(this.pre ? `\`\`\`\n${text}\n\`\`\`` : `${'> '.repeat(this.quote)}${this.prefix}${text}`);
    this.prefix = '';
  }
}

/**
 * Extracts readable markdown, page metadata, and resolved image addresses from raw HTML
 * without requiring a DOM.
 */
export class HtmlContentExtractor {
  extract(html: string, url: string): IWebPage {
    const head = this.extractHead(html);
    const region = this.extractRegion(html);
    const state = new HtmlMarkdownState(url);

    for (const match of region.matchAll(TOKEN_RE)) {
      state.consumeToken(match);
    }

    const { text, images } = state.finalize();
    return {
      url,
      ...head,
      image: head.image ? HtmlText.resolveAbsoluteUrl(head.image, url) : null,
      text,
      images,
    };
  }

  extractRegion(html: string): string {
    const lower = html.toLowerCase();
    for (const tag of ['article', 'main', 'body']) {
      const start = html.search(new RegExp(`<${tag}[\\s>]`, 'i'));
      const end = lower.lastIndexOf(`</${tag}>`);
      if (start >= 0 && end > start) return html.slice(start, end);
    }
    return html;
  }

  extractHead(html: string): IPageHead {
    const meta = (key: string): string | null => {
      for (const match of html.matchAll(/<meta\s([^>]+)>/gi)) {
        const attrs = HtmlText.parseAttributes(match[1]);
        if ((attrs.property ?? attrs.name ?? '').toLowerCase() === key && attrs.content) {
          return attrs.content.trim();
        }
      }
      return null;
    };
    const rawTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
    return {
      title: meta('og:title') ?? (rawTitle ? HtmlText.decodeEntities(rawTitle).replace(/\s+/g, ' ').trim() : null),
      description: meta('description') ?? meta('og:description'),
      image: meta('og:image'),
      lang: /<html[^>]*\slang\s*=\s*["']?([a-zA-Z-]+)/i.exec(html)?.[1] ?? null,
    };
  }
}

/** @deprecated Use `new HtmlContentExtractor().extract(html, url)` instead. */
export function readablePage(html: string, url: string): IWebPage {
  return new HtmlContentExtractor().extract(html, url);
}
