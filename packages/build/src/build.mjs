/**
 * @doc Building tile palettes
 *
 * Builds a Mosetta project or tile palette into a pure in-memory artifact snapshot split into
 * `public/` (client tiles, loaders, dependencies, prefabs, manifests) and `private/` (server-only
 * action bundles). The build reads exclusively through its supplied file-system port and writes
 * nothing to disk.
 *
 * A single esbuild toolchain powers all targets and emits order-independent passive CJS factory
 * artifacts (`globalThis.__mosetta__[id] = [factory, deps]`). The same pipeline runs over Node
 * `esbuild` locally and `esbuild-wasm` in browser or container environments with byte-for-byte
 * output parity.
 *
 * Projects extend the build through two optional convention files: `mosetta.build.mjs` (exporting
 * `plugins` prepended before framework plugins and an `esbuildOptions` transform hook, both
 * validated to preserve the passive factory registration contract) and `mosetta.engine.mjs`
 * (supplying a custom build engine adapter).
 */
import { crypto, path } from './nodeApi.mjs';
import { packageDirOf } from './packageMeta.mjs';
import { discoverRoots, discoverModulesIn, discoverServerModulesIn, discoverRouterModulesIn, discoverPrefabsIn, discoverPagesIn, readConfig } from './discovery.mjs';
import { buildModule, buildLoader } from './buildModules.mjs';
import { fullTileName } from './moduleName.mjs';
import { buildServerModule, buildSsrModule } from './buildServer.mjs';
import { buildDependency } from './buildDependencies.mjs';
import { resolveSpecifier, dependencyFullId } from './specifiers.mjs';
import { processCss } from './css.mjs';
import { INERT_BUILD_CONFIG } from './buildConfig.mjs';
import { formatBytes } from './format.mjs';
import { mtimeStamp } from './artifactCache.mjs';
import { snapshotFileSystem } from './fileSystem.mjs';
import { describeSettings, SETTINGS_SUFFIX } from './settings.mjs';
import { describeTelemetryEvents, PALETTE_TELEMETRY_EVENTS_FILE, TELEMETRY_EVENTS_SUFFIX } from './telemetryEvents.mjs';
import { DocIndex, renderPaletteDocs, renderTileDocs, tileDocHref, tileDocModule } from './docs.mjs';

// entry barrel `.`: exposes the build itself and the size formatter for the host's report
export { formatBytes };
export { INERT_BUILD_CONFIG } from './buildConfig.mjs';

// Distributive layout: the in-memory FS (and any disk mirror) is split into two top-level
// namespaces so nothing leaks across the trust boundary on deploy:
//   public/   — client-facing static (modules + co-located loaders, deps, prefabs, pages, manifests).
//               Its CONTENTS are what a CDN serves at its root; the dev provider serves it at `/`.
//   private/  — server-only artifacts (server-action monoliths, later server info). Never public;
//               the render worker reaches it via the private channel (dev `/private`, prod S3).
// The internal structure inside `public/` is unchanged — only the top-level folder is new.
const PUB = 'public';

// Snapshot of the artifact tree — IN MEMORY ONLY. Disk mirroring is deliberately ABSENT here:
// the build writes nothing, the snapshot is returned by value, and what to do with it is the
// caller's decision. This is not tidiness but a property: the port stays read-only, and the
// build isolate has no write capability at all.
class OutputFS {
  constructor() {
    this.files = new Map(); // relPath -> content
  }
  set(rel, content) {
    this.files.set(rel, content);
  }
  get(rel) {
    return this.files.get(rel);
  }
}

/**
 * Full build of a distributive into an in-memory artifact-tree snapshot.
 * Returns { fs, prefabs, pages, watchFiles, watchDirs, report }.
 *
 * The function READS through the port and mutates nothing: no writes, no execution
 * (`mosetta.build.mjs` arrives already loaded — `buildConfig`; the blocks' settings schemas are run
 * by `evaluate`, the host's, when it gives one). `fileSystem`, `engine`, `log`, `frameworkDir`
 * have no defaults on purpose: the environment binding is supplied from outside, otherwise a
 * default would quietly pull node back into portable code.
 *
 * `released` — the ids already in the catalog the build goes into (a platform builds into its
 * own): a library root whose distribution is there and a published package that is there are not
 * built again. Absent — everything is built, as a local build does.
 */
/**
 * What a built server module offers, asked of it the way the runner would (`x-mosetta-describe`):
 * its actions (with what each offers: a tool, an address) and its handlers — or null when it says
 * nothing (built with a framework before modules could say) or cannot be run here.
 */
async function offersOf(jsCode, evaluate) {
  try {
    const module = await evaluate(jsCode);
    const fetchOf = module?.default?.fetch;
    if (typeof fetchOf !== 'function') return null;
    const res = await fetchOf(new Request('https://build.invalid/api/server-action/describe/describe', { method: 'POST', headers: { 'x-mosetta-describe': '1' } }));
    if (!res.ok) return null;
    const said = await res.json();
    if (!Array.isArray(said?.actions) || !Array.isArray(said?.handlers)) return null;
    // every action, with what it offers (a tool, an address, declared permissions) — the site's editors may bind any of them
    // to an address, those that offer themselves first
    const permissions = Array.isArray(said.permissions) && said.permissions.length ? said.permissions : null;
    return said.actions.length || said.handlers.length || permissions
      ? { actions: said.actions, handlers: said.handlers, ...(permissions ? { permissions } : {}) }
      : null;
  } catch {
    return null;
  }
}

