// THE REPOSITORY'S DOCUMENTATION, GATHERED: every public package's doc comments (@mosetta/build/docs)
// — its modules from `src` and its tile palette's blocks from `tiles` — in one index whose links
// resolve across all of them. Also lists every tile address in public packages and `apps/docs` so
// `@preview` directives can be validated by `docs:check`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DocIndex, scanDocModules, tileDocModule } from '../../packages/build/src/docs.mjs';
import { discoverTilesIn } from '../../packages/build/src/discovery.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FACET_ORDER = ['component', 'settings', 'editor', 'server', 'script', 'events', 'ssr', 'styles'];

/** the file port the scanner reads through — the repository's files, read only */
const fileSystem = {
  readFile: (file, encoding = null) => (encoding ? fs.readFileSync(file, encoding) : fs.readFileSync(file)),
  readJson: (file) => JSON.parse(fs.readFileSync(file, 'utf8')),
  exists: (file) => fs.existsSync(file),
  readDir: (dir) => fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, isDirectory: e.isDirectory() })),
};

/**
 * All tile addresses (`<package>/<tile>`) exported by public packages and `apps/docs` so
 * `@preview` blocks in `@doc` comments and guides can be validated strictly.
 */
export function knownTilesOf(repo = REPO) {
  const tiles = new Set();
  const scanRoots = [path.join(repo, 'packages'), path.join(repo, 'apps')];
  for (const root of scanRoots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name);
      const pkgFile = path.join(dir, 'package.json');
      if (!fs.existsSync(pkgFile)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      if (typeof pkg.name !== 'string' || !pkg.name) continue;
      for (const tile of discoverTilesIn(fileSystem, { dir, namespace: pkg.name, version: pkg.version ?? '0.0.0' })) {
        tiles.add(`${pkg.name}/${tile.name}`);
      }
    }
  }
  return tiles;
}

/**
 * The repository's public packages with what they document: their modules (from `src`) and their
 * palette's tiles (from `package.json#exports`), each package with the owners its modules are addressed under.
 */
function packagesOf(repo) {
  const dirs = fs.readdirSync(path.join(repo, 'packages'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(repo, 'packages', e.name, 'package.json')))
    .map((e) => path.join(repo, 'packages', e.name));
  const out = [];
  for (const dir of dirs) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (pkg.private) continue;
    const owners = [pkg.name];
    const modules = scanDocModules(fileSystem, path.join(dir, 'src'), { owner: pkg.name });
    const tiles = [];
    const palette = pkg.mosetta && typeof pkg.mosetta === 'object' && !Array.isArray(pkg.mosetta) ? pkg.mosetta : null;
    for (const tile of discoverTilesIn(fileSystem, { dir, namespace: pkg.name, version: pkg.version ?? '0.0.0' })) {
      const ordered = [];
      for (const facet of FACET_ORDER) {
        if (tile.facets[facet]) ordered.push(tile.facets[facet]);
      }
      for (const [facet, file] of Object.entries(tile.facets)) {
        if (!FACET_ORDER.includes(facet) && file) ordered.push(file);
      }
      const { module } = tileDocModule(fileSystem, tile.dir, { brand: pkg.name, name: tile.name, files: ordered });
      if (module) {
        module.files = module.files.map((f) => {
          const matched = ordered.find((p) => path.basename(p) === f) ?? path.join(tile.dir, f);
          return path.relative(dir, matched).replace(/\\/g, '/');
        });
        tiles.push(module);
      }
    }
    out.push({ dir, name: pkg.name, description: pkg.description ?? '', palette, owners, modules: [...modules, ...tiles] });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Everything the repository documents: `all` — every public package (documented or not), `index` —
 * every module of them for resolving links, `documented` — the packages with at least one module,
 * `knownTiles` — every `<package>/<tile>` address in the repository's palettes.
 * @param {string} [repo] the repository's root (this one's by default)
 */
export function gatherDocs(repo = REPO) {
  const all = packagesOf(repo);
  const index = new DocIndex();
  for (const p of all) for (const m of p.modules) index.add(m);
  const knownTiles = knownTilesOf(repo);
  return { repo, all, index, knownTiles, documented: all.filter((p) => p.modules.length) };
}
