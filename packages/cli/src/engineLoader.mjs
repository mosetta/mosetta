import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWasmEngine } from './wasmEngine.mjs';

/**
 * Build engine: ONE for all environments — wasm (the parity policy).
 *
 * The framework deliberately ships no native binaries: they bring a class of problems we do not
 * have to own — per-OS platform builds (and their differences), optional dependencies and
 * postinstall in CI, plus the need to differentially verify that two engines produce the same
 * bytes. Wasm behaves identically on the developer's machine, in the CI pipeline and in the
 * isolate; everything else in the build is plain JS.
 *
 * `mosetta.engine.mjs` is an escape hatch for a developer who values speed more: a default export
 * of a factory returning `{ rollup, transform, bundle }` (e.g. native rollup+esbuild). The rules
 * of the game transfer to it: artifacts must keep the protocol shape (checked by
 * `assertNamedRegister`), and parity with the isolate build is its responsibility.
 * The hook is NOT applied IN THE ISOLATE: building the hook itself needs an engine — chicken and
 * egg; there the engine arrives as the declared wasm modules of the set.
 */

const ENGINE_FILE = 'mosetta.engine.mjs';
const REQUIRED = ['rollup', 'transform', 'bundle'];

export async function loadEngine(root, { mode = 'development', log = () => {} } = {}) {
  const file = path.join(root, ENGINE_FILE);
  let mtimeMs;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return createWasmEngine(); // default: wasm — the same set that ships into the isolate
  }
  // cache-bust by mtime: the ESM import cache is permanent, a hook edit must be picked up without a restart
  const ns = await import(`${pathToFileURL(file).href}?v=${mtimeMs}`);
  if (typeof ns.default !== 'function') {
    throw new Error(`${ENGINE_FILE} must default-export a factory returning { rollup, transform, bundle }`);
  }
  const engine = await ns.default({ mode });
  const missing = REQUIRED.filter((k) => typeof engine?.[k] !== 'function');
  if (missing.length) {
    throw new Error(`${ENGINE_FILE}: the engine must provide functions ${REQUIRED.join(', ')} (missing: ${missing.join(', ')})`);
  }
  log(`engine: ${ENGINE_FILE} — custom distributive engine; parity with the isolate build is on you`);
  return engine;
}
