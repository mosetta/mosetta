// The i18n block's reference adapter: which language a reference reads in, what a write in the
// original does to translations, and the slice a visitor's envelope carries.
import { describe, expect, it } from 'vitest';
import { freshKey, i18nRefs, missingIn, valuesFor } from '../../i18n-kit/modules/i18n/i18nCommon';
import type { II18nSettings } from '../../i18n-kit/modules/i18n/i18nCommon';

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
    expect(freshKey({})).toBe('t1');
  });

  it('a visitor ships their language and the original only', () => {
    const withDe = { ...settings, values: { ...settings.values, t1: { ...settings.values.t1, de: 'Hallo' } } };
    expect(valuesFor(withDe, 'ru').values).toEqual({ t1: { en: 'Hello', ru: 'Привет' }, t2: { en: 'World' } });
    expect(valuesFor(withDe, 'en').values).toEqual({ t1: { en: 'Hello' }, t2: { en: 'World' } });
  });

  it('missingIn: keys with an original and no text in the language', () => {
    expect(missingIn(settings, ['t1', 't2'], 'ru')).toEqual(['t2']);
    expect(missingIn(settings, ['t1', 't2'], 'de')).toEqual(['t1', 't2']);
  });
});
