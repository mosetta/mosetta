import { path } from './nodeApi.mjs';
import { isValidPackageName } from '@mosetta/runtime/naming';
import { validateMosettaManifest } from './preflight.mjs';

// No logger is imported here: the console is a host capability, and discovery is portable.
// Warnings go into the injected `log`.
const SILENT = () => {};

// Artifact names are identifiers. Host collation would change the published
// manifest and palette documentation across otherwise identical builds.
export function compareArtifactNames(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// Tile facet file convention: <stem>.<facet>.<ext> or <stem>.styles.css
const CODE_FACET_RE = /^(.+)\.(component|editor|server|script|settings|events|ssr|router)\.(?:ts|tsx|mts|cts|js|mjs|jsx)$/;
const STYLES_FACET_RE = /^(.+)\.styles\.css$/;
const CLIENT_FACETS = ['component', 'editor', 'script'];
const PRIMARY_FACETS = new Set(['component', 'script', 'server', 'editor', 'router']);
const CONDITION_TO_FACET = new Map([
  ['mosetta:component', 'component'],
  ['mosetta:editor', 'editor'],
  ['mosetta:server', 'server'],
  ['mosetta:script', 'script'],
  ['mosetta:styles', 'styles'],
  ['mosetta:settings', 'settings'],
  ['mosetta:events', 'events'],
  ['mosetta:ssr', 'ssr'],
  ['mosetta:router', 'router'],
]);

// Content entities (pages/prefabs) follow lowerCamel naming (folder-per-entity).
const ENTITY_NAME_RE = /^[a-z][A-Za-z0-9]*$/;
const TILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*$/;

const FORBIDDEN_MOSETTA_KEYS = new Set([
  'brand',
  'namespace',
  'type',
  'libraries',
  'devLibraries',
  'publish',
  'id',
  'tileHosts',
  'devPages',
]);
const ALLOWED_MOSETTA_KEYS = new Set([
  'title',
  'description',
  'icon',
  'cover',
  'base',
  'internal',
  'permissions',
  'service',
  'workbench',
  'telemetryEvents',
  'excludeLibraries',
  'assetExtensions',
  'buildConfigWasm',
  'source',
]);
const HOST_URL_RE = /(?:https?:\/\/(?:[a-z0-9-]+\.)?|\b)mosetta\.(?:org|dev|link)\b/i;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function assertNoHostUrls(value, label) {
  if (typeof value === 'string') {
    if (HOST_URL_RE.test(value)) {
      throw new Error(`${label}: host URLs (mosetta.org, mosetta.dev, mosetta.link) are forbidden in palette package.json`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoHostUrls(item, label);
    return;
  }
  if (isPlainObject(value)) {
    for (const v of Object.values(value)) assertNoHostUrls(v, label);
  }
}

/**
 * Read and validate a palette's `package.json` and `package.json#mosetta` manifest section.
 * Returns `{ pkg, mosetta, namespace }`.
 */
export function readManifest(fileSystem, root) {
  const file = path.join(root, 'package.json');
  const pkg = fileSystem.readJson(file);
  if (!isPlainObject(pkg)) {
    throw new Error(`${file}: package.json must be a JSON object`);
  }
  if (typeof pkg.name !== 'string' || !isValidPackageName(pkg.name)) {
    throw new Error(`${file}: invalid package name "${String(pkg.name ?? '')}"`);
  }
  if (pkg.homepage !== undefined) assertNoHostUrls(pkg.homepage, `${file}#homepage`);
  if (pkg.repository !== undefined) assertNoHostUrls(pkg.repository, `${file}#repository`);
  const mosetta = pkg.mosetta;
  if (mosetta !== undefined) {
    if (!isPlainObject(mosetta)) {
      throw new Error(`${file}: "mosetta" must be a JSON object`);
    }
    for (const key of Object.keys(mosetta)) {
      if (FORBIDDEN_MOSETTA_KEYS.has(key)) {
        throw new Error(`${file}: "mosetta.${key}" is forbidden in package-native palettes`);
      }
      if (!ALLOWED_MOSETTA_KEYS.has(key)) {
        throw new Error(`${file}: unknown key "mosetta.${key}"`);
      }
    }
    assertNoHostUrls(mosetta, `${file}#mosetta`);
    if (mosetta.excludeLibraries !== undefined) {
      if (!Array.isArray(mosetta.excludeLibraries) || mosetta.excludeLibraries.some((x) => !isValidPackageName(x))) {
        throw new Error(`${file}: mosetta.excludeLibraries must be an array of valid package names`);
      }
    }
    validateMosettaManifest(file, mosetta);
  }
  return { pkg, mosetta: mosetta ?? {}, namespace: pkg.name };
}

/** a distribution's version: plain X.Y.Z — a release is immutable, and its id must name it exactly */
const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+$/;

/** the version a distribution is built under, or a build error saying what it must be */
export function releaseVersionOf(version, namespace, dir) {
  if (typeof version !== 'string' || !RELEASE_VERSION_RE.test(version)) {
    throw new Error(`tile palette ${namespace} (${dir}): version "${version}" is not X.Y.Z — a deployed version never changes, and its tile ids must name it exactly (pre-releases are not supported)`);
  }
  return version;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchFacetFile(filePath) {
  const base = path.posix.basename(filePath.split(path.sep).join('/'));
  const code = CODE_FACET_RE.exec(base);
  if (code) return { stem: code[1], facet: code[2] };
  const styles = STYLES_FACET_RE.exec(base);
  if (styles) return { stem: styles[1], facet: 'styles' };
  return null;
}

function scanAdjacentFacets(fileSystem, dir, stem) {
  const facets = {};
  if (!fileSystem.exists(dir)) return facets;
  const codeRe = new RegExp(`^${escapeRegExp(stem)}\\.(component|editor|server|script|settings|events|ssr|router)\\.(?:ts|tsx|mts|cts|js|mjs|jsx)$`);
  const stylesRe = new RegExp(`^${escapeRegExp(stem)}\\.styles\\.css$`);
  for (const entry of fileSystem.readDir(dir)) {
    if (entry.isDirectory) continue;
    const cm = codeRe.exec(entry.name);
    if (cm) {
      facets[cm[1]] = path.join(dir, entry.name);
      continue;
    }
    if (stylesRe.test(entry.name)) {
      facets.styles = path.join(dir, entry.name);
    }
  }
  return facets;
}

function extractConditionalFacets(rootDir, target) {
  const facets = {};
  let hasMosettaCondition = false;
  for (const [cond, facet] of CONDITION_TO_FACET) {
    const val = target[cond];
    if (typeof val === 'string' && val.length > 0) {
      facets[facet] = path.resolve(rootDir, val);
      hasMosettaCondition = true;
    }
  }
  if (!hasMosettaCondition) return null;
  if (typeof target.default === 'string') {
    const matched = matchFacetFile(target.default);
    if (matched && PRIMARY_FACETS.has(matched.facet) && !facets[matched.facet]) {
      facets[matched.facet] = path.resolve(rootDir, target.default);
    }
  }
  return facets;
}

function compileWildcardRhsRegex(rhs) {
  const parts = rhs.split('*');
  let pattern = `^${escapeRegExp(parts[0])}(.+)`;
  for (let i = 1; i < parts.length; i++) {
    pattern += (i > 1 ? '\\1' : '') + escapeRegExp(parts[i]);
  }
  return new RegExp(`${pattern}$`);
}

function walkFilesUnder(fileSystem, rootDir, startRel) {
  const startAbs = path.resolve(rootDir, startRel || '.');
  const results = [];
  if (!fileSystem.exists(startAbs)) return results;
  const walk = (absDir) => {
    for (const entry of fileSystem.readDir(absDir)) {
      const abs = path.join(absDir, entry.name);
      if (entry.isDirectory) {
        if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) walk(abs);
        continue;
      }
      const rel = `./${path.relative(rootDir, abs).split(path.sep).join('/')}`;
      results.push({ abs, rel });
    }
  };
  walk(startAbs);
  return results;
}

function tileFromExportKey(key) {
  if (key === '.') return 'index';
  if (!key.startsWith('./') || key.length <= 2) return null;
  const tile = key.slice(2);
  if (!TILE_NAME_RE.test(tile) || tile.includes('..')) return null;
  return tile;
}

/**
 * Discover all tiles declared in `root.dir`'s `package.json#exports` (Form 1 explicit + adjacent,
 * Form 2 conditional `mosetta:*`, Form 3 wildcard `./*`, Form 4 non-tile filtering).
 * Returns [{ name, namespace, version, stem, dir, facets }].
 */
export function discoverTilesIn(fileSystem, { dir, namespace, version }) {
  let pkg;
  try {
    pkg = fileSystem.readJson(path.join(dir, 'package.json'));
  } catch {
    return [];
  }
  const exportsField = pkg?.exports;
  if (!isPlainObject(exportsField)) return [];

  const byTile = new Map();
  const explicitKeys = new Set(Object.keys(exportsField));
  const wildcards = [];

  for (const [key, target] of Object.entries(exportsField)) {
    if (target === null) continue;
    if (key.includes('*')) {
      if (key.startsWith('./')) wildcards.push([key, target]);
      continue;
    }
    const tile = tileFromExportKey(key);
    if (!tile) continue;

    if (isPlainObject(target)) {
      const conditional = extractConditionalFacets(dir, target);
      if (conditional) {
        const primary = conditional.component ?? conditional.script ?? conditional.server ?? conditional.editor ?? Object.values(conditional)[0];
        const primaryMatched = primary ? matchFacetFile(primary) : null;
        byTile.set(tile, {
          name: tile,
          namespace,
          version,
          stem: primaryMatched?.stem ?? path.posix.basename(tile),
          dir: primary ? path.dirname(primary) : dir,
          facets: conditional,
        });
        continue;
      }
    }

    const strTarget = typeof target === 'string'
      ? target
      : (isPlainObject(target) && typeof target.default === 'string' ? target.default : null);
    if (!strTarget) continue;
    const matched = matchFacetFile(strTarget);
    if (!matched || !PRIMARY_FACETS.has(matched.facet)) continue;
    const absTarget = path.resolve(dir, strTarget);
    const tileDir = path.dirname(absTarget);
    const adjacent = scanAdjacentFacets(fileSystem, tileDir, matched.stem);
    adjacent[matched.facet] = absTarget;
    byTile.set(tile, {
      name: tile,
      namespace,
      version,
      stem: matched.stem,
      dir: tileDir,
      facets: adjacent,
    });
  }

  for (const [keyPattern, target] of wildcards) {
    const starIdx = keyPattern.indexOf('*');
    const keyPrefix = keyPattern.slice(2, starIdx);
    const keySuffix = keyPattern.slice(starIdx + 1);

    if (isPlainObject(target) && Object.keys(target).some((k) => k.startsWith('mosetta:'))) {
      const candidateTmpls = [
        target['mosetta:component'],
        target['mosetta:script'],
        target['mosetta:server'],
        target['mosetta:editor'],
        target['mosetta:router'],
        ...(typeof target.default === 'string' && PRIMARY_FACETS.has(matchFacetFile(target.default)?.facet) ? [target.default] : []),
      ].filter((tmpl, idx, arr) => typeof tmpl === 'string' && tmpl.includes('*') && arr.indexOf(tmpl) === idx);
      for (const primaryTmpl of candidateTmpls) {
        const staticPrefix = primaryTmpl.slice(0, primaryTmpl.indexOf('*'));
        const searchRel = staticPrefix.slice(0, staticPrefix.lastIndexOf('/') + 1);
        const re = compileWildcardRhsRegex(primaryTmpl);
        for (const { rel } of walkFilesUnder(fileSystem, dir, searchRel)) {
          const m = re.exec(rel);
          if (!m) continue;
          const capture = m[1];
          const tile = `${keyPrefix}${capture}${keySuffix}`;
          if (!TILE_NAME_RE.test(tile) || tile.includes('..')) continue;
          if (explicitKeys.has(`./${tile}`) || byTile.has(tile)) continue;
          const facets = {};
          for (const [cond, facet] of CONDITION_TO_FACET) {
            const tmpl = target[cond];
            if (typeof tmpl !== 'string') continue;
            const abs = path.resolve(dir, tmpl.replaceAll('*', capture));
            if (fileSystem.exists(abs)) facets[facet] = abs;
          }
          if (typeof target.default === 'string') {
            const defRel = target.default.replaceAll('*', capture);
            const matched = matchFacetFile(defRel);
            if (matched && PRIMARY_FACETS.has(matched.facet) && !facets[matched.facet]) {
              const abs = path.resolve(dir, defRel);
              if (fileSystem.exists(abs)) facets[matched.facet] = abs;
            }
          }
          const primary = facets.component ?? facets.script ?? facets.server ?? facets.editor ?? Object.values(facets)[0];
          if (!primary) continue;
          const primaryMatched = matchFacetFile(primary);
          byTile.set(tile, {
            name: tile,
            namespace,
            version,
            stem: primaryMatched?.stem ?? path.posix.basename(tile),
            dir: path.dirname(primary),
            facets,
          });
        }
      }
      continue;
    }

    const rhs = typeof target === 'string'
      ? target
      : (isPlainObject(target) && typeof target.default === 'string' ? target.default : null);
    if (!rhs || !rhs.includes('*')) continue;
    const staticPrefix = rhs.slice(0, rhs.indexOf('*'));
    const searchRel = staticPrefix.slice(0, staticPrefix.lastIndexOf('/') + 1);
    const re = compileWildcardRhsRegex(rhs);
    for (const { abs, rel } of walkFilesUnder(fileSystem, dir, searchRel)) {
      const m = re.exec(rel);
      if (!m) continue;
      const capture = m[1];
      const tile = `${keyPrefix}${capture}${keySuffix}`;
      if (!TILE_NAME_RE.test(tile) || tile.includes('..')) continue;
      if (explicitKeys.has(`./${tile}`) || byTile.has(tile)) continue;
      const matched = matchFacetFile(rel);
      if (!matched || !PRIMARY_FACETS.has(matched.facet)) continue;
      const tileDir = path.dirname(abs);
      const adjacent = scanAdjacentFacets(fileSystem, tileDir, matched.stem);
      adjacent[matched.facet] = abs;
      byTile.set(tile, {
        name: tile,
        namespace,
        version,
        stem: matched.stem,
        dir: tileDir,
        facets: adjacent,
      });
    }
  }

  return [...byTile.values()].sort(compareArtifactNames);
}

function hasAnyTileExports(exportsField) {
  if (!isPlainObject(exportsField)) return false;
  for (const [key, target] of Object.entries(exportsField)) {
    if (target === null) continue;
    if (key.includes('*') && key.startsWith('./')) return true;
    if (isPlainObject(target) && Object.keys(target).some((k) => k.startsWith('mosetta:'))) return true;
    const str = typeof target === 'string' ? target : (isPlainObject(target) && typeof target.default === 'string' ? target.default : null);
    const matched = str ? matchFacetFile(str) : null;
    if (matched && PRIMARY_FACETS.has(matched.facet)) return true;
  }
  return false;
}

const isSubset = (small, large) => {
  if (small.size > large.size) return false;
  for (const item of small) {
    if (!large.has(item)) return false;
  }
  return true;
};

/**
 * Distributive roots = the app itself (if palette/exports/prefabs) + auto-discovered `mosetta`
 * packages in `dependencies` (and `devDependencies` when `includeDev` is true), honoring `excludeLibraries`.
 * Each: { dir, namespace, version, isDev }.
 * @param {any} fileSystem
 * @param {string} root
 * @param {{ resolver?: any, includeDev?: boolean, log?: (msg: string) => void }} [options]
 */
export function discoverRoots(fileSystem, root, { resolver, includeDev = true, log = SILENT } = {}) {
  const { pkg, mosetta, namespace } = readManifest(fileSystem, root);
  const roots = [];
  const rootByDir = new Map();
  const rootExcludes = new Set(mosetta.excludeLibraries ?? []);
  const seenProd = new Map([[root, [rootExcludes]]]);
  const seenDev = new Map();
  const manifestCache = new Map();

  if (pkg.mosetta !== undefined || hasAnyTileExports(pkg.exports) || fileSystem.exists(path.join(root, 'prefabs'))) {
    const entry = {
      dir: root,
      namespace,
      version: releaseVersionOf(pkg.version, namespace, root),
      isDev: false,
      allowHostSeams: Boolean(mosetta.internal || mosetta.service || mosetta.base),
    };
    rootByDir.set(root, entry);
    roots.push(entry);
  }

  if (!resolver) return roots;

  const loadMosettaManifest = (lib, dir) => {
    if (manifestCache.has(dir)) return manifestCache.get(dir);
    let libPkg;
    try {
      libPkg = fileSystem.readJson(path.join(dir, 'package.json'));
    } catch {
      log(`  ! library ${lib}: package.json not found — skipped`);
      manifestCache.set(dir, null);
      return null;
    }
    if (!isPlainObject(libPkg?.mosetta)) {
      manifestCache.set(dir, null);
      return null;
    }
    const validated = readManifest(fileSystem, dir);
    const info = {
      validated,
      version: releaseVersionOf(validated.pkg.version, validated.namespace, dir),
    };
    manifestCache.set(dir, info);
    return info;
  };

  const visitDeps = (fromDir, pkgObj, allowDev, inheritedExcludes, isDevRoot, ancestors) => {
    const depSets = allowDev
      ? [[Object.keys(pkgObj.dependencies ?? {}), false], [Object.keys(pkgObj.devDependencies ?? {}), true]]
      : [[Object.keys(pkgObj.dependencies ?? {}), false]];

    for (const [depNames, isDevFlag] of depSets) {
      // First discovery can select an artifact alias. Preserve production precedence
      // and make each group independent of package.json key order and host locale.
      for (const lib of depNames.sort()) {
        if (inheritedExcludes.has(lib)) continue;
        let dir = null;
        try {
          dir = resolver.packageDirFor(lib, fromDir);
        } catch (e) {
          log(`  ! library ${lib} not resolved (${e.code || e.message}) — skipped`);
          continue;
        }
        if (!dir || ancestors.has(dir)) continue;
        const info = loadMosettaManifest(lib, dir);
        if (!info) continue;
        const { validated, version } = info;
        const effectiveDev = isDevRoot || isDevFlag;

        const existing = rootByDir.get(dir);
        if (!existing) {
          const entry = {
            dir,
            namespace: validated.namespace,
            version,
            isDev: effectiveDev,
            allowHostSeams: Boolean(validated.mosetta.internal || validated.mosetta.service || validated.mosetta.base),
          };
          rootByDir.set(dir, entry);
          roots.push(entry);
        } else if (!effectiveDev && existing.isDev) {
          existing.isDev = false;
        }

        const nextExcludes = new Set([...inheritedExcludes, ...(validated.mosetta.excludeLibraries ?? [])]);
        const prodList = seenProd.get(dir) ?? [];
        if (prodList.some((prev) => isSubset(prev, nextExcludes))) continue;
        if (effectiveDev) {
          const devList = seenDev.get(dir) ?? [];
          if (devList.some((prev) => isSubset(prev, nextExcludes))) continue;
          devList.push(nextExcludes);
          seenDev.set(dir, devList);
        } else {
          prodList.push(nextExcludes);
          seenProd.set(dir, prodList);
        }

        ancestors.add(dir);
        visitDeps(dir, validated.pkg, false, nextExcludes, effectiveDev, ancestors);
        ancestors.delete(dir);
      }
    }
  };

  visitDeps(root, pkg, includeDev, rootExcludes, false, new Set([root]));
  return roots;
}

/**
 * Discover CLIENT module entries (component, editor, script -> the browser distributive).
 */
export function discoverModulesIn(fileSystem, root) {
  const tiles = discoverTilesIn(fileSystem, root);
  const out = [];
  for (const tile of tiles) {
    // The docs renderer puts component and settings first. Give all other
    // sections a stable order independent of the file port's directory walk.
    const facetFiles = Object.keys(tile.facets).sort().map((key) => tile.facets[key]).filter(Boolean);
    for (const facet of CLIENT_FACETS) {
      const file = tile.facets[facet];
      if (!file) continue;
      out.push({
        file,
        name: tile.name,
        type: facet,
        namespace: tile.namespace,
        version: tile.version,
        stem: tile.stem,
        dir: tile.dir,
        packageDir: root.dir,
        internalPalette: Boolean(root.allowHostSeams),
        settingsFile: tile.facets.settings ?? null,
        eventsFile: tile.facets.events ?? null,
        stylesFile: tile.facets.styles ?? null,
        ssrFile: tile.facets.ssr ?? null,
        facetFiles,
      });
    }
  }
  return out;
}

/**
 * Discover SERVER-action module entries (`server` facet). Built as PRIVATE monoliths,
 * executed in a Worker Loader isolate — not client artifacts.
 */
export function discoverServerModulesIn(fileSystem, root) {
  return discoverTilesIn(fileSystem, root)
    .filter((tile) => Boolean(tile.facets.server))
    .map((tile) => ({
      file: tile.facets.server,
      name: tile.name,
      type: 'server',
      namespace: tile.namespace,
      version: tile.version,
      stem: tile.stem,
      dir: tile.dir,
      packageDir: root.dir,
      internalPalette: Boolean(root.allowHostSeams),
    }));
}

/**
 * Discover ROUTER facets (`.router.ts` / `mosetta:router`) — only to refuse them: there is no
 * router any more, so the build names a leftover facet instead of ignoring it.
 */
export function discoverRouterModulesIn(fileSystem, root) {
  return discoverTilesIn(fileSystem, root)
    .filter((tile) => Boolean(tile.facets.router))
    .map((tile) => ({
      file: tile.facets.router,
      name: tile.name,
      type: 'router',
      namespace: tile.namespace,
      version: tile.version,
    }));
}

// Revisioned content entity: `<collection>/<name>/<metaFile>` + `versions/<rev>.json`.
// Only the LIVE (published) revision is distributed; entities without a live revision (drafts only)
// are editor-material and never reach the dist. Returns { meta, json } or null.
function readLiveEntity(fileSystem, collectionDir, name, metaFile, log) {
  let meta;
  try {
    meta = fileSystem.readJson(path.join(collectionDir, name, metaFile));
  } catch {
    return null;
  }
  if (!meta || typeof meta.live !== 'number') return null;
  let json;
  try {
    json = fileSystem.readJson(path.join(collectionDir, name, 'versions', `${meta.live}.json`));
  } catch {
    log(`  ! ${name}: live revision ${meta.live} file missing/broken — skipped`);
    return null;
  }
  return { meta, json };
}

function discoverEntitiesIn(fileSystem, dir, collection, metaFile, log) {
  const collectionDir = path.join(dir, collection);
  const out = [];
  if (!fileSystem.exists(collectionDir)) return out;
  for (const entry of fileSystem.readDir(collectionDir)) {
    if (!entry.isDirectory || !ENTITY_NAME_RE.test(entry.name)) continue;
    const live = readLiveEntity(fileSystem, collectionDir, entry.name, metaFile, log);
    if (live) out.push({ name: entry.name, ...live });
  }
  return out;
}

/**
 * Discover prefabs (live revisions) in <dir>/prefabs. Returns [{ name, type, json }] —
 * type comes from the entity meta (it moved out of the file name).
 */
export function discoverPrefabsIn(fileSystem, dir, log = SILENT) {
  return discoverEntitiesIn(fileSystem, dir, 'prefabs', 'prefab.json', log)
    // Library prefabs enter the public index in discovery order.
    .sort(compareArtifactNames)
    .map(({ name, meta, json }) => ({ name, type: meta.type || 'unit', json }));
}

// Pages are a SEPARATE collection from prefabs (prefabs are reusable templates; a page is a routed,
// servable tree). Folder per page in `<root>/pages/<name>/` (meta + revisions). Edited by
// the content manager (in dev — coder via the local editor); in prod they live in S3.
export function discoverPagesIn(fileSystem, dir, log = SILENT) {
  return discoverEntitiesIn(fileSystem, dir, 'pages', 'page.json', log)
    .map(({ name, json }) => ({ name, json }));
}
