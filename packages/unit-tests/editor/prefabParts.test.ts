// A prefab's own blocks on a page: found in the prefab's live tree by the id the preview gives
// them, `<prefabNode>/<block>` — and nothing for the page's own nodes or a prefab the editor does
// not know.
import { describe, expect, it } from 'vitest';
import { isPartId, prefabPartOf, PrefabTrees } from '../../editor/modules/content/prefabParts';
import type { IModuleTreeNodeDoc, IPageDoc } from '../../content/src/model';

const LAYOUT = '_ns_site_t_prefab_n_blogLayout_v_live';
const BUTTON = '_ns_mosetta-ui_t_component_n_button_v_0_0_1';

const prefabDoc: IPageDoc = {
  id: 'blogLayout',
  reference: '_ns_mosetta-ui_t_component_n_page_v_0_0_1',
  pattern: '/',
  children: [{ id: 'lay-header', reference: '_ns_mosetta-ui_t_component_n_stack_v_0_0_1', children: [
    { id: 'lay-brand', reference: BUTTON, settings: { text: 'Playground' }, children: [] },
  ] }],
};
const pageDoc: IModuleTreeNodeDoc = {
  id: 'post',
  reference: '_ns_mosetta-ui_t_component_n_page_v_0_0_1',
  children: [{ id: 'frame', reference: LAYOUT, children: [] }],
};
const treeOf = (reference: string) => (reference === LAYOUT ? { name: 'blogLayout', rev: 1, doc: prefabDoc } : null);

describe('prefab parts', () => {
  it('names a block of a prefab by its prefab node and its own id', () => {
    expect(isPartId('frame/lay-brand')).toBe(true);
    expect(isPartId('frame')).toBe(false);
    expect(isPartId(null)).toBe(false);
  });

  it('finds the block in the prefab\'s own tree, with its prefab node and the prefab', () => {
    const part = prefabPartOf(pageDoc, 'frame/lay-brand', treeOf);
    expect(part?.owner.id).toBe('frame');
    expect(part?.prefab.name).toBe('blogLayout');
    expect(part?.node).toMatchObject({ id: 'lay-brand', reference: BUTTON, settings: { text: 'Playground' } });
  });

  it('nothing for the page\'s own node, a prefab node that is gone, a block the prefab lost, a prefab not known', () => {
    expect(prefabPartOf(pageDoc, 'frame', treeOf)).toBeNull();
    expect(prefabPartOf(pageDoc, 'gone/lay-brand', treeOf)).toBeNull();
    expect(prefabPartOf(pageDoc, 'frame/lay-lost', treeOf)).toBeNull();
    expect(prefabPartOf(pageDoc, 'frame/lay-brand', () => null)).toBeNull();
  });

  it('the trees are fed to code without hooks, and it is told when they change', () => {
    const trees = new PrefabTrees();
    let told = 0;
    trees.subscribe(() => {
      told += 1;
    });
    expect(trees.treeOf(LAYOUT)).toBeNull();
    trees.feed(treeOf);
    trees.feed(treeOf);
    expect(told, 'the same trees are no news').toBe(1);
    expect(trees.treeOf(LAYOUT)?.name).toBe('blogLayout');
  });
});
