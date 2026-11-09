// THE REPOSITORY'S DOCUMENTATION, GATHERED: every public package's doc comments (@mosetta/build/docs)
// — its modules from `src` and its tile palette's blocks from `tiles` — in one index whose links
// resolve across all of them. What the docs tool checks, emits and draws, and what the docs site's
// composer lays out as pages.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DocIndex, scanDocModules, tileDocModule } from '../../packages/build/src/docs.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** the file port the scanner reads through — the repository's files, read only */
const fileSystem = {
  readFile: (file, encoding = null) => (encoding ? fs.readFileSync(file, encoding) : fs.readFileSync(file)),
  exists: (file) => fs.existsSync(file),
  readDir: (dir) => fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, isDirectory: e.isDirectory() })),
};

/** the tile folders under a palette's `tiles/`: a folder with a `<name>.<side>.*` file of its own name */
function tileDirsOf(dir) {
  const out = [];
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const sub = path.join(folder, entry.name);
      const own = new RegExp(`^${entry.name}\\.[a-z][A-Za-z0-9]*\\.(ts|tsx|mjs|js)$`);
      if (fs.readdirSync(sub).some((f) => own.test(f))) out.push({ dir: sub, name: entry.name });
      else walk(sub);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

/**
 * The repository's public packages with what they document: their modules (from `src`) and their
 * palette's tiles (from `tiles`), each package with the owners its modules are addressed under.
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
    const paletteFile = path.join(dir, 'mosetta.json');
    let palette = null;
    if (fs.existsSync(paletteFile)) {
      palette = JSON.parse(fs.readFileSync(paletteFile, 'utf8'));
      if (typeof palette.brand === 'string') {
        owners.push(palette.brand);
        for (const tile of tileDirsOf(path.join(dir, 'tiles'))) {
          const { module } = tileDocModule(fileSystem, tile.dir, { brand: palette.brand, name: tile.name });
          if (module) {
            module.files = module.files.map((f) => path.relative(dir, path.join(tile.dir, f)));
            tiles.push(module);
          }
        }
      }
    }
    out.push({ dir, name: pkg.name, description: pkg.description ?? '', palette, owners, modules: [...modules, ...tiles] });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Everything the repository documents: `all` — every public package (documented or not), `index` —
 * every module of them for resolving links, `documented` — the packages with at least one module.
 * @param {string} [repo] the repository's root (this one's by default)
 */
export function gatherDocs(repo = REPO) {
  const all = packagesOf(repo);
  const index = new DocIndex();
  for (const p of all) for (const m of p.modules) index.add(m);
  return { repo, all, index, documented: all.filter((p) => p.modules.length) };
}
