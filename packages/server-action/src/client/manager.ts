// ServerDataManager v2: query cache with TTL/SWR client caching, tag & explicit invalidation,
// auth-change reset, and manual (mutation) handles.
import { DiInject, DiService, SingleDiToken } from '@mosetta/di';
import { ServerActionInvariantError } from '../errors';
import {
  ClientSerializer,
  IServerActionClientCache,
  IServerActionRequest,
  IServerActionResult,
  SERVER_ACTION_EXECUTOR_TOKEN,
  ServerActionExecutor,
} from '../core/core';
import { attachAuthResetListeners } from './authReset';
import type { IAuthChangeDetail } from './authReset';
import {
  applySeedToEntry,
  buildManualHandle,
  computeClientCacheWindows,
  isUnauthorizedActionError,
} from './managerSupport';
import type { ICallOptions, ICreateManualOptions, IEnsureQueryOptions, IQueryEntry, ISeedEntry, IServerDataHandle } from './managerSupport';
import { LoadingServerData, ServerData, serverDataOfResult } from './serverData';

export type { ICallOptions, ICreateManualOptions, IEnsureQueryOptions, IServerDataHandle };

export const SERVER_DATA_MANAGER = new SingleDiToken<ServerDataManager>('@mosetta/server-action/data-manager');

@DiService(SERVER_DATA_MANAGER)
export class ServerDataManager {
  private readonly entries = new Map<string, IQueryEntry>();

  private readonly seeds = new Map<string, ISeedEntry>();

  private now: () => number = () => Date.now();

  private userScope: string | null | undefined = undefined;

  private detachAuthListeners: (() => void) | null = null;

  constructor(
    @DiInject(SERVER_ACTION_EXECUTOR_TOKEN)
    private readonly executor: ServerActionExecutor,
  ) {}

  /** Overrides the clock used for `ttlSec` / `swrSec` freshness checks (primarily for deterministic tests). */
  setClock(clock: () => number): void {
    this.now = clock;
  }

  /** Enables automatic browser-side cache resets on auth-change events, cross-tab logout, and bfcache restore. */
  enableBrowserAuthReset(): void {
    if (this.detachAuthListeners) return;
    this.detachAuthListeners = attachAuthResetListeners((detail) => this.handleAuthEvent(detail));
  }

  /** Detaches any browser auth listeners registered by `enableBrowserAuthReset()`. */
  dispose(): void {
    this.detachAuthListeners?.();
    this.detachAuthListeners = null;
  }

  private handleAuthEvent(detail: IAuthChangeDetail | null): void {
    if (detail && 'userId' in detail) {
      const next = detail.userId ?? null;
      if (this.userScope !== undefined && this.userScope === next && next !== null) return;
      this.userScope = next;
    } else {
      this.userScope = null;
    }
    this.clear();
  }

  /** Tracks the active caller scope and automatically clears all cached entries on user switch or sign-out. */
  setUserScope(scope: string | null): void {
    const prev = this.userScope;
    this.userScope = scope;
    if (prev !== undefined && prev !== scope) this.clear();
  }

  /** park a server-computed snapshot for the key; consumed by the first ensureQuery */
  seedQuery(key: string, data: ServerData<unknown>, clientCache?: IServerActionClientCache): void {
    if (!this.entries.has(key)) this.seeds.set(key, { data, clientCache });
  }

  /** Returns the active client cache policy recorded for a query key, if any. */
  clientCacheOf(key: string): IServerActionClientCache | undefined {
    return this.entries.get(key)?.clientCache ?? undefined;
  }

  private refreshIfNeeded(entry: IQueryEntry): void {
    if (entry.inflight) return;
    if (entry.invalidated) {
      entry.run();
      return;
    }
    if (entry.expiresAt === null || !entry.current.isSuccess()) return;
    const ts = this.now();
    if (ts < entry.expiresAt) return;
    if (entry.staleUntil !== null && ts < entry.staleUntil) {
      entry.run();
      return;
    }
    entry.run({ clearStale: true });
  }

  /** Idempotent by key; starts on first read and enforces `ttlSec` / `swrSec` freshness windows. */
  ensureQuery({ key, tags, request, customSerializer, clientCache }: IEnsureQueryOptions): void {
    const existing = this.entries.get(key);
    if (existing) {
      if (clientCache && !existing.clientCache) existing.clientCache = clientCache;
      this.refreshIfNeeded(existing);
      return;
    }
    const entry: IQueryEntry = {
      fullId: request.fullId,
      actionName: request.actionName,
      tags,
      listeners: new Set(),
      current: undefined as unknown as ServerData<unknown>,
      inflight: null,
      controller: null,
      generation: 0,
      invalidated: false,
      clientCache: clientCache ?? null,
      expiresAt: null,
      staleUntil: null,
      run: (runOptions) => this.runEntry(key, entry, { request, customSerializer, clearStale: Boolean(runOptions?.clearStale) }),
    };
    this.entries.set(key, entry);
    const seed = this.seeds.get(key);
    if (seed) {
      this.seeds.delete(key);
      applySeedToEntry(entry, seed, { fallbackCache: clientCache, nowMs: this.now() });
      return;
    }
    entry.run();
  }

