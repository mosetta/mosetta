// The pages as a tree of their routes: branches, leaves, folders for prefixes no page owns —
// and a search's lit characters carried down the branch segment by segment.
import { describe, expect, it } from 'vitest';
import { RouteTreeBuilder } from '../tiles/pagesPanel/routeTree';
import { PagesSearch } from '../tiles/pagesPanel/pagesSearch';

const routes = ['/', '/blog', '/blog/{slug}', '/docs/api/{name}', '/about', '/{lang}/blog', '/search?q={query}'];
const patternOf = (route: string) => route;

const shape = (nodes: ReturnType<typeof RouteTreeBuilder.build<string>>): unknown => nodes.map((node) => ({
  segment: node.segment,
  route: node.route,
  ...(node.lit.length ? { lit: node.lit } : {}),
  ...(node.children.length ? { children: shape(node.children) } : {}),
}));

describe('route tree', () => {
  it('splits a pattern into segments, the query requirement kept on the last one', () => {
    expect(RouteTreeBuilder.patternSegments('/')).toEqual(['/']);
    expect(RouteTreeBuilder.patternSegments('/blog/{slug}')).toEqual(['blog', '{slug}']);
    expect(RouteTreeBuilder.patternSegments('/search?q={query}')).toEqual(['search?q={query}']);
    expect(RouteTreeBuilder.patternSegments('/?x=1')).toEqual(['/?x=1']);
  });

  it('builds branches and leaves, folders where no page owns the prefix, the root page first', () => {
    expect(shape(RouteTreeBuilder.build(routes, patternOf))).toEqual([
      { segment: '/', route: '/' },
      { segment: 'about', route: '/about' },
      { segment: 'blog', route: '/blog', children: [{ segment: '{slug}', route: '/blog/{slug}' }] },
      { segment: 'docs', route: null, children: [{ segment: 'api', route: null, children: [{ segment: '{name}', route: '/docs/api/{name}' }] }] },
      { segment: 'search?q={query}', route: '/search?q={query}' },
      // parameters after literals
      { segment: '{lang}', route: null, children: [{ segment: 'blog', route: '/{lang}/blog' }] },
    ]);
  });

  it('carries a search\'s lit characters down the branch, segment by segment', () => {
    const ranked = PagesSearch.rankPaths(routes, 'dan', patternOf); // d-a-n: the initials of /docs/api/{name}
    const matches = new Map(ranked.map(({ item, match }) => [item, match]));
    const tree = RouteTreeBuilder.build(ranked.map(({ item }) => item), patternOf, (route) => matches.get(route) ?? null);
    const docs = tree.find((node) => node.segment === 'docs')!;
    expect(docs.lit).toEqual([0]);
    const api = docs.children[0];
    expect(api.lit).toEqual([0]);
    const name = api.children[0];
    expect(name.segment).toBe('{name}');
    expect(name.lit).toEqual([1]); // the `n` after the brace
  });

  it('a prefix reached by several matches keeps the union of their lit characters', () => {
    const items = ['/blog', '/blog/{slug}'];
    const lit = new Map([['/blog', [1]], ['/blog/{slug}', [2, 3]]]);
    const [blog] = RouteTreeBuilder.build(items, patternOf, (route) => ({ tier: 0, score: 0, indices: lit.get(route)! }));
    expect(blog.lit).toEqual([0, 1, 2]);
  });

  it('lists every node path depth-first — the keys a folded set is kept by', () => {
    expect(RouteTreeBuilder.pathsOf(RouteTreeBuilder.build(['/a', '/a/b', '/c/d'], patternOf))).toEqual(['/a', '/a/b', '/c', '/c/d']);
  });
});
