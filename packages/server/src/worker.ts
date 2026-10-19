import { FactoryGate } from './FactoryGate';
import { grantThrough } from './storeCapability';
import type { IHostContext } from './storeCapability';
import type { IRenderEnv } from './types';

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
