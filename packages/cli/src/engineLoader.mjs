import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEsbuildEngine } from './esbuildEngine.mjs';

/**
 * Build engine loader: defaults to native `esbuild` in Node (`{ transform, bundle }`).
 * `mosetta.engine.mjs` is an escape hatch for supplying a custom engine factory (e.g.
 * `esbuild-wasm` or an instrumented wrapper) returning `{ transform, bundle }`.
 */
const ENGINE_FILE = 'mosetta.engine.mjs';
const REQUIRED = ['transform', 'bundle'];

export async function loadEngine(root, { mode = 'development', log = () => {} } = {}) {
  const file = path.join(root, ENGINE_FILE);
  let mtimeMs;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return createEsbuildEngine();
  }
  // cache-bust by mtime: the ESM import cache is permanent, a hook edit must be picked up without a restart
  const ns = await import(`${pathToFileURL(file).href}?v=${mtimeMs}`);
  if (typeof ns.default !== 'function') {
    throw new Error(`${ENGINE_FILE} must default-export a factory returning { transform, bundle }`);
  }
  const engine = await ns.default({ mode });
  const missing = REQUIRED.filter((k) => typeof engine?.[k] !== 'function');
  if (missing.length) {
    throw new Error(`${ENGINE_FILE}: the engine must provide functions ${REQUIRED.join(', ')} (missing: ${missing.join(', ')})`);
  }
  log(`engine: ${ENGINE_FILE} — custom build engine; parity with the platform's build is on you`);
  return engine;
}
