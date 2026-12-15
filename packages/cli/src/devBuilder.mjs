import path from 'node:path';
import chokidar from 'chokidar';
import { build } from '@mosetta/build';
import { PackagesResolver } from '@mosetta/build/packagesResolver';
import { ArtifactCache } from '@mosetta/build/artifactCache';
import { scanCatalog } from '@mosetta/build/scanner';
import { addBuiltPalettePages } from './buildPalettePages.mjs';
import { loadBuildConfig, mirrorArtifacts } from './buildConfigLoader.mjs';
import { frameworkResolutions } from './scanner.mjs';
import { hasSomethingToBuild } from './staticBuild.mjs';
import { sectionLog, silentLog } from './log.mjs';
import { evaluateModule } from './evaluate.mjs';

/**
 * Dev build loop: build → watch files → rebuild.
 *
 * It used to live inside the dev provider (`staticServer.mjs`), but serving is now workerd's
 * job and node remains the builder-watcher. So the loop is a thing of its own: `dev.mjs` takes
 * it with no server at all, the test provider — together with its own server.
 *
 * Hooks: `onRebuildStart` — before the build (whoever serves the code takes the lock),
 * `onRebuild(state, { codeChange })` — after a successful one, `onRebuildEnd({ ok, error })` —
 * ALWAYS, in `finally`. The last one guarantees the lock gets released: a failed build must not
 * hang dev on the worker's timeout, and its text must reach status (the error overlay).
 *
 * `codeChange` distinguishes CODE edits from CONTENT edits: content is written by the editor
 * itself, and reloading its browser would kill the editing session.
 */
export async function startDevBuilder({
  root, write = false, quiet = false, fileSystem, engine, frameworkDir,
  onRebuildStart, onRebuild, onRebuildEnd,
}) {
  // quiet mutes summaries ([tiles] chatter); build errors go via [esbuild] and stay loud
  const plog = quiet ? silentLog : sectionLog('tiles');
  // Artifact cache across iterations: the process is long-lived, and editing one file must not
  // rebuild every artifact. Validity is by mtime of each artifact's graph.
  const cache = new ArtifactCache(fileSystem);

  const realRoot = (() => {
    try {
      return typeof fileSystem?.realPath === 'function' ? fileSystem.realPath(root) : root;
    } catch {
      return root;
    }
  })();
  // the build writes nothing: mirroring into dist for inspection is the host's business
  const runBuild = async () => {
    const buildConfig = await loadBuildConfig(realRoot);
    // the package catalog is rescanned ON EVERY iteration: a `pnpm add` mid dev-session is
    // picked up by the next rebuild without a restart
    const resolver = new PackagesResolver({
      fileSystem,
      // dev sees devDependencies (devLibraries live there), but a seed import from devDeps gets
      // an immediate warning — a prod build will not allow it
      catalog: { ...scanCatalog({ fileSystem, root: realRoot, frameworkDir, includeDev: true, log: plog }), framework: frameworkResolutions() },
    });
    const s = await build(realRoot, { mode: 'development', fileSystem, resolver, engine, frameworkDir, buildConfig, log: plog, cache, evaluate: evaluateModule });
    addBuiltPalettePages(s, { fileSystem, root: realRoot });
    if (!hasSomethingToBuild(s)) plog('no tile, prefab or page found: every route answers 404 until there is one — npx mosetta add tile <name>');
    const { hits, misses } = cache.take();
    if (hits) plog(`cache: ${hits} file(s) reused, ${misses} rebuilt`);
    if (write) mirrorArtifacts(s.fs.files, path.join(root, 'dist'));
    return s;
  };

  let state = await runBuild();

  // The watch set follows the LAST SUCCESSFUL build, not the initial one: a branch checkout or
  // a package.json edit can add roots and pull sources from previously unknown places.
  let watched = new Set([...(state.watchDirs || []), ...state.watchFiles]);
  const watcher = chokidar.watch([...watched], { ignoreInitial: true });
  const resyncWatcher = () => {
    const next = new Set([...(state.watchDirs || []), ...state.watchFiles]);
    for (const t of next) if (!watched.has(t)) watcher.add(t);
    for (const t of watched) if (!next.has(t)) watcher.unwatch(t);
    watched = next;
  };

  let building = false;
  let pending = false;
  let codeChanged = false; // accumulates across coalesced rebuilds
  const rebuild = async (isCodeChange = false) => {
    codeChanged = codeChanged || isCodeChange;
    if (building) { pending = true; return; }
    building = true;
    const codeChange = codeChanged;
    codeChanged = false;
    let error = null;
    try {
      if (onRebuildStart) await onRebuildStart();
      state = await runBuild();
      resyncWatcher();
      if (onRebuild) await onRebuild(state, { codeChange });
      plog(`rebuilt${codeChange ? '' : ' (content change — no browser reload)'}`);
    } catch (e) {
      // the last intact state keeps being served — a broken tree mid-checkout is fixed by the
      // very next event
      error = String((e && e.stack) || (e && e.message) || e);
      sectionLog('esbuild')(error);
    } finally {
      // ALWAYS: the lock is released here, so a failed build does not hang serving
      if (onRebuildEnd) {
        try {
          await onRebuildEnd({ ok: error === null, error });
        } catch { /* status is auxiliary — it must not crash the loop */ }
      }
      building = false;
      if (pending) { pending = false; rebuild(); }
    }
  };

  // Content (page/prefab revisions and drafts) is written by the editor itself — its edits rebuild
  // SILENTLY. The folders count too: the first draft of an entity creates its `drafts/` folder,
  // and a reload for that would throw the author's workbench away mid-edit.
  const isContentPath = (file) => !!file && /(^|[/\\])(pages|prefabs)([/\\]|$)/.test(file)
    && !/\.(?:[cm]?[jt]sx?|css)$/.test(file);
  watcher.on('all', (event, file) => rebuild(!isContentPath(file)));
  // a warning, not a summary — loud even under quiet
  watcher.on('error', (e) => sectionLog('tiles')(`watcher error: ${e.message}`));

  return {
    getState: () => state,
    watcher,
    rebuild,
    close: () => watcher.close(),
  };
}
