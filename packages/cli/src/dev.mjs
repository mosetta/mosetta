/**
 * @doc mosetta dev
 *
 * `mosetta dev [--root <dir>] [--port <n>] [--runtime auto|workerd|node] [--sandbox] [--write] [--no-typecheck]` — the development server
 * of a tile palette or a site. When unlinked and without an explicit local `@mosetta/editor` or
 * `pages/workbench/page.json` (or when `--sandbox` is passed), it opens an offline palette sandbox
 * at `http://localhost:3000` with zero sign-in, live SSR + hydration, `.editor.tsx` / schema
 * inspector, local SQLite server actions, and local `devSecrets`. Node serves rendered pages, tile
 * artifacts, content and SSE live reload on one port. The default `auto` uses workerd on supported
 * hosts and Node worker threads elsewhere, including Windows. `--runtime` takes precedence over
 * `MOSETTA_DEV_RUNTIME`. The Node engine is for trusted local code. A missing or invalid workerd
 * executable stops startup. A failed build keeps the previous one serving, and the page shows
 * the error in an overlay. A type check runs beside it (`tsc --watch`), its errors shown in the
 * same overlay; `--no-typecheck` turns it off. `--write` mirrors the build to `<root>/dist` for
 * inspection.
 */

/**
 * @pitfall The port is already taken
 *
 * A busy port means another `mosetta dev` or local server is already listening on it. Stop the
 * old one, or pick another port with `--port`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { startDevBuilder } from './devBuilder.mjs';
import { devPreflight } from './devPreflight.mjs';
import { DEV_RUNTIME_ENTRY, importServer } from './serverPackage.mjs';
import { openInBrowser } from './login.mjs';
import { startTypecheckWatch } from './typecheck.mjs';
import { sectionLog, silentLog, renderBuildReport } from './log.mjs';

let cachedRuntimePromise = null;

async function loadDevRuntime() {
  if (!cachedRuntimePromise) {
    cachedRuntimePromise = importServer(DEV_RUNTIME_ENTRY, { platform: 'node' }).then(({ module, cleanup }) => {
      cleanup();
      return module;
    });
  }
  return cachedRuntimePromise;
}

export async function importLocalSite(root, filename) {
  const runtime = await loadDevRuntime();
  return runtime.importDevSiteArchive(root, filename);
}

export async function startDev({
  root, port, write = false, open = false, typecheck = true, quiet = false, contentRoot,
  sandbox = 'auto', site,
  fileSystem, engine, frameworkDir, limits, runtime: requested = process.env.MOSETTA_DEV_RUNTIME ?? 'auto',
}) {
  // NO port default here: 3000 is the DEVELOPER's port, and the human-facing default lives in
  // the CLI bin alone. Every other caller — tests, harnesses, tooling — states its port, and
  // takes a dynamic one (freePort). A library default would let any of them land on 3000 by
  // simply forgetting the field.
  if (!Number.isInteger(port)) throw new Error('startDev: an explicit port is required (the CLI default lives in bin/mosetta.mjs)');
  const clog = sectionLog('cli');
  const devRuntime = await loadDevRuntime();
  if (!['auto', 'workerd', 'node'].includes(requested)) throw new Error('Expected --runtime workerd, node or auto');
  const runtime = devRuntime.resolveDevEngine(requested);
  if (port && await devRuntime.probePort(port)) {
    const stale = await fetch(`http://127.0.0.1:${port}/__mosetta_ping__`, { signal: AbortSignal.timeout(1000), redirect: 'manual' }).then((r) => r.status === 204).catch(() => false);
    throw new Error(stale
      ? `port ${port} is taken by a previous mosetta dev process — close it (or pick another: --port <n>)`
      : `port ${port} is taken by another process — pick a free one: --port <n>`);
  }
  const plog = quiet ? silentLog : sectionLog('tiles');
  const appRoot = fs.realpathSync(root);
  // where content writes land: the app's source folders by default; tests substitute a temp
  // dir so writes don't mutate the fixture
  const contentSource = contentRoot ? fs.realpathSync(contentRoot) : appRoot;
  const buildStore = devRuntime.createMemoryBuildStore();
  const builder = await startDevBuilder({
    root,
    write,
    quiet,
    fileSystem,
    engine,
    frameworkDir,
    preflight: runtime === 'workerd' ? devPreflight(devRuntime, limits) : undefined,
    // lock for the whole rebuild: while active the server pauses static and render via Promise gate
    onRebuildStart: () => buildStore.lock(),
    onRebuild: (state, { codeChange }) => {
      const { written, unchanged } = buildStore.publish(state.fs.files);
      if (codeChange) buildStore.bumpReload(); // content edits come from the editor — do not reload it
      plog(`static: ${written} updated, ${unchanged} cached in RAM`);
      for (const warning of state.preflight?.warnings ?? []) {
        sectionLog('preflight')(`warning [${warning.code}]: ${warning.message}`);
      }
    },
    // ALWAYS: the lock is released here, and a build error goes into status — the overlay shows it
    onRebuildEnd: ({ error }) => {
      buildStore.report('build', error);
      buildStore.unlock();
    },
  });

  // live typecheck companion: types never gate the dev loop — errors land in this log as [types]
  // and INTO STATUS, where the overlay picks them up (typecheck runs its own cycle, decoupled from builds)
  const tsWatch = typecheck ? startTypecheckWatch({ root, onResult: (errors) => buildStore.report('typescript', errors) }) : null;

  // initial tree — published in RAM before the server starts
  const first = buildStore.publish(builder.getState().fs.files);
  for (const warning of builder.getState().preflight?.warnings ?? []) {
    if (warning.code === 'DISALLOWED_PROCESS_ENV') sectionLog('preflight')(`warning [${warning.code}]: ${warning.message}`);
  }
  plog(`static: ${first.written} artifacts ready in RAM`);
  const report = renderBuildReport(builder.getState().report);
  if (report && !quiet) sectionLog('assets')(report);

  let profile;
  try {
    profile = devRuntime.openLocalDevProfile(appRoot, contentSource, clog);
  } catch (error) {
    tsWatch?.stop();
    await builder.close();
    throw error;
  }

  const sandboxMode = devRuntime.resolveDevSandboxMode({
    root: appRoot,
    contentRoot: contentSource,
    requested: sandbox,
    site,
    files: builder.getState().fs.files,
  });

  const starting = devRuntime.startDevServer({
    engine: runtime,
    port,
    buildStore,
    appRoot,
    contentRoot: contentSource,
    providersForOrigin: profile.providersForOrigin,
    contentProfile: profile.contentProfile,
    sandbox: sandboxMode,
    limits,
    log: sectionLog('runtime'),
  });
  // Handle signals while the native loader verifies and starts its first process.
  let closing;
  const bye = () => { shutdown().then(() => process.exit(0), () => process.exit(1)); };
  const shutdown = () => {
    if (closing) return closing;
    // A terminal interrupt can reach both npx and its child. Keep listening while
    // npx forwards the same signal so the profile and watchers finish closing.
    // startDevServer releases its own loader on startup failure. The caller below reports the error.
    closing = starting.then(server => server.close(), () => undefined).finally(async () => {
      tsWatch?.stop();
      try { await builder.close(); } finally { profile.release(); }
    }).finally(() => {
      process.off('SIGINT', bye);
      process.off('SIGTERM', bye);
    });
    return closing;
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);

  try {
    const server = await starting;
    const { origin } = server;
    const { keys, registry, browserLink, browserLinkPath } = profile;
    if (closing) throw new Error('Development server stopped during startup');
    const openUrl = sandboxMode ? origin : browserLink;
    if (!quiet) {
      if (sandboxMode) {
        clog(`dev: ${origin}  (application runtime: ${runtime}; offline palette sandbox)`);
        clog('hint: work inside a real site -> mosetta link https://<your-site>');
      } else {
        clog(`dev: ${origin}  (application runtime: ${runtime})`);
        clog(`workbench: ${browserLink}  (one-time login; also saved in ${browserLinkPath})`);
      }
    }
    if (open === true) openInBrowser(openUrl);
    else if (typeof open === 'function') open(openUrl);
    return { builder, buildStore, server, runtime, sandbox: sandboxMode, origin, keys, registry, browserLink, browserLinkPath, shutdown };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
