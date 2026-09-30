// A page's address in a language, and which languages are written right to left.
import { describe, expect, it } from 'vitest';
import { isRightToLeft, pathInLanguage } from '../../core/src/languages';

const set = { languages: ['en', 'ru', 'ar'], defaultLanguage: 'en' };

describe('addresses in a language', () => {
  it('the default has no prefix, the others lead with theirs; an unknown language changes nothing', () => {
    expect(pathInLanguage('/blog/x', 'en', set)).toBe('/blog/x');
    expect(pathInLanguage('/blog/x', 'ru', set)).toBe('/ru/blog/x');
    expect(pathInLanguage('/', 'ar', set)).toBe('/ar');
    expect(pathInLanguage('/blog', 'de', set)).toBe('/blog');
  });

  it('Arabic, Hebrew, Persian, Urdu read right to left', () => {
    expect(['ar', 'he', 'fa', 'ur', 'ar-EG'].every(isRightToLeft)).toBe(true);
    expect(['en', 'ru', 'zh', undefined].some(isRightToLeft)).toBe(false);
  });
});
