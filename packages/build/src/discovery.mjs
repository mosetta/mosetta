import { path } from './nodeApi.mjs';
import { packageDirOf } from './packageMeta.mjs';

// No logger is imported here: the console is a host capability, and discovery is portable.
// Warnings go into the injected `log`.
const SILENT = () => {};

// Module entry convention: <name>/<name>.<type>.(ts|tsx)  (folder name === module name)
const MODULE_FILE_RE = /^(?<name>[a-z][A-Za-z0-9]*)\.(?<type>[a-z][A-Za-z0-9]*)\.(?:ts|tsx)$/;
// Content entities (pages/prefabs) follow the same lowerCamel naming (folder-per-entity).
const ENTITY_NAME_RE = /^[a-z][A-Za-z0-9]*$/;

// Module types that are NOT built for the client distributive. `settings` is no module at all: a
// block's settings schema beside it, read by the build into the block's catalog entry.
const NON_CLIENT_TYPES = new Set(['server', 'public', 'router', 'settings']);

// Distributive config: `mosetta.json` (the @mosetta/*
// library packages still use the old name until the full rebrand).
export function readConfig(fileSystem, root) {
  return fileSystem.readJson(path.join(root, 'mosetta.json'));
}
function readPkg(fileSystem, root) {
  return fileSystem.readJson(path.join(root, 'package.json'));
}

/** a distribution's version: plain X.Y.Z — a release is immutable, and its id must name it exactly */
const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+$/;

/** the version a distribution is built under, or a build error saying what it must be */
export function releaseVersionOf(version, namespace, dir) {
  if (typeof version !== 'string' || !RELEASE_VERSION_RE.test(version)) {
    throw new Error(`distribution ${namespace} (${dir}): version "${version}" is not X.Y.Z — a deployed version never changes, and its module ids must name it exactly (pre-releases are not supported)`);
  }
  return version;
}

/**
 * Distributive roots = the app itself (if type library) + `libraries` + `devLibraries` (dev only).
 * Each: { dir, namespace, version, isDev }.
 */
export function discoverRoots(fileSystem, root, { resolver, includeDev = true, log = SILENT } = {}) {
  const cfg = readConfig(fileSystem, root);
  const pkg = readPkg(fileSystem, root);
  const roots = [];

  if (cfg.type === 'library') {
    roots.push({ dir: root, namespace: cfg.namespace, version: releaseVersionOf(pkg.version, cfg.namespace, root), isDev: false });
  }

  const resolveLib = (lib, isDev) => {
    // editor & co. only export '.', so resolve the main entry then walk up to its package.json.
    let mainPath;
    try {
      mainPath = resolver.resolve(lib, root);
    } catch (e) {
      log(`  ! library ${lib} not resolved (${e.code || e.message}) — skipped`);
      return null;
    }
    const dir = packageDirOf(fileSystem, mainPath);
    if (!dir) {
      log(`  ! library ${lib}: package.json not found — skipped`);
      return null;
    }
    const libCfg = readConfig(fileSystem, dir);
    const libPkg = readPkg(fileSystem, dir);
    return { dir, namespace: libCfg.namespace, version: releaseVersionOf(libPkg.version, libCfg.namespace, dir), isDev };
  };

  for (const lib of cfg.libraries || []) {
    const r = resolveLib(lib, false);
    if (r) roots.push(r);
  }
  if (includeDev) {
    for (const lib of cfg.devLibraries || []) {
      const r = resolveLib(lib, true);
      if (r) roots.push(r);
    }
  }
  return roots;
}

// Walk <root.dir>/modules for entries matching the naming convention whose type passes `keepType`.
// Returns [{ file, name, type, namespace, version }].
function collectModules(fileSystem, { dir, namespace, version }, keepType) {
  const modulesDir = path.join(dir, 'modules');
  const out = [];
  if (!fileSystem.exists(modulesDir)) return out;

  const walk = (d) => {
    for (const entry of fileSystem.readDir(d)) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory) {
        walk(p);
        continue;
      }
      const m = MODULE_FILE_RE.exec(entry.name);
      if (!m) continue;
      if (path.basename(path.dirname(p)) !== m.groups.name) continue;
      if (!keepType(m.groups.type)) continue;
      out.push({ file: p, name: m.groups.name, type: m.groups.type, namespace, version });
    }
  };

  walk(modulesDir);
  return out;
}

/**
 * Discover CLIENT module entries (everything except server-only types → the browser distributive).
 */
export function discoverModulesIn(fileSystem, root) {
  return collectModules(fileSystem, root, (type) => !NON_CLIENT_TYPES.has(type));
}

/**
 * Discover SERVER-action module entries (`.server.ts`). Built as PRIVATE monoliths,
 * executed in a Worker Loader isolate — not client artifacts.
 */
export function discoverServerModulesIn(fileSystem, root) {
  // a PUBLIC server module (`<name>.public.ts`) is a server module whose actions visitors of the
  // site may call, not only its editors: the same module, said so in its descriptor
  const found = collectModules(fileSystem, root, (type) => type === 'server' || type === 'public')
    .map((m) => (m.type === 'public' ? { ...m, type: 'server', public: true } : m));
  const seen = new Map();
  for (const m of found) {
    const other = seen.get(m.name);
    if (other) throw new Error(`mosetta: the server module ${m.name} is both ${path.basename(other.file)} and ${path.basename(m.file)} — one of them`);
    seen.set(m.name, m);
  }
  return found;
}

/**
 * Discover ROUTER facets (`.router.ts`) — only to refuse them: there is no router any more
 * (ADR-0053), the build names a leftover facet instead of ignoring it.
 */
export function discoverRouterModulesIn(fileSystem, root) {
  return collectModules(fileSystem, root, (type) => type === 'router');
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
    .map(({ name, meta, json }) => ({ name, type: meta.type || 'unit', json }));
}

// Pages are a SEPARATE collection from prefabs (prefabs are reusable templates; a page is a routed,
// servable tree). Folder per page in `<root>/pages/<name>/` (meta + revisions). Edited by
// the content manager (in dev — coder via the local editor); in prod they live in S3.
export function discoverPagesIn(fileSystem, dir, log = SILENT) {
  return discoverEntitiesIn(fileSystem, dir, 'pages', 'page.json', log)
    .map(({ name, json }) => ({ name, json }));
}
