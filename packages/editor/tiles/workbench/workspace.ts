// The WORKSPACE: the editor page's state as one service — open tabs, the front tab, tree column
// visibility and widths, and bidirectional synchronization with the browser address bar.
import type { DiContainer } from '@mosetta/di';
import type { TContentKind, EditingSessionHub } from '@mosetta/content';
import type { ITileReference } from '@mosetta/core';
import type { IRouter } from '@mosetta/runtime/client';
import { noticesOf } from '../content/editingNotices';
import { RecentDocumentsStore } from './recent';
import { WorkbenchAddress } from './workbenchAddress';
import type { IEditorAddress, IOpenDoc, IToolAddress } from './workbenchAddress';
import { WorkspaceAddressSync } from './workspaceAddressSync';
import { Workspace } from './workspaceContract';
import type { IWorkspaceState } from './workspaceContract';
import { WorkspaceDocumentLoader } from './workspaceDocumentLoader';
import { TREE_SHOWN_KEY, TREE_WIDTH_DEFAULT, WorkspaceStorage } from './workspaceStorage';
import { WorkspaceTabRegistry } from './workspaceTabRegistry';
import type { ITabRecord } from './workspaceTabRegistry';

export { Workspace, WORKSPACE_TOKEN } from './workspaceContract';
export type { IWorkspaceState, IWorkspaceTab } from './workspaceContract';
export { TREE_WIDTH_MAX, TREE_WIDTH_MIN } from './workspaceStorage';

export interface IAddressWorkspaceOptions {
  readonly di: DiContainer;
  readonly hub: EditingSessionHub;
  readonly reference: ITileReference;
  readonly host: Window & typeof globalThis;
  readonly base: string;
  readonly router: IRouter | null;
}

/** Address-backed workbench tab manager orchestrating editing sessions, storage preferences, and URL sync. */
export class AddressWorkspace extends Workspace {
  readonly base: string;

  private readonly storage: WorkspaceStorage;

  private readonly addressSync: WorkspaceAddressSync;

  private readonly loader: WorkspaceDocumentLoader;

  private readonly registry: WorkspaceTabRegistry;

  private readonly listeners = new Set<() => void>();

  private readonly treeWidths: Map<string, number>;

  private readonly tools = new Map<string, IToolAddress>();

  private front: string | null = null;

  private treeShown: boolean;

  private picker: TContentKind | null = null;

  private state: IWorkspaceState | null = null;

  constructor(private readonly options: IAddressWorkspaceOptions) {
    super();
    this.base = options.base;
    this.storage = new WorkspaceStorage(options.host);
    this.addressSync = new WorkspaceAddressSync({ host: options.host, base: options.base, router: options.router, storage: this.storage });
    this.loader = new WorkspaceDocumentLoader(options.di, options.reference);
    this.registry = new WorkspaceTabRegistry(options.hub, this.loader, {
      onMissingDoc: (doc, reason) => {
        if (reason === 'document') this.forget(doc, true);
        else if (reason === 'draft') noticesOf(options.di)?.show('refuse', 'This draft is no longer available. Open another version from the list.');
      },
      onNoteRecent: (tab) => this.noteRecent(tab),
      onTabSettled: () => {
        this.focusFront();
        this.registry.reveal(this.registry.findById(this.front));
        this.record(false);
        this.emit();
      },
      onTabChanged: () => {
        this.record(false);
        this.emit();
      },
      onDropTab: (tab) => {
        if (this.registry.tabs.includes(tab)) this.close(tab.id);
      },
    });
    this.treeShown = this.storage.readFlag(TREE_SHOWN_KEY, true);
    this.treeWidths = this.storage.readWidths();
    const initial = this.addressSync.readInitialAddress();
    if (initial) this.locate(initial);
  }

  attach(): () => void {
    return this.addressSync.attach((address) => this.locate(address));
  }

