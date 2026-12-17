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
 *
 * Inside editor preview (`useIsPreviewMode() === true`), `useServerAction`, `useServerActionCall`,
 * and `useServerActionStream` are blocked by default (`PREVIEW_BLOCKED`) so preview tiles never
 * trigger unintended backend calls or mutations. Branch on `useIsPreviewMode()` to show local
 * sample data, or pass `allowInPreview: true` only for explicitly safe read-only preview queries.
 *
 * Queries without `blockContext: true` on their `ServerActionToken` are automatically deduplicated
 * across the entire page and do not send `x-mosetta-block-origin`. Actions that read the calling
 * block's settings declare `'block.settings'` on `@DiServerAction` and `blockContext: true` on the
 * token (verified at `mosetta build`).
 */

// DUAL-RUNTIME CONTRACT: this file must run under React (browser) AND preact/compat (SSR).
// Only cross-safe primitives: useSyncExternalStore + basic hooks. No `use()`, no conditional
// hooks, no module-level shared state. Opt-in suspense throws the waiter promise.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useDi, useIsPreviewMode } from '@mosetta/react';
import {
  EServerActionStart,
  ServerActionStreamToken,
  ServerActionToken,
} from '@mosetta/server-action/core';
import type { IServerActionClientCache, IServerActionStreamEnd } from '@mosetta/server-action/core';
import {
  IServerDataHandle,
  ServerActionStreamClient,
  ServerData,
} from '@mosetta/server-action/client';
import {
  EXECUTION_ENV_TOKEN,
  SSR_ACTION_RECORDER_TOKEN,
} from '@mosetta/server-action/internal';
import { ServerActionCallError } from './errors';
import {
  buildActionQueryKey,
  createPreviewBlockedHandle,
  createServerStubHandle,
  mergeActionTags,
  useServerActionBinding,
} from './hooks/serverActionSupport';

export { ServerActionCallError } from './errors';
export { useExtensionPoint } from './hooks/useExtensionPoint';
export type { IExtensionPointState, IUseExtensionPointOptions } from './hooks/useExtensionPoint';
export { useServerActionCache } from './hooks/useServerActionCache';
export type { IServerActionCacheControl } from './hooks/useServerActionCache';
export { notifyAuthChange } from '@mosetta/server-action/client';
export type { IExtensionPointItem, IServerActionClientCache } from '@mosetta/server-action/core';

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
  /** explicitly opt in a safe read-only query to run inside preview mode (default: false) */
  readonly allowInPreview?: boolean;
  /** optional client cache TTL/SWR policy (also populated automatically from `@DiServerAction` `cache.client`) */
  readonly clientCache?: IServerActionClientCache;
}

export function useServerAction<TIn extends {}, TOut>(
  options: IUseServerActionOptions<TIn, TOut>,
): ServerData<TOut, TIn> {
  const { token } = options;
  const { manager, fullId, originNow } = useServerActionBinding(token.serverModuleName);
  const origin = token.blockContext ? originNow() : null;
  const env = useDi(EXECUTION_ENV_TOKEN);
  const recorder = useDi(SSR_ACTION_RECORDER_TOKEN);
  const previewBlocked = useIsPreviewMode() && !options.allowInPreview;

  // start + env are captured once — the mode is fixed for the hook's lifetime
  const [mode] = useState(() => {
    const start = options.start ?? EServerActionStart.START_FROM_CLIENT;
    const isManual = start === EServerActionStart.START_MANUAL;
    const isServer = env === 'server';
    return {
      isManual,
      isServer,
      previewBlocked,
      serverExecutes: !previewBlocked && isServer && start === EServerActionStart.START_FROM_SERVER && recorder !== null,
    };
  });

  const [localHandle] = useState<IServerDataHandle<TOut, TIn> | null>(() => {
    if (mode.previewBlocked) return createPreviewBlockedHandle<TIn, TOut>(token.actionName);
    if (mode.isServer && !mode.serverExecutes) return createServerStubHandle<TIn, TOut>(mode.isManual);
    if (mode.isManual) {
      return manager.createManual<TIn, TOut>({
        fullId,
        actionName: token.actionName,
        invalidates: mergeActionTags(token.invalidates, options.invalidates),
        customSerializer: token.customSerializer,
        originOf: token.blockContext ? originNow : () => null,
      });
    }
    return null;
  });

  const key = localHandle
    ? null
    : buildActionQueryKey({ fullId, actionName: token.actionName, input: options.input, origin });

  if (key !== null) {
    manager.ensureQuery({
      key,
      tags: mergeActionTags(token.tags, options.tags),
      request: { fullId, actionName: token.actionName, input: options.input, ...(origin ? { origin } : {}) },
      customSerializer: token.customSerializer,
      clientCache: options.clientCache,
    });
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
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense protocol
    if (data.isLoading()) throw data.waiter;
    recorder!.onQuerySettled(key, data, manager.clientCacheOf(key));
  }

  // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense protocol (opt-in)
  if (options.suspense && !mode.isServer && data.isLoading()) throw data.waiter;

  return data;
}

