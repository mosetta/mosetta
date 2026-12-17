import { useMemo } from 'react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { PAGE_MANAGER_TOKEN } from '@mosetta/runtime/client';
import { fullServerTileId, ServerActionToken } from '@mosetta/server-action/core';
import { ensureServerActionClient, SERVER_DATA_MANAGER } from '@mosetta/server-action/client';
import { useComponent, useDi, useDiOptional, useNodeOptional } from '@mosetta/react';
import { buildActionQueryKey, resolveBlockOrigin } from './serverActionSupport';

/** Imperative client cache control for invalidating queries or clearing on sign-out/user switch. */
export interface IServerActionCacheControl {
  /** Invalidate all cached queries labeled with any of the given tags. */
  invalidateTags(tags: readonly string[]): void;
  /** Invalidate cached queries for a specific action token (or one exact input when provided). */
  invalidateAction<TIn extends {}, TOut>(token: ServerActionToken<TIn, TOut>, input?: TIn): void;
  /** Hard-clear all cached client server-action entries (e.g. on sign-out). */
  clear(): void;
  /** Update the active user scope; clears all cached entries automatically when the user changes. */
  setUserScope(userId: string | null): void;
}

/**
 * Provides explicit invalidation and auth-scope reset controls for the browser's
 * `ServerDataManager` query cache (`@mosetta/react/server-action`).
 */
export function useServerActionCache(): IServerActionCacheControl {
  const di = useDi(DI_CONTAINER_TOKEN);
  ensureServerActionClient(di);
  const manager = useDi(SERVER_DATA_MANAGER);
  const { reference } = useComponent();
  const pages = useDiOptional(PAGE_MANAGER_TOKEN);
  const nodeId = useNodeOptional()?.id;

  return useMemo<IServerActionCacheControl>(() => ({
    invalidateTags(tags: readonly string[]): void {
      manager.invalidate(tags);
    },
    invalidateAction<TIn extends {}, TOut>(token: ServerActionToken<TIn, TOut>, input?: TIn): void {
      const fullId = fullServerTileId({
        namespace: reference.namespace,
        version: reference.version,
        name: token.serverModuleName ?? reference.name,
      });
      if (arguments.length >= 2) {
        const origin = token.blockContext ? resolveBlockOrigin(pages, nodeId) : null;
        const key = buildActionQueryKey({ fullId, actionName: token.actionName, input, origin });
        manager.invalidateKey(key);
        return;
      }
      manager.invalidateAction(fullId, token.actionName);
    },
    clear(): void {
      manager.clear();
    },
    setUserScope(userId: string | null): void {
      manager.setUserScope(userId);
    },
  }), [manager, reference.namespace, reference.version, reference.name, pages, nodeId]);
}
