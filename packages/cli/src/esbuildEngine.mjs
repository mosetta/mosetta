import os from 'node:os';

/**
 * The default Node build engine: native `esbuild` (same pinned version as `esbuild-wasm` in
 * browser-forge and workerd isolates — byte-for-byte identical output with 8–10x speed).
 */
let engine = null;

export function createEsbuildEngine() {
  if (!engine) engine = build();
  return engine;
}

async function build() {
  const esbuild = await import('esbuild');
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 4;
  return {
    concurrency: Math.min(8, Math.max(2, cpus)),
    transform: (code, options) => esbuild.transform(code, options),
    bundle: (options) => esbuild.build(options),
  };
}
