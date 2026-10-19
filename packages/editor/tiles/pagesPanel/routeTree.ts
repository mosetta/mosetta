// The pages as a TREE of their routes: `/blog` and `/blog/{slug}` are a branch and its leaf, a
// folder stands in for a prefix no page owns (`/docs/api/{name}` without `/docs`). Pure functions,
// no react: the panel fetches the whole listing in one action anyway, so the shape is computed
// on the client and recomputed on every keystroke of the search.
//
// A search ranks the full patterns (pagesSearch) and the tree is rebuilt from the matches alone;
// the matched characters are carried along the hierarchy — every node lights the characters of
// its own segment that any matched route under it lit, so the eye follows the match down the
// branch instead of hunting for it in a flat path.
import type { IPathMatch } from './pagesSearch';

export interface IRouteTreeNode<T> {
  /** this level's piece of the pattern: `blog`, `{slug}`, and `/` for the root page itself */
  readonly segment: string;
  /** the pattern up to and including this segment — the key of the node */
  readonly path: string;
  /** the page whose pattern ends here, or null for a folder no page owns */
  readonly route: T | null;
  readonly children: IRouteTreeNode<T>[];
  /** matched character indices INSIDE the segment (a search), empty otherwise */
  readonly lit: readonly number[];
}

interface IMutableNode<T> extends IRouteTreeNode<T> {
  route: T | null;
  children: IMutableNode<T>[];
  lit: number[];
}

/** a pattern's segments, the query requirement (if any) kept on the last one */
export function patternSegments(pattern: string): string[] {
  const at = pattern.indexOf('?');
  const path = at < 0 ? pattern : pattern.slice(0, at);
  const query = at < 0 ? '' : pattern.slice(at);
  const segments = path.split('/').filter(Boolean);
  if (segments.length === 0) return [`/${query}`];
  segments[segments.length - 1] += query;
  return segments;
}

const isParam = (segment: string): boolean => segment.startsWith('{');

/** literals before parameters, the root page first, alphabetical inside */
function compareNodes<T>(a: IRouteTreeNode<T>, b: IRouteTreeNode<T>): number {
  if (a.segment === '/') return -1;
  if (b.segment === '/') return 1;
  const paramA = isParam(a.segment);
  const paramB = isParam(b.segment);
  if (paramA !== paramB) return paramA ? 1 : -1;
  return a.segment.localeCompare(b.segment);
}

function sortDeep<T>(nodes: IMutableNode<T>[]): void {
  nodes.sort(compareNodes);
  for (const node of nodes) sortDeep(node.children);
}

/**
 * The tree of the given routes. With matches, each route's lit indices (into its full pattern)
 * are split among the nodes on its way down; a node reached by several routes keeps the union.
 */
export function buildRouteTree<T>(
  routes: readonly T[],
  patternOf: (route: T) => string,
  matchOf?: (route: T) => IPathMatch | null,
): IRouteTreeNode<T>[] {
  const top: IMutableNode<T>[] = [];
  for (const route of routes) {
    const pattern = patternOf(route);
    const lit = matchOf?.(route)?.indices ?? [];
    const segments = patternSegments(pattern);
    let level = top;
    let path = '';
    segments.forEach((segment, i) => {
      // the node's path is the pattern prefix the segment closes: the segment's characters start
      // where the prefix before it ended, after the `/` that opens it (the root page excepted)
      const start = segment === '/' ? 0 : path.length + 1;
      path = segment === '/' ? '/' : `${path}/${segment}`;
      let node = level.find((candidate) => candidate.segment === segment);
      if (!node) {
        node = { segment, path, route: null, children: [], lit: [] };
        level.push(node);
      }
      if (i === segments.length - 1) node.route = route;
      for (const index of lit) {
        if (index >= start && index < start + segment.length && !node.lit.includes(index - start)) node.lit.push(index - start);
      }
      level = node.children;
    });
  }
  sortDeep(top);
  return top;
}

/** every node's path, depth-first — the keys a folded/unfolded set is kept by */
export function pathsOf<T>(nodes: readonly IRouteTreeNode<T>[]): string[] {
  return nodes.flatMap((node) => [node.path, ...pathsOf(node.children)]);
}
