/**
 * @doc mosetta build
 *
 * `mosetta build [--root <dir>] [--out <dir>] [--no-typecheck] [--released <descriptor url|file>]`
 * — the deployable build of a tile palette or a site into `<root>/dist`, in two folders that
 * never cross the trust boundary: `dist/public/` is what browsers may load (tile side artifacts,
 * package tiles, stylesheets, the tile host descriptor `modules.json`, the pages as HTML), and
 * `dist/private/` holds what only the factory runs (server sides, root renderers). A clean type
 * check gates it — nothing is emitted over a type error (`--no-typecheck` to bypass).
 * A project with no tile, prefab or page of its own is refused: an empty `dist/` would read as
 * success while every route of the site answers 404.
 * `--released` points at a tile host descriptor the build goes into: the palettes and packages it
 * already holds are not built again, which is how a project's palette is built over a platform's.
 * A palette's optional root `site-pages.json` is packaged under its exact release version so
 * Workbench can offer the declared pages and prefabs during installation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { build } from '@mosetta/build';
import { PackagesResolver } from '@mosetta/build/packagesResolver';
import { addBuiltPalettePages } from './buildPalettePages.mjs';
import {
  DEPS_INDEX_KEY,
  parseDepsIndex,
  parseReleaseManifest,
  parseStoreIndex,
  releasedIdsFromIndexes,
  releaseManifestKeyOf,
  STORE_INDEX_KEY,
} from '@mosetta/runtime/catalog';
import { loadBuildConfig } from './buildConfigLoader.mjs';
import { scanCatalog } from '@mosetta/build/scanner';
import { frameworkResolutions } from '@mosetta/build/node';
import { importServer, SERVER_RENDER_ENTRY } from './serverPackage.mjs';
import { sectionLog, silentLog, renderBuildReport } from './log.mjs';
import { evaluateModule } from './evaluate.mjs';
import { parsePaletteTarget, publishTargetOf, tokenFor } from './login.mjs';
import { originOf } from './oauthClient.mjs';
import { normalizeTileHostBases, renderShowcaseHtml } from './showcaseHtml.mjs';
import {
  buildSpaConfig,
  fetchTileHostCatalogs,
  parseProjectLanguages,
  renderSpaShellHtml,
  resolveTileHosts,
} from './spaBuild.mjs';

const isAbstractRoute = (pattern) => typeof pattern === 'string' && pattern.includes('{');

function readOptionalJson(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') return null;
    throw err;
  }
  return JSON.parse(raw);
}

/**
 * Static publish / SSG. Produces a deployable static distributive in <root>/dist, split
 * into two top-level folders so nothing crosses the trust boundary on deploy:
 *   dist/public/   — client-facing static (modules + co-located loaders + dependencies + non-devOnly
 *                    prefabs + per-concrete-route <name>.html + pages.json). Its CONTENTS deploy to the CDN.
 *   dist/private/  — server-only artifacts (server-action monoliths). Deploy to the private store (S3), not
 *                    the public CDN. Empty for a pure SPA (server modules are devOnly / excluded here).
 * devOnly assets and the per-file pages/ collection are NOT shipped. Abstract (param) routes would go into
 * a catch-all index.html — deferred until the client router + patterns land.
 */
/**
 * The ids a tile host descriptor names — read from a file or an https address (`index.json`,
 * `deps/index.json`, or `/v1/palettes/<brand>/released`) — as a build takes them for `released`:
 * a tile palette skips already-released palettes and published packages.
 */
