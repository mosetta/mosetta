/**
 * @doc Request gate and SSR degradation
 *
 * Portable HTTP fetch entrypoint wrapping a warm `FactoryGate` per isolate. `FactoryGate` resolves
 * the target site, normalizes incoming URLs, selects the execution line (live site, preview, or
 * server action), and forwards requests to isolated render or action workers with scoped
 * capabilities.
 *
 * Query normalization strips configured tracking parameters (`cache.ignoreQuery`, with common ad
 * tags ignored by default) before cache key lookup and rendering so identical pages share one
 * cached representation, while preserving protocol parameters (`previewToken`, `editorBridge`,
 * `__mosetta_doc`).
 *
 * Server-side rendering follows effective-SSR pruning (`ssr: true` on the page root enables SSR;
 * `ssr: false` on any node prunes its subtree from SSR to client-only rendering). SSR is strictly
 * an optimization and never returns HTTP 500 on tile linking or render failure: it degrades to the
 * client boot shell and stamps `x-mosetta-degraded: 1`, signalling edge caches not to store the
 * degraded response.
 */
import { FactoryGate } from './FactoryGate';
import { grantThrough } from './storeCapability';
import type { IHostContext } from './storeCapability';
import type { IRenderEnv } from './types';

// Portable fetch entry. One warm FactoryGate per isolate — keeps the pages cache.
let worker: FactoryGate | null = null;

export default {
  async fetch(request: Request, env: IRenderEnv, ctx?: IHostContext): Promise<Response> {
    if (!worker) worker = FactoryGate.fromEnv(env);
    return worker.fetch(request, env, grantThrough(ctx));
  },
};
