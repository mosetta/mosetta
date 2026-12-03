// Route patterns: named segments, a rest segment, query requirements and captures — and the
// choice among several matching routes: the most specific wins, deterministically; no match is
// an honest null.
import { describe, expect, it } from 'vitest';
import { compareSpecificity, matchPattern, parsePattern, PatternRouter } from '../src/Router';

const u = (s: string) => new URL(s, 'https://site.example');
const m = (pattern: string, url: string) => matchPattern(parsePattern(pattern), u(url));

describe('matchPattern', () => {
  it('literal, {param} and {...rest} segments', () => {
    expect(m('/static/{arg}/{...varArg}', '/static/one/a/b/c')).toEqual({ pattern: '/static/{arg}/{...varArg}', params: { arg: 'one', varArg: ['a', 'b', 'c'] }, query: {} });
    expect(m('/static/{arg}/{...varArg}', '/static/one')!.params).toEqual({ arg: 'one', varArg: [] });
    expect(m('/static/{arg}/{...varArg}', '/static')).toBeNull();
    expect(m('/static/{arg}/{...varArg}', '/other/one/a')).toBeNull();
    expect(m('/blog/{slug}', '/blog/hello')!.params).toEqual({ slug: 'hello' });
    expect(m('/blog/{slug}', '/blog/hello/more'), 'a param is exactly one segment').toBeNull();
    expect(m('/blog/{slug}', '/blog/'), 'a trailing slash is not a segment').toBeNull();
    expect(m('/', '/')).toEqual({ pattern: '/', params: {}, query: {} });
    expect(m('/', '/x')).toBeNull();
    expect(m('/a b/{x}', '/a%20b/caf%C3%A9')!.params, 'segments compare decoded').toEqual({ x: 'café' });
  });

  it('query: a literal is required, a {capture} is taken when present, other params are ignored', () => {
    const p = '/static/{arg}/static2/{...varArg}?q1=static1&q2={varQuery}';
    expect(m(p, '/static/x/static2/y/z?q1=static1&q2=hello&extra=1')).toEqual({
      pattern: p, params: { arg: 'x', varArg: ['y', 'z'] }, query: { varQuery: 'hello' },
    });
    expect(m(p, '/static/x/static2/y?q1=static1')!.query, 'the capture is optional').toEqual({});
    expect(m(p, '/static/x/static2/y?q1=other&q2=h'), 'the literal must match').toBeNull();
    expect(m(p, '/static/x/static2/y?q2=h'), 'the literal must be present').toBeNull();
    expect(m(p, '/static/x/other/y?q1=static1'), 'the path still matters').toBeNull();
  });

  it('a rest in the middle: prefix from the left, suffix from the right, the middle for the rest', () => {
    const p = '/{arg}/{...varArg}/{arg2}';
    expect(m(p, '/a/x/y/b')!.params).toEqual({ arg: 'a', varArg: ['x', 'y'], arg2: 'b' });
    expect(m(p, '/a/b')!.params, 'zero segments in the middle').toEqual({ arg: 'a', varArg: [], arg2: 'b' });
    expect(m(p, '/a'), 'the suffix still has to be there').toBeNull();
    expect(m('/{lang}/{...path}/edit', '/ru/docs/a/edit')!.params).toEqual({ lang: 'ru', path: ['docs', 'a'] });
    expect(m('/{lang}/{...path}/edit', '/ru/docs/a/view')).toBeNull();
    expect(m('/files/{...path}/{name}.html', '/files/x/y/z.html')).toBeNull(); // segments are whole: `{name}.html` is a literal
  });

  it('malformed patterns: two rests, a name captured twice; oddities: empty segments and case', () => {
    expect(() => parsePattern('/{...a}/x/{...b}')).toThrow(/only one/);
    expect(() => parsePattern('/{a}/{a}')).toThrow(/captured twice/);
    expect(() => parsePattern('/{a}?x={a}')).toThrow(/captured twice/);
    expect(m('/a/b', '/a//b/')!.params, 'empty segments and a trailing slash do not count').toEqual({});
    expect(m('/Blog/{slug}', '/blog/x'), 'segments are case-sensitive').toBeNull();
    expect(m('/s?q=a%20b', '/s?q=a+b')!.query, 'query literals compare decoded').toEqual({});
  });
});

describe('PatternRouter.resolve', () => {
  const routes = [
    { pattern: '/blog/{slug}', name: 'post', rev: 1 },
    { pattern: '/blog/special', name: 'special', rev: 2 },
    { pattern: '/{lang}/blog/{slug}', name: 'postLang', rev: 1 },
    { pattern: '/{...all}', name: 'catchAll', rev: 1 },
    { pattern: '/promo/{id}', name: 'promo', rev: 1 },
    { pattern: '/promo/{id}?kind=vip', name: 'promoVip', rev: 1 },
    { pattern: '/{...x}/{...y}', name: 'broken', rev: 1 },
    { pattern: '/', name: 'home', rev: 3 },
  ];
  const router = new PatternRouter();

  it('the most specific route wins: literal over param over rest, query requirements break ties', () => {
    expect(router.resolve(routes, u('/blog/special'))!.route.name).toBe('special');
    expect(router.resolve(routes, u('/blog/hello'))!.route.name).toBe('post');
    expect(router.resolve(routes, u('/ru/blog/hello'))!.route.name).toBe('postLang');
    expect(router.resolve(routes, u('/ru/blog/hello'))!.match.params).toEqual({ lang: 'ru', slug: 'hello' });
    expect(router.resolve(routes, u('/anything/at/all'))!.route.name).toBe('catchAll');
    expect(router.resolve(routes, u('/promo/7'))!.route.name).toBe('promo');
    expect(router.resolve(routes, u('/promo/7?kind=vip'))!.route.name).toBe('promoVip');
    expect(router.resolve(routes, u('/'))!.route.name).toBe('home');
  });

  it('no match is null, never the first route; a malformed pattern is skipped', () => {
    expect(new PatternRouter().resolve([{ pattern: '/a', name: 'a', rev: 1 }, { pattern: '/b', name: 'b', rev: 1 }], u('/nope'))).toBeNull();
    expect(new PatternRouter().resolve([{ pattern: '/{...x}/{...y}', name: 'broken', rev: 1 }], u('/q/y'))).toBeNull();
    // the order of the table never decides: specificity does
    const a = parsePattern('/a/{x}/c');
    const b = parsePattern('/a/b/{y}');
    expect(compareSpecificity(a, b) > 0, 'an earlier literal beats a later one').toBe(true);
  });
});

describe('cacheable render ids', () => {
  it('a live page revision, with the layouts it embeds; never a preview', async () => {
    const { CACHEABLE_ID_RE } = await import('../src/FactoryGate');
    expect(CACHEABLE_ID_RE.test('shell:blog:3')).toBe(true);
    expect(CACHEABLE_ID_RE.test('shell:blog:3+blogLayout@2')).toBe(true);
    expect(CACHEABLE_ID_RE.test('shell:blog:3+@acme/ui.hdr@2')).toBe(true);
    expect(CACHEABLE_ID_RE.test('shell:blog:3+blogLayout@2~l1x2y3z'), 'with what its article lists were given').toBe(true);
    expect(CACHEABLE_ID_RE.test('site:@mosetta/docs@1.0.0/main/ssr:abc123')).toBe(true);
    expect(CACHEABLE_ID_RE.test('shell:preview:x:abc')).toBe(false);
  });
});
