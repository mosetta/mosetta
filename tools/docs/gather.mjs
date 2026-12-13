// THE REPOSITORY'S DOCUMENTATION, GATHERED: every public package's doc comments (@mosetta/build/docs)
// — its modules from `src` and its tile palette's blocks from `tiles` — in one index whose links
// resolve across all of them. Also lists every tile address in installed palettes so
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

function packageDirectories(repo) {
  const paths = fs.readdirSync(path.join(repo, 'packages'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(repo, 'packages', e.name, 'package.json')))
    .map((e) => path.join(repo, 'packages', e.name));
  // Only the pinned first-party palettes belong to the public manual. Never traverse node_modules.
  const manifest = path.join(repo, 'package.json');
  const installed = fs.existsSync(manifest) ? fileSystem.readJson(manifest).devDependencies : {};
  for (const name of ['ui-kit-react', 'blog-kit', 'i18n-kit']) {
    const pkg = '@mosetta/' + name;
    if (installed?.[pkg] && !paths.includes(path.join(repo, 'packages', name))) {
      paths.push(path.join(repo, 'node_modules', pkg));
    }
  }
  return paths;
}

/** All tile addresses available to @preview in doc comments. */
export function knownTilesOf(repo = REPO) {
  const tiles = new Set();
  const apps = path.join(repo, 'apps');
  const dirs = packageDirectories(repo);
  if (fs.existsSync(apps)) {
    for (const entry of fs.readdirSync(apps, { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join(apps, entry.name, 'package.json'))) dirs.push(path.join(apps, entry.name));
    }
  }
  for (const dir of dirs) {
    const pkg = fileSystem.readJson(path.join(dir, 'package.json'));
    if (typeof pkg.name !== 'string' || !pkg.name) continue;
    for (const tile of discoverTilesIn(fileSystem, { dir, namespace: pkg.name, version: pkg.version ?? '0.0.0' })) {
      tiles.add(`${pkg.name}/${tile.name}`);
    }
  }
  return tiles;
}

/**
 * The repository's public packages with what they document: their modules (from `src`) and their
 * palette's tiles (from `package.json#exports`), each package with the owners its modules are addressed under.
 */
function packagesOf(repo) {
  const dirs = packageDirectories(repo);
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
    out.push({ dir, name: pkg.name, version: pkg.version, description: pkg.description ?? '', palette, owners, modules: [...modules, ...tiles] });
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
