import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createWasmEngine } from './wasmEngine.mjs';

const require = createRequire(import.meta.url);

// @mosetta/server holds the render runtime (TS, OOP). The CLI consumes it as SOURCE via esbuild (same
// convention as the @mosetta/* libraries) — bundled for workerd (the worker) or imported in node
// (SSG renderer / tests). No compiled dist is ever emitted: `.ts` is the canonical form.
//
// Resolution prefers node module resolution via the package's `exports` map (`./worker`, `./render`), so
// it keeps working once @mosetta/server is a real dependency / published to npm (installed under
// node_modules by package NAME, not sibling-dir layout). It falls back to the monorepo sibling path for
// now, because the package isn't yet symlinked into node_modules (nothing declares it as a dependency).
const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIBLING_SERVER_DIR = path.resolve(CLI_ROOT, '..', 'server');
const SIBLING_DEV_RUNTIME_DIR = path.resolve(CLI_ROOT, '..', 'dev-runtime');
const SIBLING_SCAFFOLD_DIR = path.resolve(CLI_ROOT, '..', 'scaffold');

function resolveEntry(pkgName, siblingDir, subpath, siblingFile) {
  try {
    return require.resolve(subpath ? `${pkgName}/${subpath}` : pkgName);
  } catch {
    return path.join(siblingDir, 'src', siblingFile);
  }
}

export const SERVER_RENDER_ENTRY = resolveEntry('@mosetta/server', SIBLING_SERVER_DIR, 'render', 'renderNode.ts');
export const DEV_RUNTIME_ENTRY = resolveEntry('@mosetta/dev-runtime', SIBLING_DEV_RUNTIME_DIR, '', 'dev-runtime.ts');
export const SCAFFOLD_ENTRY = resolveEntry('@mosetta/scaffold', SIBLING_SCAFFOLD_DIR, '', 'scaffold.ts');

// Bundle a server entry to a single ESM string. platform 'neutral' = Web API (workerd); 'node' = in-process.
// In-process (node) execution of a server entry — tests, the static render: workerd's own
// `cloudflare:workers` does not exist there. The host entrypoint only needs the base class to
// exist; node has no ctx.exports, so the runner falls back to in-process capabilities.
const WORKERS_SHIM = {
  name: 'mosetta-cloudflare-workers-shim',
  setup(build) {
    build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare:workers', namespace: 'mosetta-cf-shim' }));
    build.onLoad({ filter: /.*/, namespace: 'mosetta-cf-shim' }, () => ({
      contents: 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
      loader: 'js',
    }));
  },
};

export async function bundleServer(entry, { platform = 'neutral', mode = 'development' } = {}) {
  // with the same wasm engine as the distributive: the CLI has no native binaries
  const { bundle } = await createWasmEngine();
  const result = await bundle({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform,
    ...(platform === 'neutral' ? { mainFields: ['module', 'main'] } : {}),
    target: 'es2022',
    tsconfigRaw: '{"compilerOptions":{"experimentalDecorators":true}}',
    write: false,
    minify: mode === 'production',
    // the Workers runtime's own modules (WorkerEntrypoint for the store capability) — workerd
    // provides them at run time; in node a shim stands in
    ...(platform === 'node' ? { plugins: [WORKERS_SHIM] } : { external: ['cloudflare:*'] }),
  });
  return result.outputFiles[0].text;
}

// Bundle + import a server entry for in-process (node) use; returns { module, cleanup }.
export async function importServer(entry, { platform = 'node' } = {}) {
  const code = await bundleServer(entry, { platform });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-server-'));
  const file = path.join(dir, 'entry.mjs');
  fs.writeFileSync(file, code);
  const module = await import(pathToFileURL(file).href);
  return { module, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

let cachedScaffoldPromise = null;

export async function loadScaffold() {
  if (!cachedScaffoldPromise) {
    cachedScaffoldPromise = importServer(SCAFFOLD_ENTRY, { platform: 'node' })
      .then(({ module }) => module)
      .catch((error) => {
        cachedScaffoldPromise = null;
        throw error;
      });
  }
  return cachedScaffoldPromise;
}
