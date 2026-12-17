/**
 * @doc Client navigation
 *
 * `ClientRouter` transitions between pages of the same site without a full document reload. On
 * navigation it fetches the target route with `?__mosetta_doc=1` (`DOCUMENT_QUERY_PARAM`),
 * verifies that the response belongs to the same realm, prepares all required tile modules and
 * stylesheets via `holder.prepare()`, and swaps the active page document in `PageManager`. Any
 * network, realm-mismatch, or preparation failure degrades cleanly to a full browser load.
 *
 * History ownership is keyed by `history.state.mosetta` (`{ seq, pattern }`): `popstate` events
 * carrying foreign state are ignored so host-app or third-party history entries are never hijacked.
 * Passing `{ shallow: true }` re-matches the current page pattern against the new URL and updates
 * `route` without fetching a new document.
 *
 * After swapping pages, `RouterHeadSync` updates title/description/language metadata and sweeps
 * stale `seo:*` tags plus `styler:*`, `theme:*`, and `theme-fonts:*` tags whose owning node IDs
 * left the tree. Because rendered nodes are keyed by `id@reference`, shared prefabs (headers,
 * sidebars, layouts) keep their DOM elements and React state intact across page transitions.
 */
import { variantEnvelope } from '../variants';
import { DOCUMENT_QUERY_PARAM } from '@mosetta/core/internal';
import type { PageManager } from './pageManager';
import type { IHeadWriter } from './headWriter';
import type { ITilesHolder } from './tokens';
import { RouterHeadSync } from './routerHost';
import type { IPageDocument, IRouterHost } from './routerHost';
import { addressOf, isRouterState, rerouteOf, sameRealm } from './routerContract';
import type { INavigateOptions, IRouter, IRouterSnapshot, IRouterState } from './routerContract';

export { browserRouterHost, RouterHeadSync } from './routerHost';
export type { IDocumentWords, IHeadTagOfDocument, IPageDocument, IRouterHost } from './routerHost';
export { InertRouter, rerouteOf, ROUTER_TOKEN } from './routerContract';
export type { INavigateOptions, IRouter, IRouterSnapshot } from './routerContract';

export interface IClientRouterOptions {
  readonly host: IRouterHost;
  readonly manager: PageManager;
  readonly holder: ITilesHolder;
  readonly head: IHeadWriter;
}

const LOOK_PARAM = 'previewOverride';

interface IMoveHow {
  readonly history: 'push' | 'replace' | 'none';
  readonly scroll: 'top' | 'keep' | { readonly x: number; readonly y: number };
}

/**
 * Client-side page router: fetches target page JSON documents, readies modules/CSS,
 * updates history/head/scroll, and falls back to full navigation when crossing realms.
 */
export class ClientRouter implements IRouter {
  readonly active = true;

  private readonly host: IRouterHost;

  private readonly manager: PageManager;

  private readonly holder: ITilesHolder;

  private readonly headSync: RouterHeadSync;

  private readonly listeners = new Set<() => void>();

  private seq = 0;

  private pending = false;

  private href: string;

  private ownSeq: number | null = null;

  private readonly scrolls = new Map<number, { x: number; y: number }>();

  private snap: IRouterSnapshot;

  constructor(
    ...args:
      | [options: IClientRouterOptions]
      | [host: IRouterHost, manager: PageManager, holder: ITilesHolder, head: IHeadWriter]
  ) {
    const resolved: IClientRouterOptions = args.length === 1
      ? args[0]
      : { host: args[0], manager: args[1], holder: args[2], head: args[3] };
    this.host = resolved.host;
    this.manager = resolved.manager;
    this.holder = resolved.holder;
    this.headSync = new RouterHeadSync(resolved.host, resolved.head);
    this.href = addressOf(new URL(this.host.href()));
    this.snap = { pending: false, href: this.href };
  }

  attach(): () => void {
    const state = this.host.state();
    if (!isRouterState(state)) {
      const current = this.manager.getCurrentPage() as IPageDocument;
      this.host.replaceState({ mosetta: { seq: this.seq, ...(current.route?.pattern !== undefined ? { pattern: current.route.pattern } : {}) } }, this.href);
      this.ownSeq = this.seq;
    } else {
      this.ownSeq = state.mosetta.seq;
    }
    return this.host.onPopState((nextState) => this.onPopState(nextState));
  }

