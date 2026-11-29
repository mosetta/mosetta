import { describe, expect, it } from 'vitest';
import {
  bindableFields,
  canBind,
  documentOf,
  isRefValue,
  MemoryRefViews,
  parseRef,
  RefTreeResolver,
  resolveRefs,
} from '../src/client/refs';
import type { IRefProviderDeclaration, IRefTreeNode } from '../src/client/refs';

const I18N = '_ns_i18n_t_component_n_i18n_v_1';
const TEXT = '_ns_kit_t_component_n_text_v_1';
const BOX = '_ns_kit_t_component_n_box_v_1';

const store: IRefProviderDeclaration<{ values: Record<string, string> }> = {
  name: 'i18n',
  refs: {
    read: (s, key) => s.values[key],
    write: (s, key, value) => ({ values: { ...s.values, [key]: String(value) } }),
    create: (s, value) => ({ settings: { values: { ...s.values, k9: String(value) } }, key: 'k9' }),
  },
};
const declarationOf = (reference: string) => (reference === I18N ? store as unknown as IRefProviderDeclaration : null);

const n = (id: string, reference: string, children: IRefTreeNode[] = [], settings?: Record<string, unknown>): IRefTreeNode => ({ id, reference, children, settings });

describe('reference values', () => {
  it('shape and address', () => {
    expect(isRefValue({ $ref: 'i18n/k1' })).toBe(true);
    expect(isRefValue('i18n/k1')).toBe(false);
    expect(isRefValue(null)).toBe(false);
    expect(parseRef('i18n/k1')).toEqual({ name: 'i18n', key: 'k1' });
    expect(parseRef('i18n/a/b')).toEqual({ name: 'i18n', key: 'a/b' });
    expect(parseRef('i18n')).toBeNull();
    expect(parseRef('/k1')).toBeNull();
  });

  it('resolveRefs replaces top-level references and returns the same object when there are none', () => {
    const plain = { a: 1 };
    expect(resolveRefs(plain, () => 'x')).toBe(plain);
    expect(resolveRefs({ a: 1, t: { $ref: 'i18n/k1' } }, () => 'hello')).toEqual({ a: 1, t: 'hello' });
  });
});

describe('RefTreeResolver.find', () => {
  it('a provider serves its siblings and everything under them', () => {
    const root = n('root', BOX, [n('i18n', I18N), n('box', BOX, [n('t1', TEXT)])]);
    expect(RefTreeResolver.find({ root, consumerId: 't1', name: 'i18n', declarationOf })?.node.id).toBe('i18n');
    expect(RefTreeResolver.find({ root, consumerId: 't1', name: 'other', declarationOf })).toBeNull();
  });

  it('the nearest level wins; a wrapper provides to its own subtree', () => {
    const root = n('root', BOX, [n('outer', I18N), n('inner', I18N, [n('t1', TEXT)]), n('t2', TEXT)]);
    expect(RefTreeResolver.find({ root, consumerId: 't1', name: 'i18n', declarationOf })?.node.id).toBe('inner');
    expect(RefTreeResolver.find({ root, consumerId: 't2', name: 'i18n', declarationOf })?.node.id).toBe('outer');
  });

  it('never crosses documents: a layout block reads the layout\'s provider, a page block the page\'s', () => {
    const root = n('home', BOX, [
      n('n1/i18n', I18N),
      n('n1/hdr', TEXT),
      n('n1/out', BOX, [n('body', TEXT)]),
      n('i18n', I18N),
    ]);
    expect(documentOf('n1/hdr')).toBe('n1');
    expect(documentOf('body')).toBe('');
    expect(RefTreeResolver.find({ root, consumerId: 'n1/hdr', name: 'i18n', declarationOf })?.node.id).toBe('n1/i18n');
    expect(RefTreeResolver.find({ root, consumerId: 'body', name: 'i18n', declarationOf })?.node.id).toBe('i18n');
  });
});

