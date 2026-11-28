// The i18n block's reference adapter: which language a reference reads in, what a write in the
// original does to translations, and the slice a visitor's envelope carries.
import { describe, expect, it } from 'vitest';
import { I18nCatalog, freshKey, i18nRefs, keyFor, missingIn, pooled, valuesFor } from '../tiles/i18n/i18nCommon';
import type { II18nSettings } from '../tiles/i18n/i18nCommon';
import { LanguageFlags, flagOf } from '../tiles/i18n/flags';
import { LanguageLabels, languageName } from '../tiles/languages/languagesCommon';

const settings: II18nSettings = {
  defaultLanguage: 'en',
  values: { t1: { en: 'Hello', ru: 'Привет' }, t2: { en: 'World' } },
};
const live = (lang: string) => ({ view: null, route: { pattern: '/', params: {}, query: {}, lang } });

describe('i18n references', () => {
  it('read in the request\'s language, the author\'s view first, the original where a translation is missing', () => {
    expect(i18nRefs.read(settings, 't1', live('ru'))).toBe('Привет');
    expect(i18nRefs.read(settings, 't2', live('ru'))).toBe('World');
    expect(i18nRefs.read(settings, 't1', { view: { lang: 'ru' }, route: live('en').route })).toBe('Привет');
    expect(i18nRefs.read(settings, 't1', { view: null, route: null })).toBe('Hello');
    expect(i18nRefs.read(settings, 'nope', live('ru'))).toBeUndefined();
  });

  it('a write in a translation touches that language; a write in the original drops the translations', () => {
    const ru = i18nRefs.write(settings, 't2', 'Мир', { view: { lang: 'ru' }, route: null });
    expect(ru.values.t2).toEqual({ en: 'World', ru: 'Мир' });
    const original = i18nRefs.write(settings, 't1', 'Hi', { view: null, route: null });
    expect(original.values.t1).toEqual({ en: 'Hi' });
    const cleared = i18nRefs.write(settings, 't1', '', { view: { lang: 'ru' }, route: null });
    expect(cleared.values.t1).toEqual({ en: 'Hello' });
  });

  it('create stores the text as the original under a fresh key', () => {
    const { settings: next, key } = i18nRefs.create!(settings, 'New', { view: { lang: 'ru' }, route: null });
    expect(key).toBe('t3');
    expect(next.values.t3).toEqual({ en: 'New' });
    expect(I18nCatalog.freshKey({})).toBe('t1');
    expect(freshKey({})).toBe('t1');
  });

  it('a visitor ships their language and the original only', () => {
    const withDe = { ...settings, values: { ...settings.values, t1: { ...settings.values.t1, de: 'Hallo' } } };
    expect(I18nCatalog.valuesFor(withDe, 'ru').values).toEqual({ t1: { en: 'Hello', ru: 'Привет' }, t2: { en: 'World' } });
    expect(valuesFor(withDe, 'en').values).toEqual({ t1: { en: 'Hello' }, t2: { en: 'World' } });
  });

  it('missingIn: keys with an original and no text in the language', () => {
    expect(I18nCatalog.missingIn(settings, ['t1', 't2'], 'ru')).toEqual(['t2']);
    expect(missingIn(settings, ['t1', 't2'], 'de')).toEqual(['t1', 't2']);
  });
});

describe('translation requests side by side', () => {
  it('runs every job, never more than the limit at once, and a failed one stops nothing', async () => {
    let running = 0;
    let most = 0;
    const done: number[] = [];
    const failures = await I18nCatalog.pooled([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 5 + (n % 3) * 3));
      running -= 1;
      if (n === 4) throw new Error('model busy');
      done.push(n);
    });
    expect(most, 'three at a time').toBe(3);
    expect(done.sort()).toEqual([1, 2, 3, 5, 6, 7]);
    expect(failures.map((e) => e.message)).toEqual(['model busy']);
    expect(await pooled([], 8, () => Promise.resolve()), 'nothing to do').toEqual([]);
  });
});

describe('a new value\'s key', () => {
  it('is named after the node it comes from — and its setting, when that is not its text', () => {
    expect(I18nCatalog.keyFor({}, { node: 'hero-title', setting: 'text' })).toBe('hero-title');
    expect(keyFor({}, { node: 'hero-image', setting: 'alt' })).toBe('hero-image.alt');
    expect(I18nCatalog.keyFor({ 'hero-title': {}, 'hero-title-2': {} }, { node: 'hero-title', setting: 'text' }), 'a taken name gets a number').toBe('hero-title-3');
    expect(I18nCatalog.keyFor({ t1: {} }), 'without an origin: the next number').toBe('t2');
    expect(i18nRefs.create!({ defaultLanguage: 'en', values: {} }, 'Hi', { view: null, route: null }, { node: 'cta', setting: 'text' }).key).toBe('cta');
  });
});

describe('LanguageFlags & LanguageLabels', () => {
  it('returns globe fallback for empty or missing language codes without throwing', () => {
    expect(LanguageFlags.of(undefined)).toBe('🌐');
    expect(LanguageFlags.of(null)).toBe('🌐');
    expect(LanguageFlags.of('')).toBe('🌐');
    expect(LanguageFlags.of('en')).toBe('🇬🇧');
    expect(flagOf('en-US')).toBe('🇺🇸');
    expect(LanguageFlags.of('zz')).toBe('🌐');
  });

  it('formats language names in english, native, or reader language and falls back on malformed tags', () => {
    expect(LanguageLabels.format('es', 'english', 'en')).toBe('Spanish');
    expect(LanguageLabels.format('es', 'native', 'en')).toBe('Español');
    expect(languageName('de', 'reader', 'en')).toBe('German');
    expect(LanguageLabels.format('not_a_real_tag!!!', 'native', 'en')).toBe('not_a_real_tag!!!');
  });
});
