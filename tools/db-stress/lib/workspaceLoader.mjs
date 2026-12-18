import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from './safety.mjs';

const require = createRequire(import.meta.url);

function loadEsbuild() {
  for (const candidate of [
    'esbuild',
    path.join(REPO_ROOT, 'packages', 'build', 'node_modules', 'esbuild'),
    path.join(REPO_ROOT, 'packages', 'cli', 'node_modules', 'esbuild'),
    path.join(REPO_ROOT, 'packages', 'integration-tests', 'node_modules', 'esbuild'),
  ]) {
    try {
      return require(candidate);
    } catch {
      // try next candidate
    }
  }
  throw new Error('Could not locate esbuild in mosetta workspace');
}

function createWorkspacePlugin() {
  const packagesDir = path.join(REPO_ROOT, 'packages');
  const manifests = new Map();
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(packagesDir, entry.name, 'package.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (typeof pkg.name === 'string' && pkg.name.startsWith('@mosetta/')) {
        manifests.set(pkg.name, { dir: path.join(packagesDir, entry.name), pkg });
      }
    } catch {
      // ignore invalid manifests
    }
  }

  return {
    name: 'mosetta-workspace-resolve',
    setup(build) {
      build.onResolve({ filter: /^@mosetta\// }, (args) => {
        const parts = args.path.split('/');
        const pkgName = `${parts[0]}/${parts[1]}`;
        const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.';
        const info = manifests.get(pkgName);
        if (!info) return null;
        const exportsMap = info.pkg.exports ?? {};
        const target = typeof exportsMap === 'string' ? exportsMap : exportsMap[subpath];
        if (typeof target !== 'string') return null;
        return { path: path.resolve(info.dir, target) };
      });
    },
  };
}

let cachedPromise = null;

/**
 * Bundles real workspace modules (`@mosetta/sqlite-http`, `@mosetta/backup`, `@mosetta/tenancy` migrations)
 * into a temporary ESM module without touching any files in `packages/`.
 */
export async function loadWorkspaceDbModules() {
  if (cachedPromise) return cachedPromise;
  cachedPromise = (async () => {
    const esbuild = loadEsbuild();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-db-stress-mods-'));
    const entryPath = path.join(tmpDir, 'entry.ts');
    const outPath = path.join(tmpDir, 'bundle.mjs');

    fs.writeFileSync(
      entryPath,
      [
        "export * from '@mosetta/sqlite-http';",
        "export * from '@mosetta/backup';",
        `export { REGISTRY_MIGRATIONS } from ${JSON.stringify(path.join(REPO_ROOT, 'packages/tenancy/src/migrations.ts'))};`,
      ].join('\n'),
      'utf8',
    );

    await esbuild.build({
      entryPoints: [entryPath],
      outfile: outPath,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      external: ['node:*'],
      plugins: [createWorkspacePlugin()],
    });

    process.once('exit', () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup failure on exit
      }
    });

    return import(pathToFileURL(outPath).href);
  })();
  return cachedPromise;
}
