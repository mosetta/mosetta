// Pure ESM three-tier store catalog contract (`index.json`, `<pkg>@<ver>/manifest.json`, `deps/index.json`).
// Shared by @mosetta/build, @mosetta/server, @mosetta/react, @mosetta/cli, @mosetta/host-platform, and @mosetta/editor.
import {
  formatDistributionId,
  isDepId,
  isValidPackageName,
  packageOfId,
  parseBlueprintRef,
  parseTileId,
} from './naming.mjs';

export const STORE_INDEX_KEY = 'index.json';
export const DEPS_INDEX_KEY = 'deps/index.json';
export const RELEASE_MANIFEST_NAME = 'manifest.json';

const NUMERIC_PRE_RE = /^[0-9]+$/;

/** Store-relative path of an immutable palette release manifest: `<pkg>@<ver>/manifest.json`. */
export function releaseManifestKeyOf(pkg, version) {
  return `${pkg}@${version}/${RELEASE_MANIFEST_NAME}`;
}

/** Parse `<pkg>@<ver>/manifest.json` into `{ pkg, version }`, or null if malformed. */
export function parseReleaseManifestKey(key) {
  if (typeof key !== 'string' || !key.endsWith(`/${RELEASE_MANIFEST_NAME}`)) return null;
  const head = key.slice(0, -(RELEASE_MANIFEST_NAME.length + 1));
  if (!head) return null;
  const parsed = parseTileId(`${head}/x/component`);
  if (!parsed || parsed.version === 'live') return null;
  return { pkg: parsed.pkg, version: parsed.version };
}

/** Store-relative draft folder for a palette draft inside a shared project store: `drafts/<pkg>/<draftId>/`. */
export function draftFolderOf(pkg, draftId) {
  return `drafts/${pkg}/${draftId}/`;
}

/** Store-relative draft manifest key: `drafts/<pkg>/<draftId>/manifest.json`. */
export function draftManifestKeyOf(pkg, draftId) {
  return `${draftFolderOf(pkg, draftId)}${RELEASE_MANIFEST_NAME}`;
}

function parseSemverParts(version) {
  const noBuild = String(version ?? '').trim().split('+', 1)[0];
  const dash = noBuild.indexOf('-');
  const coreStr = dash >= 0 ? noBuild.slice(0, dash) : noBuild;
  const preStr = dash >= 0 ? noBuild.slice(dash + 1) : '';
  return {
    core: coreStr.split(/[._]/).map((part) => Number.parseInt(part, 10) || 0),
    pre: preStr ? preStr.split('.') : [],
  };
}

/** Compare two SemVer strings (`< 0`, `0`, `> 0`). */
export function compareSemverStrings(a, b) {
  const left = parseSemverParts(a);
  const right = parseSemverParts(b);
  const maxCore = Math.max(left.core.length, right.core.length);
  for (let i = 0; i < maxCore; i += 1) {
    const delta = (left.core[i] ?? 0) - (right.core[i] ?? 0);
    if (delta !== 0) return delta;
  }
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1;
  if (!right.pre.length) return -1;
  const minPre = Math.min(left.pre.length, right.pre.length);
  for (let i = 0; i < minPre; i += 1) {
    const li = left.pre[i];
    const ri = right.pre[i];
    if (li === ri) continue;
    const lNum = NUMERIC_PRE_RE.test(li);
    const rNum = NUMERIC_PRE_RE.test(ri);
    if (lNum && rNum) return Number(li) - Number(ri);
    if (lNum !== rNum) return lNum ? -1 : 1;
    return li < ri ? -1 : 1;
  }
  return left.pre.length - right.pre.length;
}

/** Remove heavy per-tile `settings`, `defaultSettings`, `telemetryEvents`, and `paletteTelemetryEvents` fields for lean manifests. */
export function stripHeavyFields(descriptor, options = {}) {
  if (!descriptor || typeof descriptor !== 'object') return descriptor;
  const { settings, defaultSettings: _defaultSettings, telemetryEvents, paletteTelemetryEvents, ...rest } = descriptor;
  const out = { ...rest };
  if (settings !== undefined) {
    out.hasSettings = true;
    const descText = typeof settings?.description === 'string' && settings.description.trim()
      ? settings.description.trim()
      : undefined;
    if (descText && !out.summary) out.summary = descText;
  }
  if (Array.isArray(telemetryEvents) && telemetryEvents.length > 0) out.hasTelemetryEvents = true;
  if (Array.isArray(paletteTelemetryEvents) && paletteTelemetryEvents.length > 0) out.hasPaletteTelemetryEvents = true;
  if (options.hasEditor) out.hasEditor = true;
  if (options.previewSize !== undefined && out.previewSize === undefined) out.previewSize = options.previewSize;
  return out;
}

