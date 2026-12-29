// THE RELEASE of a built distribution into a project code store — the rules every publisher runs:
// the direct `mosetta deploy` against a provider registry, and the platform's API on behalf of a
// person. Portable (no node): a store is anything with `get(key) → Response` and
// `put(key, body, meta) → Response`. The private release bindings and mutable indexes require
// atomic write conditions (`ifMatch`, `ifNoneMatch`).
//
// Three-tier catalog commit order:
// 1. Private release bindings, then immutable artifacts (<pkg>@<ver>/<tile>/..., new deps/*)
// 2. Immutable per-release manifests (<pkg>@<ver>/manifest.json)
// 3. Live prefabs (prefabs/<pkg>/..., no-cache)
// 4. Shared deps registry (deps/index.json, CAS If-Match) when new deps were added
// 5. Atomic store root indexes (public/index.json, then private/index.json, CAS If-Match)

import { verifyReleaseStores } from './releaseStoreContract.mjs';
import {
  buildSideCatalog,
  DEPS_INDEX_KEY,
  isPaletteAllowedKey,
  mergeDepsIndex,
  mergeStoreIndex,
  parseDepsIndex,
  parseReleaseManifest,
  parseReleaseManifestKey,
  parseStoreIndex,
  releaseManifestKeyOf,
  STORE_INDEX_KEY,
  stripHeavyFields,
} from '@mosetta/runtime/catalog';
import {
  artifactKeyOf,
  entityDirOf,
  formatTileId,
  isDepId,
  packageOfId,
  parseDepArtifactPath,
  parseDepId,
  parseTileArtifactPath,
  parseTileId,
} from './moduleName.mjs';
import {
  bindArtifacts,
  putAll,
  ReleaseRefused,
  releaseArtifactBindingKey,
  releaseArtifactHash,
  RELEASE_BINDINGS_PREFIX,
  RELEASE_SIDES,
} from './releaseArtifacts.mjs';

export { DEPS_INDEX_KEY, ReleaseRefused, STORE_INDEX_KEY };
export const CATALOG_KEY = STORE_INDEX_KEY;
export const PREFABS_PREFIX = 'prefabs/';
export const PUBLIC_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const CATALOG_CACHE_CONTROL = 'no-cache';

/** How many times a release starts over when a concurrent push updates `deps/index.json` or `index.json`. */
const ATTEMPTS = 5;
const CONCURRENCY = 8;
const SIDES = RELEASE_SIDES;

const CONTENT_TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

