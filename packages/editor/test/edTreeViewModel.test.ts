import { describe, expect, it } from 'vitest';
import { DEFAULT_SLOT } from '@mosetta/react';
import type { IBlueprintNodeDoc, IEditingState } from '@mosetta/content';
import { TreeViewModel } from '../tiles/treeView/treeViewModel';

const REF_ROOT = '_ns_kit_t_component_n_page_v_0_0_1';
const REF_BOX = '_ns_kit_t_component_n_box_v_0_0_1';
const REF_TEXT = '_ns_kit_t_component_n_text_v_0_0_1';
const REF_PREFAB = '_ns_site_t_prefab_n_header_v_live';
const REF_OUTLET = '_ns_mosetta-core_t_component_n_outlet_v_0_0_1';

function makeTree(): IBlueprintNodeDoc {
  return {
    id: 'root',
    reference: REF_ROOT,
    children: [
      {
        id: 'sec',
        reference: REF_BOX,
        children: [
          { id: 't1', reference: REF_TEXT, children: [] },
          { id: 't2', reference: REF_TEXT, slot: 'aside', children: [] },
        ],
      },
      { id: 'hdr', reference: REF_PREFAB, children: [] },
    ],
  };
}

describe('TreeViewModel', () => {
  it('formats short names for regular blocks and prefabs', () => {
    expect(TreeViewModel.shortName(REF_TEXT)).toBe('text');
    expect(TreeViewModel.shortName(REF_PREFAB)).toBe('prefab · header');
  });

  it('computes ancestors, prefab unfold targets, outlet detection, and moving family subtrees', () => {
    const doc = makeTree();
    expect(TreeViewModel.ancestorsOf(doc, 't1')).toEqual(['root', 'sec']);
    expect(TreeViewModel.ancestorsOf(doc, 'root')).toEqual([]);
    expect(TreeViewModel.unfoldTargetsOf(doc, 'hdr/logo')).toEqual(['root', 'hdr']);
    expect(TreeViewModel.hasOutlet([{ id: 'o', reference: REF_OUTLET, children: [] }])).toBe(true);
    expect(TreeViewModel.hasOutlet([{ id: 't', reference: REF_TEXT, children: [] }])).toBe(false);
    expect([...TreeViewModel.movingFamilyOf(doc, 'sec')]).toEqual(['sec', 't1', 't2']);
  });

  it('builds slot sections including declared empty slots and selected slots, and detects no-op move positions', () => {
    const doc = makeTree();
    const sec = doc.children[0];
    const state = {
      declaredSlots: [{ parentId: 'sec', slot: 'footer' }],
      selectedSlot: { parentId: 'sec', slot: 'header' },
    } as unknown as IEditingState;
    const sections = TreeViewModel.slotSectionsOf(sec, state);
    expect([...sections.keys()]).toEqual([DEFAULT_SLOT, 'aside', 'footer', 'header']);
    expect(sections.get(DEFAULT_SLOT)?.map((c) => c.id)).toEqual(['t1']);
    expect(sections.get('footer')).toEqual([]);

    const kids = [{ id: 'a', reference: REF_TEXT, children: [] }, { id: 'b', reference: REF_TEXT, children: [] }];
    expect(TreeViewModel.isNoOpMovePosition(kids, 'a', 0)).toBe(true);
    expect(TreeViewModel.isNoOpMovePosition(kids, 'a', 1)).toBe(true);
    expect(TreeViewModel.isNoOpMovePosition(kids, 'a', 2)).toBe(false);
  });

  it('scopes fold keys per document kind and page name', () => {
    const folded = new Set([
      TreeViewModel.foldKeyOf('pages', 'home', 'sec'),
      TreeViewModel.foldKeyOf('prefabs', 'home', 'other'),
    ]);
    expect([...TreeViewModel.foldedIdsForDocument(folded, 'pages', 'home')]).toEqual(['sec']);
  });
});
