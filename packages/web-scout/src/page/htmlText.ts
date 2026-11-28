const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: '\'',
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  laquo: '«',
  raquo: '»',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
};

const ENTITY_RE = /&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi;
const ATTR_PAIR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

/** Lightweight DOM-free HTML entity decoding, tag/attribute scanning, and URL resolution. */
export class HtmlText {
  static decodeEntities(text: string): string {
    return text.replace(ENTITY_RE, (whole, name: string) => {
      if (name[0] === '#') {
        const isHex = name[1] === 'x' || name[1] === 'X';
        const code = parseInt(name.slice(isHex ? 2 : 1), isHex ? 16 : 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000
          ? String.fromCodePoint(code)
          : whole;
      }
      return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    });
  }

  static parseAttributes(raw: string): Record<string, string> {
    const attributes: Record<string, string> = {};
    for (const match of raw.matchAll(ATTR_PAIR_RE)) {
      attributes[match[1].toLowerCase()] = HtmlText.decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
    }
    return attributes;
  }

  static extractAttribute(tag: string, name: string): string | null {
    const match = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
    return match ? HtmlText.decodeEntities(match[2] ?? match[3] ?? match[4] ?? '') : null;
  }

  static findTags(html: string, name: string): string[] {
    return html.match(new RegExp(`<${name}\\b[^>]*>`, 'gi')) ?? [];
  }

  static findMeta(html: string, key: string): string | null {
    const target = key.toLowerCase();
    for (const tag of HtmlText.findTags(html, 'meta')) {
      const named = (HtmlText.extractAttribute(tag, 'name') ?? HtmlText.extractAttribute(tag, 'property') ?? '').toLowerCase();
      if (named === target) return HtmlText.extractAttribute(tag, 'content');
    }
    return null;
  }

  static stripTags(html: string): string {
    const withoutScripts = html
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ');
    return HtmlText.decodeEntities(withoutScripts).replace(/\s+/g, ' ').trim();
  }

  /**
   * Resolves a page-relative reference to an absolute HTTP(S) URL.
   * Unwraps Next.js `/_next/image?url=...` proxy URLs to the underlying image URL.
   */
  static resolveAbsoluteUrl(href: string, base: string): string | null {
    try {
      const url = new URL(href, base);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      const proxied = url.pathname.endsWith('/_next/image') ? url.searchParams.get('url') : null;
      if (proxied) return HtmlText.resolveAbsoluteUrl(proxied, url.toString());
      return url.toString();
    } catch {
      // fallback: malformed href or base URL simply yields null
      return null;
    }
  }
}

/** @deprecated Use `HtmlText.decodeEntities` instead. */
export function decodeEntities(text: string): string {
  return HtmlText.decodeEntities(text);
}

/** @deprecated Use `HtmlText.resolveAbsoluteUrl` instead. */
export function absoluteUrl(href: string, base: string): string | null {
  return HtmlText.resolveAbsoluteUrl(href, base);
}
