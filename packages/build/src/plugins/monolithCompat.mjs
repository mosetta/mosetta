import { builtinModules } from '../nodeApi.mjs';

/**
 * Monolith compatibility with workerd — the FRAMEWORK DEFAULTS of packing: everything that used
 * to be a "recipe" in the platform's mosetta.build.mjs lives here in one place and works for any
 * server facet. None of it requires node — the shims are generated as virtual modules.
 *
 * What and why:
 *  - BARE standard-library names (`fs`, `process`, …): the CJS ecosystem demands them via
 *    DYNAMIC require too — external would yield "Dynamic require is not supported". We
 *    substitute a virtual shim that STATICALLY re-exports `node:*` (while `node:*` stays
 *    external — workerd provides it under nodejs_compat, the runner enables the flags at
 *    composition);
 *  - `graceful-fs`: monkey-patches fs at top level, and workerd's fs is frozen — we substitute
 *    the fs shim (nobody calls this package's file functions inside the isolate).
 */

const SHIM_NAMESPACE = 'mosetta-node-shim';
const REQUIRE_KINDS = new Set(['require-call', 'require-resolve']);
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BARE_BUILTINS_RE = new RegExp(`^(${builtinModules.map(escape).join('|')})$`);

export function monolithCompat() {
  return {
    name: 'mosetta-monolith-compat',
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
    },
  };
}

/** esbuild options complementing the plugin: standard library external, URL base and cwd pinned. */
export function monolithCompatOptions() {
  return {
    external: ['node:*'],
    define: { 'import.meta.url': JSON.stringify('file:///bundle/module.js') },
    banner: {
      js: 'globalThis.process&&typeof globalThis.process.cwd!=="function"&&(globalThis.process.cwd=()=>"/");'
        + 'globalThis.FinalizationRegistry||(globalThis.FinalizationRegistry=class{register(){}unregister(){}});',
    },
  };
}
