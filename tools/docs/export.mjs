import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sharedPages, sharedVersions } from '../system-pages/shared.mjs';

/** The portable reference has no machine paths, timestamps or dependency on a second checkout. */
export async function exportReference({ repo, out, documented, knownTiles, images }) {
  const assets = {};
  const root = await realpath(repo);
  for (const file of [...images].sort()) {
    if (!/^packages\/[\w-]+\/docs-assets\/[\w.-]+\.(?:png|jpe?g|svg|webp|avif|gif)$/i.test(file)) {
      throw new Error(`Store reference images in the package's docs-assets folder: ${file}`);
    }
    const source = path.join(root, file);
    if (await realpath(source) !== source) throw new Error(`Unexpected symlink in diagram path: ${file}`);
    const bytes = await readFile(source);
    assets[file] = createHash('sha256').update(bytes).digest('hex');
    await mkdir(path.dirname(path.join(out, file)), { recursive: true });
    await writeFile(path.join(out, file), bytes);
  }
  const versions = await sharedVersions();
  const packages = documented.map(({ name, version, description, owners, modules, palette, dir }) => ({
    name, version, description, owners, modules, palette,
    source: dir.startsWith(path.join(repo, 'node_modules') + path.sep)
      ? `https://github.com/mosetta/${name.split('/')[1]}`
      : `https://github.com/mosetta/mosetta/tree/main/${path.relative(repo, dir).split(path.sep).join('/')}`,
  }));
  const snapshot = {
    format: 1,
    sdk: JSON.parse(await readFile(path.join(repo, 'packages/core/package.json'), 'utf8')).version,
    packages, tiles: [...knownTiles].sort(), assets, ...versions,
    sharedPages: await sharedPages(versions),
  };
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, 'api-v1.json'), JSON.stringify(snapshot, null, 2) + '\n');
}
