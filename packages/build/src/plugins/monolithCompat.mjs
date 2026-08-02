import { builtinModules, path } from '../nodeApi.mjs';

/**
 * Monolith compatibility with workerd — the FRAMEWORK DEFAULTS of packing: everything that used
 * to be a "recipe" in the platform's distro.build.mjs lives here in one place and works for any
 * server facet. None of it requires node — the shims are generated as virtual modules.
 *
 * What and why:
 *  - BARE standard-library names (`fs`, `process`, …): the CJS ecosystem demands them via
 *    DYNAMIC require too — external would yield "Dynamic require is not supported". We
 *    substitute a virtual shim that STATICALLY re-exports `node:*` (while `node:*` stays
 *    external — workerd provides it under nodejs_compat, the runner enables the flags at
 *    composition);
 *  - `cjs-module-lexer`: its `import` entry compiles wasm at runtime (forbidden in workerd).
 *    We resolve WITHOUT conditions (require semantics) — the package's exports map itself
 *    yields the pure-JS entry `lexer.js` via the `default` branch. This picks an entry the
 *    author declared, it is not a patch;
 *  - `graceful-fs`: monkey-patches fs at top level, and workerd's fs is frozen — we substitute
 *    the fs shim (nobody calls this package's file functions inside the isolate);
 *  - `@rollup/browser`: fetches its wasm via `fetch(new URL(..., import.meta.url))` and cannot
 *    accept a precompiled WebAssembly.Module (esbuild-wasm can: `initialize({wasmModule})`).
 *    The only real patch: the default URL is replaced with `globalThis.__ROLLUP_WASM__`, where
 *    the action puts the DECLARED wasm module. Goes away once upstream adds a parameter.
 */

const SHIM_NAMESPACE = 'distrojs-node-shim';
// there is nothing esbuild can turn a `require()` of an external module into ("Dynamic require
// is not supported"), so `node:*` require calls also go to the shim — it gives a STATIC binding;
// `node:*` import declarations stay external (workerd provides them)
const REQUIRE_KINDS = new Set(['require-call', 'require-resolve']);
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BARE_BUILTINS_RE = new RegExp(`^(${builtinModules.map(escape).join('|')})$`);
const ROLLUP_WASM_URL_RE = /void 0===(\w+)&&\(\1=new URL\("bindings_wasm_bg\.wasm",[^)]*\)\)/;

export function monolithCompat(fileSystem, resolver) {
  return {
    name: 'distrojs-monolith-compat',
    setup(build) {
      build.onResolve({ filter: BARE_BUILTINS_RE }, (args) => ({
        path: args.path,
        namespace: SHIM_NAMESPACE,
      }));
      build.onResolve({ filter: /^node:/ }, (args) => (REQUIRE_KINDS.has(args.kind)
        ? { path: args.path.slice('node:'.length), namespace: SHIM_NAMESPACE }
        : null));
      build.onResolve({ filter: /^graceful-fs$/ }, () => ({ path: 'fs', namespace: SHIM_NAMESPACE }));
      build.onLoad({ filter: /.*/, namespace: SHIM_NAMESPACE }, (args) => ({
        contents: `import * as ns from 'node:${args.path}';\n`
          + 'export default ns.default ?? ns;\n'
          + `export * from 'node:${args.path}';\n`,
        loader: 'js',
      }));

      build.onResolve({ filter: /^cjs-module-lexer$/ }, (args) => ({
        path: resolver.resolve('cjs-module-lexer', args.resolveDir || path.dirname(args.importer), null),
      }));

      build.onLoad({ filter: /rollup\.browser\.js$/ }, (args) => ({
        contents: fileSystem.readFile(args.path, 'utf8')
          .replace(ROLLUP_WASM_URL_RE, 'void 0===$1&&($1=globalThis.__ROLLUP_WASM__)'),
        loader: 'js',
      }));
    },
  };
}

/** esbuild options complementing the plugin: standard library external, URL base and cwd pinned. */
export function monolithCompatOptions() {
  return {
    external: ['node:*'],
    define: { 'import.meta.url': JSON.stringify('file:///bundle/module.js') },
    // Small runtime divergences that must be closed before the first line of foreign code:
    //  - workerd's process has no cwd(), and engines/postcss call it when normalizing paths
    //    (in the monolith's world all paths are absolute, any root will do);
    //  - workerd DELIBERATELY withholds FinalizationRegistry (GC observability), while the napi
    //    bridges of wasm packages (napi-wasm in lightningcss-wasm) register handle disposal in
    //    it. A no-op means handles are not freed on GC — for a short-lived build isolate that is
    //    bounded memory, not a production leak.
    banner: {
      js: 'globalThis.process&&typeof globalThis.process.cwd!=="function"&&(globalThis.process.cwd=()=>"/");'
        + 'globalThis.FinalizationRegistry||(globalThis.FinalizationRegistry=class{register(){}unregister(){}});',
    },
  };
}
