// Inline markup of a single string setting — the one concession composition makes to writing.
// An article is blocks (Heading, Text, List, Quote); a bold word INSIDE a paragraph is not a
// block, so a string carries a tiny, dependency-free grammar: **bold**, *italic*, `code`,
// [label](url). Nothing else: no headings, no images, no HTML — those are blocks or nothing.
// This module is the PARSER (pure data); the react rendering lives beside the typography.

export type TInlineNode
  = | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'bold'; readonly children: readonly TInlineNode[] }
  | { readonly kind: 'italic'; readonly children: readonly TInlineNode[] }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'link'; readonly href: string; readonly children: readonly TInlineNode[] };

// a link may only lead somewhere a page may lead: web, mail, same-site paths and anchors —
// never script
const SAFE_HREF_RE = /^(https?:\/\/|mailto:|\/|#|\.\/|\.\.\/)/i;

/** whether an href is one the renderer will honour (an unsafe one renders as plain text) */
export const isSafeHref = (href: string): boolean => SAFE_HREF_RE.test(href.trim());

/** a marker that reads as literal text: `\*` `\_` `\[` `` \` `` `\\` */
const ESCAPABLE = new Set(['*', '_', '[', ']', '`', '\\']);

/**
 * One recursive descent over the string; `until` is the delimiter that closes the current run
 * (`**`, `*`, `_`, `]`) — a run that never closes is plain text, exactly as typed.
 */
function parseRun(src: string, until: string | null): { nodes: TInlineNode[]; end: number; closed: boolean } {
  const nodes: TInlineNode[] = [];
  let text = '';
  const flush = () => {
    if (text) nodes.push({ kind: 'text', text });
    text = '';
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (until && src.startsWith(until, i)) {
      flush();
      return { nodes, end: i + until.length, closed: true };
    }
    if (ch === '\\' && i + 1 < src.length && ESCAPABLE.has(src[i + 1])) {
      text += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const close = src.indexOf('`', i + 1);
      if (close > i + 1) {
        flush();
        nodes.push({ kind: 'code', text: src.slice(i + 1, close) });
        i = close + 1;
        continue;
      }
    }
    if (src.startsWith('**', i) || ch === '*' || ch === '_') {
      const mark = src.startsWith('**', i) ? '**' : ch;
      const inner = parseRun(src.slice(i + mark.length), mark);
      // an empty pair (** **) or an unclosed one is just characters
      if (inner.closed && inner.nodes.length) {
        flush();
        nodes.push({ kind: mark === '**' ? 'bold' : 'italic', children: inner.nodes });
        i += mark.length + inner.end;
        continue;
      }
    }
    if (ch === '[') {
      const label = parseRun(src.slice(i + 1), ']');
      const afterLabel = i + 1 + label.end;
      if (label.closed && src[afterLabel] === '(') {
        const close = src.indexOf(')', afterLabel + 1);
        if (close > afterLabel + 1) {
          const href = src.slice(afterLabel + 1, close).trim();
          flush();
          nodes.push({ kind: 'link', href, children: label.nodes.length ? label.nodes : [{ kind: 'text', text: href }] });
          i = close + 1;
          continue;
        }
      }
    }
    text += ch;
    i += 1;
  }
  flush();
  return { nodes, end: src.length, closed: false };
}

export function parseInline(text: string): TInlineNode[] {
  return parseRun(text, null).nodes;
}

/** the markup stripped: what a search index, a title attribute or a translator's segment sees */
export function plainTextOf(nodes: readonly TInlineNode[]): string {
  return nodes.map((n) => {
    switch (n.kind) {
      case 'text': return n.text;
      case 'code': return n.text;
      case 'bold': case 'italic': return plainTextOf(n.children);
      case 'link': return plainTextOf(n.children);
      default: return '';
    }
  }).join('');
}
