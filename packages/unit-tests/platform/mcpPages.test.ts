// A page as an assistant changes it: operations by block id, applied with the editor's own tree
// functions, all or none, as one step of the draft's history; a reference shown with the words it
// leads to — found the way the runtime finds a provider, nearest first, within the document.
import { describe, expect, it } from 'vitest';
import type { IPageDoc } from '../../content/src/model';
import { McpToolError } from '../../mcp/src/mcp';
import { PageEditEngine, PageOutline } from '../../content/src/pageEdits';

const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_2';
const I18N = '_ns_mosetta-i18n_t_component_n_i18n_v_0_0_1';

const page = (): IPageDoc => ({
  id: 'home',
  reference: '_ns_shop_t_component_n_page_v_1_0_0',
  pattern: '/',
  meta: { title: 'Home', description: 'Hi' },
  seq: 4,
  createdAt: '2026-10-15T00:00:00Z',
  history: [{ action: { type: 'insert', nodeId: 'a' }, before: { id: 'home', reference: 'r', pattern: '/', children: [] } }],
  redo: [{ action: { type: 'remove', nodeId: 'x' }, after: { id: 'home', reference: 'r', pattern: '/', children: [] } }],
  children: [
    { id: 'words', reference: I18N, settings: { defaultLanguage: 'en', values: { t1: { en: 'Outer', ru: 'Внешний' } } }, children: [] },
    {
      id: 'box',
      reference: '_ns_mosetta-ui_t_component_n_stack_v_0_0_2',
      children: [
        { id: 'inner-words', reference: I18N, settings: { defaultLanguage: 'en', values: { t1: { en: 'Inner' } } }, children: [] },
        { id: 'a', reference: TEXT, settings: { text: { $ref: 'i18n/t1' } }, children: [] },
        { id: 'b', reference: TEXT, slot: 'aside', settings: { text: 'B' }, children: [] },
      ],
    },
    { id: 'c', reference: TEXT, settings: { text: { $ref: 'i18n/t1' }, styles: { base: { color: 'red' } } }, children: [] },
  ],
});

const fails = (ops: unknown[], message: string) => {
  expect(() => PageEditEngine.applyEdits(page(), ops)).toThrow(McpToolError);
  expect(() => PageEditEngine.applyEdits(page(), ops)).toThrow(message);
};

describe('references, shown', () => {
  it('the nearest provider of the name, children before the level\'s own node, within the document', () => {
    expect(PageOutline.branchOf(page(), 'a').refs).toEqual([{ setting: 'text', ref: 'i18n/t1', at: { node: 'inner-words', path: ['values', 't1'] }, value: { en: 'Inner' } }]);
    expect(PageOutline.branchOf(page(), 'c').refs[0].at).toEqual({ node: 'words', path: ['values', 't1'] });
    const outline = PageOutline.outlineOf(page());
    expect(outline.split('\n')[0]).toBe('route / · meta title="Home" description="Hi"');
    expect(outline).toContain('    a  mosetta-ui/text  text→i18n/t1 "Inner" [en] @ inner-words › values.t1');
    expect(outline).toContain('    b  mosetta-ui/text  slot=aside  text="B"');
    expect(outline).toContain('  c  mosetta-ui/text  text→i18n/t1 "Outer" [en ru] @ words › values.t1  styles={…1}');
    expect(PageOutline.referenceParts('_ns_shop_t_prefab_n_theme_v_live')).toEqual({ namespace: 'shop', type: 'prefab', name: 'theme', version: 'live' });
  });
});

