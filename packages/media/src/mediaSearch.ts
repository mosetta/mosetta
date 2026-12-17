// Typo- and keyboard-layout-tolerant search helpers for media libraries (PM-0081 parity).

const LATIN = 'qwertyuiop[]asdfghjkl;\'zxcvbnm,./`';
const CYRILLIC = 'йцукенгшщзхъфывапролджэячсмитьбю.ё';

const TO_LATIN = new Map<string, string>();
const TO_CYRILLIC = new Map<string, string>();
for (let i = 0; i < LATIN.length; i += 1) {
  TO_LATIN.set(CYRILLIC[i], LATIN[i]);
  TO_CYRILLIC.set(LATIN[i], CYRILLIC[i]);
}

const MAX_SQL_PATTERNS = 12;

/** Converts a query between Russian Cyrillic and Latin QWERTY key positions. */
export function otherMediaLayout(text: string): string {
  let out = '';
  for (const ch of text.toLowerCase()) {
    out += TO_LATIN.get(ch) ?? TO_CYRILLIC.get(ch) ?? ch;
  }
  return out;
}

/** Optimal string alignment distance (insert, delete, substitute, adjacent transposition). */
export function mediaEditDistance(a: string, b: string): number {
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

function escapeLike(value: string): string {
  return value.replace(/[\\_%]/g, '\\$&');
}

function allowedEdits(length: number): number {
  if (length < 3) return 0;
  return length <= 4 ? 1 : 2;
}

function addTokenPatterns(token: string, out: Set<string>): void {
  if (!token) return;
  out.add(`%${escapeLike(token)}%`);
  if (token.length === 3) {
    out.add(`%${escapeLike(token[0])}%${escapeLike(token[1])}%`);
    out.add(`%${escapeLike(token[1])}%${escapeLike(token[2])}%`);
    out.add(`%${escapeLike(token[0])}%${escapeLike(token[2])}%`);
    return;
  }
  if (token.length === 4) {
    out.add(`%${escapeLike(token.slice(0, 2))}%`);
    out.add(`%${escapeLike(token.slice(2, 4))}%`);
    out.add(`%${escapeLike(token[0])}%${escapeLike(token[3])}%`);
    return;
  }
  if (token.length >= 5) {
    const step = Math.max(2, Math.floor(token.length / 3));
    out.add(`%${escapeLike(token.slice(0, step))}%`);
    out.add(`%${escapeLike(token.slice(step, step * 2))}%`);
    out.add(`%${escapeLike(token.slice(step * 2))}%`);
  }
}

/**
 * Generates bounded SQLite LIKE pre-filter patterns for a search query, covering both
 * the typed layout and the switched EN/RU layout plus typo-resilient chunks.
 */
export function buildSqlSearchPatterns(query: string): string[] {
  const typed = query.trim().toLowerCase();
  if (!typed) return [];
  const variants = [typed, otherMediaLayout(typed)].filter((v, i, all) => v.length > 0 && all.indexOf(v) === i);
  const patterns = new Set<string>();
  for (const variant of variants) {
    const tokens = variant.split(/\s+/).filter(Boolean).slice(0, 3);
    const primary = tokens[0] ?? variant;
    addTokenPatterns(primary, patterns);
    for (const token of tokens.slice(1)) {
      if (patterns.size < MAX_SQL_PATTERNS) patterns.add(`%${escapeLike(token)}%`);
    }
  }
  return [...patterns].slice(0, MAX_SQL_PATTERNS);
}

function wordStartsOf(text: string): number[] {
  const starts: number[] = [];
  let prevSep = true;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const sep = /[\s._\-/()[\],:;]/.test(ch);
    if (!sep && prevSep) starts.push(i);
    prevSep = sep;
  }
  return starts;
}

function scatterScore(haystack: string, term: string): number | null {
  let cursor = 0;
  let spanStart = -1;
  for (const ch of term) {
    const found = haystack.indexOf(ch, cursor);
    if (found === -1) return null;
    if (spanStart === -1) spanStart = found;
    cursor = found + 1;
  }
  return 300_000 + (cursor - spanStart) * 100 + spanStart;
}

function typoScore(haystack: string, term: string): number | null {
  const edits = allowedEdits(term.length);
  if (edits === 0) return null;
  let best: number | null = null;
  for (const start of wordStartsOf(haystack)) {
    for (let len = Math.max(1, term.length - edits); len <= term.length + edits; len += 1) {
      if (start + len > haystack.length) break;
      const dist = mediaEditDistance(term, haystack.slice(start, start + len));
      if (dist > edits) continue;
      const score = 400_000 + dist * 10_000 + start * 10;
      if (best === null || score < best) best = score;
    }
  }
  return best;
}

function matchSingleVariant(haystack: string, term: string): number | null {
  if (haystack.startsWith(term)) return haystack.length;
  const idx = haystack.indexOf(term);
  if (idx !== -1) {
    const atWord = idx === 0 || /[\s._\-/()[\],:;]/.test(haystack[idx - 1]);
    return (atWord ? 100_000 : 200_000) + idx * 10;
  }
  return typoScore(haystack, term) ?? (term.length >= 2 ? scatterScore(haystack, term) : null);
}

function matchTokenAcrossFields(fields: readonly string[], token: string): number | null {
  const variants = [token, otherMediaLayout(token)].filter((v, i, all) => v.length > 0 && all.indexOf(v) === i);
  let best: number | null = null;
  for (let fi = 0; fi < fields.length; fi += 1) {
    const field = fields[fi].toLowerCase();
    if (!field) continue;
    for (let vi = 0; vi < variants.length; vi += 1) {
      const score = matchSingleVariant(field, variants[vi]);
      if (score === null) continue;
      // Typed layout wins ties over switched layout; title/originalName outrank description.
      const weighted = score + vi + fi * 5;
      if (best === null || weighted < best) best = weighted;
    }
  }
  return best;
}

/** Returns a relevance rank (lower is better), or null when any query token does not match. */
export function scoreMediaFields(fields: readonly string[], query: string): number | null {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 0;
  let total = 0;
  for (const token of tokens) {
    const score = matchTokenAcrossFields(fields, token);
    if (score === null) return null;
    total += score;
  }
  return total;
}

/** Filters and ranks items using typo- and keyboard-layout-tolerant matching across multiple text fields. */
export function rankMediaItems<T>(
  items: readonly T[],
  query: string,
  fieldsOf: (item: T) => readonly string[],
): T[] {
  const ranked: Array<{ readonly item: T; readonly score: number; readonly index: number }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const score = scoreMediaFields(fieldsOf(items[i]), query);
    if (score !== null) ranked.push({ item: items[i], score, index: i });
  }
  ranked.sort((a, b) => a.score - b.score || a.index - b.index);
  return ranked.map((entry) => entry.item);
}
