// The platform's part of localization: which languages a project's addresses serve, the
// language an address names, and the translator endpoint every host shares.
import { describe, expect, it } from 'vitest';
import { echoTranslator, handleTranslate, languageOfPath, parseLanguages } from '../../content/src/i18n';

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
  const post = (body: unknown) => new Request('http://x/__distrojs__/translate', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

  it('answers item by item through the port; refuses bad shapes; 501 without a translator', async () => {
    const ok = await handleTranslate(post({ from: 'en', to: 'ru', items: [{ id: 'x', text: 'Hello' }] }), echoTranslator);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ items: [{ id: 'x', text: '[ru] Hello' }] });
    expect((await handleTranslate(post({ from: 'en', to: 'en', items: [{ id: 'x', text: 'Hello' }] }), echoTranslator)).status).toBe(400);
    expect((await handleTranslate(post({ from: 'en', to: 'ru', items: [] }), echoTranslator)).status).toBe(400);
    expect((await handleTranslate(post({ from: 'en', to: 'ru', items: [{ id: 'x', text: 'Hello' }] }), null)).status).toBe(501);
    expect((await handleTranslate(new Request('http://x/__distrojs__/translate'), echoTranslator)).status).toBe(405);
  });
});