describe('RefTreeResolver.reachable', () => {
  it('lists every reachable provider once per name, nearest first', () => {
    const OTHER = '_ns_x_t_component_n_other_v_1';
    const other: IRefProviderDeclaration = { name: 'other', refs: store.refs };
    const decl = (reference: string) => (reference === OTHER ? other : declarationOf(reference));
    const root = n('root', BOX, [n('far', I18N), n('o', OTHER), n('box', BOX, [n('near', I18N), n('t1', TEXT)])]);
    expect(RefTreeResolver.reachable({ root, consumerId: 't1', declarationOf: decl }).map((p) => p.node.id)).toEqual(['near', 'o']);
  });
});

describe('instance addressing', () => {
  const TABLE = '_ns_x_t_component_n_table_v_1';
  const table: IRefProviderDeclaration = { name: 'table', addressedBy: 'id', refs: store.refs };
  const decl = (reference: string) => (reference === TABLE ? table : declarationOf(reference));

  it('#id finds that node of the consumer\'s document wherever it sits; role lookup skips instances', () => {
    const root = n('root', BOX, [n('box', BOX, [n('prices', TABLE)]), n('t1', TEXT), n('i18n', I18N)]);
    expect(RefTreeResolver.find({ root, consumerId: 't1', name: '#prices', declarationOf: decl })?.node.id).toBe('prices');
    expect(RefTreeResolver.find({ root, consumerId: 't1', name: '#nope', declarationOf: decl })).toBeNull();
    expect(RefTreeResolver.reachable({ root, consumerId: 't1', declarationOf: decl }).map((p) => p.name)).toEqual(['i18n']);
    expect(RefTreeResolver.instances({ root, consumerId: 't1', declarationOf: decl }).map((p) => p.name)).toEqual(['#prices']);
  });

  it('inside a layout, #id means the layout\'s own node — the prefix of the expansion is implied', () => {
    const root = n('home', BOX, [n('n1/prices', TABLE), n('n1/t', TEXT), n('prices', TABLE), n('body', TEXT)]);
    expect(RefTreeResolver.find({ root, consumerId: 'n1/t', name: '#prices', declarationOf: decl })?.node.id).toBe('n1/prices');
    expect(RefTreeResolver.find({ root, consumerId: 'body', name: '#prices', declarationOf: decl })?.node.id).toBe('prices');
  });
});

describe('typed bindings and MemoryRefViews', () => {
  it('a declaration lists fields, with their types or without', () => {
    expect(bindableFields(['text', 'label'])).toEqual([{ field: 'text', type: null }, { field: 'label', type: null }]);
    expect(bindableFields({ text: 'text', href: 'url' })).toEqual([{ field: 'text', type: 'text' }, { field: 'href', type: 'url' }]);
    expect(bindableFields(undefined)).toEqual([]);
  });

  it('by hand: what does not contradict; in bulk and automatically: only the same type, named on both sides', () => {
    expect(canBind('text', 'text', true)).toBe(true);
    expect(canBind('url', 'text', true)).toBe(false);
    expect(canBind(null, 'text', true)).toBe(true);
    expect(canBind('text', undefined, true)).toBe(true);
    expect(canBind('text', 'text', false)).toBe(true);
    expect(canBind(null, 'text', false)).toBe(false);
    expect(canBind('text', undefined, false)).toBe(false);
    expect(canBind('url', 'text', false)).toBe(false);
  });

  it('MemoryRefViews notifies subscribers only when the snapshot identity changes', () => {
    const views = new MemoryRefViews();
    let notifications = 0;
    const stop = views.subscribe(() => {
      notifications++;
    });
    const next = { i18n: { lang: 'ru' } };
    views.set(next);
    views.set(next);
    expect(views.snapshot()).toBe(next);
    expect(notifications).toBe(1);
    stop();
    views.set({ i18n: { lang: 'de' } });
    expect(notifications).toBe(1);
  });
});
