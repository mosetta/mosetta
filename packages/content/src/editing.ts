// The client-side EDITING SESSION (stage 5): shared state of "which page draft is
// open, what's selected, what changed" for the workbench's smart widgets. Lives HERE because it
// operates purely on content-model documents — zero react, plain listeners; widgets subscribe via
// useSyncExternalStore. The session never touches the content API: transport stays in the widgets
// (useServerAction), the session is the single source of the draft being edited.
import { DiContainer, SingleDiToken } from '@distrojs/di';
import { IModuleTreeNodeDoc, IPageDoc } from './model';

export interface IEditingState {
  readonly pageName: string | null;
  /** the DRAFT revision being edited (saves target it) */
  readonly rev: number | null;
  readonly doc: IPageDoc | null;
  readonly selectedNodeId: string | null;
  readonly dirty: boolean;
  /** bumped on every successful save — the canvas keys its preview iframe on it (refresh signal) */
  readonly savedCount: number;
}

const IDLE: IEditingState = {
  pageName: null, rev: null, doc: null, selectedNodeId: null, dirty: false, savedCount: 0,
};

// ---- pure immutable tree ops (unit-testable without a session) ----

export function findNodeDoc(root: IModuleTreeNodeDoc, id: string): IModuleTreeNodeDoc | null {
  if (root.id === id) return root;
  for (const child of root.children ?? []) {
    const hit = findNodeDoc(child, id);
    if (hit) return hit;
  }
  return null;
}

/** replace/remove (fn → null) the node with `id`; untouched subtrees keep identity */
function transformNode(
  node: IModuleTreeNodeDoc,
  id: string,
  fn: (n: IModuleTreeNodeDoc) => IModuleTreeNodeDoc | null,
): IModuleTreeNodeDoc | null {
  if (node.id === id) return fn(node);
  let changed = false;
  const children: IModuleTreeNodeDoc[] = [];
  for (const child of node.children ?? []) {
    const next = transformNode(child, id, fn);
    if (next !== child) changed = true;
    if (next) children.push(next);
  }
  return changed ? { ...node, children } : node;
}

export function updateNodeSettingsInDoc(doc: IPageDoc, id: string, patch: Record<string, unknown>): IPageDoc {
  return transformNode(doc, id, (n) => ({ ...n, settings: { ...n.settings, ...patch } })) as IPageDoc;
}

export function insertChildInDoc(doc: IPageDoc, parentId: string, child: IModuleTreeNodeDoc): IPageDoc {
  return transformNode(doc, parentId, (n) => ({ ...n, children: [...(n.children ?? []), child] })) as IPageDoc;
}

// node-level `ssr` flag (SSR epic stage 4): true on the ROOT enables server rendering of the
// page; false on any node opts its whole branch out (cannot be re-enabled deeper — no islands).
// undefined removes the field (keeps stored docs free of noise).
export function setNodeSsrInDoc(doc: IPageDoc, id: string, ssr: boolean | undefined): IPageDoc {
  return transformNode(doc, id, (n) => {
    const next = { ...n } as IModuleTreeNodeDoc & { ssr?: boolean };
    if (ssr === undefined) delete next.ssr;
    else next.ssr = ssr;
    return next;
  }) as IPageDoc;
}

export function removeNodeFromDoc(doc: IPageDoc, id: string): IPageDoc {
  if (doc.id === id) return doc; // the root is the page itself — not removable
  return transformNode(doc, id, () => null) as IPageDoc;
}

/** next `node-<n>` id not colliding with ANY existing id in the doc */
export function nextNodeId(doc: IModuleTreeNodeDoc): string {
  let max = 0;
  (function walk(n: IModuleTreeNodeDoc) {
    const m = /^node-(\d+)$/.exec(n.id);
    if (m) max = Math.max(max, Number(m[1]));
    for (const c of n.children ?? []) walk(c);
  })(doc);
  return `node-${max + 1}`;
}

// ---- the session ----

export class EditingSession {
  private state: IEditingState = IDLE;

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

  /** open a DRAFT revision for editing; the root starts selected (= default insertion target) */
  openPage(pageName: string, rev: number, doc: IPageDoc): void {
    this.set({ pageName, rev, doc, selectedNodeId: doc.id, dirty: false, savedCount: 0 });
  }

  closePage(): void {
    this.set(IDLE);
  }

  selectNode(id: string | null): void {
    if (!this.state.doc) return;
    this.set({ ...this.state, selectedNodeId: id });
  }

  updateNodeSettings(id: string, patch: Record<string, unknown>): void {
    if (!this.state.doc) return;
    this.set({ ...this.state, doc: updateNodeSettingsInDoc(this.state.doc, id, patch), dirty: true });
  }

  /** toggle the node-level ssr flag (root: enable page SSR; deeper: opt the branch out) */
  setNodeSsr(id: string, ssr: boolean | undefined): void {
    if (!this.state.doc) return;
    this.set({ ...this.state, doc: setNodeSsrInDoc(this.state.doc, id, ssr), dirty: true });
  }

  /** insert under the selected node (root when nothing is selected); the new node gets selected */
  insertNode(reference: string, settings: Record<string, unknown>): void {
    const { doc, selectedNodeId } = this.state;
    if (!doc) return;
    const node: IModuleTreeNodeDoc = { id: nextNodeId(doc), reference, settings, children: [] };
    const parentId = selectedNodeId ?? doc.id;
    this.set({ ...this.state, doc: insertChildInDoc(doc, parentId, node), selectedNodeId: node.id, dirty: true });
  }

  removeNode(id: string): void {
    const { doc, selectedNodeId } = this.state;
    if (!doc || doc.id === id) return;
    this.set({
      ...this.state,
      doc: removeNodeFromDoc(doc, id),
      selectedNodeId: selectedNodeId === id ? doc.id : selectedNodeId,
      dirty: true,
    });
  }

  /** a savePageDraft mutation landed ok — the draft on disk now matches the session */
  markSaved(): void {
    if (!this.state.doc) return;
    this.set({ ...this.state, dirty: false, savedCount: this.state.savedCount + 1 });
  }
}

export const EDITING_SESSION_TOKEN = new SingleDiToken<EditingSession>('EDITING_SESSION_TOKEN');

/**
 * Lazily register the session on first use: the workbench's ROOT app belongs to the TARGET app
 * (the editor is injected into its devOnly page) and must not know editor services —
 * whichever widget renders first creates the shared instance.
 */
export function ensureEditingSession(di: DiContainer): EditingSession {
  try {
    return di.getByToken(EDITING_SESSION_TOKEN);
  } catch {
    di.registerValueOfToken(EDITING_SESSION_TOKEN, new EditingSession());
    return di.getByToken(EDITING_SESSION_TOKEN);
  }
}
