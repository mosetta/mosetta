import { path } from '../nodeApi.mjs';

const TS_RE = /\.(ts|tsx)$/;
const LOADER = { '.ts': 'ts', '.tsx': 'tsx' };

// Transpile policy belongs to the BUILD, not the engine: the engine only knows "string in, string out".
const TRANSFORM = {
  jsx: 'automatic',
  target: 'es2020',
  tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
};

/**
 * TS/TSX transpilation as an ENGINE CAPABILITY, not a binding to a native binary.
 *
 * This used to be `rollup-plugin-esbuild`, pulling the platform esbuild binary — the last
 * engine-bound node of the client path, not portable into an isolate. Now the plugin asks the
 * engine for `transform(code, opts)`; which esbuild stands behind it — native or wasm — is
 * decided by whoever injected the engine. Resolution is not part of this: `portResolve`
 * covers it entirely.
 */
export function transformTs(engine) {
  return {
    name: 'distrojs-transform',
    async transform(code, id) {
      if (!TS_RE.test(id)) return null;
      const r = await engine.transform(code, {
        ...TRANSFORM,
        loader: LOADER[path.extname(id)],
        sourcefile: id,
        sourcemap: true,
      });
      return { code: r.code, map: r.map || null };
    },
  };
}

/**
 * Minification — a post-pass over the finished chunk (prod). Mangling touches only the
 * artifact's internal scope: the `System.register` name, dependency specifiers and export names
 * are string literals, so cross-artifact linkage survives it unchanged.
 */
export function minifyChunk(engine) {
  return {
    name: 'distrojs-minify',
    async renderChunk(code) {
      const r = await engine.transform(code, {
        loader: 'js',
        minify: true,
        target: TRANSFORM.target,
        sourcemap: true,
      });
      return { code: r.code, map: r.map || null };
    },
  };
}
