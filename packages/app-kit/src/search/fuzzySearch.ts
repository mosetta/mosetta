// Forgiving search for short names, paths, and identifiers: pure functions, zero dependencies.
// Handles wrong keyboard layout (qwerty <-> йцукен) and small typos (optimal string alignment).
import { matchPath, wordStarts } from './pathMatch';
import type { IRankedSearchMatch, ISearchMatch } from './pathMatch';

const LATIN = 'qwertyuiop[]asdfghjkl;\'zxcvbnm,./`';
const CYRILLIC = 'йцукенгшщзхъфывапролджэячсмитьбю.ё';

const toLatin = new Map<string, string>();
const toCyrillic = new Map<string, string>();
for (let i = 0; i < LATIN.length; i += 1) {
  toLatin.set(CYRILLIC[i], LATIN[i]);
  toCyrillic.set(LATIN[i], CYRILLIC[i]);
}

/**
 * Translates keystrokes between Russian (ЙЦУКЕН) and English (QWERTY) keyboard layouts.
 * Characters outside either mapping (digits, spaces, symbols) are preserved unchanged.
 */
export function otherLayout(text: string): string {
  let out = '';
  for (const ch of text.toLowerCase()) {
    // Check Cyrillic first: '.' sits on a Cyrillic letter key and on a Latin punctuation key.
    out += toLatin.get(ch) ?? toCyrillic.get(ch) ?? ch;
  }
  return out;
}

/** Optimal string alignment distance: insert, delete, substitute, or swap two adjacent characters. */
export function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from(
    { length: rows },
    (_, i) => Array.from({ length: cols }, (__, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[rows - 1][cols - 1];
}

function allowedEdits(length: number): number {
  if (length < 3) return 0;
  return length <= 4 ? 1 : 2;
}

interface IBestTypo {
  readonly distance: number;
  readonly start: number;
  readonly length: number;
}

interface IWordTypoSearch {
  readonly lower: string;
  readonly term: string;
  readonly start: number;
  readonly edits: number;
}

function findBestWordTypo({ lower, term, start, edits }: IWordTypoSearch): IBestTypo | null {
  let best: IBestTypo | null = null;
  const minLen = Math.max(1, term.length - edits);
  const maxLen = term.length + edits;
  for (let length = minLen; length <= maxLen; length += 1) {
    if (start + length > lower.length) break;
    const distance = editDistance(term, lower.slice(start, start + length));
    if (distance > edits) continue;
    if (!best || distance < best.distance) {
      best = { distance, start, length };
    }
  }
  return best;
}

function typoMatch(text: string, term: string): ISearchMatch | null {
  const edits = allowedEdits(term.length);
  if (edits === 0) return null;
  const lower = text.toLowerCase();
  let best: IBestTypo | null = null;
  for (const start of wordStarts(text)) {
    const candidate = findBestWordTypo({ lower, term, start, edits });
    if (!candidate) continue;
    if (!best || candidate.distance < best.distance || (candidate.distance === best.distance && candidate.start < best.start)) {
      best = candidate;
    }
  }
  if (!best) return null;
  return {
    tier: 4,
    score: best.distance * 10_000 + best.start * 100 + text.length,
    indices: Array.from({ length: best.length }, (_, i) => best.start + i),
  };
}

function betterMatch(a: ISearchMatch | null, b: ISearchMatch | null): ISearchMatch | null {
  if (!a) return b;
  if (!b) return a;
  return b.tier < a.tier || (b.tier === a.tier && b.score < a.score) ? b : a;
}

/** Matches text against a search term, tolerating wrong keyboard layout (qwerty <-> йцукен) and typos. */
export function matchFuzzy(text: string, term: string): ISearchMatch | null {
  const typed = term.trim().toLowerCase();
  if (!typed) return { tier: 0, score: 0, indices: [] };
  const spellings = [typed, otherLayout(typed)].filter((s, i, all) => all.indexOf(s) === i);
  let best: ISearchMatch | null = null;
  spellings.forEach((spelling, index) => {
    const match = matchPath(text, spelling) ?? typoMatch(text, spelling);
    const adjusted = match && index > 0 ? { ...match, score: match.score + 1 } : match;
    best = betterMatch(best, adjusted);
  });
  return best;
}

/** Filters and ranks items best-first by tier, score, and alphabetical tie-breaker. */
export function rankFuzzy<T>(
  items: readonly T[],
  term: string,
  textOf: (item: T) => string,
): IRankedSearchMatch<T>[] {
  return items
    .flatMap((item) => {
      const match = matchFuzzy(textOf(item), term);
      return match ? [{ item, match }] : [];
    })
    .sort((a, b) => a.match.tier - b.match.tier
      || a.match.score - b.match.score
      || textOf(a.item).localeCompare(textOf(b.item)));
}

/** Filters and ranks items with typo- and keyboard-layout-tolerant fuzzy matching. */
export function fuzzySearch<T>(
  items: readonly T[],
  term: string,
  textOf: (item: T) => string,
): IRankedSearchMatch<T>[] {
  return rankFuzzy(items, term, textOf);
}
