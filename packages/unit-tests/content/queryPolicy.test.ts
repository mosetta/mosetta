// Which query parameters a page does not see: the project's content config names them
// (`cache.ignoreQuery`), the common ad and mail tags are the default. Listed — exactly that list;
// an empty list keeps every parameter; an entry is a name or a prefix ending in `*`.
import { describe, expect, it } from 'vitest';
import { DEFAULT_IGNORED_QUERY, ignoredQueryOf, isIgnoredQuery } from '../../content/src/queryPolicy';

describe('query policy', () => {
  it('without a list — or with a malformed one — the defaults apply', () => {
    expect(ignoredQueryOf(null)).toBe(DEFAULT_IGNORED_QUERY);
    expect(ignoredQueryOf({ languages: ['en'] })).toBe(DEFAULT_IGNORED_QUERY);
    expect(ignoredQueryOf({ cache: { ignoreQuery: 'utm_*' } })).toBe(DEFAULT_IGNORED_QUERY);
    for (const tag of ['utm_source', 'utm_campaign', 'gclid', 'fbclid', 'yclid', 'ysclid']) {
      expect(isIgnoredQuery(tag, DEFAULT_IGNORED_QUERY), tag).toBe(true);
    }
    expect(isIgnoredQuery('page', DEFAULT_IGNORED_QUERY)).toBe(false);
  });

  it('a project\'s list replaces the defaults; an empty one keeps everything; odd entries are dropped', () => {
    const own = ignoredQueryOf({ cache: { ignoreQuery: ['ref', 'promo_*', 42, '*', 'a b', ''] } });
    expect(own).toEqual(['ref', 'promo_*']);
    expect(isIgnoredQuery('ref', own)).toBe(true);
    expect(isIgnoredQuery('promo_code', own), 'a prefix entry').toBe(true);
    expect(isIgnoredQuery('referrer', own), 'a name is whole').toBe(false);
    expect(isIgnoredQuery('utm_source', own), 'the defaults are replaced, not extended').toBe(false);
    expect(ignoredQueryOf({ cache: { ignoreQuery: [] } })).toEqual([]);
  });
});
