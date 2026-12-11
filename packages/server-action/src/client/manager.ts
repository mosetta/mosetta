// ServerDataManager v2: the query cache + tag invalidation + manual (mutation) handles.
// Subscriptions live on ENTRIES (persistent, with unsubscribe — the useSyncExternalStore contract),
// snapshots are immutable ServerData instances replaced only on transitions. Invalidation of a tag
// refetches ACTIVE entries immediately (stale-while-refetch: the previous Success stays visible until
// the fresh result lands) and lazily marks inactive ones (refetch on next mount — entries are kept so
// a subscribe can never race a deletion).
//
// Cancellation model: each run of a query owns a GENERATION + an AbortController.
// The generation is the source of truth about whose landing counts — a superseded run's response is
// discarded even if it slips past the abort (abort and landing can race within one tick). The abort
// is network hygiene on top: superseded/abandoned requests actually disappear from the wire (devtools
// shows them as cancelled, not as zombie in-flights). Mutations are NEVER aborted: by the time anyone
// could cancel, the write is already on the server, and skipping the .then would lose `invalidate`.
import { DiInject, DiService, SingleDiToken } from '@mosetta/di';
import { ServerActionInvariantError } from '../errors';
import {
  ClientSerializer,
  IServerActionRequest,
  IServerActionResult,
  SERVER_ACTION_EXECUTOR_TOKEN,
  ServerActionExecutor,
} from '../core/core';
import {
  IdleServerData,
  IManualStart,
  LoadingServerData,
  ServerData,
  serverDataOfResult,
} from './serverData';

export interface IEnsureQueryOptions {
  readonly key: string;
  readonly tags: readonly string[];
  readonly request: IServerActionRequest;
  readonly customSerializer?: ClientSerializer;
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

interface IQueryEntry {
  readonly tags: readonly string[];
  readonly listeners: Set<() => void>;
  current: ServerData<unknown>;
  inflight: Promise<void> | null;
  /** controller of the CURRENT generation's request; null once it lands */
  controller: AbortController | null;
  /** bumped by every run (and by last-unsubscribe abort) — an older run's landing is discarded */
  generation: number;
  invalidated: boolean;
  run(): void;
}

export const SERVER_DATA_MANAGER = new SingleDiToken<ServerDataManager>('@mosetta/server-action/data-manager');

@DiService(SERVER_DATA_MANAGER)
export class ServerDataManager {
  private readonly entries = new Map<string, IQueryEntry>();

  // hydration seeds: server-computed results parked until the OWNING hook mounts —
  // ensureQuery consumes a seed instead of fetching, so the entry keeps the hook's tags and the
  // first client render shows the SAME data the server rendered (no Loading flash, no refetch)
  private readonly seeds = new Map<string, ServerData<unknown>>();

  constructor(
    @DiInject(SERVER_ACTION_EXECUTOR_TOKEN)
    private readonly executor: ServerActionExecutor,
  ) {}

  /** park a server-computed snapshot for the key; consumed by the first ensureQuery */
  seedQuery(key: string, data: ServerData<unknown>): void {
    if (!this.entries.has(key)) this.seeds.set(key, data);
  }

  /**
   * Idempotent by key; called during render (the standard start-on-first-read pattern — safe because
   * repeated calls are no-ops). A previously invalidated inactive entry refetches here, keeping its
   * stale snapshot until the fresh result arrives.
   */
  ensureQuery({ key, tags, request, customSerializer }: IEnsureQueryOptions): void {
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.invalidated && !existing.inflight) existing.run();
      return;
    }