export async function releasedIdsOf(where, { fetchImpl = fetch, headers, signal } = {}) {
  const isHttp = /^https?:\/\//.test(where);
  const readJson = async (target, optional = false) => {
    if (isHttp) {
      const res = await fetchImpl(target, {
        ...(headers ? { headers } : {}),
        ...(signal ? { signal } : {}),
      });
      if (optional && res.status === 404) {
        await res.arrayBuffer().catch(() => undefined);
        return null;
      }
      if (!res.ok) throw new Error(`build: --released ${target} answered ${res.status}`);
      return res.json();
    }
    if (optional && !fs.existsSync(target)) return null;
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  };

  let target = where;
  if (isHttp) {
    const parsedUrl = new URL(where);
    if (parsedUrl.pathname.endsWith('/')) target = new URL(STORE_INDEX_KEY, parsedUrl).href;
  } else if (fs.existsSync(where) && fs.statSync(where).isDirectory()) {
    target = path.join(where, STORE_INDEX_KEY);
  }

  const parsed = await readJson(target, false);
  const storeIndex = parseStoreIndex(parsed);
  if (storeIndex) {
    const depsTarget = isHttp
      ? new URL(DEPS_INDEX_KEY, new URL('./', target)).href
      : path.join(path.dirname(target), ...DEPS_INDEX_KEY.split('/'));
    const rawDeps = await readJson(depsTarget, true);
    const depsIndex = rawDeps ? parseDepsIndex(rawDeps) : null;
    return releasedIdsFromIndexes(storeIndex, depsIndex);
  }
  const depsOnly = parseDepsIndex(parsed);
  if (depsOnly) return releasedIdsFromIndexes(null, depsOnly);
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.released)) {
    return new Set(parsed.released.filter((id) => typeof id === 'string'));
  }
  throw new Error(`build: --released ${where} is not a valid store index.json, deps/index.json, or released response`);
}

export function siblingCodeModulesUrl(cabinet, api) {
  for (const [origin, prefix] of [[cabinet, 'platform.'], [api, 'api.']]) {
    if (typeof origin !== 'string' || !origin) continue;
    try {
      const url = new URL(origin);
      if (url.hostname.startsWith(prefix)) {
        const domain = url.hostname.slice(prefix.length);
        if (domain) {
          return `${url.protocol}//code.${domain}${url.port ? `:${url.port}` : ''}/projects/platform/${STORE_INDEX_KEY}`;
        }
      }
    } catch { /* ignore invalid origin */ }
  }
  return null;
}

function encodeApiPath(pathStr) {
  return String(pathStr)
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/%40/g, '@'))
    .join('/');
}

/**
 * Automatically resolve released module IDs for palette builds from `.mosetta/publish.json`,
 * `MOSETTA_*` environment variables, or CLI overrides.
 * @param {string} root
 * @param {{
 *   target?: string,
 *   cabinet?: string,
 *   api?: string,
 *   targetPath?: string,
 *   project?: string,
 *   paletteId?: string,
 *   authOrigins?: string[],
 *   fetchImpl?: typeof fetch,
 *   env?: NodeJS.ProcessEnv,
 *   dir?: string,
 *   log?: (line: string) => unknown,
 * }} [options]
 */
