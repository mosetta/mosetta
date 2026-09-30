// Language addressing belongs to the platform: a block names a path of the site as its author
// wrote it, and gets the address in the reader's language — or in the one it asks for. External
// addresses pass untouched; the current page keeps its query unless told otherwise.
import { describe, expect, it } from 'vitest';
import { isCurrentPath, isRightToLeft, languageScheme, pathInLanguage, resolveHref } from '../../core/src/languages';
import type { IHrefContext } from '../../core/src/languages';

const set = { languages: ['en', 'ru', 'ar'], defaultLanguage: 'en' };
const addressing = { scheme: 'prefix' as const, ...set };
const ru: IHrefContext = { path: '/blog', search: { category: 'ai', page: '2' }, lang: 'ru', addressing };
const en: IHrefContext = { ...ru, lang: 'en', search: {} };

describe('the prefix scheme', () => {
  it('reads and writes the language as the first segment, none for the default', () => {
    const scheme = languageScheme('prefix');
    expect(scheme.read('/ru/blog/x', set)).toEqual({ lang: 'ru', path: '/blog/x', named: true });
    expect(scheme.read('/blog/x', set)).toEqual({ lang: 'en', path: '/blog/x', named: false });
    expect(scheme.read('/de/blog', set), 'not a language of the project').toEqual({ lang: 'en', path: '/de/blog', named: false });
    expect(scheme.write('/', 'ar', set)).toBe('/ar');
    expect(pathInLanguage('/blog/x', 'en', set)).toBe('/blog/x');
    expect(languageScheme('unknown')).toBe(scheme);
  });

  it('Arabic, Hebrew, Persian, Urdu read right to left', () => {
    expect(['ar', 'he', 'fa', 'ur', 'ar-EG'].every(isRightToLeft)).toBe(true);
    expect(['en', 'ru', 'zh', undefined].some(isRightToLeft)).toBe(false);
  });
});

describe('addresses for blocks', () => {
  it('a path of the site gets the reader\'s language; a relative one resolves against the page', () => {
    expect(resolveHref(ru, '/blog/x')).toBe('/ru/blog/x');
    expect(resolveHref(en, '/blog/x')).toBe('/blog/x');
    expect(resolveHref(ru, 'first-post')).toBe('/ru/first-post');
    expect(resolveHref({ ...ru, path: '/blog/' }, 'first-post')).toBe('/ru/blog/first-post');
    expect(resolveHref(ru, '/blog?x=1#top')).toBe('/ru/blog?x=1#top');
  });

  it('another site, mail, a fragment: untouched', () => {
    for (const a of ['https://www.fluencypal.com/', '//cdn.example/x', 'mailto:a@b.c', '#top']) expect(resolveHref(ru, a)).toBe(a);
  });

  it('the page itself keeps its query; a language or a query value is swapped on request', () => {
    expect(resolveHref(ru)).toBe('/ru/blog?category=ai&page=2');
    expect(resolveHref(ru, undefined, { lang: 'en' })).toBe('/blog?category=ai&page=2');
    expect(resolveHref(ru, undefined, { query: { category: 'grammar', page: null } })).toBe('/ru/blog?category=grammar');
    expect(resolveHref(ru, '/blog', { query: { category: 'x' } }), 'another path: the query given, nothing carried').toBe('/ru/blog?category=x');
  });

  it('no addressing stamped (a static build): paths as written', () => {
    expect(resolveHref({ path: '/blog', search: {} }, '/about')).toBe('/about');
  });

  it('a path is current where the reader is — exactly, or anywhere under it', () => {
    expect(isCurrentPath(ru, '/blog')).toBe(true);
    expect(isCurrentPath({ ...ru, path: '/blog/x' }, '/blog')).toBe(false);
    expect(isCurrentPath({ ...ru, path: '/blog/x' }, '/blog', true)).toBe(true);
    expect(isCurrentPath({ ...ru, path: '/blogs' }, '/blog', true)).toBe(false);
    expect(isCurrentPath(ru, 'https://x/blog')).toBe(false);
  });
});
