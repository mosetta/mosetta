import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(pkgDir, '..', '..');
const entryPoint = path.join(pkgDir, 'src', 'denoEntry.ts');
const outFile = path.join(pkgDir, 'dist', 'main', 'index.js');

const require = createRequire(import.meta.url);

function loadEsbuild() {
  try {
    return require('esbuild');
  } catch {
    const fallback = path.join(repoRoot, 'packages', 'integration-tests', 'node_modules', 'esbuild');
    return require(fallback);
  }
}

/**
 * Resolves `@mosetta/*` workspace packages directly from `packages/<dir>/package.json`
 * so bundling succeeds cleanly both before and after workspace `node_modules` linking.
 */
function workspacePackagesPlugin() {
  const packagesDir = path.join(repoRoot, 'packages');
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
      // Ignore malformed manifests.
    }
  }

  return {
    name: 'mosetta-workspace-packages',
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

async function main() {
  const esbuild = loadEsbuild();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  await esbuild.build({
    entryPoints: [entryPoint],
    outfile: outFile,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    target: 'es2022',
    conditions: ['deno', 'worker', 'browser', 'import', 'default'],
    external: ['node:*'],
    plugins: [workspacePackagesPlugin()],
    logLevel: 'info',
  });
  await esbuild.build({
    entryPoints: [path.join(repoRoot, 'deploy', 'vps', 'prepare-stage-data.mjs')],
    outfile: path.join(pkgDir, 'dist', 'stage-data', 'prepare.mjs'),
    bundle: true, format: 'esm', platform: 'node', target: 'node22', plugins: [workspacePackagesPlugin()],
  });
  const stat = fs.statSync(outFile);
  await esbuild.build({
    entryPoints: [path.join(repoRoot, 'deploy', 'vps', 'seed-release.mjs')],
    outfile: path.join(pkgDir, 'dist', 'stage-data', 'seed-release.mjs'),
    bundle: true, format: 'esm', platform: 'node', target: 'node22', plugins: [workspacePackagesPlugin()],
  });
  console.log(`Bundled ${path.relative(repoRoot, outFile)} (${(stat.size / 1024).toFixed(1)} KiB)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