export async function resolveAutoReleased(root, {
  target = 'default',
  cabinet,
  api,
  targetPath,
  project: projectOpt,
  paletteId: paletteIdOpt,
  authOrigins,
  fetchImpl = fetch,
  env = process.env,
  dir,
  log = silentLog,
} = {}) {
  let entry;
  try {
    entry = publishTargetOf(root, target, {
      cabinet,
      api,
      targetPath,
      project: projectOpt,
      paletteId: paletteIdOpt,
      authOrigins,
      env,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('no installation to sign in to:')) return null;
    throw err;
  }
  const brand = parsePaletteTarget(entry?.target);
  if (!brand) return null;

  let lastReason = null;

  if (typeof entry.released === 'string' && entry.released) {
    try {
      const ids = await releasedIdsOf(entry.released, { fetchImpl, signal: AbortSignal.timeout(10_000) });
      return { ids, source: entry.released };
    } catch (err) {
      lastReason = err instanceof Error ? err.message : String(err);
    }
  }

  if (entry.cabinet && entry.api) {
    try {
      const apiOrigin = originOf(entry.api);
      const cliAuthOrigins = Array.isArray(authOrigins) && authOrigins.length > 0 ? authOrigins : undefined;
      const held = await tokenFor(entry.cabinet, {
        env,
        ...(dir ? { dir } : {}),
        ...(cliAuthOrigins ? { authOrigins: cliAuthOrigins } : {}),
        fetchImpl,
        destination: apiOrigin,
      });
      if (held?.token) {
        const url = `${apiOrigin}/v1/palettes/${encodeApiPath(brand)}/released`;
        const project = typeof (entry.project ?? entry.site) === 'string' && (entry.project ?? entry.site).trim()
          ? (entry.project ?? entry.site).trim()
          : null;
        const paletteId = typeof entry.paletteId === 'string' && entry.paletteId.trim() ? entry.paletteId.trim() : null;
        const res = await fetchImpl(url, {
          headers: {
            authorization: `Bearer ${held.token}`,
            accept: 'application/json',
            ...(project ? { 'x-mosetta-project': project } : {}),
            ...(paletteId ? { 'x-mosetta-palette-id': paletteId } : {}),
          },
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          const body = await res.json();
          if (body && typeof body === 'object' && Array.isArray(body.released)) {
            const ids = new Set(body.released.filter((id) => typeof id === 'string'));
            return {
              ids,
              source: `${apiOrigin}/v1/palettes/${brand}/released`,
              ...(typeof body.nextVersion === 'string' ? { nextVersion: body.nextVersion } : {}),
              ...(typeof body.paletteId === 'string' ? { paletteId: body.paletteId } : {}),
            };
          }
          lastReason = `${url} returned unexpected JSON`;
        } else {
          lastReason = `${url} answered ${res.status}`;
        }
      }
    } catch (err) {
      lastReason = err instanceof Error ? err.message : String(err);
    }
  }

  const codeUrl = siblingCodeModulesUrl(entry.cabinet, entry.api);
  if (codeUrl) {
    try {
      const ids = await releasedIdsOf(codeUrl, { fetchImpl, signal: AbortSignal.timeout(10_000) });
      return { ids, source: codeUrl };
    } catch (err) {
      lastReason = err instanceof Error ? err.message : String(err);
    }
  }

  const reason = lastReason ?? 'no reachable release catalog';
  log(`build: could not load platform released ids (${reason}); building standalone — pass --standalone to skip this lookup`);
  return null;
}

const SEMVER_RE = /^\d+\.\d+\.\d+$/;

/** Whether a build found anything of the project's own to ship: a tile side (client or server), a prefab or a page. */
export const hasSomethingToBuild = (state) => {
  const tiles = (state.report?.distributions ?? []).reduce((count, dist) => count + (dist.modules?.length ?? 0), 0);
  return tiles > 0 || state.prefabs.length > 0 || state.pages.length > 0;
};

/**
 * `mosetta build` of a project with no tile, prefab or page of its own is refused: an empty `dist/`
 * and a quiet exit 0 read as success while the site has nothing to serve (every route answers 404).
 */
function assertSomethingToBuild(state) {
  if (hasSomethingToBuild(state)) return;
  throw new Error('preflight [NOTHING_TO_BUILD]: nothing to build — this project declares no tile (package.json#exports names no *.component.tsx or *.server.ts) and has no prefab or page, so dist/ would be empty while every route answers 404. Nothing was written: add a tile with `npx mosetta add tile <name> --server`, or start from a scaffold with `npm create mosetta@latest . --yes`, then build again');
}

/**
 * Wraps `fileSystem` so reads of `<root>/package.json` see `versionOverride` in memory without
 * touching `package.json` on disk (used by `mosetta build --version` and `mosetta push --draft`).
 */
export function withPackageVersionOverride(fileSystem, root, versionOverride) {
  if (!versionOverride) return fileSystem;
  if (!SEMVER_RE.test(versionOverride)) {
    throw new Error(`build: invalid --version "${versionOverride}" — expected X.Y.Z`);
  }
  const targetPkg = path.resolve(root, 'package.json');
  const targetReal = (() => {
    try { return fs.realpathSync(targetPkg); } catch { return targetPkg; }
  })();
  const matches = (filePath) => {
    const resolved = path.resolve(filePath);
    if (resolved === targetPkg || resolved === targetReal) return true;
    try { return fs.realpathSync(resolved) === targetReal; } catch { return false; }
  };
  return new Proxy(fileSystem, {
    get(target, prop, receiver) {
      if (prop === 'readFile') {
        return (filePath, encoding) => {
          const raw = target.readFile(filePath, encoding);
          if (!matches(filePath)) return raw;
          const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
          const parsed = JSON.parse(text);
          const updated = `${JSON.stringify({ ...parsed, version: versionOverride }, null, 2)}\n`;
          return typeof raw === 'string' ? updated : new TextEncoder().encode(updated);
        };
      }
      if (prop === 'readJson') {
        return (filePath) => {
          const parsed = target.readJson(filePath);
          if (!matches(filePath) || !parsed || typeof parsed !== 'object') return parsed;
          return { ...parsed, version: versionOverride };
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * `released` — the ids already where the build goes (releasedIdsOf): not built again
 * @param {string} root
 * @param {{
 *   outDir?: string,
 *   log?: (line: string) => unknown,
 *   quiet?: boolean,
 *   fileSystem: unknown,
 *   engine: unknown,
 *   frameworkDir?: string | null,
 *   released?: Set<string> | null,
 *   versionOverride?: string | null,
 *   spa?: boolean,
 *   showcase?: boolean,
 *   tileHosts?: readonly string[] | Record<string, string> | null,
 *   releasedSource?: string | null,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export async function staticBuild(root, {
  outDir,
  log = sectionLog('cli'),
  quiet = false,
  fileSystem,
  engine,
  frameworkDir,
  released = null,
  versionOverride = null,
  spa = false,
  showcase = true,
  tileHosts = null,
  releasedSource = null,
  fetchImpl = fetch,
}) {
  // quiet (tests): summaries stay silent, build errors are still thrown as exceptions
  const out = quiet ? silentLog : log;
  const dist = outDir || path.join(root, 'dist');
  const pkg = readOptionalJson(path.join(root, 'package.json'));
  const projectConfig = readOptionalJson(path.join(root, 'config.json'));
  const languages = parseProjectLanguages(projectConfig);
  const resolvedTileHosts = resolveTileHosts(null, tileHosts);
  const hasExternalHosts = Object.keys(resolvedTileHosts).length > 0;

  let effectiveReleased = released;
  if (hasExternalHosts) {
    const remote = await fetchTileHostCatalogs(resolvedTileHosts, { fetchImpl, log: out });
    effectiveReleased = new Set([
      ...(released ? [...released] : []),
      ...remote.releasedIds,
    ]);
  }

  const realRoot = (() => {
    try {
      return typeof fileSystem?.realPath === 'function' ? fileSystem.realPath(root) : fs.realpathSync(root);
    } catch {
      return path.resolve(root);
    }
  })();
  const buildFs = withPackageVersionOverride(fileSystem, realRoot, versionOverride);
  const buildConfig = await loadBuildConfig(realRoot);
  // the package catalog is fresh per build iteration; the prod closure sees dependencies only:
  // importing a devDep fails with a "move it to dependencies" explanation
  const resolver = new PackagesResolver({
    fileSystem: buildFs,
    catalog: { ...scanCatalog({ fileSystem: buildFs, root: realRoot, frameworkDir, includeDev: false }), framework: frameworkResolutions() },
  });
  const state = await build(realRoot, {
    mode: 'production',
    log: out,
    fileSystem: buildFs,
    resolver,
    engine,
    frameworkDir,
    buildConfig,
    evaluate: evaluateModule,
    released: effectiveReleased,
  });
  assertSomethingToBuild(state);
  addBuiltPalettePages(state, { fileSystem, root: realRoot, versionOverride });
  const report = renderBuildReport(state.report);
  if (report && !quiet) sectionLog('assets')(report);

  fs.rmSync(dist, { recursive: true, force: true });
  const write = (rel, content) => {
    const p = path.join(dist, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };

  // 1) copy build artifacts as-is (FS keys already carry the public/ | private/ split), EXCEPT the
  // per-file public/pages/ collection, devOnly prefabs, and private/ in --spa mode.
  const devOnlyPrefabFiles = new Set(
    state.prefabs.filter((p) => p.json && p.json.devOnly).map((p) => `public/prefabs/${p.namespace}/${p.name}.json`),
  );
  let wroteIndexHtml = false;
  for (const [rel, content] of state.fs.files) {
    if (rel.startsWith('public/pages/')) continue; // pages collection is not shipped (HTML + pages.json instead)
    if (devOnlyPrefabFiles.has(rel)) continue; // devOnly prefabs excluded from the distributive
    if (spa && rel.startsWith('private/')) continue; // client-only SPA omits server-only private artifacts
    if (rel === 'public/index.html') wroteIndexHtml = true;
    write(rel, content);
  }

  const shipped = state.pages.filter((p) => !(p.json && p.json.devOnly));
  write('public/pages.json', JSON.stringify(shipped.map((p) => p.json)));

  const spaConfig = buildSpaConfig({
    tileHosts: resolvedTileHosts,
    pages: shipped,
    languages,
  });
  if (spa || hasExternalHosts) {
    write('public/spa-config.json', `${JSON.stringify(spaConfig, null, 2)}\n`);
  }

  if (spa) {
    const spaTitle = pkg?.mosetta?.title || pkg?.name || undefined;
    write('public/index.html', renderSpaShellHtml({
      title: spaTitle,
      tileHosts: resolvedTileHosts,
      pages: shipped,
      languages,
    }));
    out(`mosetta build --spa → ${path.relative(root, dist) || dist}: catch-all index.html, ${shipped.length} page(s) in pages.json`
      + (hasExternalHosts ? `, ${Object.keys(resolvedTileHosts).length} external tileHost(s)` : '')
      + `, ${state.pages.length - shipped.length} devOnly page(s) excluded`);
    return { dist, htmlCount: 1, pages: shipped.length, spa: true, showcase: false, tileHosts: resolvedTileHosts };
  }

  // 2) pages → HTML (concrete routes, flat in public/) + pages.json (all non-devOnly pages, for SPA router).
  // Render via @mosetta/server (the SAME renderer the dev worker uses), with relative refs.
  const concretePages = shipped.filter((pg) => !isAbstractRoute(pg.json.pattern));
  const skipped = shipped.length - concretePages.length;
  let html = 0;
  if (concretePages.length > 0) {
    const { module: server, cleanup } = await importServer(SERVER_RENDER_ENTRY);
    // Reconstruct the catalog array from the three-tier store index + per-release manifests.
    const byId = new Map();
    const rawIndex = state.fs.get(`public/${STORE_INDEX_KEY}`);
    const parsedIndex = rawIndex ? parseStoreIndex(JSON.parse(rawIndex)) : null;
    for (const [pkg, entry] of Object.entries(parsedIndex?.palettes ?? {})) {
      for (const ver of entry.versions) {
        const rawManifest = state.fs.get(`public/${releaseManifestKeyOf(pkg, ver)}`);
        const manifest = rawManifest ? parseReleaseManifest(JSON.parse(rawManifest)) : null;
        for (const entity of manifest?.entities ?? []) {
          if (entity?.id && !byId.has(entity.id)) byId.set(entity.id, entity);
        }
      }
    }
    const catalog = [...byId.values()];
    try {
      for (const pg of concretePages) {
        if (pg.name === 'index') wroteIndexHtml = true;
        write(`public/${pg.name}.html`, server.renderPage(pg.json, { providerOrigin: '', catalog }));
        html++;
      }
    } finally {
      cleanup();
    }
  }

  let showcaseEmitted = false;
  if (!wroteIndexHtml && showcase) {
    const showcaseHostBases = normalizeTileHostBases([
      ...Object.values(resolvedTileHosts),
      ...(releasedSource ? [releasedSource] : []),
    ]);
    write('public/index.html', renderShowcaseHtml({
      title: pkg?.mosetta?.title || pkg?.name || 'Mosetta Palette',
      brand: pkg?.name || undefined,
      tileHostBases: showcaseHostBases,
    }));
    showcaseEmitted = true;
  }

  out(`mosetta build → ${path.relative(root, dist) || dist}: ${html} page HTML`
    + (showcaseEmitted ? ' + palette showcase index.html' : '')
    + `, ${shipped.length} page(s) in pages.json`
    + (skipped ? `, ${skipped} abstract route(s) skipped (use --spa for catch-all index.html)` : '')
    + `, ${state.pages.length - shipped.length} devOnly page(s) excluded`);

  return { dist, htmlCount: html, pages: shipped.length, spa: false, showcase: showcaseEmitted, tileHosts: resolvedTileHosts };
}
