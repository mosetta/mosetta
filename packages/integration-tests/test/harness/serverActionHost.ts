// Factory inputs below model the trusted host side. Draft access still uses the real persistent
// local actor, bootstrap cookie and exact saved-target read port, never an incoming access flag.
import { FactoryGate } from '../../../server/src/FactoryGate';
import { grantThrough } from '../../../server/src/storeCapability';
import type { IHostContext } from '../../../server/src/storeCapability';
import type { IRenderEnv } from '../../../server/src/types';
import { devContentContext, handleDevContentBootstrap } from '../../../workerd/src/devContentCommands';
import type { IDevContentEnv } from '../../../workerd/src/devContentCommands';
import { devPreviewReadsThrough } from '../../../workerd/src/devStoreReads';
import { handleDevProjectMemory } from '../../../workerd/src/devProjectMemoryRoute';
import { DRAFT_ACCESS_HEADER } from '../../../server-action/src/core/core';
export { StoreCapability } from '../../../workerd/src/storeCapability';
export { DevContentProject } from '../../../workerd/src/devContentCommands';
export { DevStoreRead } from '../../../workerd/src/devStoreReads';
export { DevProjectDatabase } from '../../../workerd/src/devProjectDatabase';

let worker: FactoryGate | null = null;
export default {
  async fetch(request: Request, env: IRenderEnv & IDevContentEnv, ctx: IHostContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    const bootstrap = await handleDevContentBootstrap(request, env, path);
    if (bootstrap) return bootstrap;
    const principal = await devContentContext(request, env, false);
    const memory = await handleDevProjectMemory(request, env, principal, path);
    if (memory) return memory;
    const preview = await devPreviewReadsThrough(request, env, ctx, principal);
    const headers = new Headers(request.headers);
    headers.delete(DRAFT_ACCESS_HEADER);
    if (preview) headers.set(DRAFT_ACCESS_HEADER, '1');
    if (!worker) worker = FactoryGate.fromEnv(env);
    return worker.fetch(new Request(request, { headers }), env, grantThrough(ctx, undefined, preview));
  },
};
