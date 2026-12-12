import { describe, expect, it } from 'vitest';
import { AppError } from '../src/core';
import { compareSpecificity, matchPattern, parsePattern, RoutePatternError, splitPath } from '../src/internal';

describe('route patterns', () => {
  it('parses and matches literal, param, rest, and query segments', () => {
    const parsed = parsePattern('/{lang}/{...path}/edit?mode=draft&ref={ref}');
    const matched = matchPattern(parsed, new URL('https://example.org/en/docs/intro/edit?mode=draft&ref=nav'));
    expect(matched).toEqual({
      pattern: '/{lang}/{...path}/edit?mode=draft&ref={ref}',
      params: { lang: 'en', path: ['docs', 'intro'] },
      query: { ref: 'nav' },
    });
    expect(matchPattern(parsed, new URL('https://example.org/en/docs/edit?mode=live'))).toBeNull();
  });

  it('keeps raw segment on malformed percent encoding', () => {
    expect(splitPath('/blog/%E0%A4%A/post')).toEqual(['blog', '%E0%A4%A', 'post']);
  });

  it('throws RoutePatternError (AppError) on duplicate captures or multiple rest segments', () => {
    let caughtDuplicate: unknown;
    try {
      parsePattern('/{id}/{id}');
    } catch (error) {
      caughtDuplicate = error;
    }
    expect(caughtDuplicate).toBeInstanceOf(RoutePatternError);
    expect(AppError.isAppError<RoutePatternError>(caughtDuplicate, 'INVALID_ROUTE_PATTERN')).toBe(true);
    if (AppError.isAppError<RoutePatternError>(caughtDuplicate, 'INVALID_ROUTE_PATTERN')) {
      expect(caughtDuplicate.status).toBe(400);
      expect(caughtDuplicate.exposure).toBe('public');
      expect(caughtDuplicate.pattern).toBe('/{id}/{id}');
      expect(caughtDuplicate.message).toContain('captured twice');
    }

    expect(() => parsePattern('/{...a}/x/{...b}')).toThrow(RoutePatternError);
    expect(() => parsePattern('/{...a}/x/{...b}')).toThrow(/only one/);
  });

  it('orders more specific patterns ahead of catch-alls', () => {
    const exact = parsePattern('/blog/intro');
    const param = parsePattern('/blog/{slug}');
    const rest = parsePattern('/{...all}');
    expect([rest, param, exact].sort(compareSpecificity)).toEqual([exact, param, rest]);
  });
});
