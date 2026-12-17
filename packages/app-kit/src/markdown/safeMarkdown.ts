// Pure, zero-HTML Markdown block parser and static facade (0 deps, browser + server).
import { parseInline, sanitizeLinkHref } from './inlineParser';
import type { TMarkdownInline } from './inlineParser';

export type { TMarkdownInline } from './inlineParser';

export type TMarkdownBlock
  = | { readonly kind: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly children: readonly TMarkdownInline[] }
    | { readonly kind: 'paragraph'; readonly children: readonly TMarkdownInline[] }
    | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly (readonly TMarkdownInline[])[] }
    | { readonly kind: 'quote'; readonly lines: readonly (readonly TMarkdownInline[])[] }
    | { readonly kind: 'code'; readonly language: string | null; readonly code: string }
    | { readonly kind: 'hr' };

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const FENCE_RE = /^(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/;
const HR_RE = /^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/;
const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*\d+\.\s+(.*)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;

interface IBlockMatch {
  readonly block: TMarkdownBlock;
  readonly next: number;
}

function isBlockBoundary(line: string): boolean {
  const trimmed = line.trim();
  return !trimmed
    || FENCE_RE.test(trimmed)
    || HEADING_RE.test(trimmed)
    || HR_RE.test(trimmed)
    || UL_RE.test(line)
    || OL_RE.test(line)
    || QUOTE_RE.test(line);
}

function readFencedCode(lines: readonly string[], start: number): IBlockMatch {
  const opening = FENCE_RE.exec(lines[start].trim())!;
  const markerChar = opening[1][0];
  const markerLen = opening[1].length;
  const language = opening[2] || null;
  const body: string[] = [];
  let i = start + 1;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed.length >= markerLen && trimmed.split('').every((c) => c === markerChar)) {
      i += 1;
      break;
    }
    body.push(lines[i]);
    i += 1;
  }
  return { block: { kind: 'code', language, code: body.join('\n') }, next: i };
}

function readList(lines: readonly string[], start: number, ordered: boolean): IBlockMatch {
  const pattern = ordered ? OL_RE : UL_RE;
  const items: (readonly TMarkdownInline[])[] = [];
  let i = start;
  while (i < lines.length) {
    const match = pattern.exec(lines[i]);
    if (!match) break;
    items.push(parseInline(match[1].trim()));
    i += 1;
  }
  return { block: { kind: 'list', ordered, items }, next: i };
}

function readQuote(lines: readonly string[], start: number): IBlockMatch {
  const quoteLines: (readonly TMarkdownInline[])[] = [];
  let i = start;
  while (i < lines.length) {
    const match = QUOTE_RE.exec(lines[i]);
    if (!match) break;
    quoteLines.push(parseInline(match[1].trim()));
    i += 1;
  }
  return { block: { kind: 'quote', lines: quoteLines }, next: i };
}

function readParagraph(lines: readonly string[], start: number): IBlockMatch {
  const children: TMarkdownInline[] = [];
  let i = start;
  while (i < lines.length) {
    if (i > start && isBlockBoundary(lines[i])) break;
    if (i > start) children.push({ kind: 'break' });
    children.push(...parseInline(lines[i].trimEnd()));
    i += 1;
  }
  return { block: { kind: 'paragraph', children }, next: i };
}

function parseNextBlock(lines: readonly string[], start: number): IBlockMatch {
  const raw = lines[start];
  const trimmed = raw.trim();
  if (FENCE_RE.test(trimmed)) return readFencedCode(lines, start);
  const heading = HEADING_RE.exec(trimmed);
  if (heading) {
    const level = heading[1].length as 1 | 2 | 3 | 4 | 5 | 6;
    return { block: { kind: 'heading', level, children: parseInline(heading[2].trim()) }, next: start + 1 };
  }
  if (HR_RE.test(trimmed)) return { block: { kind: 'hr' }, next: start + 1 };
  if (QUOTE_RE.test(raw)) return readQuote(lines, start);
  if (UL_RE.test(raw)) return readList(lines, start, false);
  if (OL_RE.test(raw)) return readList(lines, start, true);
  return readParagraph(lines, start);
}

/** Pure, XSS-safe Markdown parser and URL sanitizer with zero HTML interpretation. */
export class SafeMarkdown {
  /** Returns a normalized http:, https:, or mailto: URL, or null for unsafe/invalid protocols. */
  static sanitizeHref(raw: string): string | null {
    return sanitizeLinkHref(raw);
  }

  /** Parses Markdown text into a flat block/inline AST without interpreting raw HTML. */
  static parse(source: string): readonly TMarkdownBlock[] {
    const lines = source.replace(/\r\n?/g, '\n').split('\n');
    const blocks: TMarkdownBlock[] = [];
    let i = 0;
    while (i < lines.length) {
      if (!lines[i].trim()) {
        i += 1;
        continue;
      }
      const parsed = parseNextBlock(lines, i);
      blocks.push(parsed.block);
      i = parsed.next;
    }
    return blocks;
  }

  /** Strips Markdown syntax into a concise plain-text preview line. */
  static toPlainExcerpt(source: string, maxLength = 140): string {
    const plain = source
      .replace(/```[\s\S]*?```/g, ' [code] ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^[#>*\-\d.]+\s+/gm, '')
      .replace(/[*_~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (plain.length <= maxLength) return plain;
    return `${plain.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
  }
}
