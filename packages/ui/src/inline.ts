// Inline markup of a single string setting — the one concession composition makes to writing.
// An article is blocks (Heading, Text, List, Quote); a bold word INSIDE a paragraph is not a
// block, so a string carries a tiny, dependency-free grammar: **bold**, *italic*, `code`,
// [label](url). Nothing else: no headings, no images, no HTML — those are blocks or nothing.
// This module is the PARSER (pure data); the react rendering lives beside the typography.
import { Errors } from '@mosetta/core';

export type TInlineNode
  = | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'bold'; readonly children: readonly TInlineNode[] }
  | { readonly kind: 'italic'; readonly children: readonly TInlineNode[] }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'link'; readonly href: string; readonly children: readonly TInlineNode[] };

export type TInlineMarkKind = 'bold' | 'italic' | 'link';

export interface IWrapSelectionOptions {
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly kind: TInlineMarkKind;
  readonly href?: string;
}

export interface IWrapSelectionResult {
  readonly next: string;
  readonly caret: number;
}

interface IRunMatch {
  readonly node: TInlineNode;
  readonly nextIndex: number;
}

interface IRunResult {
  readonly nodes: TInlineNode[];
  readonly end: number;
  readonly closed: boolean;
}

// a link may only lead somewhere a page may lead: web, mail, same-site paths and anchors —
// never script
const SAFE_HREF_RE = /^(https?:\/\/|mailto:|\/|#|\.\/|\.\.\/)/i;

/** a marker that reads as literal text: `\*` `\_` `\[` `` \` `` `\\` */
const ESCAPABLE = new Set(['*', '_', '[', ']', '`', '\\']);

/**
 * Parser, plain-text projector, link validator, and selection wrapper for Mosetta's inline markup.
 */
export class InlineMarkup {
  /** Whether an href is one the renderer will honour (an unsafe one renders as plain text). */
  static isSafeHref(href: string): boolean {
    return SAFE_HREF_RE.test(href.trim());
  }

  /** Parses an inline-marked string into an AST of `TInlineNode`s. */
  static parse(text: string): TInlineNode[] {
    return InlineMarkup.parseRun(text, null).nodes;
  }

  /** The markup stripped: what a search index, a title attribute or a translator's segment sees. */
  static plainText(nodes: readonly TInlineNode[]): string {
    return nodes.map((node) => {
      switch (node.kind) {
        case 'text':
        case 'code':
          return node.text;
        case 'bold':
        case 'italic':
        case 'link':
          return InlineMarkup.plainText(node.children);
        default:
          return Errors.assertNever(node, 'InlineMarkup.plainText');
      }
    }).join('');
  }

  /** Wraps a textarea selection in inline markup; the caret lands after the closing mark. */
  static wrapSelection({ value, start, end, kind, href = '' }: IWrapSelectionOptions): IWrapSelectionResult {
    const picked = value.slice(start, end);
    let wrapped: string;
    switch (kind) {
      case 'bold':
        wrapped = `**${picked || 'bold'}**`;
        break;
      case 'italic':
        wrapped = `*${picked || 'italic'}*`;
        break;
      case 'link':
        wrapped = `[${picked || 'link'}](${href})`;
        break;
      default:
        return Errors.assertNever(kind, 'InlineMarkup.wrapSelection');
    }
    return { next: value.slice(0, start) + wrapped + value.slice(end), caret: start + wrapped.length };
  }

  private static tryCode(src: string, index: number): IRunMatch | null {
    const close = src.indexOf('`', index + 1);
    if (close <= index + 1) return null;
    return { node: { kind: 'code', text: src.slice(index + 1, close) }, nextIndex: close + 1 };
  }

  private static tryEmphasis(src: string, index: number): IRunMatch | null {
    const mark = src.startsWith('**', index) ? '**' : src[index];
    const inner = InlineMarkup.parseRun(src.slice(index + mark.length), mark);
    // an empty pair (** **) or an unclosed one is just characters
    if (!inner.closed || inner.nodes.length === 0) return null;
    const kind = mark === '**' ? 'bold' : 'italic';
    return { node: { kind, children: inner.nodes }, nextIndex: index + mark.length + inner.end };
  }

  private static tryLink(src: string, index: number): IRunMatch | null {
    const label = InlineMarkup.parseRun(src.slice(index + 1), ']');
    const afterLabel = index + 1 + label.end;
    if (!label.closed || src[afterLabel] !== '(') return null;
    const close = src.indexOf(')', afterLabel + 1);
    if (close <= afterLabel + 1) return null;
    const href = src.slice(afterLabel + 1, close).trim();
    const children = label.nodes.length ? label.nodes : [{ kind: 'text' as const, text: href }];
    return { node: { kind: 'link', href, children }, nextIndex: close + 1 };
  }

  private static tryMatch(src: string, index: number): IRunMatch | null {
    const ch = src[index];
    if (ch === '`') return InlineMarkup.tryCode(src, index);
    if (src.startsWith('**', index) || ch === '*' || ch === '_') return InlineMarkup.tryEmphasis(src, index);
    if (ch === '[') return InlineMarkup.tryLink(src, index);
    return null;
  }

  private static parseRun(src: string, until: string | null): IRunResult {
    const nodes: TInlineNode[] = [];
    let text = '';
    const flush = (): void => {
      if (text) nodes.push({ kind: 'text', text });
      text = '';
    };
    let i = 0;
    while (i < src.length) {
      if (until && src.startsWith(until, i)) {
        flush();
        return { nodes, end: i + until.length, closed: true };
      }
      const ch = src[i];
      if (ch === '\\' && i + 1 < src.length && ESCAPABLE.has(src[i + 1])) {
        text += src[i + 1];
        i += 2;
        continue;
      }
      const matched = InlineMarkup.tryMatch(src, i);
      if (matched) {
        flush();
        nodes.push(matched.node);
        i = matched.nextIndex;
        continue;
      }
      text += ch;
      i += 1;
    }
    flush();
    return { nodes, end: src.length, closed: false };
  }
}

/** @deprecated Use `InlineMarkup.isSafeHref(href)` instead. */
export function isSafeHref(href: string): boolean {
  return InlineMarkup.isSafeHref(href);
}

/** @deprecated Use `InlineMarkup.parse(text)` instead. */
export function parseInline(text: string): TInlineNode[] {
  return InlineMarkup.parse(text);
}

/** @deprecated Use `InlineMarkup.plainText(nodes)` instead. */
export function plainTextOf(nodes: readonly TInlineNode[]): string {
  return InlineMarkup.plainText(nodes);
}
