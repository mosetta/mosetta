// The pages panel's client-side path search, entity-name derivation, and tag-fitting math.
export interface IPathMatch {
  readonly tier: number;
  readonly score: number;
  readonly indices: readonly number[];
}

export interface IFittingTagsOptions {
  readonly room: number;
  readonly gap: number;
  readonly live: number;
  readonly drafts: readonly number[];
  readonly more: number;
}

const CYRILLIC: Readonly<Record<string, string>> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n',
  о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y',
  ь: '', э: 'e', ю: 'yu', я: 'ya', і: 'i', ї: 'yi', є: 'ye', ґ: 'g',
};

/** Client-side tiered path matcher, Latinized entity-name builder, and folded-tag fitter. */
export class PagesSearch {
  static wordStarts(path: string): number[] {
    const starts: number[] = [];
    for (let i = 0; i < path.length; i += 1) {
      const ch = path[i];
      if (!/[a-zA-Z0-9]/.test(ch)) continue;
      const prev = i > 0 ? path[i - 1] : '';
      const isBoundary = i === 0
        || !/[a-zA-Z0-9]/.test(prev)
        || (/[a-z]/.test(prev) && /[A-Z]/.test(ch))
        || (/[a-zA-Z]/.test(prev) && /[0-9]/.test(ch));
      if (isBoundary) starts.push(i);
    }
    return starts;
  }

  static matchPath(path: string, term: string): IPathMatch | null {
    const trimmed = term.trim();
    if (!trimmed) return { tier: 0, score: 0, indices: [] };
    return PagesSearch.prefixMatch(path, trimmed)
      ?? PagesSearch.initialsMatch(path, trimmed)
      ?? PagesSearch.substringMatch(path, trimmed)
      ?? PagesSearch.scatterMatch(path, trimmed);
  }

  static rankPaths<T>(
    items: readonly T[],
    term: string,
    pathOf: (item: T) => string,
  ): Array<{ item: T; match: IPathMatch }> {
    return items
      .flatMap((item) => {
        const match = PagesSearch.matchPath(pathOf(item), term);
        return match ? [{ item, match }] : [];
      })
      .sort((a, b) => a.match.tier - b.match.tier
        || a.match.score - b.match.score
        || pathOf(a.item).localeCompare(pathOf(b.item)));
  }

  static groupKeyOf(path: string): string {
    const segment = path.split('/').filter(Boolean)[0];
    return segment ? `/${segment}` : '/';
  }

  static latinize(text: string): string {
    return text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[а-яёіїєґ]/gi, (letter) => {
        const lower = letter.toLowerCase();
        const out = CYRILLIC[lower] ?? '';
        return letter === lower ? out : out.charAt(0).toUpperCase() + out.slice(1);
      });
  }

  static nameFromPattern(pattern: string, taken: ReadonlySet<string>): string {
    const path = pattern.replace(/\?.*$/, '');
    const words = PagesSearch.latinize(path).split(/[^a-zA-Z0-9]+/).filter(Boolean);
    let base = words
      .map((word, i) => {
        const clean = word.toLowerCase();
        return i === 0 ? clean : clean.charAt(0).toUpperCase() + clean.slice(1);
      })
      .join('');
    if (!base) base = path.split('/').some(Boolean) ? 'page' : 'home';
    if (!/^[a-z]/.test(base)) base = `p${base}`;
    if (!taken.has(base)) return base;
    for (let n = 2; ; n += 1) {
      const candidate = `${base}${n}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  static fittingTags({ room, gap, live, drafts, more }: IFittingTagsOptions): number {
    const left = room - (live ? live + gap : 0);
    const all = drafts.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, drafts.length - 1);
    if (all <= left) return drafts.length;
    let used = more;
    let fit = 0;
    for (const w of drafts) {
      if (used + gap + w > left) break;
      used += gap + w;
      fit += 1;
    }
    return fit;
  }

  private static prefixMatch(path: string, term: string): IPathMatch | null {
    const lower = path.toLowerCase();
    const wanted = term.toLowerCase();
    if (lower.startsWith(wanted)) {
      return { tier: 0, score: path.length, indices: Array.from({ length: term.length }, (_, i) => i) };
    }
    if (!wanted.startsWith('/') && lower.startsWith(`/${wanted}`)) {
      return { tier: 0, score: path.length, indices: Array.from({ length: term.length }, (_, i) => i + 1) };
    }
    return null;
  }

  private static initialsMatch(path: string, term: string): IPathMatch | null {
    const wanted = term.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!wanted) return null;
    const starts = PagesSearch.wordStarts(path);
    const indices: number[] = [];
    let cursor = 0;
    for (const start of starts) {
      if (cursor >= wanted.length) break;
      if (path[start].toLowerCase() === wanted[cursor]) {
        indices.push(start);
        cursor += 1;
      }
    }
    if (cursor < wanted.length) return null;
    const span = indices.length ? indices[indices.length - 1] - indices[0] : 0;
    return { tier: 1, score: span * 100 + path.length, indices };
  }

  private static substringMatch(path: string, term: string): IPathMatch | null {
    const at = path.toLowerCase().indexOf(term.toLowerCase());
    if (at < 0) return null;
    return { tier: 2, score: at * 100 + path.length, indices: Array.from({ length: term.length }, (_, i) => at + i) };
  }

  private static scatterMatch(path: string, term: string): IPathMatch | null {
    const wanted = term.toLowerCase().replace(/\s+/g, '');
    if (!wanted) return null;
    const lower = path.toLowerCase();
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
}

/** @deprecated Use PagesSearch.wordStarts(...) instead. */
export function wordStarts(path: string): number[] {
  return PagesSearch.wordStarts(path);
}
/** @deprecated Use PagesSearch.matchPath(...) instead. */
export function matchPath(path: string, term: string): IPathMatch | null {
  return PagesSearch.matchPath(path, term);
}
/** @deprecated Use PagesSearch.rankPaths(...) instead. */
export function rankPaths<T>(
  items: readonly T[],
  term: string,
  pathOf: (item: T) => string,
): Array<{ item: T; match: IPathMatch }> {
  return PagesSearch.rankPaths(items, term, pathOf);
}
/** @deprecated Use PagesSearch.groupKeyOf(...) instead. */
export function groupKeyOf(path: string): string {
  return PagesSearch.groupKeyOf(path);
}
/** @deprecated Use PagesSearch.latinize(...) instead. */
export function latinize(text: string): string {
  return PagesSearch.latinize(text);
}
/** @deprecated Use PagesSearch.nameFromPattern(...) instead. */
export function nameFromPattern(pattern: string, taken: ReadonlySet<string>): string {
  return PagesSearch.nameFromPattern(pattern, taken);
}
/** @deprecated Use PagesSearch.fittingTags(...) instead. */
export function fittingTags(options: IFittingTagsOptions): number {
  return PagesSearch.fittingTags(options);
}
