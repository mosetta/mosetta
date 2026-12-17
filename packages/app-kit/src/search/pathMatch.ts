// Pure, zero-dependency tiered path/name matcher: prefix -> initials -> substring -> scatter.

export interface ISearchMatch {
  readonly tier: number;
  readonly score: number;
  readonly indices: readonly number[];
}

export interface IRankedSearchMatch<T> {
  readonly item: T;
  readonly match: ISearchMatch;
}

const ALNUM_RE = /[\p{L}\p{N}]/u;
const LOWER_RE = /\p{Ll}/u;
const UPPER_RE = /\p{Lu}/u;
const LETTER_RE = /\p{L}/u;
const DIGIT_RE = /\p{N}/u;
const NON_ALNUM_RE = /[^\p{L}\p{N}]/gu;

/** Returns character indices where words begin (after separators, at camelCase humps, or alpha-to-digit transitions). */
export function wordStarts(text: string): number[] {
  const starts: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (!ALNUM_RE.test(ch)) continue;
    const prev = i > 0 ? text[i - 1] : '';
    const isBoundary = i === 0
      || !ALNUM_RE.test(prev)
      || (LOWER_RE.test(prev) && UPPER_RE.test(ch))
      || (LETTER_RE.test(prev) && DIGIT_RE.test(ch));
    if (isBoundary) starts.push(i);
  }
  return starts;
}

function prefixMatch(text: string, term: string): ISearchMatch | null {
  const lower = text.toLowerCase();
  const wanted = term.toLowerCase();
  if (lower.startsWith(wanted)) {
    return { tier: 0, score: text.length, indices: Array.from({ length: term.length }, (_, i) => i) };
  }
  if (!wanted.startsWith('/') && lower.startsWith(`/${wanted}`)) {
    return { tier: 0, score: text.length, indices: Array.from({ length: term.length }, (_, i) => i + 1) };
  }
  return null;
}

function initialsMatch(text: string, term: string): ISearchMatch | null {
  const wanted = term.toLowerCase().replace(NON_ALNUM_RE, '');
  if (!wanted) return null;
  const starts = wordStarts(text);
  const indices: number[] = [];
  let cursor = 0;
  for (const start of starts) {
    if (cursor >= wanted.length) break;
    if (text[start].toLowerCase() === wanted[cursor]) {
      indices.push(start);
      cursor += 1;
    }
  }
  if (cursor < wanted.length) return null;
  const span = indices.length ? indices[indices.length - 1] - indices[0] : 0;
  return { tier: 1, score: span * 100 + text.length, indices };
}

function substringMatch(text: string, term: string): ISearchMatch | null {
  const at = text.toLowerCase().indexOf(term.toLowerCase());
  if (at < 0) return null;
  return { tier: 2, score: at * 100 + text.length, indices: Array.from({ length: term.length }, (_, i) => at + i) };
}

function scatterMatch(text: string, term: string): ISearchMatch | null {
  const wanted = term.toLowerCase().replace(/\s+/g, '');
  if (!wanted) return null;
  const lower = text.toLowerCase();
  const indices: number[] = [];
  let from = 0;
  for (const ch of wanted) {
    const at = lower.indexOf(ch, from);
    if (at < 0) return null;
    indices.push(at);
    from = at + 1;
  }
  const span = indices[indices.length - 1] - indices[0];
  return { tier: 3, score: span * 100 + indices[0], indices };
}

/** Matches a path or identifier across four ranked tiers: prefix, word initials, substring, and scatter. */
export function matchPath(text: string, term: string): ISearchMatch | null {
  const trimmed = term.trim();
  if (!trimmed) return { tier: 0, score: 0, indices: [] };
  return prefixMatch(text, trimmed)
    ?? initialsMatch(text, trimmed)
    ?? substringMatch(text, trimmed)
    ?? scatterMatch(text, trimmed);
}
