import { bundleServer, SERVER_WORKER_ENTRY, SERVER_DEV_WORKER_ENTRY } from './serverPackage.mjs';

// Bundle the @distrojs/server worker (TS, OOP) into a single ESM module for workerd. Web API only
// (platform 'neutral') — runs unchanged in the Workers runtime.
//
// `dev: true` takes a DIFFERENT entry — `devWorker.ts`: the same render plus static serving from
// a Durable Object and the rebuild control channel (one port in dev). The prod worker knows
// nothing about it: dev knowledge lives in a separate facet, not in a flag inside the runner.
export async function buildRenderWorker({ mode = 'development', dev = false } = {}) {
  return bundleServer(dev ? SERVER_DEV_WORKER_ENTRY : SERVER_WORKER_ENTRY, { platform: 'neutral', mode });
}
