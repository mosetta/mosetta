// Tab lifecycle and session-binding registry backing AddressWorkspace.
import { PageTreeOps, type EditingSessionHub } from '@mosetta/content';
import type { IOpenDoc } from './workbenchAddress';
import { WorkbenchAddress } from './workbenchAddress';
import type { IWorkspaceTab } from './workspaceContract';
import { WorkspaceDocumentLoader } from './workspaceDocumentLoader';
import type { TDocumentLoadFailure } from './workspaceDocumentLoader';
import { WorkspaceStorage } from './workspaceStorage';

export interface ITabRecord {
  readonly id: string;
  wanted: IOpenDoc;
  retired: IOpenDoc[];
  loaded: boolean;
  loading: boolean;
  unsubscribe: () => void;
  revealNodeId?: string;
}

export interface ITabRegistryHost {
  readonly onMissingDoc: (doc: IOpenDoc, reason: TDocumentLoadFailure) => void;
  readonly onNoteRecent: (tab: ITabRecord) => void;
  readonly onTabSettled: () => void;
  readonly onTabChanged: () => void;
  readonly onDropTab: (tab: ITabRecord) => void;
}

/** Owns the list of open editor tabs, activation listeners, and session subscriptions. */
export class WorkspaceTabRegistry {
  readonly tabs: ITabRecord[] = [];

  private readonly activations = new Map<string, Set<() => void>>();

  private counter = 0;

  constructor(
    private readonly hub: EditingSessionHub,
    private readonly loader: WorkspaceDocumentLoader,
    private readonly callbacks: ITabRegistryHost,
  ) {}

  findById(tabId: string | null): ITabRecord | null {
    return tabId ? this.tabs.find((candidate) => candidate.id === tabId) ?? null : null;
  }

  findByDoc(doc: IOpenDoc): ITabRecord | null {
    return this.tabs.find((tab) => WorkbenchAddress.sameDoc(this.docOf(tab), doc))
      ?? this.tabs.find((tab) => tab.retired.some((was) => WorkbenchAddress.sameDoc(was, doc)))
      ?? null;
  }

  docOf(tab: ITabRecord): IOpenDoc {
    const held = this.hub.peek(tab.id)?.snapshot();
    return held?.pageName ? WorkspaceStorage.docOfSession(held) : tab.wanted;
  }

  /** Reveal a node from a Canvas link once the front tab has its document. */
  reveal(tab: ITabRecord | null, nodeId = tab?.revealNodeId): void {
    if (!tab || !nodeId) return;
    const session = this.hub.peek(tab.id);
    const doc = session?.snapshot().doc;
    if (!session || !doc) {
      tab.revealNodeId = nodeId;
      return;
    }
    tab.revealNodeId = undefined;
    if (PageTreeOps.findNode(doc, nodeId)) session.selectNode(nodeId);
  }

  snapshots(): IWorkspaceTab[] {
    return this.tabs.map((tab) => {
      const held = this.hub.peek(tab.id)?.snapshot() ?? null;
      const doc = held?.pageName ? WorkspaceStorage.docOfSession(held) : tab.wanted;
      return { id: tab.id, doc, loading: tab.loading, ...WorkspaceStorage.tabLabelOf(doc, held?.doc ?? null) };
    });
  }

  openTab(doc: IOpenDoc): ITabRecord {
    this.counter += 1;
    const id = `c${this.counter}`;
    const session = this.hub.sessionFor(id);
    const tab: ITabRecord = { id, wanted: doc, retired: [], loaded: false, loading: false, unsubscribe: () => undefined };
    tab.unsubscribe = session.subscribe(() => this.onSessionChange(tab));
    this.tabs.push(tab);
    const snap = session.snapshot();
    if (WorkbenchAddress.sameDoc(WorkspaceStorage.docOfSession(snap), doc) && snap.doc && snap.target) {
      tab.loaded = true;
      this.callbacks.onNoteRecent(tab);
    } else {
      tab.loading = true;
      this.loader.load(tab.wanted, session, {
        onMissing: (reason) => {
          if (!this.tabs.includes(tab)) return;
          this.callbacks.onMissingDoc(tab.wanted, reason);
          this.callbacks.onDropTab(tab);
        },
        onSettled: () => {
          tab.loading = false;
          this.callbacks.onTabSettled();
        },
      });
    }
    return tab;
  }

  removeAt(index: number): ITabRecord {
    const [closed] = this.tabs.splice(index, 1);
    closed.unsubscribe();
    this.activations.delete(closed.id);
    this.hub.retire(closed.id);
    return closed;
  }

  onDidActivate(tabId: string, listener: () => void): () => void {
    let set = this.activations.get(tabId);
    if (!set) {
      set = new Set();
      this.activations.set(tabId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  notifyActivated(tabId: string): void {
    for (const listener of [...(this.activations.get(tabId) ?? [])]) listener();
  }

  private onSessionChange(tab: ITabRecord): void {
    const held = this.hub.peek(tab.id)?.snapshot();
    if (!held) return;
    if (held.pageName && held.doc) {
      const landed = !tab.loaded;
      tab.loaded = true;
      const next = WorkspaceStorage.docOfSession(held);
      if (landed || !WorkbenchAddress.sameDoc(tab.wanted, next)) {
        if (tab.wanted.draftId !== undefined && next.revision !== undefined) tab.retired.push(tab.wanted);
        tab.wanted = next;
        this.callbacks.onNoteRecent(tab);
      }
    } else if (tab.loaded) {
      this.callbacks.onDropTab(tab);
      return;
    }
    this.callbacks.onTabChanged();
  }
}
