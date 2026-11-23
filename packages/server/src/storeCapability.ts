// Portable store capability contracts and host-side grant helpers.
// The runtime-specific `StoreCapability` WorkerEntrypoint lives in `@mosetta/workerd/storeCapability`.
import { storeGrantFor } from './storeGrant';
import type { IPreviewReadView } from './previewGrant';
import type { IManagedStoreReadPort } from './storeBoundary';
import type { IHostStoreGrant } from './storeGrant';
import type { TRequestStoreGrant } from './factory/shared';

// how the capability reaches the store: the host may route it (the dev worker serves its own
// origin from disk — a loopback socket per store call is the exhaustion we have already hit)
let capabilityFetch: typeof fetch | undefined;

/** the fetch every store capability of this host uses (dev: its local, socket-free fetch) */
export function useCapabilityFetch(fetchImpl: typeof fetch): void {
  capabilityFetch = fetchImpl;
}

/** reads the host-configured fetch implementation for store capability adapters */
export function capabilityFetchOf(): typeof fetch | undefined {
  return capabilityFetch;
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