/** Run `fn` over `items` with at most `limit` concurrent promises, preserving input order. */
async function mapLimit(items, limit, fn) {
  if (items.length <= 1 || limit <= 1) {
    const results = [];
    for (let i = 0; i < items.length; i++) results.push(await fn(items[i], i));
    return results;
  }
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function build(root, { mode = 'development', log, fileSystem: rawFileSystem, resolver, engine, frameworkDir, buildConfig = INERT_BUILD_CONFIG, cache = null, evaluate = null, released = null }) {
  const fileSystem = snapshotFileSystem(rawFileSystem);
  const concurrency = Math.max(1, Number(engine?.concurrency) || 1);
  const out = new OutputFS();
  const watchFiles = new Set();
  const addWatch = (arr) => arr.forEach((f) => watchFiles.add(f));
  // The cross-iteration artifact cache (`artifactCache.mjs`) is an ENVIRONMENT concern, like the
  // port and the engine: the long-lived dev server passes one, a one-shot prod build passes
  // nothing and builds everything.
  const memo = cache
    ? (key, produce, filesOf) => cache.memo(key, produce, filesOf)
    : (key, produce) => produce();

  // Sourcemap rule: a JS artifact's map lives in the PRIVATE counterpart of its store
  // at the same relative path (public/ → private/, content-public/ → content-private/); the public
  // js carries NO sourceMappingURL — the pairing is convention, the dev server surfaces it via the
  // SourceMap response header. Artifacts already in a private zone keep the map NEXT to them, with
  // the co-located comment (nothing leaks — the whole zone is behind the trust boundary).
  const MAP_ZONES = [['public/', 'private/'], ['content-public/', 'content-private/']];
  // the bundlers stamp their own chunk-named comment — normalize it away, writeJs owns the linkage
  const stripMapComment = (code) => code.replace(/\n?\/\/# sourceMappingURL=\S*\s*$/, '\n');
  const writeJs = (rel, code, map) => {
    if (!map) {
      out.set(rel, code);
      return;
    }
    const zone = MAP_ZONES.find(([pub]) => rel.startsWith(pub));
    if (zone) {
      out.set(rel, stripMapComment(code));
      out.set(`${zone[1]}${rel.slice(zone[0].length)}.map`, map);
    } else {
      out.set(rel, `${stripMapComment(code)}//# sourceMappingURL=${path.basename(rel)}.map\n`);
      out.set(`${rel}.map`, map);
    }
  };

  // SRI hash of the artifact's SERVED bytes: computed after emission (writeJs strips the map
  // comment for the public zone — we hash exactly what goes over the wire)
  const sriOf = (rel) => `sha256-${crypto.createHash('sha256').update(out.get(rel)).digest('base64')}`;

  // 1) distributive roots (app + libraries; devLibraries only outside production) → modules
  const roots = discoverRoots(fileSystem, root, { resolver, includeDev: mode !== 'production', log });
  // ALREADY RELEASED where this build goes (`released` — the ids of the target's catalog): a library
  // whose distribution is there at this version is there whole — its blocks, facets, server modules
  // and prefabs — and is not built again. The app itself always builds.
  const releasedRoot = (r) => r.dir !== root && !!released?.has(fullTileName({ namespace: r.namespace, type: 'distribution', name: r.namespace, version: r.version }));
  const builtRoots = roots.filter((r) => !releasedRoot(r));
  const mods = builtRoots.flatMap((r) => discoverModulesIn(fileSystem, r));
  log(`mosetta: ${roots.length} root(s)${builtRoots.length < roots.length ? ` (${roots.length - builtRoots.length} released — not built)` : ''}, ${mods.length} client tile side(s)`);
  // composition inputs are watched too: mosetta.json (library list), package.json (version feeds
  // full-ids) of the app and every root, plus the app's content config.json (languages, namespace) —
  // a checkout or a hand edit that changes ANY of them must trigger a rescan-rebuild, not require
  // a dev-server restart (chokidar accepts not-yet-existing paths and fires on creation)
  for (const dir of new Set([root, ...roots.map((r) => r.dir)])) {
    watchFiles.add(path.join(dir, 'mosetta.json'));
    watchFiles.add(path.join(dir, 'package.json'));
  }
  watchFiles.add(path.join(root, 'config.json'));

  // build-extension hooks: mosetta.build.mjs of the APP root, fresh per build() run
  // (mtime cache-bust) — an edit of the config is a composition change like any other
  if (buildConfig.file) watchFiles.add(buildConfig.file);
  // the data-level knob rides along: extra asset extensions (a custom asset type in
  // the simple case needs no plugin at all)
  const assetExtensions = readConfig(fileSystem, root).assetExtensions ?? [];

  // Artifact-cache EPOCH: everything that changes the build as a whole rather than through
  // individual graph files — mode, config hooks, the package catalog (a reinstall changes
  // resolution without touching sources) and the composition inputs (mosetta.json/package.json of
  // the roots, config.json, mosetta.build.mjs itself). An epoch change wipes the cache entirely;
  // within an epoch artifacts live by the mtime of their graphs.
  cache?.epoch([mode, buildConfig?.stamp ?? 'none', resolver.stamp, mtimeStamp(fileSystem, [...watchFiles])].join('|'));

  // the self-contained loader for script facets (`loader.js`), co-located into EVERY script
  // facet's folder — installs the factory module loader (`@mosetta/runtime/loader`) from
  // `#pageContent`, boots `<script type="mosetta-module">` entries with native SRI, and in dev
  // attaches SSE livereload + error overlay.
  let loaderJs = null;
  if (mods.some((m) => m.type === 'script')) {
    const builtLoader = await buildLoader(fileSystem, { resolver, mode, buildConfig, engine, sourceBase: root });
    addWatch(builtLoader.watchFiles);
    loaderJs = builtLoader.jsCode;
  }

  // catalog of LOGICAL artifacts for the report (renderBuildReport): distributive → module → facets
  const catalog = new Map(); // ns -> { version, modules: Map(name -> [{facet, bytes, info}]) }
  const record = ({ namespace, version, name }, facet, bytes, info = '') => {
    const dist = catalog.get(namespace) ?? { version, modules: new Map() };
    catalog.set(namespace, dist);
    const facets = dist.modules.get(name) ?? [];
    dist.modules.set(name, facets);
    facets.push({ facet, bytes, info });
  };

  // dependency css: one shared UNscoped artifact per closure (identity — the dependency-artifact
  // formula); delivery goes through the catalog graph
  const sharedCssArtifacts = new Map(); // cssFull -> {file, specifier, version}
  const entityDescriptors = []; // descriptors of PACKAGE entities (deps + css) for the aggregate

  // a BLOCK'S PAGE: the doc comments of its sides (docs.mjs) — read for every component side
  // before the loop, so one block's page may link to another's knowing it is there; every side
  // file is watched, documented or not
  const tileDocs = new Map(); // full -> the tile's doc module
  const fullOfDoc = new Map(); // a doc module's address -> full
  const docIndex = new DocIndex();
  for (const m of mods.filter((x) => x.type === 'component')) {
    const { module: docModule, files } = tileDocModule(fileSystem, path.dirname(m.file), { brand: m.namespace, name: m.name });
    for (const f of files) watchFiles.add(f);
    if (!docModule) continue;
    tileDocs.set(fullTileName(m), docModule);
    fullOfDoc.set(docModule.address, fullTileName(m));
    docIndex.add(docModule);
  }
  const docFileOf = (full) => `${full}.doc.md`;
  const docHref = tileDocHref(docIndex, (module) => `${fullOfDoc.get(module.address)}/${docFileOf(fullOfDoc.get(module.address))}`);

  // Bundle client tile sides (and their settings schemas, when present) in parallel up to
  // `concurrency`, then emit artifacts in deterministic `mods` order so `modules.json` is
  // byte-for-byte identical between native Node and single-threaded WASM builds.
  const builtModules = await mapLimit(mods, concurrency, async (m) => {
    const full = fullTileName(m);
    const cached = await memo(`module:${full}`,
      () => buildModule(fileSystem, m, { resolver, mode, buildConfig, engine, sourceBase: root, assetExtensions }));
    let settingsFile = null;
    let described = null;
    let settingsSkipped = false;
    let eventsFile = null;
    let describedEvents = null;
    if (m.type === 'component') {
      settingsFile = path.join(path.dirname(m.file), `${m.name}${SETTINGS_SUFFIX}`);
      if (fileSystem.exists(settingsFile)) {
        if (evaluate) {
          described = await memo(`settings:${full}`,
            () => describeSettings(fileSystem, settingsFile, { resolver, engine, evaluate, frameworkDir, sourceBase: root }));
        } else {
          settingsSkipped = true;
        }
      }
      eventsFile = path.join(path.dirname(m.file), `${m.name}${TELEMETRY_EVENTS_SUFFIX}`);
      if (fileSystem.exists(eventsFile) && evaluate) {
        describedEvents = await memo(`events:${full}`,
          () => describeTelemetryEvents(fileSystem, eventsFile, { resolver, engine, evaluate, frameworkDir, sourceBase: root }));
      }
    }
    return { m, cached, settingsFile, described, settingsSkipped, eventsFile, describedEvents };
  });

  const moduleResults = [];
  let skippedSettings = 0;
  for (const { m, cached, settingsFile, described, settingsSkipped, eventsFile, describedEvents } of builtModules) {
    // the descriptor below gets AUGMENTED (edges to css entities, integrity) — the cached object
    // must stay untouched, otherwise edits would accumulate from iteration to iteration
    const r = { ...cached, descriptor: { ...cached.descriptor, dependencies: [...cached.descriptor.dependencies] } };
    moduleResults.push(r);
    addWatch(r.watchFiles);
    for (const s of r.sharedCss) {
      const cssFull = dependencyFullId(s.specifier, s.version);
      if (!sharedCssArtifacts.has(cssFull)) sharedCssArtifacts.set(cssFull, s);
      // a css dependency is a graph node: an edge in the importer's descriptor
      if (!r.descriptor.dependencies.includes(cssFull)) r.descriptor.dependencies.push(cssFull);
    }
    writeJs(`${PUB}/modules/${r.full}/${r.full}.js`, r.jsCode, r.map);
    r.descriptor.integrity = sriOf(`${PUB}/modules/${r.full}/${r.full}.js`);
    // a block's ICON: `<name>.icon.svg` beside its module — shipped in the module's folder under a
    // name of its content (a new icon is a new name: no cache keeps the old one) and named by the
    // descriptor; the pickers show it
    if (m.type === 'component') {
      const iconFile = path.join(path.dirname(m.file), `${m.name}.icon.svg`);
      watchFiles.add(iconFile);
      if (fileSystem.exists(iconFile)) {
        const icon = fileSystem.readFile(iconFile);
        r.descriptor.icon = `${r.full}.icon.${contentHash(icon)}.svg`;
        out.set(`${PUB}/modules/${r.full}/${r.descriptor.icon}`, icon);
      }
      // its SETTINGS: `<name>.settings.ts` beside it — what the block's node keeps, as JSON Schema
      // in the descriptor (settings.mjs); run by the host, skipped where the host runs nothing
      watchFiles.add(settingsFile);
      if (described) {
        addWatch(described.watchFiles);
        r.descriptor.settings = described.schema;
      } else if (settingsSkipped) {
        skippedSettings++;
      }
      // its TELEMETRY EVENTS: `<name>.events.ts` beside it — schema-driven telemetry event catalog
      watchFiles.add(eventsFile);
      if (describedEvents) {
        addWatch(describedEvents.watchFiles);
        if (describedEvents.events.length) r.descriptor.telemetryEvents = describedEvents.events;
      }
      // its PAGE: what its sides say of it in doc comments, as Markdown beside it — `<id>.doc.md`,
      // named by the descriptor's `doc`; the settings schema, when read, closes it as a table
      const docModule = tileDocs.get(r.full);
      if (docModule) {
        r.descriptor.doc = docFileOf(r.full);
        out.set(`${PUB}/modules/${r.full}/${r.descriptor.doc}`, renderTileDocs(docModule, { schema: r.descriptor.settings ?? null, href: docHref(docModule) }));
      }
    }
    out.set(`${PUB}/modules/${r.full}/${r.full}.json`, JSON.stringify(r.descriptor, null, 2));
    if (r.css) out.set(`${PUB}/modules/${r.full}/${r.full}.css`, r.css);
    if (m.type === 'script') out.set(`${PUB}/modules/${r.full}/loader.js`, loaderJs);
    let assetBytes = 0;
    for (const [outName, srcAbs] of r.assets) {
      const content = fileSystem.readFile(srcAbs);
      out.set(`${PUB}/modules/${r.full}/${outName}`, content);
      assetBytes += content.length;
    }
    record(m, m.type, r.jsCode.length, r.assets.size ? `${r.assets.size} asset(s) ${formatBytes(assetBytes)}` : '');
    // css gets its own row right under its facet (and honestly counts into the distributive total)
    if (r.css) record(m, 'css', r.css.length);
  }
  if (skippedSettings) log(`mosetta: ${skippedSettings} settings schema(s) not read — this environment runs no code at build time`);

  // 2) — the ROOT-LEVEL runtime files (bootstrap.js/system.js and their content-public copies)
  // are GONE: the loader ships co-located with script facets (§ above), the
  // bootstrap logic lives in @mosetta/runtime shipped as an ordinary dependency artifact.

  // 3) dependency closure — keyed by version-qualified full-id. Specifiers resolve
  // FROM THE IMPORTER (node semantics): a module's externals from its package, a
  // dependency's transitives from its own .pnpm neighbourhood — the app manifest no longer
  // carries foreign transitives (scheduler/dockview/zod-style leaks). Dedup builds by full-id,
  // so distinct versions of one lib produce distinct artifacts. No import map is emitted: the
  // runtime resolver derives each URL by formula (modules/<full-id>/<full-id>.js — flat layout).
  const seen = new Set(); // full-ids already built
  const queued = new Set(); // importerDir|specifier pairs already enqueued
  const queue = []; // [specifier, importerDir]
  const enqueue = (specs, importerDir) => specs.forEach((s) => {
    const key = `${importerDir}|${s}`;
    if (!queued.has(key)) {
      queued.add(key);
      queue.push([s, importerDir]);
    }
  });
  for (let i = 0; i < mods.length; i++) enqueue(moduleResults[i].rawImports, path.dirname(mods[i].file));

  let depCount = 0;
  let releasedDeps = 0;
  const depRows = []; // {specifier, version, bytes} — for the dependency-artifact report
  // Process BFS dependency closure wave-by-wave: each wave resolves/dedups deterministically,
  // bundles in parallel up to `concurrency`, and emits descriptors in exact BFS order.
  while (queue.length) {
    const rawWave = queue.splice(0);
    const wave = [];
    for (const [specifier, importerDir] of rawWave) {
      const resolved = resolveSpecifier(fileSystem, resolver, specifier, importerDir, log);
      if (!resolved) continue;
      const { full, resolvedFile, version } = resolved;
      if (seen.has(full)) continue;
      seen.add(full);
      // a PUBLISHED package already released where this build goes is there with everything it
      // imports (released together with it): neither it nor its closure is built again. A package of
      // the distribution's own sources always is — new bytes under its version must be seen
      const inNodeModules = fileSystem.realPath(resolvedFile).split(/[\\/]/).includes('node_modules');
      if (released?.has(full) && inNodeModules) {
        releasedDeps++;
        continue;
      }
      wave.push({ specifier, full, resolvedFile, version, inNodeModules });
    }
    if (!wave.length) continue;

    const builtWave = await mapLimit(wave, concurrency, ({ full, resolvedFile }) => memo(`dep:${full}`, () => buildDependency(fileSystem, {
      resolver, resolvedFile, full, mode, buildConfig, engine, sourceBase: root,
    })));

    for (let i = 0; i < wave.length; i++) {
      const { specifier, full, resolvedFile, version: depVersion, inNodeModules } = wave[i];
      const res = builtWave[i];
      addWatch(res.watchFiles);
      writeJs(`${PUB}/modules/${full}/${full}.js`, res.jsCode, res.map);
      const depDescriptor = {
        id: full,
        reference: { type: 'package', specifier, version: depVersion },
        assets: [],
        dependencies: res.imports,
        ...(res.lazyImports?.length ? { lazyDependencies: res.lazyImports } : {}),
        integrity: sriOf(`${PUB}/modules/${full}/${full}.js`),
        // built from the distribution's OWN sources (a workspace package), not a published one: new
        // bytes under its version are a change that needs a new version — a published package's
        // bytes may differ by build tooling alone, and its first deployed copy stands (deploy.mjs)
        ...(inNodeModules ? {} : { local: true }),
      };
      out.set(`${PUB}/modules/${full}/${full}.json`, JSON.stringify(depDescriptor, null, 2));
      entityDescriptors.push(depDescriptor);
      depRows.push({ specifier, version: depVersion, bytes: res.jsCode.length });
      // this artifact's own imports resolve from ITS package next
      enqueue(res.rawImports, packageDirOf(fileSystem, resolvedFile) ?? path.dirname(resolvedFile));
      depCount++;
    }
  }

  // 3b) css entities: a shared UNscoped css artifact is a full catalog entity
  // (folder: css + url() assets + descriptor, no JS facet)
  const sharedCssEntries = [...sharedCssArtifacts.entries()].filter(([cssFull]) => !released?.has(cssFull));
  const builtSharedCss = await mapLimit(sharedCssEntries, concurrency, ([cssFull, s]) => memo(`css:${cssFull}`,
    async () => {
      const r = await processCss({ fileSystem, cssFiles: [s.file], scopeClass: null, engine, mode });
      return { ...r, watchFiles: [s.file, ...r.assets.values()] };
    }));
  for (let i = 0; i < sharedCssEntries.length; i++) {
    const [cssFull, s] = sharedCssEntries[i];
    const { css, assets: cssAssets } = builtSharedCss[i];
    out.set(`${PUB}/modules/${cssFull}/${cssFull}.css`, css);
    for (const [outName, srcAbs] of cssAssets) {
      out.set(`${PUB}/modules/${cssFull}/${outName}`, fileSystem.readFile(srcAbs));
    }
    const cssDescriptor = {
      id: cssFull,
      // type 'css' (not 'package'): the entity has no JS facet — preloader/linking tell these apart
      reference: { type: 'css', specifier: s.specifier, version: s.version },
      assets: [`${cssFull}.css`, ...cssAssets.keys()],
      dependencies: [],
      integrity: sriOf(`${PUB}/modules/${cssFull}/${cssFull}.css`),
    };
    out.set(`${PUB}/modules/${cssFull}/${cssFull}.json`, JSON.stringify(cssDescriptor, null, 2));
    entityDescriptors.push(cssDescriptor);
    watchFiles.add(s.file);
    depRows.push({ specifier: `${s.specifier} (css)`, version: s.version, bytes: css.length });
  }

  // 3c) DISTRIBUTIONS name themselves: one entity per root that brings blocks or prefabs — its
  // title, description, icon, cover and where its source lives. The descriptor is the root's
  // mosetta.json; the description falls back to package.json's, the source to its `repository`
  // (url + directory). Files ship in the entity's folder under names of their content.
  const distributionByNamespace = new Map();
  for (const r of builtRoots) {
    // the APP's own prefabs are its site's content (the picker's "prefabs of this site"), not a
    // distribution: the app counts only for blocks of its own
    // (a palette offering itself as a service, or playing a part in a workbench, is named too: its
    // offer and its parts are read here)
    const cfg = readConfig(fileSystem, r.dir);
    const configuredEventsFile = typeof cfg?.telemetryEvents === 'string'
      ? path.join(r.dir, cfg.telemetryEvents)
      : null;
    const defaultEventsFile = path.join(r.dir, PALETTE_TELEMETRY_EVENTS_FILE);
    watchFiles.add(configuredEventsFile ?? defaultEventsFile);
    const hasPaletteEvents = configuredEventsFile
      ? true
      : fileSystem.exists(defaultEventsFile);
    const brings = mods.some((m) => m.namespace === r.namespace)
      || (r.dir !== root && discoverPrefabsIn(fileSystem, r.dir, () => {}).length > 0)
      || cfg?.service !== undefined
      || cfg?.workbench !== undefined
      || cfg?.permissions !== undefined
      || hasPaletteEvents;
    if (!brings) continue;
    const descriptor = distributionDescriptor(fileSystem, r, (key, file) => {
      watchFiles.add(file);
      if (!fileSystem.exists(file)) {
        log(`  ! ${r.namespace}: its ${key} ${path.relative(r.dir, file)} is not there — skipped`);
        return null;
      }
      const bytes = fileSystem.readFile(file);
      const name = `${key}.${contentHash(bytes)}${path.extname(file)}`;
      out.set(`${PUB}/modules/${fullTileName({ namespace: r.namespace, type: 'distribution', name: r.namespace, version: r.version })}/${name}`, bytes);
      return name;
    });
    if (hasPaletteEvents && evaluate) {
      const paletteEventsFile = configuredEventsFile ?? defaultEventsFile;
      if (configuredEventsFile && !fileSystem.exists(configuredEventsFile)) {
        throw new Error(`mosetta.json: ${r.namespace} telemetryEvents file ${cfg.telemetryEvents} does not exist`);
      }
      if (fileSystem.exists(paletteEventsFile)) {
        const describedPaletteEvents = await memo(`palette-events:${r.namespace}@${r.version}`,
          () => describeTelemetryEvents(fileSystem, paletteEventsFile, { resolver, engine, evaluate, frameworkDir, sourceBase: root }));
        addWatch(describedPaletteEvents.watchFiles);
        if (describedPaletteEvents.events.length) {
          descriptor.paletteTelemetryEvents = describedPaletteEvents.events;
        }
      }
    }
    // the palette's own page (`doc.md`, named by `doc`): its title and description, its blocks with
    // a line on each — the block's page's first sentence, else its schema's — and a link to every
    // block's page
    const blocks = moduleResults
      .filter((x) => x.descriptor.reference.namespace === r.namespace && x.descriptor.reference.type === 'component' && !x.descriptor.internal)
      .map((x) => ({ full: x.full, name: x.descriptor.reference.name, title: tileDocs.get(x.full)?.title ?? x.descriptor.reference.name, summary: tileDocs.get(x.full)?.summary || x.descriptor.settings?.description || '' }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (blocks.length) {
      descriptor.doc = 'doc.md';
      out.set(`${PUB}/modules/${descriptor.id}/${descriptor.doc}`, renderPaletteDocs({ title: descriptor.title, description: descriptor.description ?? '', version: r.version }, blocks, (b) => (tileDocs.has(b.full) ? `../${b.full}/${docFileOf(b.full)}` : null)));
    }
    out.set(`${PUB}/modules/${descriptor.id}/${descriptor.id}.json`, JSON.stringify(descriptor, null, 2));
    entityDescriptors.push(descriptor);
    distributionByNamespace.set(r.namespace, { root: r, descriptor });
  }

  // 4) manifests + prefabs (namespaces.json is dead — namespaces derive from the catalog).
  // scripts.json/styles.json/dependencies.json are dead — their roles are carried by the catalog
  // below. The unified entity catalog: an aggregate of ALL public descriptors of the provider —
  // modules + package entities (deps, css). Replaces scripts.json / styles.json /
  // dependencies.json: a script facet's presence = a `_t_script_` entity in the catalog, css
  // lives in the entity's assets, the graph is the descriptor edges. One fetch for
  // shell/runner/editor.
  // prefabs = reusable templates (all roots); pages = routed/servable trees (app root only — they are
  // the application's pages, not a library's). Both stored per-file; the render path reads PAGES.
  // a prefab is filed under its AUTHOR — the root's namespace — so two libraries may name theirs
  // alike; a page embeds one as `_ns_<namespace>_t_prefab_n_<name>_v_live`
  const prefabs = builtRoots.flatMap((r) => discoverPrefabsIn(fileSystem, r.dir, log).map((p) => ({ ...p, namespace: r.namespace, library: r.dir !== root, version: r.version })));
  // a library's prefab is LIVE — taken at its current form wherever it is placed — and it names the
  // blocks of the distributions built with it at the versions they are built at now, whatever
  // version its file was written at
  const builtVersions = new Map(roots.map((r) => [r.namespace, r.version]));
  for (const p of prefabs) out.set(`${PUB}/prefabs/${p.namespace}/${p.name}.json`, JSON.stringify(atBuiltVersions(p.json, builtVersions), null, 2));
  // …and the catalog names it, so the editor can offer it beside its distribution's blocks
  for (const p of prefabs.filter((q) => q.library)) {
    entityDescriptors.push({
      id: fullTileName({ namespace: p.namespace, type: 'prefab', name: p.name, version: p.version }),
      reference: { namespace: p.namespace, name: p.name, type: 'prefab', version: p.version },
      assets: [],
      dependencies: [],
    });
  }

  const pages = discoverPagesIn(fileSystem, root, log);
  for (const pg of pages) out.set(`${PUB}/pages/${pg.name}.json`, JSON.stringify(pg.json, null, 2));

  // 5) server-action modules → PRIVATE monoliths: one self-contained ESM per module, run
  // in a Worker Loader isolate; not client artifacts, not split into deps. Legacy @mosetta/* server
  // modules can't bundle for Web API yet (node builtins) → each is warn-skipped (not silently dropped)
  // until the framework is consolidated into @mosetta/server-action.
  //
  // PRIVATE CATALOG: private entities carry the same descriptors as public ones:
  // id + reference + assets + dependencies + integrity, a per-entity json next to the monolith
  // plus the private/modules.json aggregate. This gives the runner the isolate's file list and an
  // integrity check on delivery, and gives future action assets (wasm build engines) a place to be
  // declared. dependencies is always [] — a monolith is self-contained.
  const privateDescriptors = [];
  const recordPrivate = (full, reference, extra = {}, moreAssets = []) => {
    const base = `private/modules/${full}`;
    const descriptor = {
      id: full,
      reference,
      assets: [...moreAssets, ...(out.get(`${base}/${full}.js.map`) ? [`${full}.js.map`] : [])],
      dependencies: [],
      integrity: sriOf(`${base}/${full}.js`),
      ...extra,
    };
    out.set(`${base}/${full}.json`, JSON.stringify(descriptor, null, 2));
    privateDescriptors.push(descriptor);
  };
  const serverMods = builtRoots.flatMap((r) => discoverServerModulesIn(fileSystem, r));
  const actionPermissionsByNamespace = new Map();
  const builtServerMods = await mapLimit(serverMods, concurrency, async (sm) => {
    try {
      // what the module OFFERS — its actions that offer themselves as tools, its handlers, their
      // input and settings as JSON Schema — asked of the built module itself, kept with the build
      // (and rebuilt with it): the site lists it from the descriptor without running the module
      const s = await memo(`server:${fullTileName(sm)}`, async () => {
        const built = await buildServerModule(fileSystem, sm, { resolver, mode, buildConfig, engine, sourceBase: root, frameworkDir });
        return { ...built, offers: evaluate ? await offersOf(built.jsCode, evaluate) : null };
      });
      return { sm, ok: true, s };
    } catch (e) {
      return { sm, ok: false, e };
    }
  });
  let serverCount = 0;
  for (const item of builtServerMods) {
    const { sm } = item;
    if (!item.ok) {
      log(`  ! server side ${sm.name}@${sm.namespace} not bundled (${String(item.e.message || item.e)})`
        + ` — skipped; needs @mosetta/server-action Web-API port`);
      continue;
    }
    const { s } = item;
    addWatch(s.watchFiles);
    writeJs(`private/modules/${s.full}/${s.full}.js`, s.jsCode, s.map);
    // the facet's wasm imports travel as assets next to the monolith: the runner will declare
    // them as bundle modules under the same relative names
    for (const [assetName, srcFile] of s.wasmAssets) {
      out.set(`private/modules/${s.full}/${assetName}`, fileSystem.readFile(srcFile));
    }
    if (s.offers?.permissions?.length) {
      const list = actionPermissionsByNamespace.get(sm.namespace) ?? [];
      list.push(...s.offers.permissions);
      actionPermissionsByNamespace.set(sm.namespace, list);
    }
    recordPrivate(s.full, { namespace: sm.namespace, name: sm.name, type: 'server', version: sm.version },
      s.offers ? { offers: s.offers } : {}, [...s.wasmAssets.keys()]);
    record(sm, 'server', s.jsCode.length, 'private'
      + (s.wasmAssets.size ? `, ${s.wasmAssets.size} wasm asset(s)` : ''));
    serverCount++;
  }
  for (const [namespace, declared] of actionPermissionsByNamespace) {
    let entry = distributionByNamespace.get(namespace);
    if (!entry) {
      const matchedRoot = builtRoots.find((r) => r.namespace === namespace);
      if (!matchedRoot) continue;
      const descriptor = distributionDescriptor(fileSystem, matchedRoot, () => null);
      entityDescriptors.push(descriptor);
      entry = { root: matchedRoot, descriptor };
      distributionByNamespace.set(namespace, entry);
    }
    const merged = mergePermissionDefinitions(namespace, entry.descriptor.permissions, declared);
    if (merged.length) entry.descriptor.permissions = merged;
    out.set(`${PUB}/modules/${entry.descriptor.id}/${entry.descriptor.id}.json`, JSON.stringify(entry.descriptor, null, 2));
  }
  const entityCatalog = [...moduleResults.map((r) => r.descriptor), ...entityDescriptors];
  out.set(`${PUB}/modules.json`, JSON.stringify(entityCatalog, null, 2));
  // no glue artifacts anymore: the UNIVERSAL glue is embedded in the runner and
  // composed with every isolate — monoliths carry their aspects themselves.

  // 6) there is NO router: the runner dispatches by path and the site isolate routes —
  // an authored `.router.ts` facet is a mistake to name, not a file to ignore
  const routerFacets = roots.flatMap((r) => discoverRouterModulesIn(fileSystem, r));
  if (routerFacets.length) {
    throw new Error(`mosetta: router sides are no longer built — the site line routes (${routerFacets.map((rm) => path.relative(root, rm.file)).join(', ')})`);
  }

  // 7) ssr facet per ROOT-CAPABLE module (the shell is a degenerate SSR case): the
  // coder's <name>.ssr.tsx or the generated react default → private/modules/<full-id>/ —
  // what the site isolate of its engine runs. Root-capable = component facet + script facet in one module
  // (the script facet marks root-capability, the default ssr grain is keyed off it;
  // script-only modules are pure early scripts — nothing to render).
  let ssrCount = 0;
  const scriptDirs = new Set(mods.filter((m) => m.type === 'script').map((m) => path.dirname(m.file)));
  const ssrRoots = mods.filter((m) => m.type === 'component' && scriptDirs.has(path.dirname(m.file)));
  const builtSsrRoots = await mapLimit(ssrRoots, concurrency, (am) => memo(`ssr:${fullTileName(am)}`,
    () => buildSsrModule(fileSystem, am, { resolver, mode, buildConfig, engine, sourceBase: root, frameworkDir })));
  for (let i = 0; i < ssrRoots.length; i++) {
    const am = ssrRoots[i];
    const s = builtSsrRoots[i];
    if (s.watchFile) watchFiles.add(s.watchFile);
    addWatch(s.watchFiles);
    writeJs(`private/modules/${s.full}/${s.full}.js`, s.jsCode, s.map);
    recordPrivate(s.full, { namespace: am.namespace, name: am.name, type: 'ssr', version: am.version });
    record(am, 'ssr', s.jsCode.length, s.watchFile ? 'private' : 'private, generated default');
    ssrCount++;
  }

  // the private-zone aggregate is the twin of public/modules.json: one fetch
  // for the runner — composition, integrity, well-known pointers
  out.set('private/modules.json', JSON.stringify(privateDescriptors, null, 2));

  log(`mosetta: ${moduleResults.length} tile side(s), ${depCount} package tile(s)${releasedDeps ? ` (${releasedDeps} released — not built)` : ''}, ${prefabs.length} prefab(s), ${pages.length} page(s)`
    + (serverCount ? `, ${serverCount} server monolith(s)` : '')
    + `, ${ssrCount} ssr`);
  const watchDirs = [
    ...roots.flatMap((r) => [path.join(r.dir, 'tiles'), path.join(r.dir, 'prefabs')]),
    path.join(root, 'pages'),
  ];
  const report = {
    distributions: [...catalog].map(([namespace, d]) => ({
      namespace,
      version: d.version,
      modules: [...d.modules].map(([name, facets]) => ({ name, facets })),
    })),
    dependencies: depRows,
  };
  return { fs: out, prefabs, pages, watchFiles: [...watchFiles], watchDirs, report };
}

/** a short name of some bytes' content — what makes a shipped file's name change with it */
function contentHash(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 10);
}

/** a GitHub-like repository field (`git+https://github.com/o/r.git` + directory) as a link to the folder */
export function sourceLinkOf(repository) {
  const url = typeof repository === 'string' ? repository : repository?.url;
  if (typeof url !== 'string') return null;
  const base = url.replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git@github\.com:/, 'https://github.com/');
  if (!/^https?:\/\//.test(base)) return null;
  const directory = typeof repository === 'object' && typeof repository.directory === 'string' ? repository.directory.replace(/^\/+|\/+$/g, '') : '';
  return directory ? `${base}/tree/HEAD/${directory}` : base;
}

/** what a service may be granted on a site that takes it: palettes, a palette's tile, or the host's doors */
const SERVICE_GRANT_RE = /^(?:@(?:previews|media|code|repositories)|[a-z][a-z0-9-]{0,62}(?:\/[a-z][A-Za-z0-9]{0,63})?)$/;
/** an action of the palette named for a workbench: `<tile>.<action>` */
const WORKBENCH_ACTION_RE = /^[a-z][A-Za-z0-9]{0,63}\.[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** the parts a palette may play in a workbench (@mosetta/content/workbench) */
const WORKBENCH_ROLES = ['assistant', 'transcribe', 'translate', 'tools', 'icon'];

/**
 * A distribution's offer of itself as a service (mosetta.json `service: { grant: [...] }`): what it
 * asks to call on a site that takes it, as the person a call comes from. Anything else is no offer —
 * loudly: a palette that meant one must not ship without it.
 */
export function serviceOf(raw) {
  if (raw === undefined) return null;
  const unknown = raw !== null && typeof raw === 'object' ? Object.keys(raw).find((key) => key !== 'grant') : undefined;
  if (unknown !== undefined) throw new Error(`mosetta.json: service.${unknown} is no part of a service's offer — it is { "grant": [...] }`);
  const grant = raw?.grant ?? [];
  if (!Array.isArray(grant) || grant.length > 32 || !grant.every((g) => typeof g === 'string' && SERVICE_GRANT_RE.test(g))) {
    throw new Error('mosetta.json: service.grant is up to 32 palettes (`brand`), tiles (`brand/tile`) or host doors (`@previews`, `@media`, `@code`, `@repositories`) the service asks to call');
  }
  return { grant: [...new Set(grant)] };
}

/**
 * The parts a palette plays in the workbench of a site it is connected to (mosetta.json
 * `workbench: { assistant, transcribe, tools, icon }`): the assistant's turn, dictation, its own tools
 * for the site's connector, the site's icon drawn — each an action of its own, `<tile>.<action>`. The palette's own, whichever way a site connects it — as code or as a
 * service. A part named wrong stops the build: a palette that meant one must not ship without it.
 */
export function workbenchOf(raw) {
  if (raw === undefined) return null;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`mosetta.json: workbench names the parts the palette plays in a workbench, each \`<tile>.<action>\`: ${WORKBENCH_ROLES.join(', ')}`);
  const unknown = Object.keys(raw).find((role) => !WORKBENCH_ROLES.includes(role));
  if (unknown !== undefined) throw new Error(`mosetta.json: workbench.${unknown} is no part of a workbench — the parts are ${WORKBENCH_ROLES.join(', ')}`);
  const workbench = {};
  for (const role of WORKBENCH_ROLES) {
    const named = raw[role];
    if (named === undefined) continue;
    if (typeof named !== 'string' || !WORKBENCH_ACTION_RE.test(named)) throw new Error(`mosetta.json: workbench.${role} names an action of the palette, \`<tile>.<action>\``);
    workbench[role] = named;
  }
  return Object.keys(workbench).length ? workbench : null;
}

/** Operations a palette declares under its own brand for a project's role catalogue. */
export function permissionDefinitionsOf(brand, raw, source = 'mosetta.json') {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 200) throw new Error(`${source}: ${brand} permissions must be an array of at most 200 operations`);
  const seen = new Set();
  return raw.map((permission, index) => {
    const at = `${source}: ${brand} permissions[${index}]`;
    if (!permission || typeof permission !== 'object' || Array.isArray(permission)
      || Object.keys(permission).some((key) => !['name', 'title', 'about', 'target'].includes(key))) {
      throw new Error(`${at} requires name, title, about and target`);
    }
    const { name, title, about, target } = permission;
    if (typeof name !== 'string' || name.length > 200 || !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/.test(name)
      || !name.startsWith(`${brand}.`)) throw new Error(`${at} name must be an explicit operation under ${brand}.`);
    if (typeof title !== 'string' || !title.trim() || title.length > 160
      || typeof about !== 'string' || !about.trim() || about.length > 2000) throw new Error(`${at} requires a title and description`);
    if (target !== 'resource' && target !== 'project') throw new Error(`${at} target must be resource or project`);
    if (seen.has(name)) throw new Error(`${at} duplicates operation ${name}`);
    seen.add(name);
    return { name, title: title.trim(), about: about.trim(), target };
  });
}

/** Merge palette permissions declared in mosetta.json and on server actions/endpoints. */
export function mergePermissionDefinitions(brand, configured = [], fromActions = []) {
  const merged = new Map();
  for (const permission of permissionDefinitionsOf(brand, configured, 'mosetta.json')) {
    merged.set(permission.name, permission);
  }
  const normalizedActions = fromActions.map((entry, index) => {
    const at = `server actions: ${brand} permissions[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some((key) => !['name', 'title', 'about', 'target'].includes(key))) {
      throw new Error(`${at} requires name, title, about and target`);
    }
    const { name, title, about, target } = entry;
    if (typeof name !== 'string' || name.length > 200 || !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/.test(name)
      || !name.startsWith(`${brand}.`)) throw new Error(`${at} name must be an explicit operation under ${brand}.`);
    if (typeof title !== 'string' || !title.trim() || title.length > 160
      || typeof about !== 'string' || !about.trim() || about.length > 2000) throw new Error(`${at} requires a title and description`);
    if (target !== 'resource' && target !== 'project') throw new Error(`${at} target must be resource or project`);
    return { name, title: title.trim(), about: about.trim(), target };
  });
  for (const permission of normalizedActions) {
    const existing = merged.get(permission.name);
    if (existing) {
      if (existing.target !== permission.target || existing.title !== permission.title || existing.about !== permission.about) {
        throw new Error(`server actions: ${brand} conflicts with existing permission ${permission.name}`);
      }
      continue;
    }
    if (merged.size >= 200) throw new Error(`${brand} permissions must have at most 200 operations`);
    merged.set(permission.name, permission);
  }
  return [...merged.values()];
}

/**
 * A distribution's catalog entity: what it calls itself, from its mosetta.json (title,
 * description, icon, cover, source) with package.json behind the description and the source.
 * `ship(key, file)` puts a file into the entity's folder and answers its shipped name (null: none).
 */
export function distributionDescriptor(fileSystem, root, ship) {
  const cfg = readConfig(fileSystem, root.dir);
  const permissions = permissionDefinitionsOf(root.namespace, cfg.permissions);
  let pkg = {};
  try {
    pkg = fileSystem.readJson(path.join(root.dir, 'package.json'));
  } catch { /* a root without package.json names no description or source */ }
  const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const files = {};
  for (const key of ['icon', 'cover']) {
    if (typeof cfg[key] !== 'string') continue;
    const name = ship(key, path.join(root.dir, cfg[key]));
    if (name) files[key] = name;
  }
  const descriptor = {
    id: fullTileName({ namespace: root.namespace, type: 'distribution', name: root.namespace, version: root.version }),
    reference: { namespace: root.namespace, name: root.namespace, type: 'distribution', version: root.version },
    assets: [],
    dependencies: [],
    title: text(cfg.title) ?? root.namespace,
    // a tool's own distribution (the editor): carries no blocks for authors — no card, no switch
    ...(cfg.internal === true ? { internal: true } : {}),
    // the distribution others are built on (the UI kit): always connected, no switch
    ...(cfg.base === true ? { base: true } : {}),
    // offered to other sites as a SERVICE: what it asks to call on a site that takes it
    ...(serviceOf(cfg.service) ? { service: serviceOf(cfg.service) } : {}),
    // the parts it plays in a workbench (the assistant's turn, dictation)
    ...(workbenchOf(cfg.workbench) ? { workbench: workbenchOf(cfg.workbench) } : {}),
    ...(permissions.length ? { permissions } : {}),
    ...(text(cfg.description) ?? text(pkg.description) ? { description: text(cfg.description) ?? text(pkg.description) } : {}),
    ...(text(cfg.source) ?? sourceLinkOf(pkg.repository) ? { source: text(cfg.source) ?? sourceLinkOf(pkg.repository) } : {}),
    ...(changesOf(fileSystem, root) ? { changes: changesOf(fileSystem, root) } : {}),
    ...files,
  };
  return descriptor;
}

/** a module reference with a version (not a live prefab): its namespace, the rest, its version */
const VERSIONED_REFERENCE_RE = /^_ns_(.+?)(_t_[a-z][A-Za-z0-9]*_n_.+)_v_(\d+(?:_\d+)*)$/;

/**
 * A library prefab's tree with every block of a distribution built with it at that distribution's
 * version now (`versions`: namespace → X.Y.Z) — a prefab written when its kit was 0.0.1 names the
 * kit's blocks at 0.0.1, and is shipped live with the kit at 0.0.2. Other references stay.
 */
export function atBuiltVersions(json, versions) {
  const visit = (node) => {
    if (!node || typeof node !== 'object') return node;
    const match = typeof node.reference === 'string' ? VERSIONED_REFERENCE_RE.exec(node.reference) : null;
    const version = match ? versions.get(match[1]) : undefined;
    const reference = version ? `_ns_${match[1]}${match[2]}_v_${version.replace(/[^a-zA-Z0-9]/g, '_')}` : node.reference;
    return {
      ...node,
      ...(reference !== node.reference ? { reference } : {}),
      ...(Array.isArray(node.children) ? { children: node.children.map(visit) } : {}),
    };
  };
  return json && typeof json === 'object' && json.root ? { ...json, root: visit(json.root) } : json;
}

/** the most a version's notes may say in the catalog — what a window has room for */
const MAX_CHANGES = 4000;

/**
 * What this version says it changed: its section of the distribution's CHANGELOG.md — the lines
 * under a heading naming the version (`## 1.2.0`, as changesets writes it), up to the next heading
 * of that level. Nothing for a distribution without one, or a version it does not name.
 */
export function changesOf(fileSystem, root) {
  const file = path.join(root.dir, 'CHANGELOG.md');
  if (!fileSystem.exists(file)) return undefined;
  const lines = fileSystem.readFile(file, 'utf8').split(/\r?\n/);
  const at = lines.findIndex((line) => new RegExp(`^(#{1,3})\\s*\\[?v?${root.version.replace(/\./g, '\\.')}\\]?(\\s|$)`).test(line));
  if (at < 0) return undefined;
  const level = /^#+/.exec(lines[at])[0].length;
  const section = [];
  for (const line of lines.slice(at + 1)) {
    const heading = /^(#+)\s/.exec(line);
    if (heading && heading[1].length <= level) break;
    section.push(line);
  }
  const notes = section.join('\n').trim();
  return notes ? notes.slice(0, MAX_CHANGES) : undefined;
}
