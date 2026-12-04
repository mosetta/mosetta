import fs from 'node:fs';
import path from 'node:path';
import {
  DEPS_INDEX_KEY,
  parseDepsIndex,
  parseReleaseManifest,
  parseReleaseManifestKey,
  parseStoreIndex,
  releaseManifestKeyOf,
  STORE_INDEX_KEY,
} from '@mosetta/runtime/catalog';

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, base, out);
    else if (entry.isFile()) out.push({ file: p, key: path.relative(base, p).split(path.sep).join('/') });
  }
  return out;
}

const LOCAL_ROOT_STATIC_RE = /^(?:pages\.json|spa-config\.json|[^/]+\.html)$/;

function readSideCatalog(sideDir) {
  const indexPath = path.join(sideDir, STORE_INDEX_KEY);
  const index = fs.existsSync(indexPath) ? parseStoreIndex(JSON.parse(fs.readFileSync(indexPath, 'utf8'))) : null;
  if (!index) throw new Error(`deploy: missing or malformed ${indexPath} — run \`mosetta build\` first`);
  const byId = new Map();
  for (const [pkg, entry] of Object.entries(index.palettes)) {
    if (!entry.versions.includes(entry.latest)) throw new Error(`deploy: ${pkg} has no manifest for its latest version in ${indexPath}`);
    for (const ver of entry.versions) {
      const key = releaseManifestKeyOf(pkg, ver);
      if (!parseReleaseManifestKey(key)) throw new Error(`deploy: invalid release version in ${indexPath}`);
      const mPath = path.join(sideDir, ...key.split('/'));
      const manifest = fs.existsSync(mPath) ? parseReleaseManifest(JSON.parse(fs.readFileSync(mPath, 'utf8'))) : null;
      if (!manifest || manifest.pkg !== pkg || manifest.release !== ver) throw new Error(`deploy: missing or mismatched release manifest ${mPath}`);
      for (const entity of manifest.entities) {
        if (entity?.id && !byId.has(entity.id)) byId.set(entity.id, entity);
      }
    }
  }
  const depsPath = path.join(sideDir, ...DEPS_INDEX_KEY.split('/'));
  if (fs.existsSync(depsPath)) {
    const deps = parseDepsIndex(JSON.parse(fs.readFileSync(depsPath, 'utf8')));
    if (!deps) throw new Error(`deploy: malformed dependency index ${depsPath}`);
    for (const [id, entity] of Object.entries(deps.entries)) {
      if (!byId.has(id)) byId.set(id, entity);
    }
  }
  for (const prefab of Object.values(index.prefabs ?? {})) {
    if (prefab?.id && !byId.has(prefab.id)) {
      byId.set(prefab.id, { id: prefab.id, reference: prefab.reference, assets: [], dependencies: [] });
    }
  }
  return [...byId.values()];
}

/** The built distribution as a release reads it: both catalogs, every key, and byte reader. */
export function builtDistribution(dist, { paletteOnly = false } = {}) {
  const side = (name) => {
    const sideDir = path.join(dist, name);
    const files = walk(sideDir).filter((f) => !(paletteOnly && name === 'public' && LOCAL_ROOT_STATIC_RE.test(f.key)));
    return { catalog: readSideCatalog(sideDir), keys: files.map((f) => f.key) };
  };
  const pub = side('public');
  const priv = side('private');
  return {
    catalogs: { public: pub.catalog, private: priv.catalog },
    files: { public: pub.keys, private: priv.keys },
    async read(name, key) {
      const file = path.join(dist, name, ...key.split('/'));
      return fs.existsSync(file) ? new Uint8Array(fs.readFileSync(file)) : null;
    },
  };
}
