// Pure, zero-HTML inline Markdown parser and URL sanitizer (http:, https:, mailto:).

export type TMarkdownInline
  = | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'code'; readonly text: string }
    | { readonly kind: 'strong'; readonly children: readonly TMarkdownInline[] }
    | { readonly kind: 'em'; readonly children: readonly TMarkdownInline[] }
    | { readonly kind: 'del'; readonly children: readonly TMarkdownInline[] }
    | { readonly kind: 'link'; readonly href: string; readonly label: string }
    | { readonly kind: 'break' };

const AUTOLINK_RE = /^https?:\/\/[^\s<>()"']+/;
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;
const INLINE_SPECIAL_RE = /[`[*_~]|https?:\/\//;
const MAILTO_ADDR_RE = /^[^\s@<>'"\\]+@[^\s@<>'"\\]+\.[^\s@<>'"\\]+$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function sanitizeMailto(cleaned: string, parsed: URL): string | null {
  const withoutScheme = cleaned.slice('mailto:'.length);
  if (withoutScheme.startsWith('//')) return null;
  const queryIdx = withoutScheme.indexOf('?');
  const rawAddress = (queryIdx === -1 ? withoutScheme : withoutScheme.slice(0, queryIdx)).trim();
  if (!rawAddress || !MAILTO_ADDR_RE.test(rawAddress)) return null;
  return parsed.href;
}

/** Validates and normalizes an external link URL (http:, https:, or mailto:); returns null for unsafe schemes. */
export function sanitizeLinkHref(raw: string): string | null {
  const cleaned = raw.trim();
  if (!cleaned || hasControlChar(cleaned)) return null;
  if (cleaned.startsWith('//')) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'mailto:') return sanitizeMailto(cleaned, parsed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    // fallback: relative, malformed, or unsupported protocol URLs are rejected
    return null;
  }
}

function findClosingDelimiter(input: string, from: number, delimiter: string): number {
  const index = input.indexOf(delimiter, from);
  if (index === -1 || index === from) return -1;
  return index;
}

interface IInlineMatch {
  readonly token: TMarkdownInline;
  readonly next: number;
}

function parseLinkToken(input: string, start: number): IInlineMatch | null {
  const closeBracket = input.indexOf(']', start + 1);
  if (closeBracket === -1 || input[closeBracket + 1] !== '(') return null;
  const closeParen = input.indexOf(')', closeBracket + 2);
  if (closeParen === -1) return null;
  const label = input.slice(start + 1, closeBracket).trim();
  const rawHref = input.slice(closeBracket + 2, closeParen);
  const href = sanitizeLinkHref(rawHref);
  if (!href) {
    return { token: { kind: 'text', text: label || rawHref.trim() }, next: closeParen + 1 };
  }
  return { token: { kind: 'link', href, label: label || href }, next: closeParen + 1 };
}

function parseInlineCode(input: string, start: number): IInlineMatch | null {
  const end = input.indexOf('`', start + 1);
  if (end === -1) return null;
  return { token: { kind: 'code', text: input.slice(start + 1, end) }, next: end + 1 };
}

function parseAutolink(input: string, start: number): IInlineMatch | null {
  const match = AUTOLINK_RE.exec(input.slice(start));
  if (!match) return null;
  const raw = match[0].replace(TRAILING_PUNCT_RE, '');
  const href = sanitizeLinkHref(raw);
  if (!href) return null;
  return { token: { kind: 'link', href, label: raw }, next: start + raw.length };
}

function pushText(tokens: TMarkdownInline[], text: string): void {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last?.kind === 'text') {
    tokens[tokens.length - 1] = { kind: 'text', text: last.text + text };
  } else {
    tokens.push({ kind: 'text', text });
  }
}

const DELIMITED_PAIRS: readonly (readonly [string, 'strong' | 'em' | 'del'])[] = [
  ['**', 'strong'],
  ['__', 'strong'],
  ['~~', 'del'],
  ['*', 'em'],
  ['_', 'em'],
];

type TParseInlineFn = (inner: string, nextDepth: number) => readonly TMarkdownInline[];

function parseDelimitedToken(
  ctx: { readonly input: string; readonly start: number; readonly depth: number },
  parseNested: TParseInlineFn,
): IInlineMatch | null {
  if (ctx.depth >= 4) return null;
  for (const [marker, kind] of DELIMITED_PAIRS) {
    if (!ctx.input.startsWith(marker, ctx.start)) continue;
    const end = findClosingDelimiter(ctx.input, ctx.start + marker.length, marker);
    if (end === -1) continue;
    const inner = ctx.input.slice(ctx.start + marker.length, end);
    if (!inner.trim()) continue;
    return { token: { kind, children: parseNested(inner, ctx.depth + 1) }, next: end + marker.length };
  }
  return null;
}

function matchSpecialInline(
  ctx: { readonly input: string; readonly start: number; readonly depth: number },
  parseNested: TParseInlineFn,
): IInlineMatch | null {
  const ch = ctx.input[ctx.start];
  if (ch === '`') return parseInlineCode(ctx.input, ctx.start);
  if (ch === '[') return parseLinkToken(ctx.input, ctx.start);
  if (ch === 'h' && (ctx.input.startsWith('http://', ctx.start) || ctx.input.startsWith('https://', ctx.start))) {
    return parseAutolink(ctx.input, ctx.start);
  }
  if (ch === '*' || ch === '_' || ch === '~') return parseDelimitedToken(ctx, parseNested);
  return null;
}

/** Parses inline Markdown constructs (code, links, autolinks, emphasis, strikethrough) without HTML interpretation. */
export function parseInline(input: string, depth = 0): readonly TMarkdownInline[] {
  const tokens: TMarkdownInline[] = [];
  let cursor = 0;
  while (cursor < input.length) {
    const matched = matchSpecialInline({ input, start: cursor, depth }, parseInline);
    if (matched) {
      tokens.push(matched.token);
      cursor = matched.next;
      continue;
    }
    const rest = input.slice(cursor + 1);
    const nextSpecial = rest.search(INLINE_SPECIAL_RE);
    const advance = nextSpecial === -1 ? input.length : cursor + 1 + nextSpecial;
    pushText(tokens, input.slice(cursor, advance));
    cursor = advance;
  }
  return tokens;
}