    const entry: IQueryEntry = {
      tags,
      listeners: new Set(),
      current: undefined as unknown as ServerData<unknown>,
      inflight: null,
      controller: null,
      generation: 0,
      invalidated: false,
      run: () => {
        // supersede the previous try: cancel it on the wire AND orphan its landing by the bump
        // (the two are separate on purpose — a response can land in the same tick the abort fires)
        entry.controller?.abort();
        const gen = ++entry.generation;
        const controller = new AbortController();
        entry.controller = controller;
        entry.invalidated = false;
        const promise = this.executor
          .executeServerAction({ request, requestHash: key, customSerializer, signal: controller.signal })
          .then((result) => {
            if (gen !== entry.generation) return; // orphaned: a newer generation owns this entry
            entry.inflight = null;
            entry.controller = null;
            entry.current = serverDataOfResult(result);
            // a tag invalidation landed mid-flight while nobody could refetch (entry was inactive) —
            // this result is already suspect: show it as the stale and immediately go again
            if (entry.invalidated && entry.listeners.size > 0) entry.run();
            for (const listener of entry.listeners) listener();
          })
          .catch(() => {
            // abort — always initiated by this manager (supersession or last-unsubscribe); swallowed
            // so the waiter promise NEVER rejects (opt-in suspense throws it in both runtimes)
          });
        entry.inflight = promise;
        // no data yet → (re)issue Loading with the CURRENT waiter, so a suspense retry after an
        // aborted try suspends on a live promise instead of spinning on a settled one; a stale
        // Success/Error stays visible instead (stale-while-refetch)
        if (!entry.current || entry.current.isLoading()) {
          entry.current = new LoadingServerData<unknown>(promise);
        }
      },
    };
    this.entries.set(key, entry);
    const seed = this.seeds.get(key);
    if (seed) {
      // hydration parity (v1: seed without revalidation-on-mount) — a later tag invalidation
      // refetches through the normal run() path
      this.seeds.delete(key);
      entry.current = seed;
      return;
    }
    entry.run();
  }

  subscribe(key: string, listener: () => void): () => void {
    const entry = this.entries.get(key);
    if (!entry) return () => {};
    entry.listeners.add(listener);
    // revival: the entry was cancelled/invalidated while nobody watched (e.g. its fetch was aborted
    // between this hook's render and its effect-phase subscription)
    if (entry.invalidated && !entry.inflight) entry.run();
    return () => {
      entry.listeners.delete(listener);
      // last watcher gone with a request still in flight → nobody wants the answer: cancel on the
      // wire, orphan the landing, refetch on the next mount. Covers unmount AND a hook switching
      // cache keys (debounced-search style). The entry itself is kept — subscribe never races a
      // deletion — and revives via ensureQuery/subscribe.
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

  /** tag invalidation: active entries refetch now, inactive refetch on next mount */
  invalidate(tags: readonly string[]): void {
    if (!tags.length) return;
    const hit = new Set(tags);
    for (const entry of this.entries.values()) {
      if (!entry.tags.some((t) => hit.has(t))) continue;
      if (entry.listeners.size > 0) {
        // unconditionally: run() itself cancels+orphans an in-flight PRE-invalidation try — its
        // response was computed before the write and must never be presented as fresh
        entry.run();
      } else {
        entry.invalidated = true;
      }
    }
  }

  /** one call awaited by its caller — no cache entry, no snapshot: its answer, and, once it succeeds,
   *  the tags it invalidates (a mutation's contract). Never aborted, like a mutation. */
  async call<TOut>({ fullId, actionName, input, invalidates, customSerializer, origin }: ICallOptions): Promise<IServerActionResult<TOut>> {
    const request: IServerActionRequest = { fullId, actionName, input, ...(origin ? { origin } : {}) };
    const result = await this.executor.executeServerAction<TOut>({ request, requestHash: `${fullId}/${actionName}#call`, customSerializer });
    if (!result.error) this.invalidate(invalidates);
    return result;
  }

  /** a per-hook mutation handle (START_MANUAL): never cached, never aborted (the write is already
   *  on the server; killing the .then would silently lose `invalidate`), input arrives at start(input) */
  createManual<TIn, TOut>({ fullId, actionName, invalidates, customSerializer, originOf }: ICreateManualOptions): IServerDataHandle<TOut, TIn> {
    const listeners = new Set<() => void>();
    const notify = () => {
      for (const listener of listeners) listener(); 
    };

    let current: ServerData<TOut, TIn>;
    const start: IManualStart<TIn> = (input) => {
      const origin = originOf?.() ?? null;
      const request: IServerActionRequest = { fullId, actionName, input, ...(origin ? { origin } : {}) };
      const promise = this.executor
        .executeServerAction<TOut>({ request, requestHash: `${fullId}/${actionName}#manual`, customSerializer })
        .then((result) => {
          current = serverDataOfResult<TOut, TIn>(result, start);
          if (!result.error) this.invalidate(invalidates);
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
}
