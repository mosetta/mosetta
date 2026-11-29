// The pages panel's path search: tiers must stay ORDERED (prefix beats initials beats substring
// beats scatter) — the tier is what the ranking sorts by, so a tier leak reorders the whole list.
import { describe, expect, it } from 'vitest';
import { PagesSearch } from '../tiles/pagesPanel/pagesSearch';

describe('pages path search', () => {
  it('an empty term matches everything at tier 0 with no highlights', () => {
    expect(PagesSearch.matchPath('/apple/green/small', '')).toEqual({ tier: 0, score: 0, indices: [] });
    expect(PagesSearch.matchPath('/x', '   ')).toEqual({ tier: 0, score: 0, indices: [] });
  });

  it('tier 0: the term is the path prefix, case-insensitive', () => {
    const match = PagesSearch.matchPath('/Apple/green', '/app');
    expect(match?.tier).toBe(0);
    expect(match?.indices).toEqual([0, 1, 2, 3]);
  });

  it('tier 1: segment initials — ags finds /apple/green/small', () => {
    const match = PagesSearch.matchPath('/apple/green/small', 'ags');
    expect(match?.tier).toBe(1);
    // the highlighted characters are the segment starts
    expect(match?.indices).toEqual([1, 7, 13]);
  });

  it('tier 1 walks initials as a scatter: acd finds /a/b/c/d', () => {
    expect(PagesSearch.matchPath('/a/b/c/d', 'acd')?.tier).toBe(1);
  });

  it('tier 1 sees camelCase humps and digits as word starts', () => {
    expect(PagesSearch.wordStarts('/blogPost/part2')).toEqual([1, 5, 10, 14]);
    expect(PagesSearch.matchPath('/blogPost/part2', 'bpp2')?.tier).toBe(1);
  });

  it('tier 2: a substring in the middle', () => {
    const match = PagesSearch.matchPath('/apple/green/small', 'een/sm');
    expect(match?.tier).toBe(2);
    expect(match?.indices).toEqual([9, 10, 11, 12, 13, 14]);
  });

  it('tier 3: an in-order character scatter; out-of-order fails entirely', () => {
    expect(PagesSearch.matchPath('/apple/green/small', 'apsm')?.tier).toBe(3);
    expect(PagesSearch.matchPath('/apple/green/small', 'zzz')).toBeNull();
    expect(PagesSearch.matchPath('/apple', 'elppa')).toBeNull();
  });

  it('ranking sorts by tier first, then score, then path', () => {
    const paths = ['/green/apple', '/apple/green/small', '/apple', '/nothing'];
    const ranked = PagesSearch.rankPaths(paths, 'app', (p) => p).map((r) => r.item);
    // prefix matches first (shorter path wins the tie), then the non-prefix hit
    expect(ranked).toEqual(['/apple', '/apple/green/small', '/green/apple']);
  });

  it('groups by the first segment; the bare root groups as /', () => {
    expect(PagesSearch.groupKeyOf('/apple/green')).toBe('/apple');
    expect(PagesSearch.groupKeyOf('/apple')).toBe('/apple');
    expect(PagesSearch.groupKeyOf('/')).toBe('/');
  });
});

describe('entity name from pattern', () => {
  const none = new Set<string>();

  it('lowerCamels the segments', () => {
    expect(PagesSearch.nameFromPattern('/apple/green/small', none)).toBe('appleGreenSmall');
    expect(PagesSearch.nameFromPattern('/blog', none)).toBe('blog');
  });

  it('the root path falls back to home; a leading digit gets a letter prefix', () => {
    expect(PagesSearch.nameFromPattern('/', none)).toBe('home');
    expect(PagesSearch.nameFromPattern('/2024/results', none)).toBe('p2024Results');
  });

  it('separators of every kind vanish; collisions get a numeric suffix', () => {
    expect(PagesSearch.nameFromPattern('/blog-post_one', none)).toBe('blogPostOne');
    expect(PagesSearch.nameFromPattern('/blog', new Set(['blog', 'blog2']))).toBe('blog3');
  });

  it('the produced name always satisfies the entity-name rule', () => {
    for (const pattern of ['/', '/a', '/{id}', '/very/deep/path-with-2-things', '/UPPER/case']) {
      expect(PagesSearch.nameFromPattern(pattern, none)).toMatch(/^[a-z][A-Za-z0-9]*$/);
    }
  });
});

describe('folded route tags', () => {
  const base = { gap: 4, live: 30, more: 20 };

  it('shows every draft when all of them fit beside the live tag', () => {
    expect(PagesSearch.fittingTags({ ...base, room: 200, drafts: [50, 50] })).toBe(2);
    // exactly full: 30 + 4 + 50 + 4 + 50 = 138
    expect(PagesSearch.fittingTags({ ...base, room: 138, drafts: [50, 50] })).toBe(2);
  });

  it('leaves room for "…" when some drafts do not fit', () => {
    // left after live: 100 - 34 = 66; "…" (20) + 4 + 50 = 74 > 66 → none, only "…"
    expect(PagesSearch.fittingTags({ ...base, room: 100, drafts: [50, 50, 50] })).toBe(0);
    // left: 150 - 34 = 116; 20 + 4 + 50 = 74 fits, + 54 = 128 does not → one draft and "…"
    expect(PagesSearch.fittingTags({ ...base, room: 150, drafts: [50, 50, 50] })).toBe(1);
  });

  it('without a live tag the drafts take the whole row', () => {
    expect(PagesSearch.fittingTags({ ...base, live: 0, room: 104, drafts: [50, 50] })).toBe(2);
    expect(PagesSearch.fittingTags({ ...base, live: 0, room: 103, drafts: [50, 50] })).toBe(1);
  });

  it('no drafts, nothing to fit', () => {
    expect(PagesSearch.fittingTags({ ...base, room: 10, drafts: [] })).toBe(0);
  });

  it('a path in another alphabet is latinized for the name; one the name cannot carry is a page', () => {
    const none = new Set<string>();
    expect(PagesSearch.latinize('о-нас/Ёж')).toBe('o-nas/Ezh');
    expect(PagesSearch.latinize('café/naïve')).toBe('cafe/naive');
    expect(PagesSearch.nameFromPattern('/о-нас', none)).toBe('oNas');
    expect(PagesSearch.nameFromPattern('/фвфыывыфввфыв', none)).toBe('fvfyyvyfvvfyv');
    expect(PagesSearch.nameFromPattern('/café/menu', none)).toBe('cafeMenu');
    expect(PagesSearch.nameFromPattern('/中文', none)).toBe('page');
    expect(PagesSearch.nameFromPattern('/中文', new Set(['page']))).toBe('page2');
    expect(PagesSearch.nameFromPattern('/', none)).toBe('home');
    expect(PagesSearch.nameFromPattern('/search?q={query}', none)).toBe('search');
  });
});
