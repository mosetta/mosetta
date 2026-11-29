import { DEFAULT_SLOT } from './model';
import { PageTreeOps } from './editingTree';
import { EditingStateGuards } from './editingTypes';
import type { IEditingState, IInsertionPoint, ISelectedSlot } from './editingTypes';

/** Pure selection, hover, multi-select, and mode transitions over `IEditingState`. */
export class EditingSelectionOps {
  static selectNode(state: IEditingState, id: string | null): IEditingState | null {
    if (!state.doc) return null;
    return {
      ...state,
      selectedNodeId: id,
      selectedSlot: null,
      multiSelectedIds: [],
      movingNodeId: null,
      selectionStamp: state.selectionStamp + 1,
    };
  }

  static hoverNode(state: IEditingState, id: string | null): IEditingState | null {
    const { doc, hoveredNodeId } = state;
    const next = id && doc && EditingStateGuards.hasNodeOrOwner(doc, id) ? id : null;
    return next === hoveredNodeId ? null : { ...state, hoveredNodeId: next };
  }

  static retireSelection(state: IEditingState): IEditingState | null {
    if (state.selectedNodeId === null && state.selectedSlot === null) return null;
    return { ...state, selectedNodeId: null, selectedSlot: null };
  }

  static selectSlot(state: IEditingState, parentId: string, slot: string): IEditingState | null {
    if (!state.doc || !PageTreeOps.findNode(state.doc, parentId)) return null;
    return {
      ...state,
      selectedSlot: { parentId, slot },
      selectedNodeId: null,
      multiSelectedIds: [],
      insertionPoint: null,
      movingNodeId: null,
      selectionStamp: state.selectionStamp + 1,
    };
  }

  static toggleMultiSelect(state: IEditingState, id: string): IEditingState | null {
    const { doc, multiSelectedIds } = state;
    const branch = doc ? PageTreeOps.findNode(doc, id) : null;
    if (!branch) return null;
    const family = PageTreeOps.subtreeIds(branch);
    const picked = multiSelectedIds.includes(id)
      ? multiSelectedIds.filter((node) => !family.includes(node))
      : [...multiSelectedIds, ...family.filter((node) => !multiSelectedIds.includes(node))];
    return { ...state, multiSelectedIds: picked, selectedNodeId: null, selectedSlot: null, insertionPoint: null, movingNodeId: null };
  }

  static toggleMultiSelectSlot(state: IEditingState, parentId: string, slot: string): IEditingState | null {
    const { doc, multiSelectedIds } = state;
    const parent = doc ? PageTreeOps.findNode(doc, parentId) : null;
    if (!parent) return null;
    const kids = (parent.children ?? []).filter((child) => (child.slot ?? DEFAULT_SLOT) === slot);
    if (!kids.length) return null;
    const families = kids.flatMap((kid) => PageTreeOps.subtreeIds(kid));
    const picked = kids.every((kid) => multiSelectedIds.includes(kid.id))
      ? multiSelectedIds.filter((id) => !families.includes(id))
      : [...multiSelectedIds, ...families.filter((id) => !multiSelectedIds.includes(id))];
    return { ...state, multiSelectedIds: picked, selectedNodeId: null, selectedSlot: null, insertionPoint: null, movingNodeId: null };
  }

  static setDeclaredSlots(state: IEditingState, slots: readonly ISelectedSlot[]): IEditingState | null {
    const current = state.declaredSlots;
    const same = slots.length === current.length
      && slots.every((slot, i) => current[i].parentId === slot.parentId && current[i].slot === slot.slot);
    return same ? null : { ...state, declaredSlots: slots };
  }

  static startMove(state: IEditingState, id: string): IEditingState | null {
    const { doc, revision } = state;
    if (!doc || id === doc.id || !PageTreeOps.findNode(doc, id) || revision !== null) return null;
    return { ...state, movingNodeId: id, selectedNodeId: null, selectedSlot: null, multiSelectedIds: [], insertionPoint: null };
  }

  static setInsertionPoint(state: IEditingState, point: IInsertionPoint | null): IEditingState | null {
    if (!state.doc || (point && state.revision !== null)) return null;
    return {
      ...state,
      insertionPoint: point,
      ...(point ? { multiSelectedIds: [], selectedSlot: null, movingNodeId: null } : {}),
    };
  }
}
