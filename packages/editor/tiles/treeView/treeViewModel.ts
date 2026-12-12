// Pure document/outline tree helpers for the TreeView panel.
import { DEFAULT_SLOT } from '@mosetta/react/internal';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import { isOutletReference, PageTreeOps, unitOf } from '@mosetta/content';
import type { IBlueprintNodeDoc, IEditingState } from '@mosetta/content';
import { unitOwnerOf } from '@mosetta/content/units';

/** Computes outline labels, slot groups, fold paths, and move-mode exclusions for TreeView. */
export class TreeViewModel {
  static shortName(reference: string): string {
    const unit = unitOf(reference);
    if (unit !== null) return `prefab · ${unit.name}`;
    return parseBlueprintRef(reference)?.tile ?? reference;
  }

  /** Node ids above `id` from root downward; empty for root or unknown id. */
  static ancestorsOf(root: IBlueprintNodeDoc, id: string): string[] {
    const walk = (node: IBlueprintNodeDoc, trail: string[]): string[] | null => {
      if (node.id === id) return trail;
      for (const child of node.children ?? []) {
        const found = walk(child, [...trail, node.id]);
        if (found) return found;
      }
      return null;
    };
    return walk(root, []) ?? [];
  }

  /** Ancestor node ids to unfold so `id` (or its prefab owner) becomes visible in the tree. */
  static unfoldTargetsOf(doc: IBlueprintNodeDoc, id: string): string[] {
    const owner = unitOwnerOf(id);
    return owner === null
      ? TreeViewModel.ancestorsOf(doc, id)
      : [...TreeViewModel.ancestorsOf(doc, owner), owner];
  }

  static hasOutlet(nodes: readonly IBlueprintNodeDoc[]): boolean {
    return nodes.some((node) => isOutletReference(node.reference) || TreeViewModel.hasOutlet(node.children ?? []));
  }

  /** Collects the moving node and its whole subtree so move targets never form cycles. */
  static movingFamilyOf(doc: IBlueprintNodeDoc, movingId: string | null): Set<string> {
    const family = new Set<string>();
    if (!movingId) return family;
    const collect = (node: IBlueprintNodeDoc | null): void => {
      if (!node) return;
      family.add(node.id);
      for (const child of node.children ?? []) collect(child);
    };
    collect(PageTreeOps.findNode(doc, movingId));
    return family;
  }

  /** Builds ordered slot sections for a node, including empty declared slots and a selected slot. */
  static slotSectionsOf(node: IBlueprintNodeDoc, state: IEditingState): Map<string, IBlueprintNodeDoc[]> {
    const sections = new Map<string, IBlueprintNodeDoc[]>();
    for (const child of node.children ?? []) {
      const slotName = !child.slot || child.slot === DEFAULT_SLOT ? DEFAULT_SLOT : child.slot;
      sections.set(slotName, [...(sections.get(slotName) ?? []), child]);
    }
    for (const declared of state.declaredSlots) {
      if (declared.parentId === node.id && !sections.has(declared.slot)) sections.set(declared.slot, []);
    }
    const selSlot = state.selectedSlot;
    if (selSlot && selSlot.parentId === node.id && !sections.has(selSlot.slot)) {
      sections.set(selSlot.slot, []);
    }
    return sections;
  }

  static isNoOpMovePosition(kids: readonly IBlueprintNodeDoc[], movingId: string, index: number): boolean {
    const pos = kids.findIndex((kid) => kid.id === movingId);
    return pos !== -1 && (index === pos || index === pos + 1);
  }

  static foldKeyOf(kind: string, pageName: string | null, nodeId: string): string {
    return `${kind}/${pageName ?? ''}/${nodeId}`;
  }

  static foldedIdsForDocument(folded: ReadonlySet<string>, kind: string, pageName: string | null): Set<string> {
    const prefix = `${kind}/${pageName ?? ''}/`;
    const result = new Set<string>();
    for (const key of folded) {
      if (key.startsWith(prefix)) result.add(key.slice(prefix.length));
    }
    return result;
  }
}
