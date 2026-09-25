// The editor's half of references on a real page tree: a form sees values, its edits reach the
// provider, a field links and unlinks, and a provider binds its whole scope in one go.
import { describe, expect, it } from 'vitest';
import { RefsEditing } from '../../editor/modules/content/refsEditing';
import { i18nRefs } from '../../i18n-kit/modules/i18n/i18nCommon';
import type { IModulesHolder, IRefTreeNode } from '@distrojs/runtime/client';

const I18N = '_ns_distrojs-i18n_t_component_n_i18n_v_0_0_1';
const TEXT = '_ns_distrojs-ui_t_component_n_text_v_0_0_1';
const BOX = '_ns_distrojs-ui_t_component_n_stack_v_0_0_1';

const modules: Record<string, unknown> = {
  [I18N]: { provides: { name: 'i18n', refs: i18nRefs } },
  [TEXT]: { bindable: ['text'] },
  [BOX]: {},
};
const holder: IModulesHolder = {
  getModule: (reference: string) => ({ reference, module: modules[reference] }) as never,
};

const doc = (textSettings: Record<string, unknown>, values: Record<string, Record<string, string>> = {}): IRefTreeNode => ({
  id: 'root',
  reference: BOX,
  children: [
    { id: 'i18n', reference: I18N, settings: { defaultLanguage: 'en', values }, children: [] },
    { id: 'box', reference: BOX, children: [{ id: 'text', reference: TEXT, settings: textSettings, children: [] }] },
  ],
});

describe('RefsEditing', () => {
  const refs = new RefsEditing(holder, () => {});

  it('a form sees the value in the author\'s view', () => {
    const tree = doc({ text: { $ref: 'i18n/t1' }, tone: 'muted' }, { t1: { en: 'Hello', ru: 'Привет' } });
    expect(refs.resolve(tree, 'text', { text: { $ref: 'i18n/t1' }, tone: 'muted' }, {})).toEqual({ text: 'Hello', tone: 'muted' });
    expect(refs.resolve(tree, 'text', { text: { $ref: 'i18n/t1' } }, { i18n: { lang: 'ru' } })).toEqual({ text: 'Привет' });
  });

  it('an edit of a bound field goes to the provider; a literal field stays on the node', () => {
    const settings = { text: { $ref: 'i18n/t1' }, tone: 'muted' };
    const tree = doc(settings, { t1: { en: 'Hello' } });
    const patches = refs.writePatches(tree, 'text', settings, { text: 'Привет', tone: 'default' }, { i18n: { lang: 'ru' } });
    expect(patches).toEqual([
      { nodeId: 'text', patch: { tone: 'default' } },
      { nodeId: 'i18n', patch: { defaultLanguage: 'en', values: { t1: { en: 'Hello', ru: 'Привет' } } } },
    ]);
  });

  it('link and unlink: a literal becomes a fresh key, and comes back as the original', () => {
    const tree = doc({ text: 'Hello' });
    expect(refs.reachable(tree, 'text')).toEqual(['i18n']);
    expect(refs.bindPatches(tree, 'text', { text: 'Hello' }, 'text', 'i18n', {})).toEqual([
      { nodeId: 'i18n', patch: { defaultLanguage: 'en', values: { t1: { en: 'Hello' } } } },
      { nodeId: 'text', patch: { text: { $ref: 'i18n/t1' } } },
    ]);
    const bound = doc({ text: { $ref: 'i18n/t1' } }, { t1: { en: 'Hello', ru: 'Привет' } });
    expect(refs.unbindPatches(bound, 'text', { text: { $ref: 'i18n/t1' } }, 'text')).toEqual([{ nodeId: 'text', patch: { text: 'Hello' } }]);
  });

  it('a provider binds every declared literal in its scope and knows the keys in use', () => {
    const tree = doc({ text: 'Hello' });
    const { patches, bound } = refs.bindScopePatches(tree, 'i18n', {});
    expect(bound).toBe(1);
    expect(patches[0]).toEqual({ nodeId: 'i18n', patch: { defaultLanguage: 'en', values: { t1: { en: 'Hello' } } } });
    expect(patches[1]).toEqual({ nodeId: 'text', patch: { text: { $ref: 'i18n/t1' } } });
    expect(refs.usedKeys(doc({ text: { $ref: 'i18n/t1' } }, { t1: { en: 'Hello' }, t9: { en: 'gone' } }), 'i18n')).toEqual(['t1']);
  });
});
