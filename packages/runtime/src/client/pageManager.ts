import { DiService, SingleDiToken } from '@mosetta/di';
import type { IBlueprint } from '@mosetta/core';

// moved here from the legacy @mosetta/page package (its node-SSR remainder is deleted) —
// the page manager is a client-runtime concern; the react hook (usePage) lives in the binding
// (@mosetta/react), the manager itself is framework-agnostic.
//
// The page is MUTABLE and observable. Not for navigation — a route change means a new document and
// a new closure — but for LIVE COMPOSITION: the editor's preview swaps the tree under an already
// mounted application instead of reloading the frame around it, and everything the realm has built
// up (loaded modules, the server-action cache, whatever a module holds in state) survives the
// swap. Outside that one use the page is set at birth and never moves.
export abstract class PageManager {
  abstract getCurrentPageImpl(): IBlueprint;

  getCurrentPage(): IBlueprint {
    return this.getCurrentPageImpl();
  }

  /** render this tree from now on; subscribers are told */
  abstract setCurrentPage(page: IBlueprint): void;

  /** the useSyncExternalStore contract — the returned function unsubscribes */
  abstract subscribe(listener: () => void): () => void;
}

export const PAGE_MANAGER_TOKEN = new SingleDiToken<PageManager>('@mosetta/runtime/page-manager');

@DiService(PAGE_MANAGER_TOKEN)
export class DefaultPageManager extends PageManager {
  private readonly listeners = new Set<() => void>();

  constructor(private page: IBlueprint) {
    super();
  }

  getCurrentPageImpl(): IBlueprint {
    return this.page;
  }

  setCurrentPage(page: IBlueprint): void {
    if (page === this.page) return; // snapshots are compared by identity — this would be a lie
    this.page = page;
    for (const listener of [...this.listeners]) listener();
  }

  // an arrow property rather than a method: useSyncExternalStore resubscribes whenever the
  // function it was handed changes identity
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}
