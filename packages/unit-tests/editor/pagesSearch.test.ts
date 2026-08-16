// The pages panel's path search: tiers must stay ORDERED (prefix beats initials beats substring
// beats scatter) — the tier is what the ranking sorts by, so a tier leak reorders the whole list.
import { describe, expect, it } from 'vitest';
import {
  groupKeyOf,
  matchPath,
  nameFromPattern,
  rankPaths,
  wordStarts,
} from '../../editor/modules/pagesPanel/pagesSearch';

describe('pages path search', () => {
  it('an empty term matches everything at tier 0 with no highlights', () => {
    expect(matchPath('/apple/green/small', '')).toEqual({ tier: 0, score: 0, indices: [] });
    expect(matchPath('/x', '   ')).toEqual({ tier: 0, score: 0, indices: [] });
  });

  it('tier 0: the term is the path prefix, case-insensitive', () => {
    const match = matchPath('/Apple/green', '/app');
    expect(match?.tier).toBe(0);
    expect(match?.indices).toEqual([0, 1, 2, 3]);
  });

  it('tier 1: segment initials — ags finds /apple/green/small', () => {
    const match = matchPath('/apple/green/small', 'ags');
    expect(match?.tier).toBe(1);
    // the highlighted characters are the segment starts
    expect(match?.indices).toEqual([1, 7, 13]);
  });

  it('tier 1 walks initials as a scatter: acd finds /a/b/c/d', () => {
    expect(matchPath('/a/b/c/d', 'acd')?.tier).toBe(1);
  });

  it('tier 1 sees camelCase humps and digits as word starts', () => {
    expect(wordStarts('/blogPost/part2')).toEqual([1, 5, 10, 14]);
    expect(matchPath('/blogPost/part2', 'bpp2')?.tier).toBe(1);
  });

  it('tier 2: a substring in the middle', () => {
    const match = matchPath('/apple/green/small', 'een/sm');
    expect(match?.tier).toBe(2);
    expect(match?.indices).toEqual([9, 10, 11, 12, 13, 14]);
  });

  it('tier 3: an in-order character scatter; out-of-order fails entirely', () => {
    expect(matchPath('/apple/green/small', 'apsm')?.tier).toBe(3);
    expect(matchPath('/apple/green/small', 'zzz')).toBeNull();
    expect(matchPath('/apple', 'elppa')).toBeNull();
  });

  it('ranking sorts by tier first, then score, then path', () => {
    const paths = ['/green/apple', '/apple/green/small', '/apple', '/nothing'];
    const ranked = rankPaths(paths, 'app', (p) => p).map((r) => r.item);
    // prefix matches first (shorter path wins the tie), then the non-prefix hit
    expect(ranked).toEqual(['/apple', '/apple/green/small', '/green/apple']);
  });

  it('groups by the first segment; the bare root groups as /', () => {
    expect(groupKeyOf('/apple/green')).toBe('/apple');
    expect(groupKeyOf('/apple')).toBe('/apple');
    expect(groupKeyOf('/')).toBe('/');
  });
});

describe('entity name from pattern', () => {
  const none = new Set<string>();

  it('lowerCamels the segments', () => {
    expect(nameFromPattern('/apple/green/small', none)).toBe('appleGreenSmall');
    expect(nameFromPattern('/blog', none)).toBe('blog');
  });

  it('the root path falls back to home; a leading digit gets a letter prefix', () => {
    expect(nameFromPattern('/', none)).toBe('home');
    expect(nameFromPattern('/2024/results', none)).toBe('p2024Results');
  });

  it('separators of every kind vanish; collisions get a numeric suffix', () => {
    expect(nameFromPattern('/blog-post_one', none)).toBe('blogPostOne');
    expect(nameFromPattern('/blog', new Set(['blog', 'blog2']))).toBe('blog3');
  });

  it('the produced name always satisfies the entity-name rule', () => {
    for (const pattern of ['/', '/a', '/{id}', '/very/deep/path-with-2-things', '/UPPER/case']) {
      expect(nameFromPattern(pattern, none)).toMatch(/^[a-z][A-Za-z0-9]*$/);
    }
  });
});
