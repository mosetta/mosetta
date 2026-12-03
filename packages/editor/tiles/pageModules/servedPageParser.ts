// HTML, CSS, and font-face parsing for served preview pages.
import { formatTileId, parseDepArtifactPath, parseTileArtifactPath, parseTileId } from '@mosetta/runtime/naming';

export type TFileKind = 'js' | 'css' | 'image' | 'font' | 'other';

/** A file the page makes the browser fetch. */
export interface IServedFile {
  readonly url: string;
  readonly kind: TFileKind;
  readonly moduleId: string | null;
  readonly lazy?: boolean;
  readonly unused?: boolean;
}

/** A font face declared by a stylesheet, with candidate URLs in browser fallback order. */
export interface IFontFace {
  readonly family: string;
  readonly weight: string;
  readonly style: string;
  readonly unicodeRange: string;
  readonly urls: readonly string[];
}

/** A font face reported loaded by the preview document (`document.fonts`). */
export interface ILoadedFont {
  readonly family: string;
  readonly weight: string;
  readonly style: string;
  readonly unicodeRange: string;
}

const EXTENSION_KINDS: Readonly<Record<string, TFileKind>> = {
  js: 'js', mjs: 'js', css: 'css',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', avif: 'image', svg: 'image', ico: 'image',
  woff: 'font', woff2: 'font', ttf: 'font', otf: 'font', eot: 'font',
};

const AS_KINDS: Readonly<Record<string, TFileKind>> = {
  script: 'js', style: 'css', image: 'image', font: 'font',
};

const FULL_RANGE = 'U+0-10FFFF';

/** Parses served HTML and CSS assets to extract fetched files, font faces, and unused fonts. */
export class ServedPageParser {
  static kindOf(url: URL, as?: string): TFileKind {
    const extension = /\.([a-z0-9]+)$/i.exec(url.pathname)?.[1]?.toLowerCase();
    return (extension ? EXTENSION_KINDS[extension] : undefined) ?? (as ? AS_KINDS[as] : undefined) ?? 'other';
  }

  private static decodeSegments(pathname: string): { rawSegs: string[]; segs: string[] } | null {
    const trimmed = pathname.replace(/^\/+/, '');
    if (!trimmed) return null;
    const rawSegs = trimmed.split('/');
    const segs: string[] = [];
    for (const seg of rawSegs) {
      try {
        const dec = decodeURIComponent(seg);
        if (dec.includes('/') || dec.includes('\\')) return null;
        segs.push(dec);
      } catch {
        // fallback: malformed percent-encoding cannot map to a module
        return null;
      }
    }
    return { rawSegs, segs };
  }

  private static matchModuleAt(segs: readonly string[], idx: number): string | null {
    if (segs[idx] === 'deps' && idx + 1 < segs.length) {
      const parsedDep = parseDepArtifactPath(segs.slice(idx).join('/'));
      return parsedDep && (parsedDep.ext === 'js' || parsedDep.ext === 'mjs' || parsedDep.ext === 'css')
        ? parsedDep.id
        : null;
    }
    const candidate = segs.slice(idx).join('/');
    if (!candidate.includes('@')) return null;
    if (candidate.endsWith('/loader.js')) {
      const parsed = parseTileId(`${candidate.slice(0, candidate.lastIndexOf('/'))}/component`);
      return parsed ? formatTileId(parsed) : null;
    }
    if (/\.(?:js|mjs|css)$/.test(candidate)) {
      return parseTileArtifactPath(candidate)?.id ?? null;
    }
    return null;
  }

  static moduleRootAndId(url: URL): { readonly root: string; readonly moduleId: string } | null {
    const decoded = ServedPageParser.decodeSegments(url.pathname);
    if (!decoded) return null;
    const { rawSegs, segs } = decoded;
    for (let i = 0; i < segs.length; i += 1) {
      const moduleId = ServedPageParser.matchModuleAt(segs, i);
      if (!moduleId) continue;
      const prefix = i > 0 ? `${rawSegs.slice(0, i).join('/')}/` : '';
      return { root: `${url.origin}/${prefix}`, moduleId };
    }
    return null;
  }

  static moduleIdOf(url: URL): string | null {
    return ServedPageParser.moduleRootAndId(url)?.moduleId ?? null;
  }

  static moduleRootOf(url: URL): string | null {
    return ServedPageParser.moduleRootAndId(url)?.root ?? null;
  }

  static fileKey(url: URL): string {
    return `${url.origin}${url.pathname}`;
  }

