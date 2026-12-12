// URL and browser-history synchronization for AddressWorkspace.
import type { IRouter } from '@mosetta/runtime/client';
import {
  DRAFT_PARAM,
  OPEN_PARAM,
  REVISION_PARAM,
  SCOPE_PARAM,
  TOOL_PARAM,
  TOOL_STATE_PARAM,
  TREE_PARAM,
  WORKBENCH_NODE_PARAM,
  WorkbenchAddress,
} from './workbenchAddress';
import type { IEditorAddress, IOpenDoc, IToolAddress } from './workbenchAddress';
import { TREE_WIDTH_DEFAULT, WorkspaceStorage } from './workspaceStorage';

export interface IAddressRecordSnapshot {
  readonly push: boolean;
  readonly frontDoc: IOpenDoc;
  readonly openDocs: readonly IOpenDoc[];
  readonly treeWidth: number | undefined;
  readonly tool: IToolAddress | undefined;
  readonly nodeId?: string;
}

/** The minimal query encoder of @mosetta/runtime: the address stays readable. */
function queryText(part: string): string {
  return encodeURIComponent(part)
    .replace(/%2C/gi, ',')
    .replace(/%3A/gi, ':')
    .replace(/%3B/gi, ';')
    .replace(/%40/gi, '@')
    .replace(/%2F/gi, '/')
    .replace(/%7E/gi, '~');
}

/** A history entry the client router made — its pops are the router's, not ours. */
const isRouterEntry = (state: unknown): boolean => typeof state === 'object' && state !== null && 'mosetta' in state;

export interface IWorkspaceAddressSyncOptions {
  readonly host: Window & typeof globalThis;
  readonly base: string;
  readonly router: IRouter | null;
  readonly storage: WorkspaceStorage;
}

/** Synchronizes open editor tabs, active document, tree width, and tool state with the browser URL and router. */
export class WorkspaceAddressSync {
  private readonly host: Window & typeof globalThis;

  private readonly base: string;

  private readonly router: IRouter | null;

  private readonly storage: WorkspaceStorage;

  constructor(options: IWorkspaceAddressSyncOptions) {
    this.host = options.host;
    this.base = options.base;
    this.router = options.router;
    this.storage = options.storage;
  }

  /** Parses the current browser URL as an editor address, restoring remembered tabs if `?open=` is absent. */
  readInitialAddress(): IEditorAddress | null {
    const address = this.parseCurrent();
    if (!address) return null;
    const open = address.open.length > 0 ? address.open : this.storage.readRememberedTabs();
    return { ...address, open };
  }

  /** Subscribes to non-router `popstate` events and forwards editor addresses to `onLocate`. */
  attach(onLocate: (address: IEditorAddress) => void): () => void {
    const onPopState = (event: PopStateEvent): void => {
      if (isRouterEntry(event.state)) return;
      const address = this.parseCurrent();
      if (address) onLocate(address);
    };
    this.host.addEventListener('popstate', onPopState);
    return () => this.host.removeEventListener('popstate', onPopState);
  }

  /** Navigates to another page of the workbench, preserving the selected scope parameter. */
  moveTo(pathname: string): void {
    const scope = new this.host.URLSearchParams(this.host.location.search).get(SCOPE_PARAM) ?? 'common';
    const href = WorkbenchAddress.scopeHref(pathname, scope);
    const fallback = (): void => this.host.location.assign(href);
    if (!this.router) {
      fallback();
      return;
    }
    void this.router.navigate(href).then((taken) => {
      if (!taken) fallback();
    });
  }

  /** Mirrors current workspace state into the address bar (or navigates into the editor when outside it). */
  record(snapshot: IAddressRecordSnapshot): void {
    const url = new this.host.URL(this.host.location.href);
    const params = new this.host.URLSearchParams(url.search);
    for (const owned of [OPEN_PARAM, DRAFT_PARAM, REVISION_PARAM, TREE_PARAM, TOOL_PARAM, TOOL_STATE_PARAM, WORKBENCH_NODE_PARAM]) params.delete(owned);
    const onEditor = WorkbenchAddress.parseEditorAddress(url.pathname, this.base, params) !== null;
    if (!onEditor) {
      this.recordFromOutsideEditor(snapshot);
      return;
    }
    const { pathname, version } = WorkbenchAddress.pathOfView(this.base, { view: 'editor', ...snapshot.frontDoc });
    for (const [name, value] of Object.entries(version)) params.set(name, value);
    if (snapshot.nodeId) params.set(WORKBENCH_NODE_PARAM, snapshot.nodeId);
    const open = WorkbenchAddress.serializeOpenDocs(snapshot.openDocs);
    if (open !== null) params.set(OPEN_PARAM, open);
    this.storage.rememberTabs(open);
    if (snapshot.treeWidth !== undefined && snapshot.treeWidth !== TREE_WIDTH_DEFAULT) params.set(TREE_PARAM, String(snapshot.treeWidth));
    if (snapshot.tool) {
      params.set(TOOL_PARAM, snapshot.tool.tool);
      if (snapshot.tool.state) params.set(TOOL_STATE_PARAM, snapshot.tool.state);
    }
    url.pathname = pathname;
    url.search = [...params].map(([key, item]) => `${queryText(key)}=${queryText(item)}`).join('&');
    if (url.href === this.host.location.href) return;
    this.commitUrl(url.href, snapshot.push);
  }

  private parseCurrent(): IEditorAddress | null {
    return WorkbenchAddress.parseEditorAddress(this.host.location.pathname, this.base, new this.host.URLSearchParams(this.host.location.search));
  }

  private recordFromOutsideEditor(snapshot: IAddressRecordSnapshot): void {
    if (!snapshot.push) return;
    const { pathname, version } = WorkbenchAddress.pathOfView(this.base, { view: 'editor', ...snapshot.frontDoc });
    const query = new this.host.URLSearchParams(version).toString();
    this.storage.rememberTabs(WorkbenchAddress.serializeOpenDocs(snapshot.openDocs));
    this.moveTo(query ? `${pathname}?${query}` : pathname);
  }

  private commitUrl(href: string, push: boolean): void {
    const write = (): void => {
      try {
        if (push) this.host.history.pushState(null, '', href);
        else this.host.history.replaceState(this.host.history.state, '', href);
      } catch {
        // safe: browsers throttle history writes (e.g. Safari 100/30s); address catches up on the next change
      }
    };
    if (!this.router) {
      write();
      return;
    }
    void this.router.navigate(href, { shallow: true, replace: !push, scroll: false }).then((taken) => {
      if (!taken) write();
    });
  }
}
