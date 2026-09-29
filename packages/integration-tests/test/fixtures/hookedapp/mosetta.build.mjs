// PORTABLE tenant config WITH WASM: Lightning CSS is a real wasm css compiler.
// The same code works in two environments:
//  - node (local build): the package's `node` exports condition serves an entry that reads the
//    wasm from disk itself and auto-initializes; `init()` is a no-op;
//  - isolate (recomposition phase 2): the wasm arrives as a DECLARED set module — added by the
//    runner via the `buildConfigWasm` data handle from mosetta.json — and `init` receives a ready
//    WebAssembly.Module (runtime compilation is forbidden).
import init, { transform } from 'lightningcss-wasm';

async function ready() {
  try {
    // computed specifier: the module exists only in the isolate's set
    const specifier = './lightningcss_node.wasm';
    const ns = await import(specifier);
    await init(Promise.resolve(ns.default));
  } catch {
    await init(); // the node entry has already initialized itself
  }
}
const inited = ready();

const INLINE_CSS = '.a { color: #ff0000; margin: 0px 0px 0px 0px; }';

export default {
  clientPlugins() {
    return [{
      name: 'stamp-hook',
      async transform(code, id) {
        if (!id.endsWith('.tsx')) return null;
        await inited;
        const out = transform({
          filename: 'inline.css',
          code: new TextEncoder().encode(INLINE_CSS),
          minify: true,
        });
        const minified = new TextDecoder().decode(out.code);
        // a side-effect, not a comment/constant: survives the transpiler and tree-shaking
        return `globalThis.__hookedByTenantConfig = ${JSON.stringify(`hooked:${minified}`)};\n${code}`;
      },
    }];
  },
};
