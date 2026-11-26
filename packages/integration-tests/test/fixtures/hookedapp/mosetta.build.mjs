// PORTABLE tenant config WITH WASM: Lightning CSS is a real wasm css compiler.
// Uses unified async `esbuildOptions` hook; works identically in Node and inside the workerd isolate.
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
  async esbuildOptions(options, { target }) {
    if (target !== 'module') return options;
    await inited;
    const out = transform({
      filename: 'inline.css',
      code: new TextEncoder().encode(INLINE_CSS),
      minify: true,
    });
    const minified = new TextDecoder().decode(out.code);
    const existing = options.banner?.js ?? '';
    return {
      ...options,
      banner: {
        ...options.banner,
        js: `${existing}\nglobalThis.__hookedByTenantConfig = ${JSON.stringify(`hooked:${minified}`)};`,
      },
    };
  },
};