function editorFacetMeta(entities) {
  const meta = new Map();
  for (const entity of entities) {
    const ref = entity?.reference;
    if (ref?.type === 'editor' && ref.namespace && ref.name && ref.version) {
      meta.set(`${ref.namespace}/${ref.name}/${ref.version}`, {
        previewSize: entity.previewSize,
      });
    }
  }
  return meta;
}

function collectTransitiveDeps(roots, depMap) {
  const seen = new Set();
  const ordered = [];
  const queue = [];
  for (const entity of roots) {
    for (const dep of entity?.dependencies ?? []) queue.push(dep);
    for (const dep of entity?.lazyDependencies ?? []) queue.push(dep);
  }
  while (queue.length > 0) {
    const id = queue.shift();
    if (!id || seen.has(id)) continue;
    const dep = depMap.get(id);
    if (!dep) continue;
    seen.add(id);
    ordered.push(dep);
    for (const next of dep.dependencies ?? []) queue.push(next);
    for (const next of dep.lazyDependencies ?? []) queue.push(next);
  }
  return ordered;
}

function paletteMetaFromDistribution(dist) {
  if (!dist || typeof dist !== 'object') return {};
  const meta = {};
  for (const field of ['title', 'description', 'icon', 'cover', 'doc', 'source', 'changes', 'base', 'internal', 'service', 'workbench', 'permissions']) {
    if (dist[field] !== undefined) meta[field] = dist[field];
  }
  return meta;
}

function groupReleaseEntities(entities) {
  const releases = new Map();
  const deps = new Map();
  const prefabs = {};
  for (const entity of entities ?? []) {
    if (!entity || typeof entity.id !== 'string') continue;
    if (isDepId(entity.id)) {
      deps.set(entity.id, entity);
      continue;
    }
    const ref = entity.reference;
    if (ref?.type === 'prefab') {
      prefabs[entity.id] = { id: entity.id, reference: ref };
      continue;
    }
    const parsed = parseTileId(entity.id);
    const pkg = parsed?.pkg ?? ref?.namespace;
    const ver = parsed?.version ?? ref?.version;
    if (!pkg || !ver || ver === 'live') continue;
    const key = `${pkg}@${ver}`;
    const bucket = releases.get(key) ?? { pkg, version: ver, items: [], dist: null };
    bucket.items.push(entity);
    if (ref?.type === 'distribution') bucket.dist = entity;
    releases.set(key, bucket);
  }
  return { releases, deps, prefabs };
}

/**
 * Split a flat build descriptor list (public or private) into the three-tier catalog artifacts:
 * `{ index, depsIndex, manifests }`. Heavy `settings`/`telemetryEvents` are stripped from manifests.
 */
export function buildSideCatalog(entities, options = {}) {
  const { includeDeps = true, extraDeps = null } = options;
  const { releases, deps, prefabs } = groupReleaseEntities(entities);
  const allDeps = new Map(extraDeps ? Object.entries(extraDeps) : []);
  for (const [id, dep] of deps) allDeps.set(id, dep);

  const editors = editorFacetMeta(entities ?? []);
  const palettes = {};
  const manifests = new Map();

  for (const bucket of releases.values()) {
    const stripped = bucket.items.map((item) => {
      const ref = item.reference;
      const isComponent = ref?.type === 'component';
      const editorMeta = isComponent ? editors.get(`${ref.namespace}/${ref.name}/${ref.version}`) : undefined;
      return stripHeavyFields(item, {
        hasEditor: Boolean(editorMeta),
        ...(editorMeta?.previewSize !== undefined ? { previewSize: editorMeta.previewSize } : {}),
      });
    });
    const usedDeps = includeDeps ? collectTransitiveDeps(stripped, allDeps) : [];
    manifests.set(releaseManifestKeyOf(bucket.pkg, bucket.version), {
      version: 1,
      pkg: bucket.pkg,
      release: bucket.version,
      entities: [...stripped, ...usedDeps],
    });
    const prev = palettes[bucket.pkg];
    const versions = prev
      ? [...new Set([...prev.versions, bucket.version])].sort(compareSemverStrings)
      : [bucket.version];
    const latest = versions[versions.length - 1];
    const meta = bucket.version === latest
      ? paletteMetaFromDistribution(bucket.dist)
      : (prev ? Object.fromEntries(Object.entries(prev).filter(([k]) => k !== 'latest' && k !== 'versions')) : {});
    palettes[bucket.pkg] = { latest, versions, ...meta };
  }

  const index = {
    version: 1,
    palettes,
    ...(Object.keys(prefabs).length > 0 ? { prefabs } : {}),
  };
  const depsIndex = includeDeps ? { version: 1, entries: Object.fromEntries(deps) } : null;
  return { index, depsIndex, manifests };
}

