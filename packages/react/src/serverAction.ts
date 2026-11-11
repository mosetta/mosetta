/**
 * @doc useServerAction
 *
 * Calls a server action of the tile from its component side (`@mosetta/react/server-action`). The
 * token is shared with the server side and lives in the tile's common file. `start` says who
 * begins: `EServerActionStart.START_FROM_CLIENT` (the default) starts as the block renders and
 * caches by token and input — a query; `START_MANUAL` waits for `data.start(input)` and caches
 * nothing — a mutation; `START_FROM_SERVER` runs during the server render, so the page arrives
 * with the data in it and the browser hydrates from a seed in the head. The answer is a state:
 * `isIdle()`, `isLoading()`, `isSuccess()` with `serverData`, `isError()` with `serverError`, and
 * `start` on a manual action.
 */

/**
 * @example Reading for a page, sending from a form
 *
 * ```tsx
 * import { EServerActionStart } from '@mosetta/server-action/core';
 * import { useServerAction } from '@mosetta/react/server-action';
 *
 * // data the page shows: fetched as the block renders, rendered on the server when asked
 * const list = useServerAction({ token: listToken, input: { prefix }, start: EServerActionStart.START_FROM_SERVER });
 * if (list.isSuccess()) return <ul>{list.serverData.items.map(…)}</ul>;
 *
 * // a form: nothing happens until the visitor sends it
 * const booking = useServerAction({ token: bookToken, start: EServerActionStart.START_MANUAL });
 * <button onClick={() => booking.start?.({ name, email, slot })} disabled={booking.isLoading()}>Book</button>
 * ```
 */

/**
 * @topic useServerActionStream
 *
 * A streaming action (a `ServerActionStreamToken`) is read with
 * `const run = useServerActionStream(token)`: `await run.start(input, onEvent)` calls it, hands
 * every event to `onEvent` as it comes and answers how the stream ended — `{}` finished,
 * `{ error }` refused or failed or cut, `{ stopped: true }` stopped. `run.stop()` stops it, and the
 * server's action stops with it; so does leaving the page or unmounting the block. `run.running`
 * re-renders the block as it starts and ends. A new `start` stops the run before it. When a stream
 * ends, however it ended, the tags the token `invalidates` are fetched again.
 */

/**
 * @example A chat that shows an answer as it is written
 *
 * ```tsx
 * import { useServerActionStream } from '@mosetta/react/server-action';
 *
 * const answer = useServerActionStream(askToken);
 * const [words, setWords] = useState('');
 * const send = async (question: string) => {
 *   setWords('');
 *   const end = await answer.start({ question }, (event) => setWords((was) => was + event.text));
 *   if (end.error) setWords((was) => `${was}\n(${end.error.message ?? end.error.code})`);
 * };
 * <button onClick={answer.running ? answer.stop : () => send(text)}>{answer.running ? 'Stop' : 'Ask'}</button>
 * ```
 */

/**
 * @pitfall The start axis is fixed at mount
 *
 * `start` is read once, like a hook's position: changing it between renders is a programming
 * error. A manual action cannot be started during a server render — the server ships it idle and
 * the browser takes over. `tags` and `invalidates` merge with the token's: a mutation that
 * invalidates a tag refreshes every cached query that carries it.
 */

