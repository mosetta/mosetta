// The editor's half of references on a real page tree: a form sees values, its edits reach the
// provider, a field links and unlinks, and a provider binds its whole scope in one go.
import { describe, expect, it } from 'vitest';
import { RefsEditing } from '../../editor/modules/content/refsEditing';
import { i18nRefs } from '../../i18n-kit/modules/i18n/i18nCommon';
import type { IModulesHolder, IRefTreeNode } from '@mosetta/runtime/client';

const I18N = '_ns_mosetta-i18n_t_component_n_i18n_v_0_0_1';
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_1';
const BOX = '_ns_mosetta-ui_t_component_n_stack_v_0_0_1';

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
  const refs = new RefsEditing(holder);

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

  it('link and unlink: a literal becomes a fresh key named after its node, and comes back as the original', () => {
    const tree = doc({ text: 'Hello' });
    expect(refs.reachable(tree, 'text')).toEqual(['i18n']);
    expect(refs.bindPatches(tree, 'text', { text: 'Hello' }, 'text', 'i18n', {})).toEqual([
      { nodeId: 'i18n', patch: { defaultLanguage: 'en', values: { text: { en: 'Hello' } } } },
      { nodeId: 'text', patch: { text: { $ref: 'i18n/text' } } },
    ]);
    const bound = doc({ text: { $ref: 'i18n/t1' } }, { t1: { en: 'Hello', ru: 'Привет' } });
    expect(refs.unbindPatches(bound, 'text', { text: { $ref: 'i18n/t1' } }, 'text')).toEqual([{ nodeId: 'text', patch: { text: 'Hello' } }]);
  });

  it('a provider binds every declared literal in its scope and knows the keys in use', () => {
    const tree = doc({ text: 'Hello' });
    const { patches, bound } = refs.bindScopePatches(tree, 'i18n', {});
    expect(bound).toBe(1);
    expect(patches[0]).toEqual({ nodeId: 'i18n', patch: { defaultLanguage: 'en', values: { text: { en: 'Hello' } } } });
    expect(patches[1]).toEqual({ nodeId: 'text', patch: { text: { $ref: 'i18n/text' } } });
    expect(refs.usedKeys(doc({ text: { $ref: 'i18n/t1' } }, { t1: { en: 'Hello' }, t9: { en: 'gone' } }), 'i18n')).toEqual(['t1']);
  });

  it('the outline lists the referenced keys in the page\'s order, each with the block and setting that read it', () => {
    const tree: IRefTreeNode = {
      id: 'root',
      reference: BOX,
      children: [
        { id: 'i18n', reference: I18N, settings: { defaultLanguage: 'en', values: {} }, children: [] },
        { id: 'a', reference: TEXT, settings: { text: { $ref: 'i18n/t2' } }, children: [] },
        { id: 'box', reference: BOX, settings: { label: { $ref: 'i18n/t1' } }, children: [{ id: 'b', reference: TEXT, settings: { text: { $ref: 'i18n/t2' } }, children: [] }] },
      ],
    };
    expect(refs.outline(tree, 'i18n')).toEqual([{ key: 't2', role: 'text · text' }, { key: 't1', role: 'stack · label' }]);
  });
});

describe('the reference picker', () => {
  const refs = new RefsEditing(holder);

  it('offers every reachable provider with its values: the key names it, the text is shown once in the edited language', () => {
    const tree = doc({ text: 'Hello' }, { t1: { en: 'Hello', ru: 'Привет' } });
    const [i18n] = refs.options(tree, 'text', { i18n: { lang: 'ru' } });
    expect(i18n).toMatchObject({ name: 'i18n', nodeId: 'i18n', where: 'page root', canCreate: true });
    expect(i18n.entries).toEqual([{ key: 't1', label: 't1', value: 'Привет' }]);
    expect(i18n.usedBy, 'and who reads each key').toEqual({});
    const bound = doc({ text: { $ref: 'i18n/t1' } }, { t1: { en: 'Hello' } });
    expect(refs.options(bound, 'text', {})[0].usedBy).toEqual({ t1: ['text'] });
  });

  it('picking an existing value points the field at it and leaves the provider as it is', () => {
    const tree = doc({ text: 'Hello' }, { t1: { en: 'Hello' } });
    expect(refs.bindPatches(tree, 'text', { text: 'Hello' }, 'text', 'i18n', {}, 't1')).toEqual([
      { nodeId: 'text', patch: { text: { $ref: 'i18n/t1' } } },
    ]);
    expect(refs.providerOf(tree, 'text', { $ref: 'i18n/t1' })).toBe('i18n');
  });
});
