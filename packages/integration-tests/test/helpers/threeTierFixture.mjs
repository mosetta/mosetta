// Shared three-tier catalog helper for @mosetta/integration-tests.
import fs from 'node:fs';
import path from 'node:path';
import {
  DEPS_INDEX_KEY,
  STORE_INDEX_KEY,
  buildSideCatalog,
  releaseManifestKeyOf,
} from '../../../core/src/catalog.mjs';

export { DEPS_INDEX_KEY, STORE_INDEX_KEY, buildSideCatalog, releaseManifestKeyOf };

export const EMPTY_STORE_INDEX = { version: 1, palettes: {} };

/** Build a map of store-relative JSON files (`index.json`, `deps/index.json`, `<pkg>@<ver>/manifest.json`). */
export function threeTierFiles(entities, options = {}) {
  const built = buildSideCatalog(entities ?? [], options);
  const files = new Map();
  files.set(STORE_INDEX_KEY, JSON.stringify(built.index));
  if (built.depsIndex) files.set(DEPS_INDEX_KEY, JSON.stringify(built.depsIndex));
  for (const [key, manifest] of built.manifests) {
    files.set(key, JSON.stringify(manifest));
  }
  return files;
}

/** Collect all module descriptors from a three-tier `dist/public` or `dist/private` directory on disk. */
export function readThreeTierCatalogFromDir(sideDir) {
  const byId = new Map();
  const indexPath = path.join(sideDir, STORE_INDEX_KEY);
  if (fs.existsSync(indexPath)) {
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    for (const [pkg, info] of Object.entries(index.palettes ?? {})) {
      for (const ver of info.versions ?? []) {
        const mPath = path.join(sideDir, ...releaseManifestKeyOf(pkg, ver).split('/'));
        if (!fs.existsSync(mPath)) continue;
        const manifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
        for (const entity of manifest.entities ?? []) byId.set(entity.id, entity);
      }
    }
    for (const prefab of Object.values(index.prefabs ?? {})) {
      if (prefab?.id && !byId.has(prefab.id)) byId.set(prefab.id, prefab);
    }
  }
  const depsPath = path.join(sideDir, ...DEPS_INDEX_KEY.split('/'));
  if (fs.existsSync(depsPath)) {
    const deps = JSON.parse(fs.readFileSync(depsPath, 'utf8'));
    for (const dep of Object.values(deps.entries ?? {})) byId.set(dep.id, dep);
  }
  return [...byId.values()];
}

/** Collect all module descriptors from an in-memory `Map<string, string | Uint8Array>` build filesystem. */
export function readThreeTierCatalogFromMemFs(memFs, side) {
  const byId = new Map();
  const readStr = (key) => {
    const raw = typeof memFs.get === 'function' ? memFs.get(key) : memFs[key];
    if (raw === undefined) return null;
    return typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
  };
  const idxRaw = readStr(`${side}/${STORE_INDEX_KEY}`);
  if (idxRaw) {
    const index = JSON.parse(idxRaw);
    for (const [pkg, info] of Object.entries(index.palettes ?? {})) {
      for (const ver of info.versions ?? []) {
        const mRaw = readStr(`${side}/${releaseManifestKeyOf(pkg, ver)}`);
        if (!mRaw) continue;
        const manifest = JSON.parse(mRaw);
        for (const entity of manifest.entities ?? []) byId.set(entity.id, entity);
      }
    }
    for (const prefab of Object.values(index.prefabs ?? {})) {
      if (prefab?.id && !byId.has(prefab.id)) byId.set(prefab.id, prefab);
    }
  }
  const depsRaw = readStr(`${side}/${DEPS_INDEX_KEY}`);
  if (depsRaw) {
    const deps = JSON.parse(depsRaw);
    for (const dep of Object.values(deps.entries ?? {})) byId.set(dep.id, dep);
  }
  return [...byId.values()];
}

/** Serve a relative three-tier catalog path from a Node `http.ServerResponse`, returning true if handled. */
export function serveThreeTierCatalog(req, res, relPath, etagBase, entities, options = {}) {
  const files = threeTierFiles(entities, options);
  const body = files.get(relPath);
  if (body === undefined) return false;
  const tag = etagBase ? `"${etagBase.replace(/^"|"$/g, '')}-${relPath}"` : undefined;
  if (tag && req.headers['if-none-match'] === tag) {
    res.writeHead(304, { etag: tag });
    res.end();
    return true;
  }
  res.writeHead(200, {
    'content-type': 'application/json',
    ...(tag ? { etag: tag } : {}),
  });
  res.end(body);
  return true;
}
