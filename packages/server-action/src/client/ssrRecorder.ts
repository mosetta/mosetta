// SsrActionRecorder: the per-request bookkeeper of server-executed actions.
// It drives the head channel's pending counter BY THE CHANNEL'S RULES — begin on the render that
// starts a query, complete on the RETRY render that consumed the settled data (both idempotent
// per KEY, so deduped hooks over one cache entry count once) — and accumulates the results into
// ONE head entry: the action-cache script the client reads before hydration (stage 4).
import { SingleDiToken } from '@distrojs/di';
import { ACTION_CACHE_HEAD_KEY, ISsrRenderChannel } from '@distrojs/runtime/client';
import { IServerActionError } from '../core/core';
import type { ServerDataManager } from './manager';
import { ErrorServerData, ServerData, SuccessServerData } from './serverData';

// the collector key is the WELL-KNOWN reserved name from @distrojs/runtime/client — module writes
// under it are ignored by useAddToHead, only this recorder ships the cache
export { ACTION_CACHE_HEAD_KEY } from '@distrojs/runtime/client';
/** DOM id of the cache script (one entry, rewritten as results accumulate) */
export const ACTION_CACHE_ELEMENT_ID = 'distroActionCache';

/** cache payload: query key → settled result (errors ride too — first-render parity, stage 4) */
export type TActionCacheEntry = { output?: unknown; error?: IServerActionError };

// null in the browser and in channel-less server renders (the v1 Loading-stub degenerate)
export const SSR_ACTION_RECORDER_TOKEN = new SingleDiToken<SsrActionRecorder | null>('SSR_ACTION_RECORDER_TOKEN');

// The browser half of the cache (stage 4): parse the script the server shipped and park every
// result as a hydration seed — the first client render then shows the SAME data the server
// rendered (mirror parity: no Loading flash, no refetch, no hydration mismatch). Errors seed
// too — a server-rendered Error state must hydrate as itself.
export function seedManagerFromDocument(manager: ServerDataManager): void {
  if (typeof document === 'undefined') return;
  const script = document.getElementById(ACTION_CACHE_ELEMENT_ID);
  if (!script?.textContent) return;
  let parsed: Record<string, TActionCacheEntry>;
  try {
    parsed = JSON.parse(script.textContent) as Record<string, TActionCacheEntry>;
  } catch {
    return; // a mangled cache is a missing cache — queries just fetch
  }
  for (const [key, entry] of Object.entries(parsed)) {
    manager.seedQuery(key, entry.error
      ? new ErrorServerData<unknown>(entry.error)
      : new SuccessServerData<unknown>(entry.output));
  }
}

export class SsrActionRecorder {
  private readonly begun = new Set<string>();

  private readonly settled = new Set<string>();

  private readonly results: Record<string, TActionCacheEntry> = {};

  constructor(private readonly channel: ISsrRenderChannel) {}

  /** idempotent per key — called on the render that ensured the query */
  onQueryStart(key: string): void {
    if (this.begun.has(key)) return;
    this.begun.add(key);
    this.channel.beginAction();
  }

  /** idempotent per key — called on the RETRY render that sees Success/Error (never from .then) */
  // TIn=never: the start-callback position is contravariant, never accepts every ServerData
  onQuerySettled(key: string, data: ServerData<unknown, never>): void {
    if (!this.begun.has(key) || this.settled.has(key)) return;
    this.settled.add(key);
    if (data.isSuccess()) this.results[key] = { output: data.serverData };
    else if (data.isError()) this.results[key] = { error: data.serverError };
    try {
      // one keyed entry, last write wins — each settle re-ships the WHOLE accumulated map
      const json = JSON.stringify(this.results).replace(/</g, '\\u003c');
      this.channel.addToHead(ACTION_CACHE_HEAD_KEY, 'script',
        { type: 'application/json', id: ACTION_CACHE_ELEMENT_ID }, json);
    } catch {
      // unserializable output (custom serializer territory) — drop it from the cache; the page
      // still renders, the client just refetches this one
      delete this.results[key];
    }
    this.channel.completeAction();
  }
}
