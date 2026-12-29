import fs from 'node:fs';
import path from 'node:path';
import { writeTar, gzip, SCAN_ENTRY } from '@mosetta/build/archive';
import { loadLockEdges, scanCatalog, scanToolingCatalog } from '@mosetta/build/scanner';
import { packageDirOf } from '@mosetta/build/packagesResolver';
import { NodeFileSystem, frameworkResolutions } from '@mosetta/build/node';

/**
 * Packer for the build-action body — the trusted node side.
 *
 * The virtual world mirrors the layout RELATIVE to the outermost lockfile: base → /repo, every
 * closure package and the sources at their own relative paths. This keeps the module graph's
 * relative paths identical to disk, so isolate artifacts are byte-equal to a local build. The
 * container carries: a gzip-tar of the sources, a gzip-tar per closure package (in prod these
 * would be ready-made registry archives — the packer would not recreate them), meta.tgz with
 * package.json/locks of the walk-up contexts, and the scan.json manifest.
 */

// tenant SOURCES also drop dist (a build product); PACKAGES keep their dist (shipped code:
// systemjs/dist) and carry what a registry archive carries: the node_modules INSIDE a package are
// its bundledDependencies only (lightningcss-wasm ships napi-wasm this way; the scanner derives
// their edges from the lock) — anything else there (a workspace package's links, leftovers of
// another layout) is not the package's, and its own dependencies ship as packages of their own
const SKIP_SOURCE_DIRS = new Set(['node_modules', 'dist', '.git']);
const SKIP_PACKAGE_DIRS = new Set();
const VIRTUAL_BASE = '/repo';
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** the dependencies a package ships inside itself — `bundledDependencies` (or its older spelling) */
function bundledOf(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const named = pkg.bundledDependencies ?? pkg.bundleDependencies ?? [];
    return new Set(Array.isArray(named) ? named : named === true ? Object.keys(pkg.dependencies ?? {}) : []);
  } catch {
    return new Set();
  }
}

function filesOfDir(dir, skip, { bundled = null } = {}) {
  const entries = [];
  const sortedBundled = bundled ? [...bundled].sort(compareText) : null;
  const walk = (d, rel) => {
    const dirents = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => compareText(a.name, b.name));
    for (const e of dirents) {
      if (e.name.startsWith('.') && e.name !== '.npmrc') continue;
      const abs = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (skip.has(e.name)) continue;
        // a package's own node_modules: its bundled dependencies, by name, and nothing else
        if (sortedBundled && r === 'node_modules') {
          for (const name of sortedBundled) {
            const at = path.join(abs, ...name.split('/'));
            if (fs.existsSync(at) && fs.statSync(at).isDirectory()) walk(at, `node_modules/${name}`);
          }
          continue;
        }
        walk(abs, r);
      } else if (e.isFile()) {
        entries.push({ name: r, data: fs.readFileSync(abs) });
      }
    }
  };
  walk(dir, '');
  entries.sort((a, b) => compareText(a.name, b.name));
  return entries;
}

export async function packBuildArchive({ root, frameworkDir, mode = 'production' }) {
  const fileSystem = new NodeFileSystem();
  const { lockfileDirs } = loadLockEdges(fileSystem, root);
  const base = fs.realpathSync(lockfileDirs[lockfileDirs.length - 1]); // outermost lock = world root
  const toVirtual = (p) => {
    const real = fs.realpathSync(p);
    if (real === base) return VIRTUAL_BASE;
    if (!real.startsWith(base + path.sep)) throw new Error(`outside the lock world: ${p}`);
    return `${VIRTUAL_BASE}/${path.relative(base, real).split(path.sep).join('/')}`;
  };

  const includeDev = mode !== 'production';
  const catalog = scanCatalog({ fileSystem, root, frameworkDir, includeDev });
  // the tooling closure (build config) ships too: PHASE 1 inside the isolate assembles it,
  // and devDependencies are legitimate there
  const tooling = scanToolingCatalog({ fileSystem, root, frameworkDir });
  const framework = frameworkResolutions();

  // closure packages: edge targets + owners of framework files; walk-up contexts (ancestors of
  // the root) ship as metadata only
  const dirs = new Set();
  for (const bucketSet of [catalog.edges, tooling.edges]) {
    for (const [dir, bucket] of Object.entries(bucketSet)) {
      dirs.add(dir);
      for (const target of Object.values(bucket)) dirs.add(target);
    }
  }
  for (const file of Object.values(framework)) {
    const owner = packageDirOf(fileSystem, file);
    if (owner) dirs.add(owner);
  }
  const realRoot = fs.realpathSync(root);
  const isContext = (d) => realRoot === d || realRoot.startsWith(d + path.sep);

  const outer = [];
  const unpack = [];
  const sources = writeTar(filesOfDir(realRoot, SKIP_SOURCE_DIRS));
  outer.push({ name: 'sources.tgz', data: await gzip(sources) });
  unpack.push({ entry: 'sources.tgz', dir: toVirtual(realRoot), strip: 0 });

  const meta = [];
  let i = 0;
  // the lock also declares UNinstalled optional packages (platform binaries for other OSes) —
  // absent on disk, so absent in the body; inside the isolate their absence behaves as on disk
  const installed = [...dirs].filter((d) => fs.existsSync(d));
  for (const d of [...new Set(installed.map((d) => fs.realpathSync(d)))].sort(compareText)) {
    if (d === realRoot) continue;
    if (isContext(d)) {
      for (const f of ['package.json', 'pnpm-lock.yaml', 'package-lock.json']) {
        const abs = path.join(d, f);
        if (fs.existsSync(abs)) {
          meta.push({ name: `${toVirtual(d)}/${f}`.slice(VIRTUAL_BASE.length + 1) || f, data: fs.readFileSync(abs) });
        }
      }
      continue;
    }
    const entry = `packages/${i++}.tgz`;
    outer.push({ name: entry, data: await gzip(writeTar(filesOfDir(d, SKIP_PACKAGE_DIRS, { bundled: bundledOf(d) }))) });
    unpack.push({ entry, dir: toVirtual(d), strip: 0 });
  }
  // base is itself a context: its lock is mandatory
  for (const f of ['pnpm-lock.yaml', 'package-lock.json']) {
    const abs = path.join(base, f);
    if (fs.existsSync(abs) && !meta.some((m) => m.name === f)) meta.push({ name: f, data: fs.readFileSync(abs) });
  }
  meta.sort((a, b) => compareText(a.name, b.name));
  outer.push({ name: 'meta.tgz', data: await gzip(writeTar(meta)) });
  unpack.push({ entry: 'meta.tgz', dir: VIRTUAL_BASE, strip: 0 });

  const manifest = {
    root: toVirtual(realRoot),
    frameworkDir: toVirtual(frameworkDir),
    framework: Object.fromEntries(Object.entries(framework).map(([spec, file]) => [spec, toVirtual(file)])),
    mode,
    unpack,
  };
  outer.unshift({ name: SCAN_ENTRY, data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) });
  return writeTar(outer);
}
