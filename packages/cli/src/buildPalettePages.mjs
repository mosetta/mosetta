import path from 'node:path';
import { releaseManifestKeyOf } from '@mosetta/runtime/catalog';
import { packPalettePages } from '@mosetta/scaffold/palette-pages';

/** Add declarations only for palette releases emitted by this build. */
export function addBuiltPalettePages(state, { fileSystem, root, versionOverride }) {
  const appManifest = path.join(root, 'package.json');
  // The build watches package.json for each discovered root, including transitive palette dependencies.
  const manifests = new Set([appManifest, ...state.watchFiles.filter((file) => path.basename(file) === 'package.json')]);
  const additions = new Map();
  for (const manifest of manifests) {
    if (!fileSystem.exists(manifest)) continue;
    const pkg = fileSystem.readJson(manifest);
    const version = manifest === appManifest ? versionOverride ?? pkg?.version : pkg?.version;
    if (typeof pkg?.name !== 'string' || typeof version !== 'string') continue;
    const key = releaseManifestKeyOf(pkg.name, version);
    if (!state.fs.files.has(`public/${key}`) && !state.fs.files.has(`private/${key}`)) continue;
    const declaration = path.join(path.dirname(manifest), 'site-pages.json');
    state.watchFiles.push(declaration);
    if (!fileSystem.exists(declaration)) continue;
    const bundle = packPalettePages(fileSystem.readJson(declaration), {
      palette: pkg.name, version, packageVersion: pkg.version,
    });
    const output = `public/${pkg.name}@${version}/site-pages.json`;
    if (additions.has(output) && additions.get(output) !== bundle) {
      throw new Error(`Conflicting site-pages.json declarations for ${pkg.name}@${version}`);
    }
    additions.set(output, bundle);
  }
  for (const [file, bundle] of additions) state.fs.set(file, bundle);
}
