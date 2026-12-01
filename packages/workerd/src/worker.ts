// Layer 1 Cloudflare Workers (`workerd`) thin adapter boundary:
// - Exposes only provider-specific runtime glue (`WorkerEntrypoint` / `DurableObject` adapters
//   behind portable `IStoreCapability` / `IDatabaseRpc` ports) and delegates all request handling
//   to Layer 2 `@mosetta/server` (`FactoryGate`).
// - Keep zero business logic here; new features belong in Layer 3 (or portable Layer 2 ports).
import { FactoryGate } from '@mosetta/server/factoryGate';
import { grantThrough } from '@mosetta/server/storeCapability';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IRenderEnv } from '@mosetta/server/types';

// the store capability every isolate reaches its stores through — offered via ctx.exports
export { StoreCapability } from './storeCapability';

// Cloudflare Workers entry (workerd). One warm FactoryGate per isolate — keeps the pages cache.
let worker: FactoryGate | null = null;

export default {
  async fetch(request: Request, env: IRenderEnv, ctx?: IHostContext): Promise<Response> {
    if (!worker) worker = FactoryGate.fromEnv(env);
    return worker.fetch(request, env, grantThrough(ctx));
  },
};
