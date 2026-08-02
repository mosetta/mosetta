import { RenderWorker } from './RenderWorker';
import type { IRenderEnv } from './types';

// Cloudflare Workers entry (workerd). One warm RenderWorker per isolate — keeps the pages cache.
let worker: RenderWorker | null = null;

export default {
  async fetch(request: Request, env: IRenderEnv): Promise<Response> {
    if (!worker) worker = RenderWorker.fromEnv(env);
    return worker.fetch(request, env);
  },
};
