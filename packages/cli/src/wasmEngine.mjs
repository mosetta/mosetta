import fs from 'node:fs';

/**
 * The ONLY build engine of the framework: `@rollup/browser` for the module graph +
 * `esbuild-wasm` for transpilation and private monoliths. The same set ships into the isolate,
 * so dev, CI and the platform build the graph with the same code.
 *
 * We deliberately have no native binaries: per-OS platform builds (and their differences),
 * optional dependencies in CI and differential "two engines produce the same bytes" checks are
 * a class of problems that simply never arises with a single wasm engine. Extra speed — the
 * `mosetta.engine.mjs` hook (engineLoader.mjs); the rules of the game then shift to the developer.
 *
 * IMPORTANT about the FS: a wasm build has no FS of ITS OWN, it takes the host's syscall shim —
 * in node that is the real `fs` (the engine reads the disk!), in workerd — nothing. So "wasm
 * engine" does not guarantee portability by itself; the gate is the virtual world (memory FS).
 */

// `@rollup/browser` targets the browser and pulls its wasm via `fetch` from `import.meta.url`.
// In node the file:// scheme has no fetch. We install a NARROW shim: only file://*.wasm is read
// from disk, everything else delegates to the real fetch. The isolate does not need this shim —
// wasm arrives there as a declared module (workerd forbids runtime wasm compilation).
let fetchPatched = false;
function installFileWasmFetch() {
  if (fetchPatched) return;
  fetchPatched = true;
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    if (url.startsWith('file://') && url.endsWith('.wasm')) {
      return new Response(fs.readFileSync(new URL(url)), { headers: { 'content-type': 'application/wasm' } });
    }
    return original(input, init);
  };
}

// esbuild-wasm initializes EXACTLY ONCE per process — a second call throws
let engine = null;
export function createWasmEngine() {
  if (!engine) engine = build();
  return engine;
}

async function build() {
  installFileWasmFetch();
  const [{ rollup }, esbuild] = await Promise.all([
    import('@rollup/browser'),
    import('esbuild-wasm'),
  ]);
  await esbuild.initialize({ worker: false });
  return {
    rollup,
    transform: (code, options) => esbuild.transform(code, options),
    bundle: (options) => esbuild.build(options),
  };
}
