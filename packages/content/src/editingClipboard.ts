// Layer 2 editing clipboard & history invariants:
// - Pure immutable tree ops: `paste()` always renumbers incoming node IDs (`renumberBlocks`) and
//   clears competing selection/insertion modes; untrusted clipboard text MUST be parsed and bounded
//   (depth/node caps, all-or-nothing envelope validation) at the editor boundary before calling `paste()`.
// - `EditingHistory` strips nested `history`/`redo` fields before pushing snapshots and caps both
//   stacks at `PAGE_HISTORY_LIMIT` so draft documents stay bounded and publish can strip draft state cleanly.
import { DEFAULT_SLOT, PAGE_HISTORY_LIMIT } from './model';
import type { IBlueprintNodeDoc, IPageAction, IPageDoc } from './model';
import { unitOwnerOf } from './units';
import { PageTreeOps } from './editingTree';
import type { IEditingState } from './editingTypes';

export interface IClipboardMutation {
  readonly action: IPageAction;
  readonly next: IPageDoc;
  readonly patch: Partial<IEditingState>;
}

function insertManyAt(
  doc: IPageDoc,
  parentId: string,
  options: { readonly blocks: readonly IBlueprintNodeDoc[]; readonly slot: string; readonly startIndex: number },
): IPageDoc {
  let acc = doc;
  options.blocks.forEach((block, offset) => {
    acc = PageTreeOps.insertChild(acc, parentId, {
      child: block,
      at: { slot: options.slot, index: options.startIndex + offset },
    });
  });
  return acc;
}

function insertAllAfter(doc: IPageDoc, anchorId: string, arriving: readonly IBlueprintNodeDoc[]): IPageDoc | null {
  const anchor = PageTreeOps.findNode(doc, anchorId);
  const parent = anchor ? PageTreeOps.findParent(doc, anchorId) : null;
  if (!anchor || !parent) return null;
  const slot = anchor.slot ?? DEFAULT_SLOT;
  const siblings = (parent.children ?? []).filter((child) => (child.slot ?? DEFAULT_SLOT) === slot);
  const startIndex = siblings.findIndex((child) => child.id === anchorId) + 1;
  return insertManyAt(doc, parent.id, { blocks: arriving, slot, startIndex });
}

/** Pure clipboard (copy, paste, cut) transformations over `IEditingState`. */
export class EditingClipboard {
  static copy(state: IEditingState): IBlueprintNodeDoc[] {
    const { doc, multiSelectedIds, selectedNodeId, selectedSlot } = state;
    if (!doc) return [];
    if (selectedSlot) {
      const parent = PageTreeOps.findNode(doc, selectedSlot.parentId);
      return (parent?.children ?? []).filter((child) => (child.slot ?? DEFAULT_SLOT) === selectedSlot.slot);
    }
    if (multiSelectedIds.length) return PageTreeOps.pickedForest(doc, multiSelectedIds);
    if (selectedNodeId && selectedNodeId !== doc.id) {
      const branch = PageTreeOps.findNode(doc, selectedNodeId);
      return branch ? [branch] : [];
    }
    return [];
  }

  static paste(state: IEditingState, blocks: readonly IBlueprintNodeDoc[]): IClipboardMutation | null {
    const { doc, selectedNodeId, multiSelectedIds, insertionPoint, selectedSlot } = state;
    if (!doc || !blocks.length) return null;
    const arriving = PageTreeOps.renumberBlocks(doc, blocks);
    let next: IPageDoc | null = null;

    if (selectedSlot) {
      const host = PageTreeOps.findNode(doc, selectedSlot.parentId);
      if (host) {
        const already = (host.children ?? []).filter((child) => (child.slot ?? DEFAULT_SLOT) === selectedSlot.slot).length;
        next = insertManyAt(doc, selectedSlot.parentId, { blocks: arriving, slot: selectedSlot.slot, startIndex: already });
      }
    } else if (insertionPoint && PageTreeOps.findNode(doc, insertionPoint.parentId)) {
      next = insertManyAt(doc, insertionPoint.parentId, { blocks: arriving, slot: insertionPoint.slot, startIndex: insertionPoint.index });
    } else if (multiSelectedIds.length) {
      const starts = PageTreeOps.pickedRegionStarts(doc, multiSelectedIds);
      next = starts.length ? insertAllAfter(doc, starts[starts.length - 1], arriving) : null;
    } else if (selectedNodeId && selectedNodeId !== doc.id) {
      next = insertAllAfter(doc, unitOwnerOf(selectedNodeId) ?? selectedNodeId, arriving);
    }

    if (next === null) {
      next = doc;
      for (const block of arriving) next = PageTreeOps.insertChild(next, doc.id, { child: block });
    }

    return {
      action: { type: 'paste', nodeId: arriving[0].id },
      next,
      patch: { selectedNodeId: arriving[0].id, selectedSlot: null, multiSelectedIds: [], insertionPoint: null },
    };
  }

  static cut(state: IEditingState): IClipboardMutation | null {
    const { doc, selectedNodeId, insertionPoint, selectedSlot } = state;
    if (!doc) return null;
    const starts = EditingClipboard.cutTargets(state);
    if (!starts.length) return null;
    let next: IPageDoc = doc;
    for (const id of starts) next = PageTreeOps.removeNode(next, id);
    return {
      action: { type: 'cut', nodeId: starts[0] },
      next,
      patch: {
        selectedNodeId: selectedNodeId && !PageTreeOps.findNode(next, selectedNodeId) ? doc.id : selectedNodeId,
        insertionPoint: insertionPoint && PageTreeOps.findNode(next, insertionPoint.parentId) ? insertionPoint : null,
        ...(selectedSlot ? { selectedSlot } : {}),
      },
    };
  }

  private static cutTargets(state: IEditingState): string[] {
    const { doc, selectedSlot, multiSelectedIds, selectedNodeId } = state;
    if (!doc) return [];
    if (selectedSlot) {
      const slotParent = PageTreeOps.findNode(doc, selectedSlot.parentId);
      return (slotParent?.children ?? [])
        .filter((child) => (child.slot ?? DEFAULT_SLOT) === selectedSlot.slot)
        .map((child) => child.id);
    }
    if (multiSelectedIds.length) return PageTreeOps.pickedRegionStarts(doc, multiSelectedIds);
    return selectedNodeId && selectedNodeId !== doc.id && PageTreeOps.findNode(doc, selectedNodeId) ? [selectedNodeId] : [];
  }
}

/** Pure undo/redo stack transitions on an `IPageDoc`. */
export class EditingHistory {
  static undo(doc: IPageDoc | null): IPageDoc | null {
    if (!doc?.history?.length) return null;
    const entry = doc.history[doc.history.length - 1];
    const { history: _h, redo: _r, ...after } = doc;
    const remaining = doc.history.slice(0, -1);
    return {
      ...entry.before,
      ...(remaining.length ? { history: remaining } : {}),
      redo: [...(doc.redo ?? []), { action: entry.action, after }].slice(-PAGE_HISTORY_LIMIT),
    };
  }

  static redo(doc: IPageDoc | null): IPageDoc | null {
    if (!doc?.redo?.length) return null;
    const entry = doc.redo[doc.redo.length - 1];
    const { history: _h, redo: _r, ...before } = doc;
    const remaining = doc.redo.slice(0, -1);
    return {
      ...entry.after,
      history: [...(doc.history ?? []), { action: entry.action, before }].slice(-PAGE_HISTORY_LIMIT),
      ...(remaining.length ? { redo: remaining } : {}),
    };
  }
}
