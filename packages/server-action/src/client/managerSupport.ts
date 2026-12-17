// Shared types, freshness-window math, and manual mutation handle factory for ServerDataManager.
import type {
  ClientSerializer,
  IServerActionClientCache,
  IServerActionError,
  IServerActionRequest,
  ServerActionExecutor,
} from '../core/core';
import {
  IdleServerData,
  LoadingServerData,
  serverDataOfResult,
} from './serverData';
import type { IManualStart, ServerData } from './serverData';

export interface IEnsureQueryOptions {
  readonly key: string;
  readonly tags: readonly string[];
  readonly request: IServerActionRequest;
  readonly customSerializer?: ClientSerializer;
  readonly clientCache?: IServerActionClientCache;
}

export interface ICreateManualOptions {
  readonly fullId: string;
  readonly actionName: string;
  readonly invalidates: readonly string[];
  readonly customSerializer?: ClientSerializer;
  /** where each call comes from (blockOrigin), read when it starts — a mounted block can change pages */
  readonly originOf?: () => string | null;
}

export interface ICallOptions {
  readonly fullId: string;
  readonly actionName: string;
  readonly input: unknown;
  readonly invalidates: readonly string[];
  readonly customSerializer?: ClientSerializer;
  /** where the call comes from (blockOrigin) */
  readonly origin?: string | null;
}

/** the hook-facing subscription surface — same shape for query entries and manual handles */
export interface IServerDataHandle<TOut, TIn = unknown> {
  subscribe(listener: () => void): () => void;
  snapshot(): ServerData<TOut, TIn>;
}

export interface ICacheWindows {
  readonly expiresAt: number | null;
  readonly staleUntil: number | null;
}

export interface IQueryEntry {
  readonly fullId: string;
  readonly actionName: string;
  readonly tags: readonly string[];
  readonly listeners: Set<() => void>;
  current: ServerData<unknown>;
  inflight: Promise<void> | null;
  controller: AbortController | null;
  generation: number;
  invalidated: boolean;
  clientCache: IServerActionClientCache | null;
  expiresAt: number | null;
  staleUntil: number | null;
  run(options?: { readonly clearStale?: boolean }): void;
}

export interface ISeedEntry {
  readonly data: ServerData<unknown>;
  readonly clientCache?: IServerActionClientCache;
}

export function isUnauthorizedActionError(error: IServerActionError | undefined): boolean {
  if (!error) return false;
  return error.code === 'SERVER_ACTION_UNAUTHORIZED' || error.code === 'SERVER_ACTION_HTTP_401' || error.status === 401;
}

export function computeClientCacheWindows(nowMs: number, policy: IServerActionClientCache | null): ICacheWindows {
  if (!policy || !(policy.ttlSec > 0)) return { expiresAt: null, staleUntil: null };
  const expiresAt = nowMs + policy.ttlSec * 1000;
  const swrMs = policy.swrSec && policy.swrSec > 0 ? policy.swrSec * 1000 : 0;
  return { expiresAt, staleUntil: expiresAt + swrMs };
}

export function applySeedToEntry(entry: IQueryEntry, seed: ISeedEntry, options: { readonly fallbackCache?: IServerActionClientCache; readonly nowMs: number }): void {
  entry.current = seed.data;
  const effectiveCache = seed.clientCache ?? options.fallbackCache ?? null;
  entry.clientCache = effectiveCache;
  if (seed.data.isSuccess() && effectiveCache) {
    const windows = computeClientCacheWindows(options.nowMs, effectiveCache);
    entry.expiresAt = windows.expiresAt;
    entry.staleUntil = windows.staleUntil;
  }
}

export function buildManualHandle<TIn, TOut>(
  executor: ServerActionExecutor,
  options: ICreateManualOptions,
  callbacks: { readonly onInvalidate: (tags: readonly string[]) => void; readonly onUnauthorized: () => void },
): IServerDataHandle<TOut, TIn> {
  const { fullId, actionName, invalidates, customSerializer, originOf } = options;
  const listeners = new Set<() => void>();
  function notify(): void {
    for (const listener of listeners) listener();
  }
  let current: ServerData<TOut, TIn>;
  const start: IManualStart<TIn> = (input) => {
    const origin = originOf?.() ?? null;
    const request: IServerActionRequest = { fullId, actionName, input, ...(origin ? { origin } : {}) };
    const promise = executor
      .executeServerAction<TOut>({ request, requestHash: `${fullId}/${actionName}#manual`, customSerializer })
      .then((result) => {
        current = serverDataOfResult<TOut, TIn>(result, start);
        if (isUnauthorizedActionError(result.error)) callbacks.onUnauthorized();
        else if (!result.error) callbacks.onInvalidate(invalidates);
        notify();
      });
    current = new LoadingServerData<TOut, TIn>(promise, start);
    notify();
  };
  current = new IdleServerData<TOut, TIn>(start);
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => current,
  };
}