// useServerAction v2. ONE hook, the `start` axis:
//   START_FROM_CLIENT (default) — query: auto-starts, cached by <full-id>/<action>#<stable-input>
//   START_MANUAL               — mutation: no cache, input arrives at data.start(input)
//   START_FROM_SERVER          — the SSR axis; in the browser behaves as a query (a hydration
//                                seed from the head cache script covers the precompute)
//
// SERVER EXECUTION: when the render carries the ssr channel (→ SsrActionRecorder
// in DI), START_FROM_SERVER queries run for real through the shared manager — the hook throws
// the waiter UNCONDITIONALLY (the server render must wait; Suspense-throw is the legacy protocol
// both runtimes support) and drives the head channel's counter by its rules: begin on the render
// that ensured the query, complete on the RETRY render that consumed the settled data.
// The start axis decides WHO pays for the data: START_FROM_CLIENT ships a Loading stub from the
// server (the client mirrors it and starts the fetch after hydration — parity by stub), manual
// ships Idle. Channel-less server renders keep the v1 per-hook stubs for everything.
//
// DUAL-RUNTIME CONTRACT: this file must run under React (browser) AND preact/compat (the future SSR
// renderer in the worker — the default React server renderer would tank the isolate's RPS). Only
// cross-safe primitives: useSyncExternalStore + basic hooks. NO `use()` (absent in preact), no
// conditional hooks (branches are value-level), no module-level shared state. Opt-in suspense throws
// the waiter promise — the legacy protocol both runtimes (and preact's renderToStringAsync) support.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useComponent, useDiOptional, useNodeOptional } from '@mosetta/react';
import { useDi } from '@mosetta/react';
import { PAGE_MANAGER_TOKEN } from '@mosetta/runtime/client';
import { blockOrigin } from '@mosetta/server-action/core';
import {
  EServerActionStart,
  EXECUTION_ENV_TOKEN,
  fullServerTileId,
  ServerActionStreamToken,
  ServerActionToken,
} from '@mosetta/server-action/core';
import type { IServerActionStreamEnd } from '@mosetta/server-action/core';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import {
  ensureServerActionClient,
  IdleServerData,
  IServerDataHandle,
  LoadingServerData,
  SERVER_DATA_MANAGER,
  ServerData,
  SSR_ACTION_RECORDER_TOKEN,
  stableStringify,
  streamServerAction,
} from '@mosetta/server-action/client';

export interface IUseServerActionOptions<TIn extends {}, TOut> {
  readonly token: ServerActionToken<TIn, TOut>;
  /** query input; MANUAL mode ignores it (the input arrives at data.start(input)) */
  readonly input?: TIn;
  /** fixed at mount (changing it later is a programming error, like changing a hook's order) */
  readonly start?: EServerActionStart;
  /** opt-in suspense: throw the waiter while Loading (browser only; ignored on the server) */
  readonly suspense?: boolean;
  /** merged with token.tags / token.invalidates */
  readonly tags?: readonly string[];
  readonly invalidates?: readonly string[];
}

const RESOLVED = Promise.resolve();

function mergeTags(a?: readonly string[], b?: readonly string[]): readonly string[] {
  if (!a?.length) return b ?? [];
  if (!b?.length) return a;
  return [...new Set([...a, ...b])];
}

// v1 server behavior (SSR precompute deferred): fresh PER-HOOK stubs — never module-level singletons
// (a shared subscriber set across concurrent isolate renders was a legacy leak).
function createServerHandle<TIn, TOut>(isManual: boolean): IServerDataHandle<TOut, TIn> {
  const snapshot: ServerData<TOut, TIn> = isManual
    ? new IdleServerData<TOut, TIn>(() => {
      throw new Error('cannot start a manual server action during server render');
    })
    : new LoadingServerData<TOut, TIn>(RESOLVED);
  return { subscribe: () => () => {}, snapshot: () => snapshot };
}