/**
 * An action CALLED and awaited where the next step needs its answer — a wizard's step, a flow of
 * several calls in a row — rather than a state to render: `const ask = useServerActionCall(token);`
 * then `const answer = await ask(input)` in an event handler. A refusal is thrown as
 * ServerActionCallError. A call that succeeds invalidates the token's tags as a mutation does.
 */
export function useServerActionCall<TIn extends {}, TOut>(
  token: ServerActionToken<TIn, TOut>,
  options: { readonly invalidates?: readonly string[]; readonly allowInPreview?: boolean } = {},
): (input: TIn) => Promise<TOut> {
  const { manager, fullId, originNow } = useServerActionBinding(token.serverModuleName);
  const previewBlocked = useIsPreviewMode() && !options.allowInPreview;
  const invalidatesKey = mergeActionTags(token.invalidates, options.invalidates).join('\n');

  return useCallback(async (input: TIn): Promise<TOut> => {
    if (previewBlocked) {
      throw new ServerActionCallError(
        'PREVIEW_BLOCKED',
        `Server action "${token.actionName}" is blocked in preview mode. Provide local preview data via useIsPreviewMode() or pass allowInPreview: true for safe read-only queries.`,
      );
    }
    const origin = token.blockContext ? originNow() : null;
    const result = await manager.call<TOut>({
      fullId,
      actionName: token.actionName,
      input,
      invalidates: invalidatesKey ? invalidatesKey.split('\n') : [],
      customSerializer: token.customSerializer,
      origin,
    });
    if (result.error) throw new ServerActionCallError(result.error.code, result.error.message, result.error.issues);
    return result.output as TOut;
  }, [manager, fullId, token, invalidatesKey, originNow, previewBlocked]);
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
export function useServerActionStream<TIn extends {}, TEvent>(
  token: ServerActionStreamToken<TIn, TEvent>,
  options: { readonly allowInPreview?: boolean } = {},
): IServerActionStreamRun<TIn, TEvent> {
  const { manager, fullId, originNow } = useServerActionBinding(token.serverModuleName);
  const previewBlocked = useIsPreviewMode() && !options.allowInPreview;
  const [running, setRunning] = useState(false);
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);

  const start = useCallback(async (input: TIn, onEvent: (event: TEvent) => void): Promise<IServerActionStreamEnd> => {
    if (previewBlocked) {
      return {
        error: {
          code: 'PREVIEW_BLOCKED',
          message: `Streaming action "${token.actionName}" is blocked in preview mode.`,
        },
      };
    }
    current.current?.abort();
    const mine = new AbortController();
    current.current = mine;
    setRunning(true);
    try {
      const origin = token.blockContext ? originNow() : null;
      return await ServerActionStreamClient.stream<TEvent>({
        request: { fullId, actionName: token.actionName, input, ...(origin ? { origin } : {}) },
        onEvent,
        signal: mine.signal,
      });
    } finally {
      if (current.current === mine) {
        current.current = null;
        setRunning(false);
      }
      if (token.invalidates?.length) manager.invalidate(token.invalidates);
    }
  }, [fullId, token, originNow, manager, previewBlocked]);

  const stop = useCallback(() => current.current?.abort(), []);
  return { start, stop, running };
}