  static readServedPage(html: string, pageUrl: string): { files: IServedFile[]; doc: Record<string, unknown> | null } {
    const files = new Map<string, IServedFile>();
    const add = (href: string | undefined, as?: string, lazy?: boolean): void => {
      if (!href || href.startsWith('data:')) return;
      const url = ServedPageParser.tryUrl(href, pageUrl);
      if (!url) return;
      const key = ServedPageParser.fileKey(url);
      if (files.has(key)) return;
      files.set(key, {
        url: url.href,
        kind: ServedPageParser.kindOf(url, as),
        moduleId: ServedPageParser.moduleIdOf(url),
        ...(lazy ? { lazy } : {}),
      });
    };
    for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
      const attrs = ServedPageParser.attributesOf(tag);
      const rel = (attrs.rel ?? '').toLowerCase().split(/\s+/);
      if (rel.includes('preload') || rel.includes('modulepreload') || rel.includes('stylesheet')) {
        add(attrs.href, attrs.as ?? (rel.includes('stylesheet') ? 'style' : undefined));
      }
    }
    for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) add(ServedPageParser.attributesOf(tag).src, 'script');
    for (const [tag] of html.matchAll(/<img\b[^>]*>/gi)) {
      const attrs = ServedPageParser.attributesOf(tag);
      add(attrs.src, 'image', attrs.loading === 'lazy');
    }
    return { files: [...files.values()], doc: ServedPageParser.parseEmbeddedDoc(html) };
  }

  static readStylesheet(css: string, cssUrl: string): IServedFile[] {
    const files = new Map<string, IServedFile>();
    for (const match of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/gi)) {
      const href = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (!href || href.startsWith('data:') || href.startsWith('#')) continue;
      const url = ServedPageParser.tryUrl(href, cssUrl);
      if (!url) continue;
      const key = ServedPageParser.fileKey(url);
      if (!files.has(key)) {
        files.set(key, { url: url.href, kind: ServedPageParser.kindOf(url), moduleId: ServedPageParser.moduleIdOf(url) });
      }
    }
    return [...files.values()];
  }

  static readFontFaces(css: string, cssUrl: string): IFontFace[] {
    const faces: IFontFace[] = [];
    for (const [, body] of css.matchAll(/@font-face\s*\{([^}]*)\}/gi)) {
      const descriptor = (name: string): string => new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]*)`, 'i').exec(body)?.[1]?.trim() ?? '';
      const urls = ServedPageParser.readStylesheet(descriptor('src'), cssUrl)
        .filter((file) => file.kind === 'font')
        .map((file) => file.url);
      if (!urls.length) continue;
      faces.push({
        family: descriptor('font-family'),
        weight: descriptor('font-weight') || '400',
        style: descriptor('font-style') || 'normal',
        unicodeRange: ServedPageParser.canonicalRange(descriptor('unicode-range')),
        urls,
      });
    }
    return faces;
  }

  static markUnusedFonts(
    files: readonly IServedFile[],
    faces: readonly IFontFace[],
    loaded: readonly ILoadedFont[],
  ): IServedFile[] {
    const loadedKeys = new Set(loaded.map((face) => ServedPageParser.faceKey(face)));
    const fetched = new Set(faces
      .filter((face) => !loadedKeys.size || loadedKeys.has(ServedPageParser.faceKey(face)))
      .map((face) => ServedPageParser.fileKey(new URL(face.urls[0]))));
    return files.map((file) => (file.kind === 'font' && !fetched.has(ServedPageParser.fileKey(new URL(file.url)))
      ? { ...file, unused: true }
      : file));
  }

  private static tryUrl(href: string, base: string): URL | null {
    try {
      return new URL(href, base);
    } catch {
      // safe: malformed href in HTML/CSS is skipped rather than aborting page inspection
      return null;
    }
  }

  private static parseEmbeddedDoc(html: string): Record<string, unknown> | null {
    const content = /<script\b[^>]*\bid="pageContent"[^>]*>([\s\S]*?)<\/script>/i.exec(html)?.[1];
    if (!content) return null;
    try {
      return JSON.parse(content) as Record<string, unknown>;
    } catch {
      // fallback: malformed embedded pageContent JSON leaves doc null while file list still renders
      return null;
    }
  }

  private static decodeEntities(value: string): string {
    return value
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, '\'')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  private static attributesOf(tag: string): Record<string, string> {
    const attributes: Record<string, string> = {};
    for (const match of tag.matchAll(/([a-zA-Z][\w:-]*)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
      attributes[match[1].toLowerCase()] = ServedPageParser.decodeEntities(match[3] ?? match[4] ?? '');
    }
    return attributes;
  }

  private static canonicalRange(range: string): string {
    return (range.trim() || FULL_RANGE).split(',').map((token) => {
      const body = token.trim().replace(/^u\+/i, '');
      if (body.includes('?')) {
        return `${parseInt(body.replace(/\?/g, '0'), 16).toString(16)}-${parseInt(body.replace(/\?/g, 'f'), 16).toString(16)}`;
      }
      const [from, to] = body.split('-').map((hex) => parseInt(hex, 16).toString(16));
      return to && to !== from ? `${from}-${to}` : from;
    }).join(',');
  }

  private static faceKey(face: ILoadedFont): string {
    const weightKey = face.weight.trim().toLowerCase();
    const weight = ({ normal: '400', bold: '700' }[weightKey]) ?? weightKey;
    const family = face.family.trim().replace(/^["']|["']$/g, '').toLowerCase();
    const style = (face.style || 'normal').trim().toLowerCase();
    return [family, weight, style, ServedPageParser.canonicalRange(face.unicodeRange)].join('|');
  }
}
