import { WORKER_BRIDGE_SOURCE } from './isolateWorkerBridge';
import { WORKER_CAPABILITIES_SOURCE } from './isolateWorkerCapabilities';
import {
  WORKER_ENV_GUARD_SOURCE,
  WORKER_FETCH_GUARD_SOURCE,
  WORKER_WASM_GUARD_SOURCE,
} from './isolateWorkerLimits';
import { WORKER_MODULE_HOOKS_SOURCE } from './isolateWorkerModuleHooks';
import { renderIsolateWorkerPrelude } from './isolateWorkerPrelude';
import { DISALLOWED_BARE_NODE_BUILTINS } from './limits';

/**
 * Renders the self-contained pure-ESM JavaScript source executed inside each `node:worker_threads`
 * isolate via `new Worker(source, { eval: true, workerData, resourceLimits })`.
 *
 * Kept as a generated source string so bundling `@mosetta/dev-runtime` with `esbuild` requires no
 * external worker entry files on disk.
 */
export function renderIsolateWorkerSource(): string {
  const disallowedBareJson = JSON.stringify(DISALLOWED_BARE_NODE_BUILTINS);
  return [
    renderIsolateWorkerPrelude(disallowedBareJson),
    WORKER_WASM_GUARD_SOURCE,
    WORKER_MODULE_HOOKS_SOURCE,
    WORKER_ENV_GUARD_SOURCE,
    WORKER_CAPABILITIES_SOURCE,
    WORKER_FETCH_GUARD_SOURCE,
    WORKER_BRIDGE_SOURCE,
  ].join('\n\n') + '\n';
}
