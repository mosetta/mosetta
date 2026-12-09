// Layer 2 editing session invariants:
// - `retireSelection()` clears selection without bumping `selectionStamp` (so background retirement
//   never steals the inspector's `hub.selection` anchor).
// - Selection, multi-select, slot selection, insertion-point, and move modes are mutually exclusive
//   (see `EditingSelectionOps`); read-only revision views (`revision !== null`) block tree mutations.
// - Autosave callers bind the target session at send time, and `markSaved(saved, seq)` keeps `dirty`
//   true if newer local edits superseded `saved`; publish strips draft-only fields (`history`/`redo`/`seq`).
import { SingleDiToken } from '@mosetta/di';
import type { IBlueprintNodeDoc, IPageAction, IPageDoc, IPageMeta, IPageMetaWords, IPrefabField, TContentKind } from './model';
import type { IContentMutationTarget } from './mutations';
import { EditingClipboard, EditingHistory } from './editingClipboard';
import { EditingSelectionOps } from './editingSelection';
import { PageTreeOps } from './editingTree';
import { EditingStateGuards, IDLE_EDITING_STATE } from './editingTypes';
import type { IEditingState, IInsertionPoint, ISelectedSlot } from './editingTypes';

export class EditingSession {
  private state: IEditingState = IDLE_EDITING_STATE;

  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly snapshot = (): IEditingState => this.state;