  readonly snapshot = (): IWorkspaceState => {
    if (!this.state) {
      this.state = {
        front: this.front,
        treeShown: this.treeShown,
        treeWidth: this.treeWidthOfFront(),
        picker: this.picker,
        tabs: this.registry.snapshots(),
      };
    }
    return this.state;
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  go(view: 'home' | TContentKind): void {
    this.picker = null;
    this.emit();
    const { pathname } = WorkbenchAddress.pathOfView(this.base, view === 'home' ? { view: 'home' } : { view: 'list', kind: view });
    this.addressSync.moveTo(pathname);
  }

  open(doc: IOpenDoc, nodeId?: string): void {
    this.picker = null;
    if (WorkbenchAddress.isUnversioned(doc)) {
      this.resolveVersion(doc, nodeId);
      return;
    }
    this.openVersion(doc, nodeId);
    this.record(true);
    this.emit();
  }

  activate(tabId: string): void {
    const tab = this.registry.findById(tabId);
    if (!tab) return;
    this.bringFront(tab);
    this.record(true);
    this.emit();
  }

  close(tabId: string): void {
    const at = this.registry.tabs.findIndex((tab) => tab.id === tabId);
    if (at < 0) return;
    const closed = this.registry.removeAt(at);
    if (this.front === closed.id) {
      const next = this.registry.tabs[at] ?? this.registry.tabs[at - 1] ?? null;
      this.front = next?.id ?? null;
      if (!next) {
        this.picker = null;
        this.storage.rememberTabs(null);
        this.emit();
        this.go(closed.wanted.kind);
        return;
      }
      this.focusFront();
      this.record(true);
    } else {
      this.record(false);
    }
    this.emit();
  }

  setTreeShown(shown: boolean): void {
    this.treeShown = shown;
    this.storage.writeFlag(TREE_SHOWN_KEY, shown);
    this.emit();
  }

  setTreeWidth(width: number): void {
    const key = this.frontDocKey();
    const fitted = WorkspaceStorage.treeWidthOf(Math.round(width));
    if (!key || fitted === null) return;
    this.treeWidths.set(key, fitted);
    this.storage.writeWidths(this.treeWidths);
    this.record(false);
    this.emit();
  }

  togglePicker(kind: TContentKind): void {
    this.picker = this.picker === kind ? null : kind;
    this.emit();
  }

  closePicker(): void {
    if (this.picker === null) return;
    this.picker = null;
    this.emit();
  }

  onDidActivate(tabId: string, listener: () => void): () => void {
    return this.registry.onDidActivate(tabId, listener);
  }

  focusFront(): void {
    if (this.front && this.registry.findById(this.front)) this.options.hub.focus(this.front);
  }

  forget(doc: Pick<IOpenDoc, 'kind' | 'page'>, tell = false): void {
    const known = RecentDocumentsStore.forget(this.options.host, doc);
    if (tell) {
      const what = known?.title ?? doc.page;
      noticesOf(this.options.di)?.show('refuse', `${doc.kind === 'prefabs' ? 'The prefab' : 'The page'} ${what} is gone${known ? ' — it left the recent list' : ''}`);
    }
  }

  locate(address: IEditorAddress): void {
    for (const doc of address.open) if (!this.registry.findByDoc(doc)) this.registry.openTab(doc);
    const key = WorkspaceStorage.docKeyOf(address.doc);
    if (address.tool) this.tools.set(key, address.tool);
    else this.tools.delete(key);
    const width = address.tree !== null ? WorkspaceStorage.treeWidthOf(address.tree) : null;
    if (width !== null) {
      this.treeWidths.set(key, width);
      this.storage.writeWidths(this.treeWidths);
    }
    if (WorkbenchAddress.isUnversioned(address.doc)) {
      this.resolveVersion(address.doc, address.nodeId);
      return;
    }
    this.openVersion(address.doc, address.nodeId);
    this.record(false);
    this.emit();
  }

  private openVersion(doc: IOpenDoc, nodeId?: string): void {
    const front = this.registry.findByDoc(doc) ?? this.registry.openTab(doc);
    this.bringFront(front);
    this.registry.reveal(front, nodeId);
  }

  toolOf(tabId: string): IToolAddress | null {
    const tab = this.registry.findById(tabId);
    return tab ? this.tools.get(WorkspaceStorage.docKeyOf(this.registry.docOf(tab))) ?? null : null;
  }

  setTool(tabId: string, tool: IToolAddress | null): void {
    const tab = this.registry.findById(tabId);
    if (!tab) return;
    const key = WorkspaceStorage.docKeyOf(this.registry.docOf(tab));
    const was = this.tools.get(key);
    if (tool ? was?.tool === tool.tool && was.state === tool.state : !was) return;
    if (tool) this.tools.set(key, tool);
    else this.tools.delete(key);
    if (this.front === tabId) this.record(false);
  }

  private emit(): void {
    this.state = null;
    for (const listener of [...this.listeners]) listener();
  }

  private bringFront(tab: ITabRecord): void {
    if (this.front === tab.id) return;
    this.front = tab.id;
    this.registry.notifyActivated(tab.id);
    this.focusFront();
  }

  private record(push: boolean): void {
    const front = this.registry.findById(this.front);
    if (!front) return;
    const frontDoc = this.registry.docOf(front);
    const key = WorkspaceStorage.docKeyOf(frontDoc);
    this.addressSync.record({
      push,
      frontDoc,
      openDocs: this.registry.tabs.map((tab) => this.registry.docOf(tab)),
      treeWidth: this.treeWidths.get(key),
      tool: this.tools.get(key),
      nodeId: front.revealNodeId,
    });
  }

  private frontDocKey(): string | null {
    const tab = this.registry.findById(this.front);
    return tab ? WorkspaceStorage.docKeyOf(this.registry.docOf(tab)) : null;
  }

  private treeWidthOfFront(): number {
    const key = this.frontDocKey();
    return (key ? this.treeWidths.get(key) : undefined) ?? TREE_WIDTH_DEFAULT;
  }

  private resolveVersion(doc: IOpenDoc, nodeId?: string): void {
    this.loader.resolveVersion(doc, {
      onResolved: (resolved) => this.open(resolved, nodeId),
      onMissing: (notInListing) => {
        if (notInListing) this.forget(doc, true);
        if (this.registry.tabs.length === 0) this.go(doc.kind);
      },
    });
  }

  private noteRecent(tab: ITabRecord): void {
    const held = this.options.hub.peek(tab.id)?.snapshot();
    const doc = this.registry.docOf(tab);
    const { title } = WorkspaceStorage.tabLabelOf(doc, held?.doc ?? null);
    RecentDocumentsStore.note(this.options.host, { kind: doc.kind, page: doc.page, title, at: Date.now() });
  }
}
