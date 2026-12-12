// The platform's part of localization: which languages a project's addresses serve, the
// language an address names, and the translator endpoint every host shares.
import { describe, expect, it } from 'vitest';
import { parseLanguages } from '../src/i18n';
import { echoTranslator, handleTranslate, languageOfPath, metaInLanguage } from '../src/i18nHost';
import type { ITranslator } from '../src/i18nHost';

const TEN = { languages: ['en', 'es', 'fr', 'de', 'pt', 'it', 'ru', 'ja', 'ko', 'zh'], defaultLanguage: 'en' };

describe('parseLanguages', () => {
  it('validated codes, the default first; garbage → the single default', () => {
    expect(parseLanguages({ languages: ['ru', 'en', 'xx-yy-zz', 42], defaultLanguage: 'en' })).toEqual({ languages: ['en', 'ru'], defaultLanguage: 'en' });
    expect(parseLanguages({ languages: ['ru', 'de'], defaultLanguage: 'en' })).toEqual({ languages: ['ru', 'de'], defaultLanguage: 'ru' });
    expect(parseLanguages(null)).toEqual({ languages: ['en'], defaultLanguage: 'en' });
    expect(parseLanguages({ languages: [] })).toEqual({ languages: ['en'], defaultLanguage: 'en' });
  });
});

describe('languageOfPath', () => {
  it('a known first segment is the language, the rest is matched; unknown → the default, untouched', () => {
    expect(languageOfPath('/ru/blog/x', TEN)).toEqual({ lang: 'ru', pathname: '/blog/x', prefixed: true });
    expect(languageOfPath('/ru', TEN)).toEqual({ lang: 'ru', pathname: '/', prefixed: true });
    expect(languageOfPath('/RU/blog', TEN)).toEqual({ lang: 'ru', pathname: '/blog', prefixed: true });
    expect(languageOfPath('/blog/x', TEN)).toEqual({ lang: 'en', pathname: '/blog/x', prefixed: false });
    expect(languageOfPath('/rust/x', TEN)).toEqual({ lang: 'en', pathname: '/rust/x', prefixed: false });
    expect(languageOfPath('/ar/x', TEN)).toEqual({ lang: 'en', pathname: '/ar/x', prefixed: false });
  });
});

describe('handleTranslate', () => {
  const post = (body: unknown) => new Request('http://x/__mosetta__/translate', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

  it('answers item by item through the port; refuses bad shapes; 501 without a translator', async () => {
    const ok = await handleTranslate(post({ from: 'en', to: 'ru', items: [{ id: 'x', text: 'Hello' }] }), echoTranslator);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ items: [{ id: 'x', text: '[ru] Hello' }] });
    expect((await handleTranslate(post({ from: 'en', to: 'en', items: [{ id: 'x', text: 'Hello' }] }), echoTranslator)).status).toBe(400);
    expect((await handleTranslate(post({ from: 'en', to: 'ru', items: [] }), echoTranslator)).status).toBe(400);
    expect((await handleTranslate(post({ from: 'en', to: 'ru', items: [{ id: 'x', text: 'Hello' }] }), null)).status).toBe(501);
    expect((await handleTranslate(new Request('http://x/__mosetta__/translate'), echoTranslator)).status).toBe(405);
  });

  it('hands the translator each string with its role, and the page context', async () => {
    const seen: unknown[] = [];
    const spy: ITranslator = {
      translate: (segments, from, to, context) => {
        seen.push({ segments, from, to, context });
        return Promise.resolve(segments.map((s) => s.text.toUpperCase()));
      },
    };
    const res = await handleTranslate(post({
      from: 'en',
      to: 'ru',
      items: [{ id: 'a', text: 'Title', role: 'page title' }, { id: 'b', text: 'Go' }],
      context: { page: 'About tenses', instructions: '  keep examples  ', extra: 1 },
    }), spy);
    expect(res.status).toBe(200);
    expect(seen).toEqual([{
      segments: [{ text: 'Title', role: 'page title' }, { text: 'Go' }],
      from: 'en',
      to: 'ru',
      context: { page: 'About tenses', instructions: 'keep examples' },
    }]);
    expect((await handleTranslate(post({ from: 'en', to: 'ru', items: [{ id: 'a', text: 'x', role: 7 }] }), spy)).status).toBe(400);
    expect((await handleTranslate(post({ from: 'en', to: 'ru', items: [{ id: 'a', text: 'x' }], context: { page: 'p'.repeat(5000) } }), spy)).status).toBe(400);
  });
});

describe('metaInLanguage', () => {
  const meta = { title: 'Tenses', description: 'A lesson', date: '2026-01-01', i18n: { ru: { title: 'Времена', description: ' ' } } };

  it('gives a reader their language where the page has it, the original elsewhere, and no other languages', () => {
    expect(metaInLanguage(meta, 'ru')).toEqual({ title: 'Времена', description: 'A lesson', date: '2026-01-01' });
    expect(metaInLanguage(meta, 'es')).toEqual({ title: 'Tenses', description: 'A lesson', date: '2026-01-01' });
    expect(metaInLanguage(undefined, 'ru')).toBeUndefined();
  });
});
