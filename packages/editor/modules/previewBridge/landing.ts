// The LANDING SPACE in the preview's own copy of the page: where a block is about to go, the agent
// makes room for it (previewBridge.component.tsx renders the emptiness), so the overlay can frame
// the very spot. Pure tree surgery — the editor's document never holds the node.
import { DEFAULT_SLOT } from '@mosetta/react';
import type { IBlueprintNode, IBlueprint } from '@mosetta/core';
import { isOutletReference, unitOwnerOf } from '@mosetta/content/units';
import { LANDING_NODE_ID } from './previewBridgeCommon';
import type { ILandingPlace } from './previewBridgeCommon';

/** a tree without the landing space, wherever it stood */
export function withoutLanding<TNode extends { children?: readonly IBlueprintNode[] }>(node: TNode): TNode {
  const children = node.children;
  if (!children?.length) return node;
  let changed = false;
  const next: IBlueprintNode[] = [];
  for (const child of children) {
    if (child.id === LANDING_NODE_ID) {
      changed = true;
      continue;
    }
    const kept = withoutLanding(child);
    if (kept !== child) changed = true;
    next.push(kept);
  }
  return changed ? { ...node, children: next } : node;
}

/**
 * The tree with the LANDING SPACE where a block is about to go (or without it, for null): a node
 * of the agent's own module, which renders a little emptiness there (previewBridge.component.tsx),
 * so the editor can frame the spot. Among `parentId`'s children in `slot`, it stands at `index` —
 * counted the way the editor counts, in the document's own order (the agent's node, last under the
 * root, is counted too: it stands after every child the document has). A PREFAB parent is not in
 * the realm's tree as itself — it was expanded into its blocks, and its children (the page's
 * blocks) stand in its OUTLET: there the space goes. A parent the tree does not hold (it changed
 * meanwhile) gets no space; only the editor's own copy of the page ever had one.
 */
export function withLanding(page: IBlueprint, at: ILandingPlace | null, agentReference: string): IBlueprint {
  const clean = withoutLanding(page);
  if (!at) return clean;
  const space: IBlueprintNode = {
    id: LANDING_NODE_ID,
    reference: agentReference,
    settings: { landing: true },
    ...(at.slot === DEFAULT_SLOT ? {} : { slot: at.slot }),
    children: [],
  };
  const isParent = (node: { id?: string; reference?: string }): boolean => node.id === at.parentId
    || (node.id !== undefined && unitOwnerOf(node.id) === at.parentId && isOutletReference(node.reference ?? ''));
  const place = <TNode extends { id?: string; reference?: string; children?: readonly IBlueprintNode[] }>(node: TNode): TNode | null => {
    const children = node.children ?? [];
    if (isParent(node)) {
      const inSlot = children.filter((child) => (child.slot ?? DEFAULT_SLOT) === at.slot);
      const before = inSlot[at.index];
      const last = inSlot[inSlot.length - 1];
      const position = before ? children.indexOf(before) : last ? children.indexOf(last) + 1 : children.length;
      return { ...node, children: [...children.slice(0, position), space, ...children.slice(position)] };
    }
    for (const [i, child] of children.entries()) {
      const placed = place(child);
      if (placed) return { ...node, children: [...children.slice(0, i), placed, ...children.slice(i + 1)] };
    }
    return null;
  };
  return place(clean) ?? clean;
}
