import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { bundleServer } from '../../../cli/src/serverPackage.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIBLING_WORKERD_DIR = path.resolve(HERE, '..', '..', '..', 'workerd');

function resolveWorkerdEntry(subpath, siblingFile) {
  try {
    return require.resolve(`@mosetta/workerd/${subpath}`);
  } catch {
    return path.join(SIBLING_WORKERD_DIR, 'src', siblingFile);
  }
}

export const SERVER_WORKER_ENTRY = resolveWorkerdEntry('worker', 'worker.ts');
// dev entry: render + static serving from a Durable Object on a single port
export const SERVER_DEV_WORKER_ENTRY = resolveWorkerdEntry('devWorker', 'devWorker.ts');

// Bundle the @mosetta/workerd worker (TS, OOP) into a single ESM module for workerd. Web API only
// (platform 'neutral') — runs unchanged in the Workers runtime.
//
// `dev: true` takes a DIFFERENT entry — `devWorker.ts`: the same render plus static serving from
// a Durable Object and the rebuild control channel (one port in dev). The prod worker knows
// nothing about it: dev knowledge lives in a separate facet, not in a flag inside the runner.
export async function buildRenderWorker({ mode = 'development', dev = false } = {}) {
  return bundleServer(dev ? SERVER_DEV_WORKER_ENTRY : SERVER_WORKER_ENTRY, { platform: 'neutral', mode });
}
