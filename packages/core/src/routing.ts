import { AppError } from './errors/appError';
import type { IRouteMatch } from './models/pageModels';

// What the BROWSER and the server share about addresses: the pattern matcher (a page's route
// against a URL — the server picks the page, a client router re-reads the route of the page it
// already shows on a shallow move) and the marker that asks a page's address for its DOCUMENT
// instead of its HTML. Pure functions, no DOM, no node.

/**
 * The query parameter that turns a page's address into a request for its DOCUMENT: the same
 * envelope the HTML carries in `#pageContent`, as JSON, for a client-side move. In the ADDRESS,
 * not in a header: the edge caches key by the whole URL and look at no header, so the two forms
 * of one address must differ there. The server leaves it out of `route.search`.
 */
export const DOCUMENT_QUERY_PARAM = '__mosetta_doc';

/**
 * @doc Route patterns
 *
 * A page's pattern is a path with parameters, optionally followed by query requirements:
 *
 * | pattern | matches |
 * |---|---|
 * | `/blog/{slug}` | one segment, captured as `slug` |
 * | `/{lang}/blog/{slug}` | two captures |
 * | `/files/{...path}` | a rest: zero or more segments, captured as an array |
 * | `/{lang}/{...path}/edit` | a rest in the middle: the segments before it match from the left, the ones after it from the right, it takes what is between |
 * | `/search?q={query}` | a query value, captured when present |
 * | `/promo/{id}?kind=static&ref={r}` | a query literal required to match, a capture beside it |
 *
 * Matching never reads page documents: the pattern lives in the published listing's key, so the
 * server picks a page by its address alone. No match is no page — an honest 404, never "the first
 * route". The same matcher runs in the browser: on a shallow move a client router re-reads the
 * route of the page it already shows ({@link @mosetta/react/hooks/useRoute|useRoute} gives it to a
 * block).
 *
 * ![How URL patterns resolve to blueprints and load version-pinned tiles from independent palettes via the esbuild passive factory loader.](../../router/docs-assets/tile-palette-router.jpg "Tiles, Palettes & Router")
 */

/**
 * @topic Specificity
 *
 * When several patterns match one address, the most specific wins — compared segment by segment: a
 * literal beats a capture, a capture beats a rest, and a pattern that ends where the other still
 * swallows a rest is the more exact of the two (`/` over `/{...all}`). Then by the number of query
 * literals, then by the number of query rules, then by the pattern text — so the choice is
 * deterministic whatever order the store lists the pages in.
 */

/**
 * @example Matching an address
 *
 * ```ts
 * import { compareSpecificity, matchPattern, parsePattern } from '@mosetta/core';
 *
 * const article = parsePattern('/blog/{slug}');
 * matchPattern(article, new URL('https://example.org/blog/hello'));
 * // → { pattern: '/blog/{slug}', params: { slug: 'hello' }, query: {} }
 *
 * const all = parsePattern('/{...path}');
 * [all, article].sort(compareSpecificity)[0] === article; // the literal segment wins
 * ```
 */

/**
 * @pitfall One rest, each name once
 *
 * `parsePattern` throws on a pattern with two `{...rest}` segments (the split between them would
 * be a guess) and on a name captured twice (`/{a}/{a}`). Validate a pattern an author typed before
 * saving it, and show the message: it names the pattern and what is wrong.
 */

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

/** Raised when a route pattern violates syntax invariants (duplicate capture name or multiple rest segments). */
export class RoutePatternError extends AppError {
  readonly pattern: string;

  constructor(pattern: string, detail: string) {
    super({
      appErrorType: 'INVALID_ROUTE_PATTERN',
      message: `route pattern "${pattern}": ${detail}`,
      status: 400,
      exposure: 'public',
    });
    this.pattern = pattern;
  }
}

