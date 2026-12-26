import { describe, expect, it } from 'vitest';
import { AppError } from '../src/core';
import {
  compareSpecificity,
  matchPattern,
  MAX_ROUTE_PATTERN_LENGTH,
  parsePattern,
  routeCollisionKey,
  RoutePatternError,
  routePatternIssue,
  routePatternsConflict,
  splitPath,
} from '../src/internal';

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

  it('validates canonical route patterns and rejects non-canonical or malformed forms', () => {
    for (const valid of ['/', '/pricing', '/blog/{slug}', '/workbench/{...rest}', '/search?q={query}', '/promo/{id}?kind=vip&ref={r}', '/блог/статья']) {
      expect(routePatternIssue(valid), valid).toBeNull();
    }
    const invalid = [
      'pricing',
      '//workbench/pages',
      '/a//b',
      '/account/',
      '/workbench/',
      '/%77orkbench/settings',
      '/%2fworkbench/pages',
      '/a/%zz',
      '/./workbench',
      '/foo/../workbench',
      '/pricing?',
      '/a b',
      '/a\\b',
      '/a#frag',
      '/a\u0000b',
      '/{a}/{a}',
      '/{...a}/{...b}',
      '/{a}?x={a}',
      '/' + 'a'.repeat(MAX_ROUTE_PATTERN_LENGTH),
    ];
    for (const bad of invalid) {
      expect(routePatternIssue(bad), bad).not.toBeNull();
    }
  });

  it('detects collisions across normalized paths, param renames, and optional query captures', () => {
    expect(routePatternsConflict('/pricing', '/pricing?x={x}')).toBe(true);
    expect(routePatternsConflict('/pricing', '//pricing')).toBe(true);
    expect(routePatternsConflict('/pricing', '/pricing/')).toBe(true);
    expect(routePatternsConflict('/pricing', '/%70ricing')).toBe(true);
    expect(routePatternsConflict('/pricing?a={a}', '/pricing?b={b}')).toBe(true);
    expect(routePatternsConflict('/blog/{slug}', '/blog/{id}?tab={t}')).toBe(true);
    expect(routePatternsConflict('/promo/{id}?a=1&b=2', '/promo/{slug}?b=2&a=1&x={x}')).toBe(true);
    expect(routeCollisionKey('/promo/{id}')).not.toBe(routeCollisionKey('/promo/{id}?kind=vip'));
    expect(routePatternsConflict('/promo/{id}', '/promo/{id}?kind=vip')).toBe(false);
  });
});