/** The content type a file is stored with, by its extension. */
export function contentTypeOf(key) {
  const dot = key.lastIndexOf('.');
  const ext = dot > key.lastIndexOf('/') ? key.slice(dot).toLowerCase() : '';
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

function depKeyOf(entity) {
  return isDepId(entity.id)
    ? artifactKeyOf(entity.id, entity.reference?.type === 'css' ? 'css' : 'js')
    : null;
}

/**
 * THE RELEASE PLAN: what the store already holds against what this build brings. A deployed
 * version is immutable — a tile (or local package) whose id is there with other bytes is a
 * CONFLICT. A published third-party package keeps its first deployed copy (`kept`).
 */
export function releasePlan(existing, built) {
  const held = new Map(existing.map((entity) => [entity.id, entity]));
  const heldByDepKey = new Map();
  for (const entity of existing) {
    const depKey = depKeyOf(entity);
    if (depKey && !heldByDepKey.has(depKey)) heldByDepKey.set(depKey, entity);
  }
  const fingerprint = (entity) => entity.integrity ?? stableJson(entity);
  const fresh = new Set();
  const same = [];
  const kept = [];
  const conflicts = [];
  for (const entity of built) {
    const depKey = depKeyOf(entity);
    const exact = held.get(entity.id);
    const there = exact ?? (depKey ? heldByDepKey.get(depKey) : undefined);
    if (!there) {
      fresh.add(entity.id);
      held.set(entity.id, entity);
      if (depKey && !heldByDepKey.has(depKey)) heldByDepKey.set(depKey, entity);
      continue;
    }
    const published = entity.reference?.type === 'package' && !entity.local && !there.local;
    if (fingerprint(there) === fingerprint(entity)) {
      same.push(entity.id);
    } else if (published) {
      kept.push(entity.id);
    } else {
      conflicts.push({ id: entity.id, release: releaseOf(entity) });
      continue;
    }
    if (!exact && published) {
      // Only the spelling changes. The stored file determines integrity, assets
      // and both eager and lazy imports, including when the build changed them.
      held.set(entity.id, { ...there, id: entity.id, reference: entity.reference });
    } else if (!exact) {
      held.set(entity.id, entity);
    }
  }
  return { catalog: [...held.values()], fresh, same, kept, conflicts };
}

/** A framework package's id in code — its version is aligned at run time. */
const FRAMEWORK_DEPENDENCY_RE = /(deps\/@mosetta\/[a-z0-9._-]+)@[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?((?:\/[A-Za-z0-9._/-]+)?)/g;

/** Strip framework package versions from module code so rebuilds for a newer framework compare equal. */
export function frameworkFreeShape(code) {
  return String(code).replace(FRAMEWORK_DEPENDENCY_RE, '$1@*$2');
}

/** Move conflicts that only differ by framework dependency versions from `conflicts` to `rebuilt`. */
export async function settleRebuilds(plan, readStored, readBuilt) {
  const conflicts = [];
  const rebuilt = [];
  for (const conflict of plan.conflicts) {
    const [stored, built] = await Promise.all([readStored(conflict.id), readBuilt(conflict.id)]);
    if (stored !== null && built !== null && frameworkFreeShape(stored) === frameworkFreeShape(built)) rebuilt.push(conflict.id);
    else conflicts.push(conflict);
  }
  return { ...plan, conflicts, rebuilt };
}

function releaseOf(entity) {
  const ref = entity.reference ?? {};
  return ref.namespace ? `${ref.namespace}@${ref.version}` : `package ${ref.specifier}@${ref.version}`;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Format a refusal message once per release whose version must be bumped. */
export function conflictMessage(conflicts, storeLabel) {
  const releases = [...new Set(conflicts.map((c) => c.release))];
  const commands = releases.map((release) => {
    const [, kind, name] = /^(package )?(.+)@[^@]+$/.exec(release) ?? [];
    return kind ? `  ${release}: release a new version of the package` : `  ${release}: mosetta version patch --package ${name}`;
  });
  return `deploy refused: ${storeLabel} already holds these with other bytes, and a deployed version never changes:\n`
    + `${commands.join('\n')}\nRaise each version, build again and deploy.`;
}

/** The entity ID a dist key belongs to (`<pkg>@<ver>/<tile>/...` or `deps/<spec>@<ver>/...`), or null. */
export function moduleIdOf(key) {
  if (typeof key !== 'string' || !key) return null;
  if (key === STORE_INDEX_KEY || key === DEPS_INDEX_KEY || key.startsWith(PREFABS_PREFIX) || key.startsWith('pages/')) return null;
  if (parseReleaseManifestKey(key) !== null) return null;

  if (key.startsWith('deps/')) return parseDepArtifactPath(key)?.id ?? null;

  const parsedArtifact = parseTileArtifactPath(key);
  if (parsedArtifact) {
    if ((parsedArtifact.facet === 'server' || parsedArtifact.facet === 'ssr')
      && (parsedArtifact.ext === 'js' || parsedArtifact.ext === 'js.map')) {
      return null;
    }
    return parsedArtifact.id;
  }

  let cut = -1;
  if (key.startsWith('@')) {
    const s1 = key.indexOf('/');
    cut = s1 >= 1 ? key.indexOf('/', s1 + 1) : -1;
  } else {
    cut = key.indexOf('/');
  }
  if (cut < 1) return null;
  const head = key.slice(0, cut);
  const rest = key.slice(cut + 1);
  if (!rest || !parseTileId(`${head}/x/component`)) return null;
  if (!rest.includes('/')) return null;

  const lastSlash = rest.lastIndexOf('/');
  const tile = rest.slice(0, lastSlash);
  const file = rest.slice(lastSlash + 1);
  if (file === 'loader.js' && parseTileId(`${head}/${tile}/script`)) return `${head}/${tile}/script`;
  return null;
}

/** The file of a module's code, by its id. */
export const moduleCodeKey = (id) => artifactKeyOf(id);

/**
 * The code upload, in phases: immutable artifacts and per-release manifests first, then live
 * prefabs + `deps/index.json` + `index.json` on public, and `index.json` on private last.
 */
export function uploadPhases(publicFiles, privateFiles) {
  const isRootCatalog = (f) => f.key === STORE_INDEX_KEY;
  const isPublicCatalog = (f) => f.key === STORE_INDEX_KEY || f.key === DEPS_INDEX_KEY || f.key.startsWith(PREFABS_PREFIX);
  const publicCatalogRank = (f) => (f.key === STORE_INDEX_KEY ? 2 : f.key === DEPS_INDEX_KEY ? 1 : 0);
  return [
    { label: 'public-code', store: 'public-code', files: publicFiles.filter((f) => !isPublicCatalog(f)), cacheControl: PUBLIC_CACHE_CONTROL },
    { label: 'private-code', store: 'private-code', files: privateFiles.filter((f) => !isRootCatalog(f)) },
    {
      label: 'public-code catalog',
      store: 'public-code',
      files: publicFiles.filter(isPublicCatalog).sort((a, b) => publicCatalogRank(a) - publicCatalogRank(b)),
      cacheControl: CATALOG_CACHE_CONTROL,
    },
    { label: 'private-code catalog', store: 'private-code', files: privateFiles.filter(isRootCatalog) },
  ];
}

async function readStoreIndex(store, label) {
  const res = await store.get(STORE_INDEX_KEY);
  if (res.status === 404) {
    await res.arrayBuffer().catch(() => undefined);
    return { index: { version: 1, palettes: {} }, etag: null };
  }
  if (!res.ok) throw new Error(`release: reading the ${label} ${STORE_INDEX_KEY} failed (${res.status})`);
  const etag = res.headers.get('etag')?.replace(/^W\//, '') ?? null;
  const parsed = parseStoreIndex(await res.json());
  if (!parsed) throw new Error(`release: the ${label} ${STORE_INDEX_KEY} is malformed`);
  if (!etag) throw new Error(`release: the ${label} store gives no ETag for ${STORE_INDEX_KEY} — it cannot be released into safely`);
  return { index: parsed, etag };
}

async function readDepsIndex(store) {
  const res = await store.get(DEPS_INDEX_KEY);
  if (res.status === 404) {
    await res.arrayBuffer().catch(() => undefined);
    return { depsIndex: { version: 1, entries: {} }, etag: null };
  }
  if (!res.ok) throw new Error(`release: reading public-code ${DEPS_INDEX_KEY} failed (${res.status})`);
  const etag = res.headers.get('etag')?.replace(/^W\//, '') ?? null;
  const parsed = parseDepsIndex(await res.json());
  if (!parsed) throw new Error(`release: public-code ${DEPS_INDEX_KEY} is malformed`);
  if (!etag) throw new Error(`release: the public-code store gives no ETag for ${DEPS_INDEX_KEY} — it cannot be released into safely`);
  return { depsIndex: parsed, etag };
}

function builtPackageVersions(entities) {
  const pairs = new Map();
  for (const entity of entities ?? []) {
    if (!entity || typeof entity.id !== 'string' || isDepId(entity.id) || entity.reference?.type === 'prefab') continue;
    const parsed = parseTileId(entity.id);
    const pkg = parsed?.pkg ?? entity.reference?.namespace;
    const ver = parsed?.version ?? entity.reference?.version;
    if (pkg && ver && ver !== 'live') pairs.set(`${pkg}@${ver}`, { pkg, version: ver });
  }
  return [...pairs.values()];
}

async function readExistingSideEntities(store, side, storeIndex, depsIndex, builtEntities) {
  const byId = new Map();
  if (side === 'public' && depsIndex) {
    for (const [id, entry] of Object.entries(depsIndex.entries)) byId.set(id, entry);
  }
  let indexedKeys;
  for (const { pkg, version } of builtPackageVersions(builtEntities)) {
    const existingPalette = storeIndex.palettes[pkg];
    if (!existingPalette?.versions?.includes(version)) continue;
    const manifestKey = releaseManifestKeyOf(pkg, version);
    const res = await store.get(manifestKey);
    if (res.status === 404) {
      await res.arrayBuffer().catch(() => undefined);
      continue;
    }
    if (!res.ok) throw new Error(`release: reading ${side}-code ${manifestKey} failed (${res.status})`);
    const manifest = parseReleaseManifest(await res.json());
    if (!manifest) throw new Error(`release: ${side}-code ${manifestKey} is malformed`);
    for (const entity of manifest.entities) {
      if (!entity?.id || byId.has(entity.id)) continue;
      // Older manifests could contain an unindexed alias with the checksum of
      // discarded bytes. Resolve it by the indexed file when planning this build.
      if (depsIndex && isDepId(entity.id) && entity.reference?.type === 'package' && !entity.local) {
        indexedKeys ??= new Set(Object.values(depsIndex.entries).map(depKeyOf).filter(Boolean));
        if (indexedKeys.has(depKeyOf(entity))) continue;
      }
      byId.set(entity.id, entity);
    }
  }
  return [...byId.values()];
}

const bytesOf = (body) => (typeof body === 'string' ? new TextEncoder().encode(body) : body);

function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function failure(res) {
  return `${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`;
}

function isGeneratedCatalogKey(key) {
  return key === STORE_INDEX_KEY || key === DEPS_INDEX_KEY || parseReleaseManifestKey(key) !== null;
}

function normalizeBuiltCatalog(entities) {
  const editors = new Map();
  for (const entity of entities ?? []) {
    const ref = entity?.reference;
    if (ref?.type === 'editor' && ref.namespace && ref.name && ref.version) {
      editors.set(`${ref.namespace}/${ref.name}/${ref.version}`, entity.previewSize);
    }
  }
  return (entities ?? []).map((entity) => {
    if (!entity || typeof entity !== 'object') return entity;
    const ref = entity.reference;
    const key = ref?.type === 'component' ? `${ref.namespace}/${ref.name}/${ref.version}` : null;
    const hasEditor = key !== null && editors.has(key);
    const previewSize = hasEditor ? editors.get(key) : undefined;
    return stripHeavyFields(entity, {
      hasEditor,
      ...(previewSize !== undefined ? { previewSize } : {}),
    });
  });
}

async function planAgainst(stores, build) {
  for (const side of SIDES) {
    if (build.files[side].some((key) => key.startsWith(RELEASE_BINDINGS_PREFIX))) {
      throw new ReleaseRefused('deploy refused: a build cannot contain release binding files');
    }
  }
  const indexes = {};
  const plans = {};
  const depsState = await readDepsIndex(stores.public);

  for (const side of SIDES) {
    indexes[side] = await readStoreIndex(stores[side], `${side}-code`);
    const normalizedBuilt = normalizeBuiltCatalog(build.catalogs[side]);
    const existingEntities = await readExistingSideEntities(
      stores[side],
      side,
      indexes[side].index,
      side === 'public' ? depsState.depsIndex : null,
      normalizedBuilt,
    );
    const plan = releasePlan(existingEntities, normalizedBuilt);
    const readStored = async (id) => {
      const res = await stores[side].get(moduleCodeKey(id));
      return res.ok ? res.text() : (await res.arrayBuffer().catch(() => undefined), null);
    };
    const readBuilt = async (id) => {
      const bytes = await build.read(side, moduleCodeKey(id));
      return bytes === null ? null : new TextDecoder().decode(bytes);
    };
    plans[side] = await settleRebuilds(plan, readStored, readBuilt);
  }

  // Include imports found only in a legacy release manifest. A kept module
  // may still load those versions even if this build replaced its dependencies.
  const knownDeps = {};
  const newEntries = {};
  for (const entity of plans.public.catalog) {
    if (!isDepId(entity.id)) continue;
    knownDeps[entity.id] = entity;
    if (plans.public.fresh.has(entity.id)) newEntries[entity.id] = entity;
  }

  const manifestsToWrite = { public: new Map(), private: new Map() };
  const nextIndexes = {};
  for (const side of SIDES) {
    const resolvedById = new Map(plans[side].catalog.map((entity) => [entity.id, entity]));
    const normalizedBuilt = normalizeBuiltCatalog(build.catalogs[side]);
    const resolvedBuilt = normalizedBuilt.map((entity) => resolvedById.get(entity.id) ?? entity);
    const builtSide = buildSideCatalog(resolvedBuilt, {
      includeDeps: side === 'public',
      extraDeps: side === 'public' ? knownDeps : null,
    });
    for (const [manifestKey, manifest] of builtSide.manifests) {
      const existingPalette = indexes[side].index.palettes[manifest.pkg];
      const versionExists = existingPalette?.versions?.includes(manifest.release) ?? false;
      const hasFresh = manifest.entities.some((entity) => !isDepId(entity.id) && plans[side].fresh.has(entity.id));
      if (!versionExists || hasFresh) {
        manifestsToWrite[side].set(manifestKey, manifest);
      }
    }
    nextIndexes[side] = mergeStoreIndex(indexes[side].index, builtSide.index);
  }

  // Index only aliases and legacy dependencies reached by a new manifest.
  // Incremental builds can then omit them without losing the stored checksums.
  for (const manifest of manifestsToWrite.public.values()) {
    for (const entity of manifest.entities) {
      if (isDepId(entity.id) && !Object.hasOwn(depsState.depsIndex.entries, entity.id)) {
        newEntries[entity.id] = entity;
      }
    }
  }
  const depsChanged = Object.keys(newEntries).length > 0;
  const nextDepsIndex = depsChanged ? mergeDepsIndex(depsState.depsIndex, newEntries) : depsState.depsIndex;

  const fresh = new Set([...plans.public.fresh, ...plans.private.fresh]);
  const known = new Set([...plans.public.catalog, ...plans.private.catalog].map((e) => e.id));
  const entityDirFor = (entity) => {
    if (isDepId(entity.id)) {
      const key = artifactKeyOf(entity.id, entity.reference?.type === 'css' ? 'css' : undefined);
      if (!key) return null;
      const slash = key.lastIndexOf('/');
      return slash >= 0 ? key.slice(0, slash) : '';
    }
    return entityDirOf(entity.id);
  };
  const freshAssetOwners = new Map();
  const knownAssetOwners = new Map();
  const freshDepKeyOwners = new Map();
  const knownDepKeyOwners = new Map();
  for (const side of SIDES) {
    for (const entity of plans[side].catalog) {
      const isFresh = plans[side].fresh.has(entity.id);
      if (isDepId(entity.id)) {
        const targetDepMap = isFresh ? freshDepKeyOwners : knownDepKeyOwners;
        const isCss = entity.reference?.type === 'css';
        const codeKey = artifactKeyOf(entity.id, isCss ? 'css' : 'js');
        const jsonKey = artifactKeyOf(entity.id, 'json');
        const mapKey = artifactKeyOf(entity.id, 'js.map');
        if (codeKey && !targetDepMap.has(`public/${codeKey}`)) targetDepMap.set(`public/${codeKey}`, entity.id);
        if (jsonKey && !targetDepMap.has(`public/${jsonKey}`)) targetDepMap.set(`public/${jsonKey}`, entity.id);
        if (mapKey && !targetDepMap.has(`private/${mapKey}`)) targetDepMap.set(`private/${mapKey}`, entity.id);
      }
      const dir = entityDirFor(entity);
      if (dir === null) continue;
      const targetMap = isFresh ? freshAssetOwners : knownAssetOwners;
      for (const asset of Array.isArray(entity.assets) ? entity.assets : []) {
        if (typeof asset !== 'string' || !asset) continue;
        const assetKey = dir ? `${dir}/${asset}` : asset;
        if (!targetMap.has(`${side}/${assetKey}`)) targetMap.set(`${side}/${assetKey}`, entity.id);
      }
      for (const field of ['icon', 'cover', 'doc']) {
        const extra = entity[field];
        if (typeof extra !== 'string' || !extra) continue;
        const assetKey = dir ? `${dir}/${extra}` : extra;
        if (!targetMap.has(`${side}/${assetKey}`)) targetMap.set(`${side}/${assetKey}`, entity.id);
      }
    }
  }
  const ownerOf = (id) => {
    if (known.has(id)) return id;
    if (isDepId(id)) {
      if (parseDepId(id)?.subpath && known.has(`${id}.js`)) return `${id}.js`;
      return id;
    }
    const parsed = parseTileId(id);
    if (!parsed) return id;
    for (const fallbackFacet of ['component', 'script', 'editor', 'server']) {
      const candidate = formatTileId({ ...parsed, facet: fallbackFacet });
      if (known.has(candidate)) return candidate;
    }
    return id;
  };
  const wanted = (side, key) => {
    const scopedKey = `${side}/${key}`;
    if (freshAssetOwners.has(scopedKey) || freshDepKeyOwners.has(scopedKey)) return true;
    const knownOwner = knownAssetOwners.get(scopedKey) ?? knownDepKeyOwners.get(scopedKey);
    if (knownOwner) return fresh.has(knownOwner) || !known.has(knownOwner);
    const id = moduleIdOf(key);
    if (id === null) return true;
    const owner = ownerOf(id);
    return fresh.has(owner) || !known.has(owner);
  };
  const files = Object.fromEntries(
    SIDES.map((side) => [side, build.files[side].filter((key) => !isGeneratedCatalogKey(key) && wanted(side, key))]),
  );
  const vouched = new Map();
  for (const side of SIDES) {
    for (const entity of plans[side].catalog) {
      if (!plans[side].fresh.has(entity.id) || !String(entity.integrity ?? '').startsWith('sha256-')) continue;
      const ext = entity.reference?.type === 'css' ? 'css' : undefined;
      const key = artifactKeyOf(entity.id, ext);
      if (key) vouched.set(`${side}/${key}`, entity.integrity);
    }
  }
  return { indexes, depsState, depsChanged, nextDepsIndex, manifestsToWrite, nextIndexes, plans, files, vouched };
}

function neededOf(plans, files) {
  return Object.fromEntries(SIDES.map((side) => [side, [...new Set([...files[side], ...plans[side].conflicts.map((c) => moduleCodeKey(c.id))])]]));
}

const RELEASE_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function compareStrictSemver(left, right) {
  const a = RELEASE_SEMVER_RE.exec(left ?? '');
  const b = RELEASE_SEMVER_RE.exec(right ?? '');
  if (!a || !b) return String(left ?? '').localeCompare(String(right ?? ''));
  return (Number(a[1]) - Number(b[1])) || (Number(a[2]) - Number(b[2])) || (Number(a[3]) - Number(b[3]));
}

async function readPreviousReleases(publicStore, storeIndex, builtEntities) {
  const previous = [];
  for (const { pkg, version } of builtPackageVersions(builtEntities)) {
    const existingPalette = storeIndex?.palettes?.[pkg];
    const candidates = Array.isArray(existingPalette?.versions)
      ? existingPalette.versions.filter((v) => RELEASE_SEMVER_RE.test(v) && compareStrictSemver(v, version) < 0)
      : [];
    if (!candidates.length) continue;
    candidates.sort(compareStrictSemver);
    const prevVersion = candidates[candidates.length - 1];
    const manifestKey = releaseManifestKeyOf(pkg, prevVersion);
    const res = await publicStore.get(manifestKey);
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      continue;
    }
    const manifest = parseReleaseManifest(await res.json().catch(() => null));
    if (!manifest) continue;
    const blocks = [];
    for (const entity of manifest.entities) {
      if (entity?.reference?.type !== 'component' || typeof entity.reference.name !== 'string') continue;
      let settings = null;
      let defaultSettings = undefined;
      if (entity.hasSettings) {
        const jsonKey = artifactKeyOf(entity.id, 'json');
        if (jsonKey) {
          const descRes = await publicStore.get(jsonKey);
          if (descRes.ok) {
            const desc = await descRes.json().catch(() => null);
            if (desc?.settings && typeof desc.settings === 'object') settings = desc.settings;
            if (desc?.defaultSettings && typeof desc.defaultSettings === 'object' && !Array.isArray(desc.defaultSettings)) {
              defaultSettings = desc.defaultSettings;
            }
          } else {
            await descRes.arrayBuffer().catch(() => undefined);
          }
        }
      }
      blocks.push({
        name: entity.reference.name,
        ...(settings ? { settings } : {}),
        ...(defaultSettings !== undefined ? { defaultSettings } : {}),
      });
    }
    previous.push({ pkg, version: prevVersion, blocks });
  }
  return previous;
}

/** Plan a release against the stores without writing or refusing. */
export async function planRelease(stores, build) {
  const { indexes, plans, files } = await planAgainst(stores, build);
  const previousReleases = await readPreviousReleases(stores.public, indexes.public.index, build.catalogs.public);
  return {
    ...summaryOf(plans),
    conflicts: [...plans.public.conflicts, ...plans.private.conflicts],
    need: neededOf(plans, files),
    ...(previousReleases.length ? { previousReleases } : {}),
  };
}

function releasesOf(plan) {
  return [...new Set([...plan.fresh].map((id) => plan.catalog.find((e) => e.id === id)?.reference)
    .filter(Boolean)
    .map((ref) => (ref.namespace ? `${ref.namespace}@${ref.version}` : `${ref.specifier}@${ref.version}`)))];
}

function summaryOf(plans) {
  const count = (field) => plans.public[field].length + plans.private[field].length;
  return {
    fresh: [...new Set([...releasesOf(plans.public), ...releasesOf(plans.private)])],
    same: count('same'),
    rebuilt: count('rebuilt'),
    kept: count('kept'),
  };
}

async function putModuleFile(store, key, body, meta) {
  const res = await store.put(key, body, { ...meta, ifNoneMatch: '*' });
  if (res.ok) return void (await res.arrayBuffer().catch(() => undefined));
  if (res.status !== 412) throw new Error(`put ${key} failed (${await failure(res)})`);
  await res.arrayBuffer().catch(() => undefined);
  const there = await store.get(key);
  if (!there.ok) throw new Error(`put ${key}: the store refused it as present but does not give it back (${there.status})`);
  if (!sameBytes(new Uint8Array(await there.arrayBuffer()), bytesOf(body))) {
    throw new ReleaseRefused(`deploy refused: ${key} is already in the store with other bytes — another release of this version is in flight or left behind; raise the version, build again and deploy`);
  }
}

async function stageArtifacts({ files, manifestsToWrite, vouched }, read, concurrency) {
  const artifacts = { public: new Map(), private: new Map() };
  for (const side of SIDES) {
    const keys = files[side].filter((key) => side === 'private' || !key.startsWith(PREFABS_PREFIX));
    await putAll(keys, async (key) => {
      const body = await read(side, key);
      const integrity = vouched.get(`${side}/${key}`);
      if (integrity && integrity !== await sriOf(body)) {
        throw new ReleaseRefused(`deploy refused: ${key} is not the bytes its tile descriptor vouches for — build again`);
      }
      artifacts[side].set(key, body);
    }, concurrency);
    for (const [key, manifest] of manifestsToWrite[side]) artifacts[side].set(key, JSON.stringify(manifest));
  }
  return artifacts;
}

/**
 * Release a build into a pair of code stores (`projects/{subdomain}/` in public and private buckets).
 */
export async function release(stores, build, { label = 'the store', dryRun = false, log = () => undefined, concurrency = CONCURRENCY } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) throw new RangeError('release: concurrency must be an integer from 1 to 64');
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const planned = await planAgainst(stores, build);
    const { indexes, depsState, depsChanged, nextDepsIndex, manifestsToWrite, nextIndexes, plans, files } = planned;
    const summary = summaryOf(plans);
    log(`release: new ${summary.fresh.join(', ') || 'nothing'}; ${summary.same} tile(s) as deployed, `
      + `${summary.rebuilt} rebuilt only for a new framework (kept as deployed), ${summary.kept} published package(s) kept as first deployed`);
    const conflicts = [...plans.public.conflicts, ...plans.private.conflicts];
    if (conflicts.length) throw new ReleaseRefused(conflictMessage(conflicts, label), conflicts);
    if (dryRun) return { dryRun: true, ...summary, conflicts: [] };
    const read = async (side, key) => {
      const bytes = await build.read(side, key);
      if (bytes === null) throw new Error(`release: ${side} ${key} is part of the release but was not given`);
      return bytes;
    };
    const artifacts = await stageArtifacts(planned, read, concurrency);
    if (attempt === 1) await verifyReleaseStores(stores);
    const existing = await bindArtifacts(stores, artifacts, concurrency);
    const uploaded = {};
    // 1) Once both sides are bound, put files first and then the manifests that reference them.
    for (const side of SIDES) {
      const cacheControl = side === 'public' ? PUBLIC_CACHE_CONTROL : undefined;
      const keys = [...artifacts[side].keys()].filter((key) => !existing[side].has(key));
      const write = async (key) => {
        const meta = { contentType: contentTypeOf(key), ...(cacheControl ? { cacheControl } : {}) };
        const body = artifacts[side].get(key);
        if (releaseArtifactBindingKey(side, key) !== null) return putModuleFile(stores[side], key, body, meta);
        const res = await stores[side].put(key, body, meta);
        if (!res.ok) throw new Error(`${side}-code: put ${key} failed (${await failure(res)})`);
        await res.arrayBuffer().catch(() => undefined);
      };
      uploaded[side] = await putAll(keys.filter((key) => !manifestsToWrite[side].has(key)), write, concurrency);
      uploaded[side] += await putAll(keys.filter((key) => manifestsToWrite[side].has(key)), write, concurrency);
      log(`${side}-code: ${uploaded[side]} object(s) uploaded`);
    }
    // 2) Live prefabs, right before updating deps/index.json and root index.json.
    const prefabs = files.public.filter((key) => key.startsWith(PREFABS_PREFIX));
    await putAll(prefabs, async (key) => {
      const res = await stores.public.put(key, await read('public', key), { contentType: contentTypeOf(key), cacheControl: CATALOG_CACHE_CONTROL });
      if (!res.ok) throw new Error(`public-code: put ${key} failed (${await failure(res)})`);
      await res.arrayBuffer().catch(() => undefined);
    }, concurrency);
    // 3) Shared deps/index.json (CAS If-Match) when new deps were uploaded.
    let overtaken = false;
    if (depsChanged || depsState.etag === null) {
      const depsCond = depsState.etag ? { ifMatch: depsState.etag } : { ifNoneMatch: '*' };
      const depsRes = await stores.public.put(DEPS_INDEX_KEY, JSON.stringify(nextDepsIndex), {
        contentType: contentTypeOf(DEPS_INDEX_KEY),
        cacheControl: CATALOG_CACHE_CONTROL,
        ...depsCond,
      });
      if (depsRes.status === 412) {
        await depsRes.arrayBuffer().catch(() => undefined);
        overtaken = true;
      } else if (!depsRes.ok) {
        throw new Error(`public-code: put ${DEPS_INDEX_KEY} failed (${await failure(depsRes)})`);
      } else {
        await depsRes.arrayBuffer().catch(() => undefined);
      }
    }
    // 4) Atomic store root index.json (public first, then private) under CAS If-Match.
    const after = {};
    if (!overtaken) {
      if (stores.prepareIndexes) {
        await stores.prepareIndexes(Object.fromEntries(SIDES.map((side) => [side, {
          before: indexes[side].etag, body: JSON.stringify(nextIndexes[side]),
        }])));
      }
      for (const side of SIDES) {
        const condition = indexes[side].etag ? { ifMatch: indexes[side].etag } : { ifNoneMatch: '*' };
        const body = JSON.stringify(nextIndexes[side]);
        const res = await stores[side].put(STORE_INDEX_KEY, body, {
          contentType: contentTypeOf(STORE_INDEX_KEY),
          ...(side === 'public' ? { cacheControl: CATALOG_CACHE_CONTROL } : {}),
          ...condition,
        });
        if (res.status === 412) {
          await res.arrayBuffer().catch(() => undefined);
          overtaken = true;
          break;
        }
        if (!res.ok) throw new Error(`${side}-code: put ${STORE_INDEX_KEY} failed (${await failure(res)})`);
        after[side] = res.headers.get('etag');
        await res.arrayBuffer().catch(() => undefined);
      }
    }
    if (overtaken) {
      if (attempt < ATTEMPTS) log(`release: another release updated the store index meanwhile — planning again (attempt ${attempt + 1} of ${ATTEMPTS})`);
      continue;
    }
    log(`release: store indexes written (${prefabs.length} prefab(s))`);
    return {
      ...summary,
      uploaded: { ...uploaded, prefabs: prefabs.length },
      catalogs: Object.fromEntries(SIDES.map((side) => [side, { before: indexes[side].etag, after: after[side] ?? null }])),
      attempts: attempt,
    };
  }
  throw new Error(`release: concurrent releases kept updating the store index — ${ATTEMPTS} attempts were not enough; deploy again`);
}

/** The manifest entry in a push tar. */
export const RELEASE_MANIFEST = 'release.json';

export const sha256Hex = releaseArtifactHash;

/** The subresource integrity of bytes (`sha256-<base64>`). */
export async function sriOf(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytesOf(bytes)));
  return `sha256-${btoa(String.fromCharCode(...digest))}`;
}