  snapshot(): IRouterSnapshot {
    return this.snap;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  back(): void {
    this.host.back();
  }

  async navigate(href: string, options: INavigateOptions = {}): Promise<boolean> {
    const target = new URL(href, this.host.href());
    if (target.origin !== this.host.origin()) return false;
    const look = new URL(this.host.href()).searchParams.get(LOOK_PARAM);
    if (look !== null && !target.searchParams.has(LOOK_PARAM)) target.searchParams.set(LOOK_PARAM, look);
    const current = this.manager.getCurrentPage() as IPageDocument;
    if (options.shallow) {
      return this.applyShallowMove(current, target, options.replace === true);
    }
    await this.move(target, { history: options.replace ? 'replace' : 'push', scroll: options.scroll !== false ? 'top' : 'keep' });
    return true;
  }

  private applyShallowMove(current: IPageDocument, target: URL, replace: boolean): boolean {
    const route = rerouteOf(current, target);
    if (!route) return false;
    this.rememberScroll();
    this.commit(target, replace, route.pattern);
    this.manager.setCurrentPage({ ...current, route });
    this.notify();
    return true;
  }

  private async move(target: URL, how: IMoveHow): Promise<void> {
    const seq = ++this.seq;
    this.pending = true;
    this.notify();
    const current = this.manager.getCurrentPage() as IPageDocument;

    const next = await this.fetchNextDocument(target);
    if (seq !== this.seq) return;
    if (!next || !next.reference || !sameRealm(current, next)) {
      this.fallbackFullLoad(seq, target);
      return;
    }

    const prepared = await this.prepareNextDocument(next);
    if (seq !== this.seq) return;
    if (!prepared) {
      this.fallbackFullLoad(seq, target);
      return;
    }

    this.applyHistory(target, how.history, next.route?.pattern);
    this.manager.setCurrentPage(next);
    this.headSync.sync(next);
    this.settle(seq);
    this.applyScroll(target, how.scroll);
  }

  private async fetchNextDocument(target: URL): Promise<IPageDocument | null> {
    try {
      // The target document request carries the HttpOnly passport. The gate fills missing
      // assignments in that request, never on hover or after holder.prepare starts loading CSS.
      const page = await this.host.fetchDocument(this.documentUrl(target));
      return page && variantEnvelope(page);
    } catch {
      // fallback: a network or parse failure degrades to a full browser navigation
      return null;
    }
  }

  private async prepareNextDocument(next: IPageDocument): Promise<boolean> {
    try {
      await this.holder.prepare?.(next);
      return true;
    } catch {
      // fallback: a realm preparation failure degrades to a full browser navigation
      return false;
    }
  }

  private fallbackFullLoad(seq: number, target: URL): void {
    this.settle(seq);
    this.host.assign(target.href);
  }

  private settle(seq: number): void {
    if (seq !== this.seq) return;
    this.pending = false;
    this.notify();
  }

  private applyHistory(target: URL, historyMode: IMoveHow['history'], pattern: string | undefined): void {
    if (historyMode !== 'none') {
      this.rememberScroll();
      this.commit(target, historyMode === 'replace', pattern);
      return;
    }
    this.href = addressOf(target);
    const state = this.host.state();
    this.ownSeq = isRouterState(state) ? state.mosetta.seq : null;
  }

  private applyScroll(target: URL, scroll: IMoveHow['scroll']): void {
    if (scroll === 'top') {
      if (!target.hash || !this.host.scrollToHash(target.hash)) this.host.scrollTo(0, 0);
      return;
    }
    if (scroll !== 'keep') this.host.scrollTo(scroll.x, scroll.y);
  }

  private documentUrl(target: URL): string {
    const url = new URL(target.href);
    url.hash = '';
    url.searchParams.set(DOCUMENT_QUERY_PARAM, '1');
    return url.href;
  }

  private commit(target: URL, replace: boolean, pattern: string | undefined): void {
    const state: IRouterState = { mosetta: { seq: this.seq, ...(pattern !== undefined ? { pattern } : {}) } };
    const url = addressOf(target);
    if (replace) this.host.replaceState(state, url);
    else this.host.pushState(state, url);
    this.href = url;
    this.ownSeq = this.seq;
  }

  private rememberScroll(): void {
    if (this.ownSeq !== null) this.scrolls.set(this.ownSeq, this.host.scrollPosition());
  }

  private onPopState(state: unknown): void {
    if (!isRouterState(state)) return;
    this.rememberScroll();
    const target = new URL(this.host.href());
    const scroll = this.scrolls.get(state.mosetta.seq) ?? null;
    const current = this.manager.getCurrentPage() as IPageDocument;
    const samePage = state.mosetta.pattern !== undefined && state.mosetta.pattern === current.route?.pattern;
    const route = samePage ? rerouteOf(current, target) : null;
    if (route) {
      this.seq++;
      this.pending = false;
      this.href = addressOf(target);
      this.ownSeq = state.mosetta.seq;
      this.manager.setCurrentPage({ ...current, route });
      this.notify();
      if (scroll) this.host.scrollTo(scroll.x, scroll.y);
      return;
    }
    void this.move(target, { history: 'none', scroll: scroll ?? 'top' });
  }

  private notify(): void {
    if (this.snap.pending !== this.pending || this.snap.href !== this.href) {
      this.snap = { pending: this.pending, href: this.href };
    }
    for (const listener of [...this.listeners]) listener();
  }
}
