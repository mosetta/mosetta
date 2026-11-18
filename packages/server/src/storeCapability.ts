// the runtime module's types come from a local shim (no @cloudflare/workers-types in the repo);
// the reference makes it visible to every program that compiles this file, not only this package's
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./cloudflareWorkers.d.ts" />
// The HOST's store capability — the RPC entrypoint behind every stub an isolate gets instead of a
// key (ADR-0046). A host worker module RE-EXPORTS `StoreCapability` (a named export is what
// `ctx.exports` offers), and hands `grantThrough(ctx)` to the runner: a grant becomes
// `ctx.exports.StoreCapability({ props: grant })`. The props — the provider with its keys and the
// granted mode — stay on the host's side; the isolate sees five methods, no more.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { createStoreCapability, storeGrantFor } from './storeGrant';
import type { IPreviewReadView } from './previewGrant';
import type { IManagedStoreReadPort } from './storeBoundary';
import type { IHostStoreGrant } from './storeGrant';
import type { IListedObject, IPutMeta, IStoreCapability } from '@mosetta/stores';
import type { TRequestStoreGrant } from './factory/shared';

// how the capability reaches the store: the host may route it (the dev worker serves its own
// origin from disk — a loopback socket per store call is the exhaustion we have already hit)
let capabilityFetch: typeof fetch | undefined;

/** the fetch every store capability of this host uses (dev: its local, socket-free fetch) */
export function useCapabilityFetch(fetchImpl: typeof fetch): void {
  capabilityFetch = fetchImpl;
}

export class StoreCapability extends WorkerEntrypoint<unknown, IHostStoreGrant> implements IStoreCapability {
  private core(): IStoreCapability {
    return createStoreCapability(this.ctx.props, capabilityFetch);
  }

  get(key: string): Promise<Response> {
    return this.core().get(key);
  }

  conditionalGet(key: string, etag: string | null): Promise<Response> {
    return this.core().conditionalGet(key, etag);
  }

  list(prefix: string): Promise<IListedObject[]> {
    return this.core().list(prefix);
  }

  put(key: string, body: string | Uint8Array, meta?: IPutMeta): Promise<Response> {
    return this.core().put(key, body, meta);
  }

  delete(key: string): Promise<Response> {
    return this.core().delete(key);
  }
}

/** the per-request execution context a host's fetch handler receives — only `exports` is used */
export interface IHostContext {
  readonly exports?: Record<string, unknown>;
  /** finishes work after the answer left (keeping a streamed render at the edge) */
  waitUntil?(work: Promise<unknown>): void;
}

/**
 * The runner's grant function for a host: RPC stubs through `ctx.exports`. Without `ctx.exports`
 * (node execution, tests) there is nothing to grant through — the runner then hands isolates the
 * in-process capability object. That never leaks a key either: its grant sits in `#` private
 * fields, which neither JSON nor structured clone carry — a real Worker Loader would pass the
 * isolate an empty object, a loud failure at the first call, not a silent key.
 */
export function grantThrough(ctx: IHostContext | undefined, managedRead?: IManagedStoreReadPort, previewRead?: IPreviewReadView): TRequestStoreGrant | undefined {
  const entrypoint = ctx?.exports?.StoreCapability as ((options: { props: IHostStoreGrant }) => unknown) | undefined;
  return typeof entrypoint === 'function' ? Object.assign((grant: Parameters<TRequestStoreGrant>[0], request: Request, view: Parameters<TRequestStoreGrant>[2], assets?: Parameters<TRequestStoreGrant>[3]) => entrypoint({ props: storeGrantFor(grant, request, view, assets, managedRead, previewRead) }), { viewKey: previewRead?.isolationKey ?? null }) : undefined;
}

export type { IManagedStoreReadPort, IMaterializedStoreAsset } from './storeBoundary';

export type { IPreviewResourceGrant, IPreviewReadView } from './previewGrant';