/**
 * Verify that a palette build only contains entities and artifact keys belonging to `brand`
 * (plus shared `deps/` with integrity), enforcing write isolation in a shared project code store.
 * @param {{ public?: readonly any[], private?: readonly any[] }} catalogs
 * @param {string} brand
 * @param {{ public?: readonly string[], private?: readonly string[] } | null} [files]
 */
export function checkPaletteBuild(catalogs, brand, files = null) {
  const issues = [];
  for (const side of SIDES) {
    for (const entity of catalogs?.[side] ?? []) {
      const id = String(entity?.id ?? '');
      const of = isDepId(id) ? 'package' : packageOfId(id);
      const type = entity?.reference?.type;
      if (of !== brand && of !== 'package') issues.push(`${id} is not of the brand ${brand}`);
      else if (type === 'prefab') issues.push(`${id} is a fragment — a project's fragments are its content`);
      else if (type !== 'distribution' && !String(entity.integrity ?? '').startsWith('sha256-')) issues.push(`${id} names no integrity`);
    }
    for (const file of files?.[side] ?? []) {
      const key = typeof file === 'string' ? file : file?.key;
      if (typeof key !== 'string' || !isPaletteAllowedKey(brand, key, 'release')) {
        issues.push(`${side}/${String(key)} is outside palette ${brand}'s allowed paths`);
      }
    }
  }
  if (issues.length) {
    const more = issues.length > 5 ? `; and ${issues.length - 5} more` : '';
    throw new ReleaseRefused(`push refused: not a tile palette of ${brand} — ${issues.slice(0, 5).join('; ')}${more}`);
  }
}

