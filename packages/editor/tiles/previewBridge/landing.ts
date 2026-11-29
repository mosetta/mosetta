// The LANDING SPACE in the preview's own copy of the page: where a block is about to go, the agent
// makes room for it (previewBridge.component.tsx renders the emptiness), so the overlay can frame
// the very spot. Pure tree surgery — the editor's document never holds the node.
import { DEFAULT_SLOT } from '@mosetta/react';
import type { IBlueprint, IBlueprintNode } from '@mosetta/core';
import { isOutletReference, unitOwnerOf } from '@mosetta/content/units';
import { LANDING_NODE_ID } from './previewBridgeCommon';
import type { ILandingPlace } from './previewBridgeCommon';

/** Inserts or removes the transient preview landing-space node in a blueprint tree. */
export class PreviewLandingTree {
  static withoutLanding<TNode extends { children?: readonly IBlueprintNode[] }>(node: TNode): TNode {
    const children = node.children;
    if (!children?.length) return node;
    let changed = false;
    const next: IBlueprintNode[] = [];
    for (const child of children) {
      if (child.id === LANDING_NODE_ID) {
        changed = true;
        continue;
      }
      const kept = PreviewLandingTree.withoutLanding(child);
      if (kept !== child) changed = true;
      next.push(kept);
    }
    return changed ? { ...node, children: next } : node;
  }

  static withLanding(page: IBlueprint, at: ILandingPlace | null, agentReference: string): IBlueprint {
    const clean = PreviewLandingTree.withoutLanding(page);
    if (!at) return clean;
    const space: IBlueprintNode = {
      id: LANDING_NODE_ID,
      reference: agentReference,
      settings: { landing: true },
      ...(at.slot === DEFAULT_SLOT ? {} : { slot: at.slot }),
      children: [],
    };
    return PreviewLandingTree.place(clean, at, space) ?? clean;
  }

  private static isTargetParent(node: { id?: string; reference?: string }, parentId: string): boolean {
    return node.id === parentId
      || (node.id !== undefined && unitOwnerOf(node.id) === parentId && isOutletReference(node.reference ?? ''));
  }

  private static place<TNode extends { id?: string; reference?: string; children?: readonly IBlueprintNode[] }>(
    node: TNode,
    at: ILandingPlace,
    space: IBlueprintNode,
  ): TNode | null {
    const children = node.children ?? [];
    if (PreviewLandingTree.isTargetParent(node, at.parentId)) {
      const inSlot = children.filter((child) => (child.slot ?? DEFAULT_SLOT) === at.slot);
      const before = inSlot[at.index];
      const last = inSlot[inSlot.length - 1];
      const position = before ? children.indexOf(before) : last ? children.indexOf(last) + 1 : children.length;
      return { ...node, children: [...children.slice(0, position), space, ...children.slice(position)] };
    }
    for (const [i, child] of children.entries()) {
      const placed = PreviewLandingTree.place(child, at, space);
      if (placed) return { ...node, children: [...children.slice(0, i), placed, ...children.slice(i + 1)] };
    }
    return null;
  }
}

/** @deprecated Use PreviewLandingTree.withoutLanding(...) instead. */
export function withoutLanding<TNode extends { children?: readonly IBlueprintNode[] }>(node: TNode): TNode {
  return PreviewLandingTree.withoutLanding(node);
}

/** @deprecated Use PreviewLandingTree.withLanding(...) instead. */
export function withLanding(page: IBlueprint, at: ILandingPlace | null, agentReference: string): IBlueprint {
  return PreviewLandingTree.withLanding(page, at, agentReference);
}
