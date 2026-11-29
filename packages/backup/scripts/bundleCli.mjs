import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(root, '..', '..');
const outDir = path.join(root, 'dist');
const outFile = path.join(outDir, 'backup.mjs');
const require = createRequire(import.meta.url);

function loadEsbuild() {
  for (const candidate of [
    'esbuild',
    path.join(repoRoot, 'packages', 'build', 'node_modules', 'esbuild'),
    path.join(repoRoot, 'packages', 'integration-tests', 'node_modules', 'esbuild'),
  ]) {
    try {
      return require(candidate);
    } catch {
      // try next candidate
    }
  }
  throw new Error('esbuild not found');
}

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
      // ignore malformed manifests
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

const esbuild = loadEsbuild();
fs.mkdirSync(outDir, { recursive: true });

const result = await esbuild.build({
  entryPoints: [path.join(root, 'bin', 'mosetta-backup.mjs')],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  metafile: true,
  plugins: [workspacePackagesPlugin()],
});

const stat = fs.statSync(outFile);
const pkgInputs = [...new Set(Object.keys(result.metafile.inputs).map((p) => p.split('/').slice(0, 2).join('/')))].sort();
console.info(`[backup] bundled ${path.relative(repoRoot, outFile)} (${(stat.size / 1024).toFixed(1)} KiB) from ${pkgInputs.join(', ')}`);