export function useServerAction<TIn extends {}, TOut>(
  options: IUseServerActionOptions<TIn, TOut>,
): ServerData<TOut, TIn> {
  const { token } = options;
  // "carry your own" wiring: the hook lazily wires its own client slice into the top
  // scope of the inherited per-request container — no root registration, no wrapper component;
  // the slice code enters a page's closure ONLY through modules that actually call this hook.
  const di = useDi(DI_CONTAINER_TOKEN);
  ensureServerActionClient(di);
  const manager = useDi(SERVER_DATA_MANAGER);
  const { reference } = useComponent();
  // where the call comes from — this node on the page shown now — for the host to read the
  // block's settings itself (core.ts BLOCK_ORIGIN_HEADER); none outside a page. Asked again at
  // every mutation: a block a move onto another page keeps is that page's block from then on
  const pages = useDiOptional(PAGE_MANAGER_TOKEN);
  const nodeId = useNodeOptional()?.id;
  const originNow = (): string | null => blockOrigin(pages ? (pages.getCurrentPage() as { origin?: string }).origin : null, nodeId);
  const origin = originNow();

  const env = useDi(EXECUTION_ENV_TOKEN);
  const recorder = useDi(SSR_ACTION_RECORDER_TOKEN);

  // start + env are captured once — the mode is fixed for the hook's lifetime
  const [mode] = useState(() => {
    const start = options.start ?? EServerActionStart.START_FROM_CLIENT;
    const isManual = start === EServerActionStart.START_MANUAL;
    const isServer = env === 'server';
    // real server execution: ONLY the START_FROM_SERVER axis, and it needs the render
    // channel's recorder; everything else on the server renders its v1 stub
    return {
      isManual,
      isServer,
      serverExecutes: isServer && start === EServerActionStart.START_FROM_SERVER && recorder !== null,
    };
  });

  const fullId = fullServerTileId({
    namespace: reference.namespace,
    version: reference.version,
    name: token.serverModuleName ?? reference.name,
  });

  // per-hook handle for manual/stub-server modes; queries go through the shared manager cache
  // (on an executing server render too — dedup and the recorder's per-key idempotence line up)
  const [localHandle] = useState<IServerDataHandle<TOut, TIn> | null>(() => {
    if (mode.isServer && !mode.serverExecutes) return createServerHandle<TIn, TOut>(mode.isManual);
    if (mode.isManual) {
      return manager.createManual<TIn, TOut>({
        fullId,
        actionName: token.actionName,
        invalidates: mergeTags(token.invalidates, options.invalidates),
        customSerializer: token.customSerializer,
        originOf: originNow,
      });
    }
    return null;
  });

  // two blocks of one tile asking with one input are two questions: the host answers each by its
  // own block's settings
  const key = localHandle ? null : `${fullId}/${token.actionName}#${stableStringify(options.input)}${origin ? `@${origin}` : ''}`;
  if (key !== null) {
    // render-phase, but idempotent by key (start-on-first-read); a new input → a new key → a new query
    manager.ensureQuery({
      key,
      tags: mergeTags(token.tags, options.tags),
      request: { fullId, actionName: token.actionName, input: options.input, ...(origin ? { origin } : {}) },
      customSerializer: token.customSerializer,
    });
    // the head channel's counter waits for this query from the SAME render that started it
    if (mode.serverExecutes) recorder!.onQueryStart(key);
  }

  const subscribe = useCallback(
    (listener: () => void) => (localHandle ? localHandle.subscribe(listener) : manager.subscribe(key!, listener)),
    [manager, localHandle, key],
  );
  const getSnapshot = useCallback(
    () => (localHandle ? localHandle.snapshot() : manager.snapshot<TOut>(key!) as ServerData<TOut, TIn>),
    [manager, localHandle, key],
  );

  const data = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  if (mode.serverExecutes && key !== null) {
    // UNCONDITIONAL suspense on an executing server render — the page waits for its data;
    // the waiter never rejects (failures fold into an Error snapshot)
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense protocol
    if (data.isLoading()) throw data.waiter;
    // the retry render consumed the settled data → complete the counter + record for the cache
    recorder!.onQuerySettled(key, data);
  }

  // opt-in suspense; never on a stub server render (its snapshot is a resolved-waiter Loading
  // stub — throwing it would loop an async server renderer forever)
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense protocol (opt-in)
  if (options.suspense && !mode.isServer && data.isLoading()) throw data.waiter;

  return data;
}

/** a call's refusal, thrown where it is awaited: the server's code and words */
export class ServerActionCallError extends Error {
  constructor(readonly code: string, message?: string, readonly issues?: readonly unknown[]) {
    super(message ?? code);
    this.name = 'ServerActionCallError';
  }
}

/**
 * An action CALLED and awaited where the next step needs its answer — a wizard's step, a flow of
 * several calls in a row — rather than a state to render: `const ask = useServerActionCall(token);`
 * then `const answer = await ask(input)` in an event handler. A refusal is thrown as
 * ServerActionCallError. A call that succeeds invalidates the token's tags as a mutation does. The
 * function keeps its identity while the token and the block stay.
 */
