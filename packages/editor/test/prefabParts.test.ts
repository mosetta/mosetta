// A prefab's own blocks on a page: found in the prefab's live tree by the id the preview gives
// them, `<prefabNode>/<block>` — and nothing for the page's own nodes or a prefab the editor does
// not know.
import { describe, expect, it } from 'vitest';
import { isPartId, prefabPartOf, PrefabTrees } from '../tiles/content/prefabParts';
import type { IBlueprintNodeDoc, IPageDoc } from '../../content/src/model';

const LAYOUT = 'site@live/blogLayout/prefab';
const BUTTON = '@mosetta/ui-kit-react@0.0.1/button';

const prefabDoc: IPageDoc = {
  id: 'blogLayout',
  reference: '@mosetta/ui-kit-react@0.0.1/page',
  pattern: '/',
  children: [{ id: 'lay-header', reference: '@mosetta/ui-kit-react@0.0.1/stack', children: [
    { id: 'lay-brand', reference: BUTTON, settings: { text: 'Playground' }, children: [] },
  ] }],
};
const pageDoc: IBlueprintNodeDoc = {
  id: 'post',
  reference: '@mosetta/ui-kit-react@0.0.1/page',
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
