/**
 * Single canonical builder for standalone production platform bundles (`platform.mjs`, `api.mjs`,
 * `auth.mjs`, `bundles-manifest.json`, and compatibility `manifest.json`) used identically by
 * Docker builds (`deploy/vps/runtime-host/Dockerfile`) and TypeScript E2E tests
 * (`PlatformBundleBuilder.buildProductionBundles`).
 *
 * Usage:
 *   node packages/runtime-host/scripts/buildPlatformBundles.mjs [--out <dir>] [--minify] [--quiet]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_PKG_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');
const DEFAULT_REPO_ROOT = path.resolve(DEFAULT_PKG_ROOT, '../..');

export const PRODUCTION_ESBUILD_OPTIONS = Object.freeze({
  bundle: true,
  format: 'esm',
  platform: 'browser',
  conditions: ['workerd', 'worker', 'browser', 'import', 'default'],
  mainFields: ['browser', 'module', 'main'],
  target: 'es2022',
});

export const PRODUCTION_BUNDLE_TARGETS = Object.freeze([
  {
    tenantKey: 'sys:platform',
    entry: 'platform.mjs',
    srcRel: 'src/platform/real/realPlatformWorker.ts',
    bindings: ['DATABASE', 'STORE', 'SECRETS', 'INVOKE', 'LOADER'],
  },
  {
    tenantKey: 'sys:api',
    entry: 'api.mjs',
    srcRel: 'src/platform/real/realApiWorker.ts',
    bindings: ['DATABASE', 'STORE', 'SECRETS', 'INVOKE', 'LOADER'],
  },
  {
    tenantKey: 'sys:auth',
    entry: 'auth.mjs',
    srcRel: 'src/platform/real/realAuthWorker.ts',
    bindings: ['DATABASE', 'STORE', 'SECRETS', 'INVOKE'],
  },
]);

function canonicalDir(dir) {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function createWorkspaceResolvePlugin(repoRoot) {
  const packagesDir = path.join(repoRoot, 'packages');
  const exportMap = new Map();
  if (fs.existsSync(packagesDir)) {
    const entries = fs.readdirSync(packagesDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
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

export async function buildProductionPlatformBundles(options = {}) {
  const repoRoot = canonicalDir(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const pkgRoot = path.join(repoRoot, 'packages', 'runtime-host');
  const outDir = path.resolve(options.outDir ?? path.join(pkgRoot, 'dist', 'bundles'));
  const minify = Boolean(options.minify ?? false);
  const quiet = Boolean(options.quiet ?? false);

  const req = createRequire(import.meta.url);
  const esbuild = req('esbuild');

  fs.mkdirSync(outDir, { recursive: true });
  const plugin = createWorkspaceResolvePlugin(repoRoot);

  const filesMeta = {};
  const workers = [];

  for (const target of PRODUCTION_BUNDLE_TARGETS) {
    const srcPath = path.join(pkgRoot, target.srcRel);
    const result = await esbuild.build({
      ...PRODUCTION_ESBUILD_OPTIONS,
      conditions: [...PRODUCTION_ESBUILD_OPTIONS.conditions],
      mainFields: [...PRODUCTION_ESBUILD_OPTIONS.mainFields],
      absWorkingDir: repoRoot,
      entryPoints: [srcPath],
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
    if (!text) {
      throw new Error(`esbuild produced no output for ${srcPath}`);
    }
    const buf = Buffer.from(text, 'utf8');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    fs.writeFileSync(path.join(outDir, target.entry), buf);
    filesMeta[target.entry] = { sha256, bytes: buf.byteLength };
    workers.push({
      tenantKey: target.tenantKey,
      entry: target.entry,
      modules: { [target.entry]: target.entry },
      sha256: { [target.entry]: sha256 },
      bindings: [...target.bindings],
      dbNamespace: 'registry',
    });
    if (!quiet) {
      console.log(`[bundles] ${target.entry} (${Math.round(buf.byteLength / 1024)} KiB, sha256=${sha256.slice(0, 12)})`);
    }
  }

  const manifest = {
    version: 1,
    esbuildOptions: {
      platform: PRODUCTION_ESBUILD_OPTIONS.platform,
      conditions: [...PRODUCTION_ESBUILD_OPTIONS.conditions],
      mainFields: [...PRODUCTION_ESBUILD_OPTIONS.mainFields],
      target: PRODUCTION_ESBUILD_OPTIONS.target,
      minify,
    },
    files: filesMeta,
    workers,
  };
  const manifestJson = JSON.stringify(manifest, null, 2);
  fs.writeFileSync(path.join(outDir, 'bundles-manifest.json'), manifestJson, 'utf8');
  // Write compatibility alias `manifest.json` with identical verified hashes
  fs.writeFileSync(path.join(outDir, 'manifest.json'), manifestJson, 'utf8');
  if (!quiet) {
    console.log(`[bundles] wrote bundles-manifest.json + manifest.json to ${outDir}`);
  }

  return {
    outDir,
    files: ['bundles-manifest.json', 'manifest.json', 'platform.mjs', 'api.mjs', 'auth.mjs'],
    manifest,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  let outDir = path.join(DEFAULT_PKG_ROOT, 'dist', 'bundles');
  let minify = false;
  let quiet = false;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out' && args[i + 1]) {
      outDir = path.resolve(args[i + 1]);
      i += 1;
    } else if (args[i] === '--minify') {
      minify = true;
    } else if (args[i] === '--quiet') {
      quiet = true;
    }
  }
  await buildProductionPlatformBundles({ outDir, minify, quiet });
}
