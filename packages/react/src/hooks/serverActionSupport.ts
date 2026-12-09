import { useCallback } from 'react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { PAGE_MANAGER_TOKEN } from '@mosetta/runtime/client';
import type { PageManager } from '@mosetta/runtime/client';
import { fullServerTileId, HostContextCodec } from '@mosetta/server-action/core';
import {
  ensureServerActionClient,
  IdleServerData,
  IServerDataHandle,
  LoadingServerData,
  SERVER_DATA_MANAGER,
  ServerData,
  stableStringify,
} from '@mosetta/server-action/client';
import type { ServerDataManager } from '@mosetta/server-action/client';
import { useComponent, useDi, useDiOptional, useNodeOptional } from '@mosetta/react';
import { ReactBindingError, ServerActionCallError } from '../errors';

const RESOLVED = Promise.resolve();

export interface IServerActionBinding {
  readonly manager: ServerDataManager;
  readonly fullId: string;
  readonly originNow: () => string | null;
}

export interface IActionQueryKeyOptions {
  readonly fullId: string;
  readonly actionName: string;
  readonly input: unknown;
  readonly origin: string | null;
}

/** Merge token-level and hook-level cache/invalidation tags without duplicates. */
export function mergeActionTags(a?: readonly string[], b?: readonly string[]): readonly string[] {
  if (!a?.length) return b ?? [];
  if (!b?.length) return a;
  return [...new Set([...a, ...b])];
}

/** Resolve the block-origin header value for the active page and node id, if any. */
export function resolveBlockOrigin(pages: PageManager | null, nodeId: string | undefined): string | null {
  const pageOrigin = pages ? (pages.getCurrentPage() as { origin?: string }).origin : null;
  return HostContextCodec.blockOrigin(pageOrigin, nodeId);
}

/** Build the cache key for a server action query scoped by tile id, action, input, and block origin. */
export function buildActionQueryKey({ fullId, actionName, input, origin }: IActionQueryKeyOptions): string {
  return `${fullId}/${actionName}#${stableStringify(input)}${origin ? `@${origin}` : ''}`;
}

/**
 * Create a fresh per-hook SSR stub handle (never a module-level singleton to avoid cross-request leaks).
 */
export function createServerStubHandle<TIn, TOut>(isManual: boolean): IServerDataHandle<TOut, TIn> {
  const snapshot: ServerData<TOut, TIn> = isManual
    ? new IdleServerData<TOut, TIn>(() => {
      throw new ReactBindingError({
        appErrorType: 'REACT_SERVER_ACTION_MANUAL_SSR',
        message: 'cannot start a manual server action during server render',
      });
    })
    : new LoadingServerData<TOut, TIn>(RESOLVED);
  return { subscribe: () => () => {}, snapshot: () => snapshot };
}

/**
 * Create a safe preview-mode stub handle that prevents server actions from firing against
 * live backends inside palette or canvas previews unless explicitly opted in via `allowInPreview`.
 */
export function createPreviewBlockedHandle<TIn, TOut>(actionName: string): IServerDataHandle<TOut, TIn> {
  const snapshot: ServerData<TOut, TIn> = new IdleServerData<TOut, TIn>(() => {
    throw new ServerActionCallError(
      'PREVIEW_BLOCKED',
      `Server action "${actionName}" is blocked in preview mode. Provide local preview data via useIsPreviewMode() or pass allowInPreview: true for safe read-only queries.`,
    );
  });
  return { subscribe: () => () => {}, snapshot: () => snapshot };
}

/**
 * Shared lazy wiring for all server-action hooks: ensures the server-action client slice is
 * registered in DI, resolves the server tile id, and exposes a live block-origin reader.
 */
export function useServerActionBinding(serverModuleName?: string): IServerActionBinding {
  const di = useDi(DI_CONTAINER_TOKEN);
  ensureServerActionClient(di);
  const manager = useDi(SERVER_DATA_MANAGER);
  const { reference } = useComponent();
  const pages = useDiOptional(PAGE_MANAGER_TOKEN);
  const nodeId = useNodeOptional()?.id;

  const fullId = fullServerTileId({
    namespace: reference.namespace,
    version: reference.version,
    name: serverModuleName ?? reference.name,
  });

  const originNow = useCallback(
    (): string | null => resolveBlockOrigin(pages, nodeId),
    [pages, nodeId],
  );

  return { manager, fullId, originNow };
}