  private set(next: IEditingState): void {
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  private applyState(next: IEditingState | null): void {
    if (next) this.set(next);
  }

  openPage(
    ...args: [pageName: string, draftId: string, doc: IPageDoc, kind?: TContentKind, target?: IContentMutationTarget | null]
  ): void {
    const [pageName, draftId, doc, kind = 'pages', target = null] = args;
    this.set(EditingStateGuards.opened(this.state, { pageName, doc, kind, target, draftId, revision: null, seq: doc.seq ?? 1 }));
  }

  openRevision(
    ...args: [pageName: string, revision: number, doc: IPageDoc, kind?: TContentKind, target?: IContentMutationTarget | null]
  ): void {
    const [pageName, revision, doc, kind = 'pages', target = null] = args;
    this.set(EditingStateGuards.opened(this.state, { pageName, doc, kind, target, draftId: null, revision, seq: 1 }));
  }

  closePage(): void {
    this.set(IDLE_EDITING_STATE);
  }

  selectNode(id: string | null): void {
    this.applyState(EditingSelectionOps.selectNode(this.state, id));
  }

  hoverNode(id: string | null): void {
    this.applyState(EditingSelectionOps.hoverNode(this.state, id));
  }

  retireSelection(): void {
    this.applyState(EditingSelectionOps.retireSelection(this.state));
  }

  selectSlot(parentId: string, slot: string): void {
    this.applyState(EditingSelectionOps.selectSlot(this.state, parentId, slot));
  }

  toggleMultiSelect(id: string): void {
    this.applyState(EditingSelectionOps.toggleMultiSelect(this.state, id));
  }

  toggleMultiSelectSlot(parentId: string, slot: string): void {
    this.applyState(EditingSelectionOps.toggleMultiSelectSlot(this.state, parentId, slot));
  }

  setDeclaredSlots(slots: readonly ISelectedSlot[]): void {
    this.applyState(EditingSelectionOps.setDeclaredSlots(this.state, slots));
  }

  startMove(id: string): void {
    this.applyState(EditingSelectionOps.startMove(this.state, id));
  }

  cancelMove(): void {
    if (this.state.movingNodeId !== null) this.set({ ...this.state, movingNodeId: null });
  }

  commitMove(parentId: string, slot: string, index: number): void {
    const { doc, movingNodeId } = this.state;
    if (!doc || !movingNodeId) return;
    const next = PageTreeOps.moveNode({ doc, id: movingNodeId, parentId, slot, index });
    if (!next) {
      this.set({ ...this.state, movingNodeId: null });
      return;
    }
    this.mutate({ type: 'move', nodeId: movingNodeId }, next, { movingNodeId: null, selectedNodeId: movingNodeId });
  }

  setInspecting(inspecting: boolean): void {
    this.set({ ...this.state, inspecting, ...(inspecting ? {} : { insertionPoint: null }) });
  }

  setInsertionPoint(point: IInsertionPoint | null): void {
    this.applyState(EditingSelectionOps.setInsertionPoint(this.state, point));
  }

  private mutate(action: IPageAction, next: IPageDoc, rest: Partial<IEditingState> = {}): void {
    const { doc, revision } = this.state;
    if (!doc || revision !== null) return;
    const recorded = PageTreeOps.recordAction(doc, action, next);
    this.set({
      ...this.state,
      ...rest,
      doc: recorded,
      ...EditingStateGuards.prunePointers(this.state, recorded, rest),
      dirty: true,
    });
  }

  updateNodeSettings(id: string, patch: Record<string, unknown>): void {
    if (!this.state.doc) return;
    this.mutate({ type: 'settings', nodeId: id }, PageTreeOps.updateNodeSettings(this.state.doc, id, patch));
  }

  updateNodesSettings(patches: readonly { readonly nodeId: string; readonly patch: Record<string, unknown> }[]): void {
    const { doc } = this.state;
    if (!doc || !patches.length) return;
    const next = patches.reduce((acc, { nodeId, patch }) => PageTreeOps.updateNodeSettings(acc, nodeId, patch), doc);
    this.mutate({ type: 'settings', nodeId: patches[0].nodeId }, next);
  }

  setPageMeta(patch: Partial<IPageMeta>): void {
    const { doc } = this.state;
    if (!doc) return;
    this.mutate({ type: 'settings', nodeId: doc.id }, PageTreeOps.withMeta(doc, PageTreeOps.mergeMeta(doc.meta ?? {}, patch)));
  }

  setPageMetaWords(byLang: Readonly<Record<string, IPageMetaWords>>): void {
    const { doc } = this.state;
    if (!doc || !Object.keys(byLang).length) return;
    this.mutate({ type: 'settings', nodeId: doc.id }, PageTreeOps.withMeta(doc, PageTreeOps.mergeMetaWords(doc.meta ?? {}, byLang)));
  }

  setPrefabFields(fields: readonly IPrefabField[]): void {
    const { doc } = this.state;
    if (!doc) return;
    const { fields: _old, ...rest } = doc;
    this.mutate({ type: 'settings', nodeId: doc.id }, fields.length ? { ...rest, fields } : rest);
  }

  setPreviewOverride(rules: string | null): void {
    const { doc } = this.state;
    if (!doc || (doc.previewOverride ?? null) === (rules || null)) return;
    const { previewOverride: _old, ...rest } = doc;
    this.mutate({ type: 'settings', nodeId: doc.id }, rules ? { ...rest, previewOverride: rules } : rest);
  }

  setView(name: string, view: unknown): void {
    if (Object.is(this.state.views[name] ?? null, view ?? null)) return;
    const { [name]: old, ...rest } = this.state.views;
    void old;
    this.set({ ...this.state, views: view == null ? rest : { ...rest, [name]: view } });
  }

  setRootReference(reference: string): void {
    const { doc } = this.state;
    if (!doc || doc.reference === reference) return;
    this.mutate({ type: 'settings', nodeId: doc.id }, { ...doc, reference });
  }

  upgradeNodes(changes: readonly { readonly nodeId: string; readonly reference: string; readonly settings: Record<string, unknown> }[]): void {
    const { doc, revision } = this.state;
    if (!doc || !changes.length || revision !== null) return;
    const next = changes.reduce(
      (acc, { nodeId, reference, settings }) => PageTreeOps.transformNode(acc, nodeId, (n) => ({ ...n, reference, settings })) as IPageDoc,
      doc,
    );
    this.mutate({ type: 'settings', nodeId: changes[0].nodeId }, next);
  }

  setNodeAutoBind(id: string, on: boolean): void {
    if (!this.state.doc) return;
    this.mutate({ type: 'settings', nodeId: id }, PageTreeOps.setNodeAutoBind(this.state.doc, id, on));
  }

  amendStep(action: IPageAction, patches: readonly { readonly nodeId: string; readonly patch: Record<string, unknown> }[]): boolean {
    const { doc, revision } = this.state;
    if (!doc || !patches.length || revision !== null) return false;
    const last = doc.history?.[doc.history.length - 1]?.action;
    if (!last || last.type !== action.type || last.nodeId !== action.nodeId) {
      this.updateNodesSettings(patches);
      return false;
    }
    const next = patches.reduce((acc, { nodeId, patch }) => PageTreeOps.updateNodeSettings(acc, nodeId, patch), doc);
    this.set({ ...this.state, doc: next, dirty: true });
    return true;
  }

  setNodeSsr(id: string, ssr: boolean | undefined): void {
    if (!this.state.doc) return;
    this.mutate({ type: 'ssr', nodeId: id }, PageTreeOps.setNodeSsr(this.state.doc, id, ssr));
  }

  insertNode(reference: string, settings: Record<string, unknown>): void {
    const { doc, selectedNodeId, insertionPoint } = this.state;
    if (!doc) return;
    const node: IBlueprintNodeDoc = { id: PageTreeOps.nextNodeId(doc), reference, settings, children: [] };
    const parentId = insertionPoint?.parentId ?? selectedNodeId ?? doc.id;
    if (!PageTreeOps.findNode(doc, parentId)) return;
    const at = insertionPoint ? { slot: insertionPoint.slot, index: insertionPoint.index } : undefined;
    this.mutate({ type: 'insert', nodeId: node.id, reference }, PageTreeOps.insertChild(doc, parentId, { child: node, at }), {
      selectedNodeId: node.id,
      insertionPoint: null,
    });
  }

  copySelection(): IBlueprintNodeDoc[] {
    return EditingClipboard.copy(this.state);
  }

  pasteNodes(blocks: readonly IBlueprintNodeDoc[]): void {
    const result = EditingClipboard.paste(this.state, blocks);
    if (result) this.mutate(result.action, result.next, result.patch);
  }

  removeSelection(): void {
    const result = EditingClipboard.cut(this.state);
    if (result) this.mutate(result.action, result.next, result.patch);
  }

  removeNode(id: string): void {
    const { doc, selectedNodeId, insertionPoint } = this.state;
    if (!doc || doc.id === id || !PageTreeOps.findNode(doc, id)) return;
    const next = PageTreeOps.removeNode(doc, id);
    this.mutate({ type: 'remove', nodeId: id }, next, {
      selectedNodeId: selectedNodeId === id ? doc.id : selectedNodeId,
      insertionPoint: insertionPoint && PageTreeOps.findNode(next, insertionPoint.parentId) ? insertionPoint : null,
    });
  }

  undo(): void {
    const next = EditingHistory.undo(this.state.doc);
    if (next) this.restore(next);
  }

  redo(): void {
    const next = EditingHistory.redo(this.state.doc);
    if (next) this.restore(next);
  }

  private restore(next: IPageDoc): void {
    if (this.state.revision !== null) return;
    const { selectedNodeId, insertionPoint } = this.state;
    this.set({
      ...this.state,
      doc: next,
      selectedNodeId: selectedNodeId ? (EditingStateGuards.hasNodeOrOwner(next, selectedNodeId) ? selectedNodeId : next.id) : null,
      ...EditingStateGuards.prunePointers(this.state, next),
      insertionPoint: insertionPoint && PageTreeOps.findNode(next, insertionPoint.parentId) ? insertionPoint : null,
      dirty: true,
    });
  }

  markSaved(saved: IPageDoc, seq: number): void {
    if (!this.state.doc) return;
    this.set({ ...this.state, dirty: saved !== this.state.doc, seq, saveFailure: null, savedCount: this.state.savedCount + 1 });
  }

  markSaveFailed(code: string): void {
    this.set({ ...this.state, saveFailure: code });
  }
}

export const EDITING_SESSION_TOKEN = new SingleDiToken<EditingSession>('@mosetta/content/editing-session');
