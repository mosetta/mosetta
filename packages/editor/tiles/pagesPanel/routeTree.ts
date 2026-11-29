// Builds a hierarchical route tree from flat URL patterns and propagates search highlights.
import type { IPathMatch } from './pagesSearch';

export interface IRouteTreeNode<T> {
  readonly segment: string;
  readonly path: string;
  readonly route: T | null;
  readonly children: IRouteTreeNode<T>[];
  readonly lit: readonly number[];
}

interface IMutableNode<T> extends IRouteTreeNode<T> {
  route: T | null;
  children: IMutableNode<T>[];
  lit: number[];
}

/** Splits route patterns into segments and organizes them into a sorted folder/page tree. */
export class RouteTreeBuilder {
  static patternSegments(pattern: string): string[] {
    const at = pattern.indexOf('?');
    const path = at < 0 ? pattern : pattern.slice(0, at);
    const query = at < 0 ? '' : pattern.slice(at);
    const segments = path.split('/').filter(Boolean);
    if (segments.length === 0) return [`/${query}`];
    segments[segments.length - 1] += query;
    return segments;
  }

  static build<T>(
    routes: readonly T[],
    patternOf: (route: T) => string,
    matchOf?: (route: T) => IPathMatch | null,
  ): IRouteTreeNode<T>[] {
    const top: IMutableNode<T>[] = [];
    for (const route of routes) {
      RouteTreeBuilder.insertRoute({ top, route, pattern: patternOf(route), lit: matchOf?.(route)?.indices ?? [] });
    }
    RouteTreeBuilder.sortDeep(top);
    return top;
  }

  static pathsOf<T>(nodes: readonly IRouteTreeNode<T>[]): string[] {
    return nodes.flatMap((node) => [node.path, ...RouteTreeBuilder.pathsOf(node.children)]);
  }

  private static insertRoute<T>(input: {
    readonly top: IMutableNode<T>[];
    readonly route: T;
    readonly pattern: string;
    readonly lit: readonly number[];
  }): void {
    const { top, route, pattern, lit } = input;
    const segments = RouteTreeBuilder.patternSegments(pattern);
    let level = top;
    let path = '';
    segments.forEach((segment, i) => {
      const start = segment === '/' ? 0 : path.length + 1;
      path = segment === '/' ? '/' : `${path}/${segment}`;
      let node = level.find((candidate) => candidate.segment === segment);
      if (!node) {
        node = { segment, path, route: null, children: [], lit: [] };
        level.push(node);
      }
      if (i === segments.length - 1) node.route = route;
      for (const index of lit) {
        if (index >= start && index < start + segment.length && !node.lit.includes(index - start)) {
          node.lit.push(index - start);
        }
      }
      level = node.children;
    });
  }

  private static compareNodes<T>(a: IRouteTreeNode<T>, b: IRouteTreeNode<T>): number {
    if (a.segment === '/') return -1;
    if (b.segment === '/') return 1;
    const paramA = a.segment.startsWith('{');
    const paramB = b.segment.startsWith('{');
    if (paramA !== paramB) return paramA ? 1 : -1;
    return a.segment.localeCompare(b.segment);
  }

  private static sortDeep<T>(nodes: IMutableNode<T>[]): void {
    nodes.sort((a, b) => RouteTreeBuilder.compareNodes(a, b));
    for (const node of nodes) RouteTreeBuilder.sortDeep(node.children);
  }
}

/** @deprecated Use RouteTreeBuilder.patternSegments(...) instead. */
export function patternSegments(pattern: string): string[] {
  return RouteTreeBuilder.patternSegments(pattern);
}

/** @deprecated Use RouteTreeBuilder.build(...) instead. */
export function buildRouteTree<T>(
  routes: readonly T[],
  patternOf: (route: T) => string,
  matchOf?: (route: T) => IPathMatch | null,
): IRouteTreeNode<T>[] {
  return RouteTreeBuilder.build(routes, patternOf, matchOf);
}

/** @deprecated Use RouteTreeBuilder.pathsOf(...) instead. */
export function pathsOf<T>(nodes: readonly IRouteTreeNode<T>[]): string[] {
  return RouteTreeBuilder.pathsOf(nodes);
}
