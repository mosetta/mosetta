import { GlobalScope, Scope } from './scope';
import { SingleDiToken } from './tokens';
import type { TAnyDiToken } from './tokens';

interface IImplementationListener {
  readonly scope: Scope;
  readonly callback: () => void;
}

/** Manages reactive per-token listeners and cleans up empty listener buckets on unsubscribe. */
export class DiListenerStore {
  private readonly byToken = new Map<string, Set<IImplementationListener>>();

  subscribe(token: TAnyDiToken, scope: Scope, callback: () => void): () => void {
    const tokenName = SingleDiToken.isSingleToken(token) ? token.singleTokenName : token.multiTokenName;
    let listeners = this.byToken.get(tokenName);

    if (!listeners) {
      listeners = new Set();
      this.byToken.set(tokenName, listeners);
    }

    const listener: IImplementationListener = { scope, callback };
    listeners.add(listener);

    return () => {
      listeners.delete(listener);

      if (listeners.size === 0) {
        this.byToken.delete(tokenName);
      }
    };
  }

  notify(tokenName: string, atScopeId: string | null): void {
    const listeners = this.byToken.get(tokenName);

    if (!listeners) {
      return;
    }

    const globalId = GlobalScope.singleton().scopeId;

    for (const { scope, callback } of [...listeners]) {
      if (atScopeId === null || atScopeId === globalId || scope.isDescendantOf(atScopeId)) {
        callback();
      }
    }
  }

  get bucketCount(): number {
    return this.byToken.size;
  }

  clear(): void {
    this.byToken.clear();
  }
}
