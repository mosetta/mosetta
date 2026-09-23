// One page tree, many languages: the overlays, the path prefix, what "missing" means, and what an
// edit of the original does to translations.
import { describe, expect, it } from 'vitest';
import {
  echoTranslator,
  handleTranslate,
  languageOfPath,
  localizeDoc,
  localizedSettings,
  missingTranslations,
  parseLanguages,
  withNodeI18n,
  withoutTranslations,
} from '../../content/src/i18n';
import { EditingSession, updateNodeSettingsInDoc } from '../../content/src/editing';
import type { IModuleTreeNodeDoc, IPageDoc } from '../../content/src/model';

const TEN = { languages: ['en', 'es', 'fr', 'de', 'pt', 'it', 'ru', 'ja', 'ko', 'zh'], defaultLanguage: 'en' };

const text = (id: string, words: string, i18n?: Record<string, Record<string, string>>): IModuleTreeNodeDoc => ({
  id, reference: '_ns_kit_t_component_n_text_v_1_0_0', settings: { text: words, align: 'left' }, children: [], ...(i18n ? { i18n } : {}),
});

const page = (children: IModuleTreeNodeDoc[], meta?: Record<string, unknown>): IPageDoc => ({
  id: 'root', reference: '_ns_kit_t_component_n_page_v_1_0_0', pattern: '/blog/{slug}', children, ...(meta ? { meta } : {}),
});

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

describe('localizeDoc', () => {
  const doc = page(
    [text('a', 'Hello', { ru: { text: 'Привет' } }), text('b', 'World')],
    { title: 'Title', description: 'Desc', i18n: { ru: { title: 'Заголовок' } } },
  );

  it('the overlay applies where it exists, the original stays where not; i18n never ships', () => {
    const { doc: ru, complete } = localizeDoc(doc, 'ru', TEN);
    expect(ru.children.map((c) => c.settings?.text)).toEqual(['Привет', 'World']);
    expect(ru.children[0].settings?.align).toBe('left');
    expect((ru as { meta?: Record<string, string> }).meta).toEqual({ title: 'Заголовок', description: 'Desc' });
    expect(ru.children.some((c) => 'i18n' in c)).toBe(false);
    expect('i18n' in ((ru as { meta?: object }).meta ?? {})).toBe(false);
    expect(complete).toBe(false);
  });

  it('the default language is "as written" and always complete', () => {
    const { doc: en, complete } = localizeDoc(doc, 'en', TEN);
    expect(en.children.map((c) => c.settings?.text)).toEqual(['Hello', 'World']);
    expect('i18n' in en.children[0]).toBe(false);
    expect(complete).toBe(true);
  });

  it('missingTranslations names every string without an overlay, the meta included', () => {
    expect(missingTranslations(doc, 'ru')).toEqual([
      { nodeId: 'b', field: 'text', text: 'World' },
      { nodeId: 'meta', field: 'description', text: 'Desc' },
    ]);
    expect(missingTranslations(doc, 'de').map((s) => s.nodeId)).toEqual(['a', 'b', 'meta', 'meta']);
  });

  it('localizedSettings is the form\'s view: overlay over the original', () => {
    expect(localizedSettings(doc.children[0], 'ru')).toEqual({ text: 'Привет', align: 'left' });
    expect(localizedSettings(doc.children[1], 'ru')).toEqual({ text: 'World', align: 'left' });
  });
});

describe('overlay edits', () => {
  it('withNodeI18n patches one language; an empty string removes; an empty table leaves the node', () => {
    const node = withNodeI18n(text('a', 'Hello'), 'ru', { text: 'Привет' });
    expect((node as { i18n?: unknown }).i18n).toEqual({ ru: { text: 'Привет' } });
    const cleared = withNodeI18n(node, 'ru', { text: '' });
    expect('i18n' in cleared).toBe(false);
  });

  it('withoutTranslations drops the touched keys in every language, keeps the rest', () => {
    const node = text('a', 'Hello', { ru: { text: 'Привет', title: 'Т' }, de: { text: 'Hallo' } });
    expect((withoutTranslations(node, ['text']) as { i18n?: unknown }).i18n).toEqual({ ru: { title: 'Т' } });
    expect(withoutTranslations(node, ['align'])).toBe(node);
  });

  it('editing the ORIGINAL drops that field\'s translations (a session edit, undoable)', () => {
    const doc = page([text('a', 'Hello', { ru: { text: 'Привет' } })]);
    const edited = updateNodeSettingsInDoc(doc, 'a', { text: 'Hello there' });
    expect('i18n' in edited.children[0]).toBe(false);
    const aligned = updateNodeSettingsInDoc(doc, 'a', { align: 'center' });
    expect((aligned.children[0] as { i18n?: unknown }).i18n).toEqual({ ru: { text: 'Привет' } });
  });

  it('a session applies translations as one undoable step and drops meta translations on a meta edit', () => {
    const session = new EditingSession();
    session.openPage('p', 'd1', page([text('a', 'Hello'), text('b', 'World')], { title: 'Title' }));
    session.applyTranslations('ru', [
      { nodeId: 'a', field: 'text', text: 'Привет' },
      { nodeId: 'b', field: 'text', text: 'Мир' },
      { nodeId: 'meta', field: 'title', text: 'Заголовок' },
    ]);
    const after = session.snapshot().doc!;
    expect(missingTranslations(after, 'ru')).toEqual([]);
    expect((after.meta as { i18n?: unknown }).i18n).toEqual({ ru: { title: 'Заголовок' } });
    session.undo();
    expect(missingTranslations(session.snapshot().doc!, 'ru')).toHaveLength(3);
    session.redo();
    session.setPageMeta({ title: 'New title' });
    const meta = session.snapshot().doc!.meta as { title: string; i18n?: unknown };
    expect(meta.title).toBe('New title');
    expect(meta.i18n).toBeUndefined();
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