  private runEntry(
    key: string,
    entry: IQueryEntry,
    options: { readonly request: IServerActionRequest; readonly customSerializer?: ClientSerializer; readonly clearStale: boolean },
  ): void {
    entry.controller?.abort();
    const gen = ++entry.generation;
    const controller = new AbortController();
    entry.controller = controller;
    entry.invalidated = false;
    const promise = this.executor
      .executeServerAction({ request: options.request, requestHash: key, customSerializer: options.customSerializer, signal: controller.signal })
      .then((result) => {
        if (gen !== entry.generation) return;
        entry.inflight = null;
        entry.controller = null;
        entry.current = serverDataOfResult(result);
        this.applyResultCachePolicy(key, entry, result);
        if (entry.invalidated && entry.listeners.size > 0) entry.run();
        for (const listener of entry.listeners) listener();
      })
      .catch(() => {
        // safe: abort initiated by this manager (supersession, clear, or last-unsubscribe)
      });
    entry.inflight = promise;
    if (options.clearStale || !entry.current || entry.current.isLoading()) {
      entry.current = new LoadingServerData<unknown>(promise);
    }
  }

  private applyResultCachePolicy(key: string, entry: IQueryEntry, result: IServerActionResult<unknown>): void {
    if (result.error) {
      entry.expiresAt = null;
      entry.staleUntil = null;
      if (isUnauthorizedActionError(result.error)) this.clearOtherEntries(key);
      return;
    }
    const effective = result.clientCache ?? entry.clientCache;
    entry.clientCache = effective;
    const windows = computeClientCacheWindows(this.now(), effective);
    entry.expiresAt = windows.expiresAt;
    entry.staleUntil = windows.staleUntil;
  }

  subscribe(key: string, listener: () => void): () => void {
    const entry = this.entries.get(key);
    if (!entry) return () => {};
    entry.listeners.add(listener);
    this.refreshIfNeeded(entry);
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0 && entry.inflight) {
        entry.generation += 1;
        entry.controller?.abort();
        entry.controller = null;
        entry.inflight = null;
        entry.invalidated = true;
      }
    };
  }

  snapshot<TOut>(key: string): ServerData<TOut> {
    const entry = this.entries.get(key);
    if (!entry) {
      throw new ServerActionInvariantError(
        'SERVER_ACTION_QUERY_NOT_ENSURED',
        `server-action query ${key} was not ensured before read`,
        { status: 500, exposure: 'internal' },
      );
    }
    return entry.current as ServerData<TOut>;
  }

  /** True while any tracked query has a request in flight. */
  hasInflight(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.inflight) return true;
    }
    return false;
  }

  private invalidateEntry(entry: IQueryEntry): void {
    entry.expiresAt = null;
    entry.staleUntil = null;
    if (entry.listeners.size > 0) entry.run();
    else entry.invalidated = true;
  }

  /** tag invalidation: active entries refetch now, inactive refetch on next mount */
  invalidate(tags: readonly string[]): void {
    if (!tags.length) return;
    const hit = new Set(tags);
    for (const entry of this.entries.values()) {
      if (entry.tags.some((t) => hit.has(t))) this.invalidateEntry(entry);
    }
  }

  /** Explicit invalidation of one query entry by its exact key. */
  invalidateKey(key: string): void {
    this.seeds.delete(key);
    const entry = this.entries.get(key);
    if (entry) this.invalidateEntry(entry);
  }

  /** Explicit invalidation of all cached entries for a server tile (optionally narrowed to one action). */
  invalidateAction(fullId: string, actionName?: string): void {
    for (const entry of this.entries.values()) {
      if (entry.fullId !== fullId) continue;
      if (actionName !== undefined && entry.actionName !== actionName) continue;
      this.invalidateEntry(entry);
    }
  }

  /** Hard reset of all cached client entries (e.g. on sign-out or user switch). */
  clear(): void {
    this.clearOtherEntries(null);
  }

  private clearOtherEntries(keepKey: string | null): void {
    this.seeds.clear();
    for (const [key, entry] of [...this.entries.entries()]) {
      if (keepKey !== null && key === keepKey) continue;
      entry.controller?.abort();
      entry.controller = null;
      entry.inflight = null;
      entry.generation += 1;
      entry.expiresAt = null;
      entry.staleUntil = null;
      if (entry.listeners.size === 0) {
        this.entries.delete(key);
      } else {
        entry.run({ clearStale: true });
        for (const listener of entry.listeners) listener();
      }
    }
  }

  async call<TOut>({ fullId, actionName, input, invalidates, customSerializer, origin }: ICallOptions): Promise<IServerActionResult<TOut>> {
    const request: IServerActionRequest = { fullId, actionName, input, ...(origin ? { origin } : {}) };
    const result = await this.executor.executeServerAction<TOut>({ request, requestHash: `${fullId}/${actionName}#call`, customSerializer });
    if (isUnauthorizedActionError(result.error)) this.clear();
    else if (!result.error) this.invalidate(invalidates);
    return result;
  }

  createManual<TIn, TOut>(options: ICreateManualOptions): IServerDataHandle<TOut, TIn> {
    return buildManualHandle<TIn, TOut>(this.executor, options, {
      onInvalidate: (tags) => this.invalidate(tags),
      onUnauthorized: () => this.clear(),
    });
  }
}
