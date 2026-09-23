import type { IRouteMatch } from '@distrojs/core';
import type { IPublishedRoute } from '@distrojs/content/paths';

// Route PATTERNS. A page's pattern is a path with parameters, optionally followed by query
// requirements:
//
//   /blog/{slug}                      one segment, captured
//   /{lang}/blog/{slug}               two captures
//   /files/{...path}                  a REST: zero or more segments, captured as an array
//   /{lang}/{...path}/edit            a rest in the middle: the segments before it match from the
//                                     left, the ones after it from the right, it takes what is between
//   /search?q={query}                 a query value captured when present
//   /promo/{id}?kind=static&ref={r}   a query literal REQUIRED to match, a capture beside it
//
// Matching never reads page documents: the pattern lives in the published listing's key. When
// several routes match, the most SPECIFIC one wins — compared segment by segment (a literal
// beats a capture, a capture beats a rest), then by the number of query requirements, then by
// the pattern text, so the choice is deterministic whatever the store's order. No match is no
// page: an honest 404, never "the first route".

type TSegment
  = | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'param'; readonly name: string }
  | { readonly kind: 'rest'; readonly name: string };

type TQueryRule
  = | { readonly key: string; readonly kind: 'literal'; readonly value: string }
  | { readonly key: string; readonly kind: 'param'; readonly name: string };

export interface IParsedPattern {
  readonly pattern: string;
  readonly segments: readonly TSegment[];
  readonly query: readonly TQueryRule[];
}

const PARAM_RE = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const REST_RE = /^\{\.\.\.([A-Za-z_][A-Za-z0-9_]*)\}$/;

const safeDecode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** path → decoded segments, the root and a trailing slash both meaning "no segment there" */
export const splitPath = (pathname: string): string[] => pathname.split('/').filter(Boolean).map(safeDecode);

export function parsePattern(pattern: string): IParsedPattern {
  const at = pattern.indexOf('?');
  const path = at === -1 ? pattern : pattern.slice(0, at);
  const search = at === -1 ? '' : pattern.slice(at + 1);
  const names = new Set<string>();
  const claim = (name: string): string => {
    if (names.has(name)) throw new Error(`route pattern "${pattern}": {${name}} is captured twice`);
    names.add(name);
    return name;
  };
  const segments: TSegment[] = splitPath(path).map((raw) => {
    const rest = REST_RE.exec(raw);
    if (rest) return { kind: 'rest', name: claim(rest[1]) };
    const param = PARAM_RE.exec(raw);
    return param ? { kind: 'param', name: claim(param[1]) } : { kind: 'literal', text: raw };
  });
  // one rest at most: with two, the split between them would be a guess
  if (segments.filter((s) => s.kind === 'rest').length > 1) throw new Error(`route pattern "${pattern}": only one {...rest} segment`);
  const query: TQueryRule[] = [];
  new URLSearchParams(search).forEach((value, key) => {
    const param = PARAM_RE.exec(value);
    query.push(param ? { key, kind: 'param', name: claim(param[1]) } : { key, kind: 'literal', value });
  });
  return { pattern, segments, query };
}

/** the match of one pattern against a request URL, or null */
export function matchPattern(parsed: IParsedPattern, url: URL): IRouteMatch | null {
  const path = splitPath(url.pathname);
  const params: Record<string, string | string[]> = {};
  const { segments } = parsed;
  const restAt = segments.findIndex((s) => s.kind === 'rest');
  const one = (seg: TSegment, value: string): boolean => {
    if (seg.kind === 'literal') return seg.text === value;
    if (seg.kind === 'param') params[seg.name] = value;
    return true;
  };
  if (restAt === -1) {
    if (path.length !== segments.length) return null;
    for (let i = 0; i < segments.length; i++) if (!one(segments[i], path[i])) return null;
  } else {
    // the prefix matches from the left, the suffix from the right, the rest takes the middle
    const before = segments.slice(0, restAt);
    const after = segments.slice(restAt + 1);
    if (path.length < before.length + after.length) return null;
    for (let i = 0; i < before.length; i++) if (!one(before[i], path[i])) return null;
    for (let i = 0; i < after.length; i++) if (!one(after[i], path[path.length - after.length + i])) return null;
    const rest = segments[restAt] as { kind: 'rest'; name: string };
    params[rest.name] = path.slice(before.length, path.length - after.length);
  }
  const query: Record<string, string> = {};
  for (const rule of parsed.query) {
    const value = url.searchParams.get(rule.key);
    if (rule.kind === 'literal') {
      if (value !== rule.value) return null;
    } else if (value !== null) {
      query[rule.name] = value;
    }
  }
  return { pattern: parsed.pattern, params, query };
}

// a literal beats a capture, a capture beats a rest — and a pattern that ENDS where the other
// still swallows a rest is the more exact of the two (`/` over `/{...all}`)
const KIND_RANK: Record<TSegment['kind'], number> = { literal: 3, param: 2, rest: 1 };
const ENDED_RANK = 1.5;

/** negative when `a` is the more specific pattern */
export function compareSpecificity(a: IParsedPattern, b: IParsedPattern): number {
  const n = Math.max(a.segments.length, b.segments.length);
  for (let i = 0; i < n; i++) {
    const ra = a.segments[i] ? KIND_RANK[a.segments[i].kind] : ENDED_RANK;
    const rb = b.segments[i] ? KIND_RANK[b.segments[i].kind] : ENDED_RANK;
    if (ra !== rb) return rb - ra;
  }
  const qa = a.query.filter((q) => q.kind === 'literal').length;
  const qb = b.query.filter((q) => q.kind === 'literal').length;
  if (qa !== qb) return qb - qa;
  if (a.query.length !== b.query.length) return b.query.length - a.query.length;
  return a.pattern.localeCompare(b.pattern);
}

export interface IResolvedRoute {
  readonly route: IPublishedRoute;
  readonly match: IRouteMatch;
}

export class PatternRouter {
  private readonly parsed = new Map<string, IParsedPattern | null>();

  /** the most specific published route matching the URL — or null: an honest 404 */
  resolve(routes: readonly IPublishedRoute[], url: URL | string): IResolvedRoute | null {
    const target = typeof url === 'string' ? new URL(url, 'http://route') : url;
    let best: { parsed: IParsedPattern; resolved: IResolvedRoute } | null = null;
    for (const route of routes) {
      const parsed = this.parse(route.pattern);
      if (!parsed) continue;
      const match = matchPattern(parsed, target);
      if (!match) continue;
      if (!best || compareSpecificity(parsed, best.parsed) < 0) best = { parsed, resolved: { route, match } };
    }
    return best?.resolved ?? null;
  }

  // a malformed pattern (a rest segment in the middle) is not a route — it is skipped, not thrown
  private parse(pattern: string): IParsedPattern | null {
    let parsed = this.parsed.get(pattern);
    if (parsed === undefined) {
      try {
        parsed = parsePattern(pattern);
      } catch {
        parsed = null;
      }
      this.parsed.set(pattern, parsed);
    }
    return parsed;
  }
}
