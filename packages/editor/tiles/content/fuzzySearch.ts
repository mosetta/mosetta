// A forgiving search for short names (blocks, layouts): pure functions, no react.
//
// It extends the pages panel's tiers (pagesSearch.matchPath: prefix → initials → substring →
// scatter) with two kinds of forgiveness people need when typing fast:
//
//   WRONG KEYBOARD LAYOUT — the term typed with the Russian layout on is read as the Latin keys
//     it was typed on, and the other way round: `руфвштп` finds heading, `йцук` finds qwer.
//     Both spellings are tried; the one as typed wins a tie.
//   TYPOS — when no tier accepts the term, a tier 4 accepts it within a small edit distance of
//     the beginning of some word of the name (optimal string alignment: a swapped pair of
//     neighbours is one edit): `haeding`, `hedaing`, `headng` all find heading. One edit for a
//     term of 3–4 characters, two from 5; none below 3 — a two-letter term within one edit of
//     everything would match everything.
//
// Every match carries the indices to highlight, like the tiers it extends.
import { PagesSearch, type IPathMatch } from '../pagesPanel/pagesSearch';

const LATIN = 'qwertyuiop[]asdfghjkl;\'zxcvbnm,./`';
const CYRILLIC = 'йцукенгшщзхъфывапролджэячсмитьбю.ё';

const toLatin = new Map<string, string>();
const toCyrillic = new Map<string, string>();
for (let i = 0; i < LATIN.length; i += 1) {
  toLatin.set(CYRILLIC[i], LATIN[i]);
  toCyrillic.set(LATIN[i], CYRILLIC[i]);
}

/**
 * The same keys read in the other layout: Cyrillic letters become the Latin keys they sit on,
 * Latin keys become the Cyrillic letters. Characters of neither (digits, spaces) stay.
 */
export function otherLayout(text: string): string {
  let out = '';
  for (const ch of text.toLowerCase()) {
    // a Cyrillic letter first: '.' is both a Cyrillic key (ю's neighbour) and a Latin one
    out += toLatin.get(ch) ?? toCyrillic.get(ch) ?? ch;
  }
  return out;
}

/** edits between two strings — insert, delete, substitute, or swap two neighbours */
export function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (__, j) => (i === 0 ? j : j === 0 ? i : 0)));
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

/** how many edits a term of this length may carry */
function allowedEdits(length: number): number {
  if (length < 3) return 0;
  return length <= 4 ? 1 : 2;
}

/**
 * Tier 4: the term, give or take a few edits, is how a word of the name BEGINS — the beginning of
 * the name, or of any word inside it (after a separator, at a camelCase hump).
 */
function typoMatch(text: string, term: string): IPathMatch | null {
  const edits = allowedEdits(term.length);
  if (edits === 0) return null;
  const lower = text.toLowerCase();
  let best: { distance: number; start: number; length: number } | null = null;
  for (const start of PagesSearch.wordStarts(text)) {
    for (let length = Math.max(1, term.length - edits); length <= term.length + edits; length += 1) {
      if (start + length > lower.length) break;
      const distance = editDistance(term, lower.slice(start, start + length));
      if (distance > edits) continue;
      if (!best || distance < best.distance || (distance === best.distance && start < best.start)) {
        best = { distance, start, length };
      }
    }
  }
  if (!best) return null;
  return {
    tier: 4,
    score: best.distance * 10_000 + best.start * 100 + text.length,
    indices: Array.from({ length: best.length }, (_, i) => best.start + i),
  };
}

const better = (a: IPathMatch | null, b: IPathMatch | null): IPathMatch | null => {
  if (!a) return b;
  if (!b) return a;
  return b.tier < a.tier || (b.tier === a.tier && b.score < a.score) ? b : a;
};

/** null = no match; otherwise the best match of the term as typed or in the other layout */
export function matchFuzzy(text: string, term: string): IPathMatch | null {
  const typed = term.trim().toLowerCase();
  if (!typed) return { tier: 0, score: 0, indices: [] };
  const spellings = [typed, otherLayout(typed)].filter((s, i, all) => all.indexOf(s) === i);
  let best: IPathMatch | null = null;
  spellings.forEach((spelling, i) => {
    const match = PagesSearch.matchPath(text, spelling) ?? typoMatch(text, spelling);
    // the other layout loses a tie: what was typed is more likely what was meant
    best = better(best, match && i > 0 ? { ...match, score: match.score + 1 } : match);
  });
  return best;
}

/** matches sorted best-first; ties break by score, then alphabetically */
export function rankFuzzy<T>(items: readonly T[], term: string, textOf: (item: T) => string): Array<{ item: T; match: IPathMatch }> {
  return items
    .flatMap((item) => {
      const match = matchFuzzy(textOf(item), term);
      return match ? [{ item, match }] : [];
    })
    .sort((a, b) => a.match.tier - b.match.tier
      || a.match.score - b.match.score
      || textOf(a.item).localeCompare(textOf(b.item)));
}
