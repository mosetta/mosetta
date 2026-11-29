import type { IPageDoc, TContentKind } from './model';
import type { IContentMutationTarget } from './mutations';
import { unitOwnerOf } from './units';
import { PageTreeOps } from './editingTree';

/** Where the next block goes, as picked in the preview: a place inside a parent's slot. */
export interface IInsertionPoint {
  readonly parentId: string;
  readonly slot: string;
  readonly index: number;
  readonly label?: string;
}

/** a SLOT as the selection: not a node — copy/cut act on its children, a paste lands inside it */
export interface ISelectedSlot {
  readonly parentId: string;
  readonly slot: string;
}

export interface IEditingState {
  readonly kind: TContentKind;
  readonly pageName: string | null;
  readonly target: IContentMutationTarget | null;
  readonly draftId: string | null;
  readonly revision: number | null;
  readonly seq: number;
  readonly doc: IPageDoc | null;
  readonly selectedNodeId: string | null;
  readonly hoveredNodeId: string | null;
  readonly selectionStamp: number;
  readonly selectedSlot: ISelectedSlot | null;
  readonly declaredSlots: readonly ISelectedSlot[];
  readonly movingNodeId: string | null;
  readonly multiSelectedIds: readonly string[];
  readonly insertionPoint: IInsertionPoint | null;
  readonly inspecting: boolean;
  readonly dirty: boolean;
  readonly saveFailure: string | null;
  readonly savedCount: number;
  readonly views: Readonly<Record<string, unknown>>;
}

export const IDLE_EDITING_STATE: IEditingState = {
  kind: 'pages',
  pageName: null,
  target: null,
  draftId: null,
  revision: null,
  seq: 1,
  doc: null,
  selectedNodeId: null,
  hoveredNodeId: null,
  selectionStamp: 0,
  selectedSlot: null,
  declaredSlots: [],
  multiSelectedIds: [],
  insertionPoint: null,
  movingNodeId: null,
  inspecting: true,
  dirty: false,
  saveFailure: null,
  savedCount: 0,
  views: {},
};

export interface IOpenDocumentOptions {
  readonly pageName: string;
  readonly doc: IPageDoc;
  readonly kind: TContentKind;
  readonly target: IContentMutationTarget | null;
  readonly draftId: string | null;
  readonly revision: number | null;
  readonly seq: number;
}

/** Shared pointer-pruning helpers keeping session state consistent after tree mutations and undo/redo. */
export class EditingStateGuards {
  static opened(state: IEditingState, options: IOpenDocumentOptions): IEditingState {
    return {
      ...state,
      kind: options.kind,
      pageName: options.pageName,
      target: options.target ? { ...options.target } : null,
      draftId: options.draftId,
      revision: options.revision,
      seq: options.seq,
      doc: options.doc,
      selectedNodeId: options.doc.id,
      hoveredNodeId: null,
      selectionStamp: state.selectionStamp + 1,
      selectedSlot: null,
      declaredSlots: [],
      multiSelectedIds: [],
      insertionPoint: null,
      movingNodeId: null,
      dirty: false,
      saveFailure: null,
      savedCount: 0,
    };
  }

  static hasNodeOrOwner(doc: IPageDoc, id: string | null): boolean {
    return Boolean(id && PageTreeOps.findNode(doc, unitOwnerOf(id) ?? id));
  }

  static prunePointers(
    state: IEditingState,
    doc: IPageDoc,
    rest: Partial<IEditingState> = {},
  ): Pick<IEditingState, 'multiSelectedIds' | 'hoveredNodeId' | 'selectedSlot' | 'movingNodeId'> {
    const candidateMulti = rest.multiSelectedIds ?? state.multiSelectedIds;
    const candidateSlot = rest.selectedSlot !== undefined ? rest.selectedSlot : state.selectedSlot;
    const candidateMoving = rest.movingNodeId !== undefined ? rest.movingNodeId : state.movingNodeId;
    return {
      multiSelectedIds: candidateMulti.filter((node) => PageTreeOps.findNode(doc, node) !== null),
      hoveredNodeId: EditingStateGuards.hasNodeOrOwner(doc, state.hoveredNodeId) ? state.hoveredNodeId : null,
      selectedSlot: candidateSlot && PageTreeOps.findNode(doc, candidateSlot.parentId) ? candidateSlot : null,
      movingNodeId: candidateMoving && PageTreeOps.findNode(doc, candidateMoving) ? candidateMoving : null,
    };
  }
}
