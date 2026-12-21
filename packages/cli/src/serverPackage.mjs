import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createEsbuildEngine } from './esbuildEngine.mjs';

const require = createRequire(import.meta.url);

// @mosetta/server holds the render runtime (TS, OOP). The CLI consumes it as SOURCE via esbuild (same
// convention as the @mosetta/* libraries) — bundled for workerd (the worker) or imported in node
// (SSG renderer / tests). No compiled dist is ever emitted: `.ts` is the canonical form.
//
export const SERVER_RENDER_ENTRY = require.resolve('@mosetta/server/render');
export const DEV_RUNTIME_ENTRY = require.resolve('@mosetta/dev-runtime');
export const SCAFFOLD_ENTRY = require.resolve('@mosetta/scaffold');

// The dev bundle runs from a temporary directory. Resolve installed host modules from
// their actual importer so workers and native assets retain their package-relative URLs.
const HOST_PACKAGES = {
  name: 'mosetta-installed-hosts',
  setup(build) {
    build.onResolve({ filter: /^@mosetta\/(node-host|isolate|sql)(\/|$)/ }, ({ path: name, importer }) => ({
      path: pathToFileURL(createRequire(importer).resolve(name)).href, external: true,
    }));
  },
};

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
  const { bundle } = await createEsbuildEngine();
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
    ...(platform === 'node' ? { plugins: [WORKERS_SHIM, HOST_PACKAGES] } : { external: ['cloudflare:*'] }),
  });
  return result.outputFiles[0].text;
}

// Bundle + import a server entry for in-process (node) use; returns { module, cleanup }.
export async function importServer(entry, { platform = 'node' } = {}) {
  const code = await bundleServer(entry, { platform });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-server-'));
  const file = path.join(dir, 'entry.mjs');
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    fs.writeFileSync(file, code);
    return { module: await import(pathToFileURL(file).href), cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

let cachedScaffoldPromise = null;

export async function loadScaffold() {
  if (!cachedScaffoldPromise) {
    cachedScaffoldPromise = importServer(SCAFFOLD_ENTRY, { platform: 'node' })
      .then(({ module, cleanup }) => { cleanup(); return module; })
      .catch((error) => {
        cachedScaffoldPromise = null;
        throw error;
      });
  }
  return cachedScaffoldPromise;
}
