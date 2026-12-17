// @mosetta/server-action / client — the client slice: the ServerData model, the
// tag-invalidated query cache and the fetch transport. The react hook (useServerAction) lives in
// the binding — @mosetta/react/server-action.
import { DiContainer } from '@mosetta/di';
import { SSR_RENDER_CHANNEL_TOKEN } from '@mosetta/runtime/client';
import type { ISsrRenderChannel } from '@mosetta/runtime/client';
import { CLIENT_SERIALIZER_TOKEN, JsonClientSerializer, SERVER_ACTION_EXECUTOR_TOKEN } from '../core/core';
import { EXECUTION_ENV_TOKEN } from '../core/executionEnv';
import { FetchServerActionExecutor, OriginFetchServerActionExecutor } from './executor';
import { ServerDataManager } from './manager';
import { ACTION_CACHE_ELEMENT_ID, seedManagerFromDocument, SsrActionRecorder, SSR_ACTION_RECORDER_TOKEN } from './ssrRecorder';
import { SERVER_DATA_MANAGER } from './manager';

export * from './serverData';
export * from './stableStringify';
export { AUTH_CHANGE_CHANNEL, AUTH_CHANGE_EVENT, notifyAuthChange } from './authReset';
export type { IAuthChangeDetail } from './authReset';
export { SERVER_DATA_MANAGER, ServerDataManager } from './manager';
export type { ICallOptions, IServerDataHandle } from './manager';
export { FetchServerActionExecutor, OriginFetchServerActionExecutor } from './executor';
export { ServerActionStreamClient } from './stream';
export type { IStreamServerActionOptions } from './stream';
export { ACTION_CACHE_ELEMENT_ID, ACTION_CACHE_HEAD_KEY, seedManagerFromDocument, SsrActionRecorder } from './ssrRecorder';
export type { TActionCacheEntry } from './ssrRecorder';
// the pieces a consumer typically re-exports from core
export { EServerActionStart, ServerActionStreamToken } from '../core/core';
export type { IServerActionStreamEnd } from '../core/core';

/**
 * Wire the client slice into an app's container. The app calls this from its Component
 * initializer with the `ssrChannel` prop: absent → the browser wiring; present →
 * the SERVER wiring — same manager/cache, but the executor targets the runner origin absolutely,
 * the environment flips to 'server' and the recorder drives the head channel's counter.
 */
export function registerServerActionClient(di: DiContainer, ssrChannel?: ISsrRenderChannel): void {
  const serializer = new JsonClientSerializer();
  di.registerValueOfToken(CLIENT_SERIALIZER_TOKEN, serializer);
  di.registerServices(ServerDataManager);
  if (ssrChannel) {
    di.registerValueOfToken(EXECUTION_ENV_TOKEN, 'server');
    di.registerValueOfToken(SERVER_ACTION_EXECUTOR_TOKEN,
      new OriginFetchServerActionExecutor(serializer, ssrChannel.requestOrigin ?? ''));
    di.registerValueOfToken(SSR_ACTION_RECORDER_TOKEN, new SsrActionRecorder(ssrChannel));
  } else {
    di.registerServices(FetchServerActionExecutor);
    di.registerValueOfToken(EXECUTION_ENV_TOKEN, 'browser');
    di.registerValueOfToken(SSR_ACTION_RECORDER_TOKEN, null);
    const manager = di.getByToken(SERVER_DATA_MANAGER);
    manager.enableBrowserAuthReset();
    // hydration seeds (stage 4): server-computed results from the head cache script — parked in
    // the manager, consumed by each query's first ensureQuery (mirror parity, no refetch).
    if (typeof document !== 'undefined' && document.getElementById(ACTION_CACHE_ELEMENT_ID)) {
      seedManagerFromDocument(manager);
    }
  }
}

/**
 * Lazy, idempotent "carry your own" wiring: called by useServerAction on
 * every render — the FIRST call registers the slice into the TOP scope of the inherited
 * per-request container (the page-wide cache/tags must be shared), later calls see the manager
 * and bail. The ssr channel arrives as DATA (SSR_RENDER_CHANNEL_TOKEN, stamped by
 * createAppContainer) — the root module knows nothing about server actions anymore.
 */
export function ensureServerActionClient(di: DiContainer): void {
  if (di.hasByToken(SERVER_DATA_MANAGER)) return;
  const ssrChannel = di.hasByToken(SSR_RENDER_CHANNEL_TOKEN) ? di.getByToken(SSR_RENDER_CHANNEL_TOKEN) : null;
  registerServerActionClient(di, ssrChannel ?? undefined);
}