/** Validate and parse a store root `index.json` document; returns null if malformed. */
export function parseStoreIndex(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.version !== 1 || !raw.palettes || typeof raw.palettes !== 'object' || Array.isArray(raw.palettes)) return null;
  const palettes = {};
  for (const [pkg, entry] of Object.entries(raw.palettes)) {
    if (!isValidPackageName(pkg) || !entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    if (typeof entry.latest !== 'string' || !Array.isArray(entry.versions)) return null;
    if (!entry.versions.every((v) => typeof v === 'string' && v.length > 0)) return null;
    palettes[pkg] = entry;
  }
  const prefabs = raw.prefabs && typeof raw.prefabs === 'object' && !Array.isArray(raw.prefabs)
    ? raw.prefabs
    : undefined;
  return { version: 1, palettes, ...(prefabs ? { prefabs } : {}) };
}

/** Validate and parse a `<pkg>@<ver>/manifest.json` or draft `manifest.json`; returns null if malformed. */
export function parseReleaseManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.version !== 1 || typeof raw.pkg !== 'string' || typeof raw.release !== 'string' || !Array.isArray(raw.entities)) {
    return null;
  }
  return raw;
}

/** Validate and parse `deps/index.json`; returns null if malformed. */
export function parseDepsIndex(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.version !== 1 || !raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) return null;
  return raw;
}

/** Merge an incoming `index.json` into an existing one without clobbering unrelated palettes. */
export function mergeStoreIndex(existing, incoming) {
  const palettes = { ...(existing?.palettes ?? {}) };
  const touchedPkgs = new Set(Object.keys(incoming?.palettes ?? {}));
  for (const [pkg, next] of Object.entries(incoming?.palettes ?? {})) {
    const prev = palettes[pkg];
    if (!prev) {
      palettes[pkg] = { ...next, versions: [...new Set(next.versions)].sort(compareSemverStrings) };
      continue;
    }
    const versions = [...new Set([...prev.versions, ...next.versions])].sort(compareSemverStrings);
    const latest = versions[versions.length - 1];
    const incomingWins = compareSemverStrings(next.latest, prev.latest) >= 0;
    const baseMeta = incomingWins ? next : prev;
    palettes[pkg] = { ...baseMeta, latest, versions };
  }
  const prefabs = {};
  for (const [id, entry] of Object.entries(existing?.prefabs ?? {})) {
    const ns = entry?.reference?.namespace ?? packageOfId(id);
    if (!ns || !touchedPkgs.has(ns)) prefabs[id] = entry;
  }
  for (const [id, entry] of Object.entries(incoming?.prefabs ?? {})) {
    prefabs[id] = entry;
  }
  return {
    version: 1,
    palettes,
    ...(Object.keys(prefabs).length > 0 ? { prefabs } : {}),
  };
}

/** Merge newly uploaded dependency entries into an existing `deps/index.json` without overwriting existing entries. */
export function mergeDepsIndex(existing, freshEntries) {
  const entries = { ...(existing?.entries ?? {}) };
  for (const [id, desc] of Object.entries(freshEntries ?? {})) {
    if (!entries[id]) entries[id] = desc;
  }
  return { version: 1, entries };
}

/** Collect all released IDs (`deps/*` + `<pkg>@<ver>/__palette__/distribution`) from `index.json` + `deps/index.json`. */
export function releasedIdsFromIndexes(storeIndex, depsIndex) {
  const ids = new Set();
  for (const [pkg, entry] of Object.entries(storeIndex?.palettes ?? {})) {
    for (const ver of entry.versions ?? []) ids.add(formatDistributionId(pkg, ver));
  }
  for (const id of Object.keys(depsIndex?.entries ?? {})) ids.add(id);
  return ids;
}

/** Extract `Map<pkg, Set<version>>` from canonical blueprint/tile/action reference strings. */
export function extractPackageVersionsFromRefs(refs) {
  const versions = new Map();
  for (const ref of refs ?? []) {
    if (typeof ref !== 'string') continue;
    const parsed = parseBlueprintRef(ref);
    if (!parsed || parsed.version === 'live') continue;
    const set = versions.get(parsed.pkg) ?? new Set();
    set.add(parsed.version);
    versions.set(parsed.pkg, set);
  }
  return versions;
}

/** Verify whether a store-relative key lies strictly within the allowed write scope of palette `pkg`. */
export function isPaletteAllowedKey(pkg, key, mode = 'release') {
  if (!isValidPackageName(pkg) || typeof key !== 'string' || !key) return false;
  if (mode === 'draft') {
    return key === 'drafts/pool.json' || key.startsWith(`drafts/${pkg}/`);
  }
  if (mode === 'sources') {
    return key.startsWith(`sources/${pkg}/`) || key.startsWith('sources/blobs/');
  }
  if (key === STORE_INDEX_KEY || key === DEPS_INDEX_KEY) return true;
  if (key.startsWith('deps/')) return true;
  if (key.startsWith(`prefabs/${pkg}/`)) return true;
  return key.startsWith(`${pkg}@`) && key.indexOf('/', pkg.length + 1) > pkg.length + 1;
}