const PARAM_RE = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const REST_RE = /^\{\.\.\.([A-Za-z_][A-Za-z0-9_]*)\}$/;
const FORBIDDEN_PATTERN_CHARS_RE = /[\s\\#]/;

/** Maximum length of a stored route pattern. */
export const MAX_ROUTE_PATTERN_LENGTH = 512;

const safeDecode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    // fallback: malformed percent-encoding keeps the raw path segment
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
    if (names.has(name)) throw new RoutePatternError(pattern, `{${name}} is captured twice`);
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
  if (segments.filter((s) => s.kind === 'rest').length > 1) throw new RoutePatternError(pattern, 'only one {...rest} segment');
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

function hasForbiddenPatternChar(pattern: string): boolean {
  if (FORBIDDEN_PATTERN_CHARS_RE.test(pattern)) return true;
  for (let i = 0; i < pattern.length; i++) {
    const code = pattern.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function routePathIssue(path: string): string | null {
  if (path.includes('//')) return 'route pattern must not contain empty path segments (//)';
  if (path.length > 1 && path.endsWith('/')) return 'route pattern must not end with a trailing /';
  if (path.includes('%')) return 'route pattern path must not contain percent-encoding';
  const rawSegments = path === '/' ? [] : path.slice(1).split('/');
  return rawSegments.some((seg) => seg === '.' || seg === '..')
    ? 'route pattern must not contain dot segments (. or ..)'
    : null;
}

/**
 * Validates that `pattern` is a canonical, syntactically valid route pattern.
 * Rejects empty segments (`//`), trailing slashes (except `/`), percent-encoding in the path,
 * dot segments (`.` / `..`), whitespace/control/`\\`/`#`, empty query strings, over-length patterns,
 * and `parsePattern` syntax violations (duplicate captures or multiple `{...rest}` segments).
 * Returns `null` when valid, or a human-readable issue string otherwise.
 */
export function routePatternIssue(pattern: string): string | null {
  if (typeof pattern !== 'string' || !pattern.startsWith('/')) return 'route pattern must start with /';
  if (pattern.length > MAX_ROUTE_PATTERN_LENGTH) return `route pattern must be at most ${MAX_ROUTE_PATTERN_LENGTH} characters`;
  if (hasForbiddenPatternChar(pattern)) return 'route pattern must not contain whitespace, backslashes, control characters, or #';
  const qIndex = pattern.indexOf('?');
  const path = qIndex === -1 ? pattern : pattern.slice(0, qIndex);
  const pathIssue = routePathIssue(path);
  if (pathIssue) return pathIssue;
  if (qIndex !== -1 && qIndex === pattern.length - 1) return 'route pattern must not end with an empty query string';
  try {
    parsePattern(pattern);
    return null;
  } catch (error) {
    // safe: syntax errors are reported to the caller as a validation issue string
    return error instanceof RoutePatternError ? error.message : 'invalid route pattern';
  }
}

/**
 * Canonical collision key for route uniqueness checks.
 * Normalizes path segments (decoded, without empty/trailing slashes, parameter names erased)
 * and keeps only required query literals — ignoring optional query-capture rules (`?x={x}`)
 * so an optional query capture cannot hijack or duplicate an existing route.
 */
export function routeCollisionKey(pattern: string): string {
  const qIndex = pattern.indexOf('?');
  const path = qIndex === -1 ? pattern : pattern.slice(0, qIndex);
  const search = qIndex === -1 ? '' : pattern.slice(qIndex + 1);
  const segments = splitPath(path).map((raw) => {
    if (REST_RE.test(raw)) return ['r'];
    if (PARAM_RE.test(raw)) return ['p'];
    return ['l', raw];
  });
  const requiredQuery: [string, string][] = [];
  if (search) {
    new URLSearchParams(search).forEach((value, key) => {
      if (!PARAM_RE.test(value)) requiredQuery.push([key, value]);
    });
    requiredQuery.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  }
  return JSON.stringify([segments, requiredQuery]);
}

/** Whether two route patterns collide on the same normalized path and required query literals. */
export function routePatternsConflict(a: string, b: string): boolean {
  return routeCollisionKey(a) === routeCollisionKey(b);
}