/** Describe a build for `mosetta push` (`release.json`). */
export async function manifestOf(build, provenance = {}) {
  const files = {};
  for (const side of SIDES) {
    files[side] = [];
    for (const key of build.files[side]) {
      const bytes = await build.read(side, key);
      if (bytes === null) throw new Error(`push: ${side} ${key} is listed but cannot be read`);
      files[side].push({ key, size: bytes.byteLength, sha256: await sha256Hex(bytes) });
    }
  }
  return { catalogs: build.catalogs, files, provenance };
}

const isFileList = (list) => Array.isArray(list) && list.every((f) => f && typeof f.key === 'string' && Number.isInteger(f.size) && typeof f.sha256 === 'string');

/** Validate a push manifest (`release.json`), or throw `ReleaseRefused`. */
export function readManifest(value) {
  const ok = value && typeof value === 'object'
    && SIDES.every((side) => Array.isArray(value.catalogs?.[side]) && isFileList(value.files?.[side]));
  if (!ok) throw new ReleaseRefused('push refused: the manifest is not a build\'s (tile host descriptors and files of both sides)');
  return { catalogs: value.catalogs, files: value.files, provenance: value.provenance && typeof value.provenance === 'object' ? value.provenance : {} };
}

/** The build a manifest names, without its bytes — what a plan is made from. */
export function describedBuild(manifest) {
  return {
    catalogs: manifest.catalogs,
    files: Object.fromEntries(SIDES.map((side) => [side, manifest.files[side].map((f) => f.key)])),
    read: async () => null,
  };
}

/** The build a manifest names, with the bytes a push brought (`<side>/<key>` → bytes). */
export async function pushedBuild(manifest, provided) {
  const named = new Map(SIDES.flatMap((side) => manifest.files[side].map((f) => [`${side}/${f.key}`, f])));
  for (const [path, bytes] of provided) {
    const file = named.get(path);
    if (!file) throw new ReleaseRefused(`push refused: ${path} is not in the manifest`);
    if (bytes.byteLength !== file.size || await sha256Hex(bytes) !== file.sha256) {
      throw new ReleaseRefused(`push refused: ${path} is not the file the manifest names`);
    }
  }
  return { ...describedBuild(manifest), read: async (side, key) => provided.get(`${side}/${key}`) ?? null };
}
