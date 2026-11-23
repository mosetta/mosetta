// the runtime module's types come from a local shim (no @cloudflare/workers-types in the repo);
// the reference makes it visible to every program that compiles this file, not only this package's
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./cloudflareWorkers.d.ts" />
// The workerd host's store capability — the RPC entrypoint behind every stub an isolate gets instead
// of a key. A host worker module RE-EXPORTS `StoreCapability` (a named export is what `ctx.exports`
// offers), and hands `grantThrough(ctx)` to the runner: a grant becomes
// `ctx.exports.StoreCapability({ props: grant })`. The props — the provider with its keys and the
// granted mode — stay on the host's side; the isolate sees five methods, no more.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { capabilityFetchOf, grantThrough, useCapabilityFetch } from '@mosetta/server/storeCapability';
import type { IHostContext, IManagedStoreReadPort, IMaterializedStoreAsset, IPreviewReadView, IPreviewResourceGrant } from '@mosetta/server/storeCapability';
import { createStoreCapability } from '@mosetta/server/storeGrant';
import type { IHostStoreGrant } from '@mosetta/server/storeGrant';
import type { IListedObject, IPutMeta, IStoreCapability } from '@mosetta/stores';

export class StoreCapability extends WorkerEntrypoint<unknown, IHostStoreGrant> implements IStoreCapability {
  private core(): IStoreCapability {
    return createStoreCapability(this.ctx.props, capabilityFetchOf());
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

export { grantThrough, useCapabilityFetch };

export type { IHostContext, IManagedStoreReadPort, IMaterializedStoreAsset, IPreviewReadView, IPreviewResourceGrant };
