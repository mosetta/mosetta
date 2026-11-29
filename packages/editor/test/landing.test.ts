// The landing space: room the preview makes where a block is about to go — spliced into the
// realm's copy of the page, counted among a slot's children the way the editor counts them.
import { describe, expect, it } from 'vitest';
import type { IBlueprint } from '@mosetta/core';
import { PreviewLandingTree } from '../tiles/previewBridge/landing';
import { LANDING_NODE_ID } from '../tiles/previewBridge/previewBridgeCommon';

const AGENT = '_ns_ed_t_component_n_previewBridge_v_1';
const node = (id: string, children: unknown[] = [], extra: Record<string, unknown> = {}) => ({ id, reference: `_ns_x_t_component_n_${id}_v_1`, children, ...extra });
const page = (children: unknown[]) => ({ id: 'root', reference: 'root', children } as unknown as IBlueprint);
const ids = (nodes: readonly { id: string }[] | undefined) => (nodes ?? []).map((n) => n.id);

describe('PreviewLandingTree.withLanding', () => {
  const card = node('card', [node('a'), node('f', [], { slot: 'footer' }), node('b')]);
  const tree = page([card, node('after'), { id: '__mosettaEditorBridge', reference: AGENT, children: [] }]);

  it('stands at the index among the slot\'s own children, other slots skipped', () => {
    const placed = PreviewLandingTree.withLanding(tree, { parentId: 'card', slot: 'default', index: 1 }, AGENT);
    expect(ids(placed.children?.[0].children)).toEqual(['a', 'f', LANDING_NODE_ID, 'b']);
    const space = placed.children?.[0].children?.[2];
    expect(space).toMatchObject({ reference: AGENT, settings: { landing: true } });
    expect(space).not.toHaveProperty('slot');
  });

  it('after the slot\'s last child at the end, in a named slot with its name', () => {
    expect(ids(PreviewLandingTree.withLanding(tree, { parentId: 'card', slot: 'default', index: 2 }, AGENT).children?.[0].children))
      .toEqual(['a', 'f', 'b', LANDING_NODE_ID]);
    const footer = PreviewLandingTree.withLanding(tree, { parentId: 'card', slot: 'footer', index: 1 }, AGENT).children?.[0].children;
    expect(ids(footer)).toEqual(['a', 'f', LANDING_NODE_ID, 'b']);
    expect(footer?.[2]).toMatchObject({ slot: 'footer' });
  });

  it('under the page root, before the agent\'s own node — the editor counts only the document\'s blocks', () => {
    expect(ids(PreviewLandingTree.withLanding(tree, { parentId: 'root', slot: 'default', index: 2 }, AGENT).children))
      .toEqual(['card', 'after', LANDING_NODE_ID, '__mosettaEditorBridge']);
  });

  it('a prefab expanded in the realm: the space goes into its outlet', () => {
    const outlet = { id: 'theme/o', reference: '_ns_ui_t_component_n_outlet_v_1', children: [node('h'), node('t')] };
    const expanded = page([{ id: 'theme/frame', reference: 'frame', children: [outlet] }]);
    const placed = PreviewLandingTree.withLanding(expanded, { parentId: 'theme', slot: 'default', index: 1 }, AGENT);
    expect(ids(placed.children?.[0].children?.[0].children)).toEqual(['h', LANDING_NODE_ID, 't']);
  });

  it('moves with the place, goes with null, and a parent the tree lacks gets none', () => {
    const first = PreviewLandingTree.withLanding(tree, { parentId: 'card', slot: 'default', index: 0 }, AGENT);
    const moved = PreviewLandingTree.withLanding(first, { parentId: 'root', slot: 'default', index: 0 }, AGENT);
    expect(ids(moved.children)).toEqual([LANDING_NODE_ID, 'card', 'after', '__mosettaEditorBridge']);
    expect(ids(moved.children?.[1].children), 'the old one is gone').toEqual(['a', 'f', 'b']);
    expect(PreviewLandingTree.withLanding(moved, null, AGENT)).toEqual(tree);
    expect(PreviewLandingTree.withLanding(tree, { parentId: 'gone', slot: 'default', index: 0 }, AGENT)).toBe(tree);
  });
});
