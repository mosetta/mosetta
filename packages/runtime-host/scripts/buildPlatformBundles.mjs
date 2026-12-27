#!/usr/bin/env node
/**
 * Builds standalone production platform bundles (`platform.mjs`, `api.mjs`, `auth.mjs`,
 * `manifest.json`) for `mosetta-rt serve --bundles-dir <dir>`.
 *
 * Usage:
 *   node packages/runtime-host/scripts/buildPlatformBundles.mjs [--out <dir>] [--minify]
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(pkgRoot, '../..');

let outDir = path.join(pkgRoot, 'dist', 'bundles');
let minify = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out' && args[i + 1]) {
    outDir = path.resolve(args[i + 1]);
    i += 1;
  } else if (args[i] === '--minify') {
    minify = true;
  }
}

const req = createRequire(import.meta.url);
const esbuild = req('esbuild');

function createWorkspacePlugin() {
  const packagesDir = path.join(repoRoot, 'packages');
  const exportMap = new Map();
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgJsonPath = path.join(packagesDir, entry.name, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    if (!pkg.name || !pkg.exports) continue;
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      if (typeof target !== 'string') continue;
      const spec = subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`;
      exportMap.set(spec, path.resolve(packagesDir, entry.name, target));
    }
  }
  return {
    name: 'mosetta-workspace-resolve',
    setup(build) {
      build.onResolve({ filter: /^@mosetta\// }, (resolveArgs) => {
        const hit = exportMap.get(resolveArgs.path);
        return hit ? { path: hit } : null;
      });
      build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
        path: 'cloudflare:workers',
        namespace: 'mosetta-cf-shim',
      }));
      build.onLoad({ filter: /.*/, namespace: 'mosetta-cf-shim' }, () => ({
        contents: 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
        loader: 'js',
      }));
    },
  };
}

const realDir = path.join(pkgRoot, 'src', 'platform', 'real');
const targets = [
  { tenantKey: 'sys:platform', entry: 'platform.mjs', src: path.join(realDir, 'realPlatformWorker.ts'), bindings: ['DATABASE', 'STORE', 'SECRETS', 'INVOKE', 'LOADER'] },
  { tenantKey: 'sys:api', entry: 'api.mjs', src: path.join(realDir, 'realApiWorker.ts'), bindings: ['DATABASE', 'STORE', 'SECRETS', 'INVOKE', 'LOADER'] },
  { tenantKey: 'sys:auth', entry: 'auth.mjs', src: path.join(realDir, 'realAuthWorker.ts'), bindings: ['DATABASE', 'STORE', 'SECRETS', 'INVOKE'] },
];

fs.mkdirSync(outDir, { recursive: true });
const plugin = createWorkspacePlugin();

for (const t of targets) {
  const result = await esbuild.build({
    entryPoints: [t.src],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser', 'import', 'default'],
    mainFields: ['browser', 'module', 'main'],
    target: 'es2022',
    minify,
    write: false,
    tsconfigRaw: JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
    nodePaths: [
      path.join(repoRoot, 'node_modules'),
      path.join(repoRoot, 'packages/react/node_modules'),
      path.join(repoRoot, 'packages/server-action/node_modules'),
    ],
    plugins: [plugin],
    logLevel: 'silent',
  });
  const text = result.outputFiles?.[0]?.text;
  if (!text) throw new Error(`esbuild produced no output for ${t.src}`);
  fs.writeFileSync(path.join(outDir, t.entry), text, 'utf8');
  console.log(`[bundles] ${t.entry} (${Math.round(Buffer.byteLength(text) / 1024)} KiB)`);
}

const manifest = {
  workers: targets.map((t) => ({
    tenantKey: t.tenantKey,
    entry: t.entry,
    modules: { [t.entry]: t.entry },
    bindings: t.bindings,
    dbNamespace: 'registry',
  })),
};
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
console.log(`[bundles] wrote manifest.json to ${outDir}`);