describe('operations', () => {
  it('set and unset by path; the objects on the way copied, a reference never written into', () => {
    const { page: next, done } = PageEditEngine.applyEdits(page(), [
      { op: 'set', node: 'c', path: ['styles', 'base', 'color'], value: 'blue' },
      { op: 'unset', node: 'b', path: ['text'] },
      { op: 'set', node: 'a', path: ['text', 'x'], value: 'literal' },
    ]);
    expect(done).toEqual(['set c › styles.base.color', 'unset b › text', 'set a › text.x']);
    const children = next.children;
    expect(children[2].settings).toEqual({ text: { $ref: 'i18n/t1' }, styles: { base: { color: 'blue' } } });
    expect(children[1].children[2].settings, 'the last setting gone, the settings gone').toBeUndefined();
    expect(children[1].children[1].settings!.text, 'a path through a reference replaces it').toEqual({ x: 'literal' });
    expect(page().children[2].settings!.styles, 'the stored page untouched').toEqual({ base: { color: 'red' } });
  });

  it('insert into a slot at a position, ids made past the taken ones; move; remove; meta; route', () => {
    const { page: next } = PageEditEngine.applyEdits(page(), [
      { op: 'insert', parent: 'box', slot: 'aside', index: 0, block: { reference: TEXT, settings: { text: 'first aside' }, children: [{ reference: TEXT }] } },
      { op: 'move', node: 'c', parent: 'box', index: 0 },
      { op: 'remove', node: 'words' },
      { op: 'meta', meta: { description: null, date: '2026-10-15' } },
      { op: 'route', pattern: '/start' },
    ]);
    expect(next.children.map((n) => n.id)).toEqual(['box']);
    expect(next.children[0].children.map((n) => `${n.id}:${n.slot ?? 'default'}`)).toEqual(['c:default', 'inner-words:default', 'a:default', 'node-1:aside', 'b:aside']);
    expect(next.children[0].children[3].children[0].id).toBe('node-2');
    expect(next.meta).toEqual({ title: 'Home', date: '2026-10-15' });
    expect(next.pattern).toBe('/start');
  });

  it('one step of history for the whole edit: the page as it was, the redo list cleared, the working fields kept', () => {
    const { page: next } = PageEditEngine.applyEdits(page(), [{ op: 'remove', node: 'c' }, { op: 'remove', node: 'words' }]);
    expect(next.history).toHaveLength(2);
    expect(next.history![1].action).toEqual({ type: 'remove', nodeId: 'c' });
    expect(next.history![1].before.children, 'the page before the edit').toHaveLength(3);
    expect(next.history![1].before, 'snapshots never nest').not.toHaveProperty('history');
    expect(next.redo).toBeUndefined();
    expect(next).toMatchObject({ seq: 4, createdAt: '2026-10-15T00:00:00Z' });
  });

  it('a block takes another version of its tile, its settings and children kept', () => {
    const { page: next, done } = PageEditEngine.applyEdits(page(), [{ op: 'reference', node: 'c', reference: '_ns_mosetta-ui_t_component_n_text_v_0_0_3' }]);
    expect(next.children[2]).toMatchObject({ id: 'c', reference: '_ns_mosetta-ui_t_component_n_text_v_0_0_3', settings: { text: { $ref: 'i18n/t1' } } });
    expect(done).toEqual(['reference c → _ns_mosetta-ui_t_component_n_text_v_0_0_3']);
    fails([{ op: 'reference', node: 'c', reference: '_ns_mosetta-ui_t_component_n_text' }], 'a tile\'s full id with its version');
    fails([{ op: 'reference', node: 'home', reference: TEXT }], 'the root');
  });

  it('ssr: the page\'s server render on its root by default, a block\'s branch left to the browser, a word taken back', () => {
    const { page: on, done } = PageEditEngine.applyEdits(page(), [{ op: 'ssr', value: true }, { op: 'ssr', node: 'box', value: false }]);
    expect(on).toMatchObject({ id: 'home', ssr: true });
    expect(on.children[1]).toMatchObject({ id: 'box', ssr: false });
    expect(done).toEqual(['ssr home true', 'ssr box false']);
    const { page: off } = PageEditEngine.applyEdits(on, [{ op: 'ssr', node: 'box', value: null }]);
    expect(off.children[1]).not.toHaveProperty('ssr');
    expect(off.ssr).toBe(true);
    fails([{ op: 'ssr', value: 'yes' }], 'true, false, or null');
    fails([{ op: 'ssr', node: 'nope', value: true }], 'no block nope');
  });

  it('a wrong operation names itself and changes nothing', () => {
    fails([], 'ops: a list');
    fails([{ op: 'paint' }], 'ops[0]: op is one of');
    fails([{ op: 'remove', node: 'c' }, { op: 'set', node: 'nope', path: ['x'], value: 1 }], 'ops[1]: no block nope');
    fails([{ op: 'set', node: 'c', path: 'text', value: 1 }], 'path is a list');
    fails([{ op: 'set', node: 'c', path: ['text'] }], 'value is required');
    fails([{ op: 'remove', node: 'home' }], 'the root');
    fails([{ op: 'move', node: 'box', parent: 'a' }], 'cannot go there');
    fails([{ op: 'insert', parent: 'box', block: { id: 'a', reference: TEXT } }], 'is taken');
    fails([{ op: 'insert', parent: 'box', block: { reference: 'not a reference' } }], 'reference');
    fails([{ op: 'route', pattern: 'no-slash' }], 'pattern');
    fails(Array.from({ length: 51 }, () => ({ op: 'remove', node: 'c' })), 'at most 50');
  });
});

describe('a page as data, and a palette\'s release taken in one step', () => {
  it('nodes: every block with its place and a label — ids found without reading text', () => {
    const nodes = PageOutline.nodesOf(page());
    expect(nodes.map((n) => n.id)).toEqual(['home', 'words', 'box', 'inner-words', 'a', 'b', 'c']);
    expect(nodes[0]).toMatchObject({ id: 'home', parent: null, depth: 0 });
    expect(nodes.find((n) => n.id === 'b')).toEqual({ id: 'b', block: 'mosetta-ui/text', reference: TEXT, parent: 'box', slot: 'aside', depth: 2, label: 'B' });
    expect(nodes.find((n) => n.id === 'a')?.label, 'a reference is no label').toBeUndefined();
  });

  it('upgrade: every block of the palette at the new version, settings kept; the root and other palettes untouched', () => {
    const { page: next, done } = PageEditEngine.applyEdits(page(), [{ op: 'upgrade', palette: 'mosetta-ui', version: '0.0.5' }]);
    const references = PageOutline.nodesOf(next).map((n) => n.reference);
    expect(references.filter((r) => r.includes('mosetta-ui'))).toEqual([
      '_ns_mosetta-ui_t_component_n_stack_v_0_0_5', '_ns_mosetta-ui_t_component_n_text_v_0_0_5', '_ns_mosetta-ui_t_component_n_text_v_0_0_5', '_ns_mosetta-ui_t_component_n_text_v_0_0_5',
    ]);
    expect(references.filter((r) => r.includes('mosetta-i18n'))).toEqual([I18N, I18N]);
    expect(next.reference).toBe(page().reference);
    expect(PageOutline.branchOf(next, 'c').node.settings).toEqual(page().children[2].settings);
    expect(done[0]).toBe('upgrade mosetta-ui → 0.0.5: box, a, b, c');
    fails([{ op: 'upgrade', palette: 'mosetta-ui', version: '0.0.2' }], 'no block of mosetta-ui');
    fails([{ op: 'upgrade', palette: 'mosetta-ui', version: 'latest' }], 'version');
  });
});