export function useServerActionCall<TIn extends {}, TOut>(
  token: ServerActionToken<TIn, TOut>,
  options: { readonly invalidates?: readonly string[] } = {},
): (input: TIn) => Promise<TOut> {
  const di = useDi(DI_CONTAINER_TOKEN);
  ensureServerActionClient(di);
  const manager = useDi(SERVER_DATA_MANAGER);
  const { reference } = useComponent();
  const pages = useDiOptional(PAGE_MANAGER_TOKEN);
  const nodeId = useNodeOptional()?.id;
  const fullId = fullServerTileId({ namespace: reference.namespace, version: reference.version, name: token.serverModuleName ?? reference.name });
  const invalidates = mergeTags(token.invalidates, options.invalidates);
  const invalidatesKey = invalidates.join('\n');
  return useCallback(async (input: TIn): Promise<TOut> => {
    // where the call comes from, asked when it starts — a block a move onto another page keeps is that page's
    const origin = blockOrigin(pages ? (pages.getCurrentPage() as { origin?: string }).origin : null, nodeId);
    const result = await manager.call<TOut>({ fullId, actionName: token.actionName, input, invalidates: invalidatesKey ? invalidatesKey.split('\n') : [], customSerializer: token.customSerializer, origin });
    if (result.error) throw new ServerActionCallError(result.error.code, result.error.message, result.error.issues);
    return result.output as TOut;
  }, [manager, fullId, token, invalidatesKey, pages, nodeId]);
}

/** a streaming action as a block holds it */
export interface IServerActionStreamRun<TIn, TEvent> {
  /** calls it: every event to `onEvent` as it comes; answers how the stream ended */
  start(input: TIn, onEvent: (event: TEvent) => void): Promise<IServerActionStreamEnd>;
  /** stops the run in progress — the server's action stops with it */
  stop(): void;
  /** a run is in progress */
  readonly running: boolean;
}

/**
 * A STREAMING action of the tile — events as the server sends them (an answer written word by word,
 * a build's steps). One run at a time: a new `start` stops the one before; unmounting stops it.
 */
export function useServerActionStream<TIn extends {}, TEvent>(token: ServerActionStreamToken<TIn, TEvent>): IServerActionStreamRun<TIn, TEvent> {
  const di = useDi(DI_CONTAINER_TOKEN);
  ensureServerActionClient(di);
  const manager = useDi(SERVER_DATA_MANAGER);
  const { reference } = useComponent();
  const pages = useDiOptional(PAGE_MANAGER_TOKEN);
  const nodeId = useNodeOptional()?.id;
  const fullId = fullServerTileId({ namespace: reference.namespace, version: reference.version, name: token.serverModuleName ?? reference.name });
  const [running, setRunning] = useState(false);
  const current = useRef<AbortController | null>(null);
  // leaving the block stops what it started: nobody would read it
  useEffect(() => () => current.current?.abort(), []);

  const start = useCallback(async (input: TIn, onEvent: (event: TEvent) => void): Promise<IServerActionStreamEnd> => {
    current.current?.abort();
    const mine = new AbortController();
    current.current = mine;
    setRunning(true);
    try {
      // where the call comes from, asked when it starts (as useServerActionCall)
      const origin = blockOrigin(pages ? (pages.getCurrentPage() as { origin?: string }).origin : null, nodeId);
      return await streamServerAction<TEvent>({
        request: { fullId, actionName: token.actionName, input, ...(origin ? { origin } : {}) },
        onEvent,
        signal: mine.signal,
      });
    } finally {
      if (current.current === mine) {
        current.current = null;
        setRunning(false);
      }
      // a run may have changed what queries show, finished or not
      if (token.invalidates?.length) manager.invalidate(token.invalidates);
    }
  }, [fullId, token, pages, nodeId, manager]);

  const stop = useCallback(() => current.current?.abort(), []);
  return { start, stop, running };
}
