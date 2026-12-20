/**
 * @doc mosetta dev
 *
 * `mosetta dev [--root <dir>] [--port <n>] [--runtime workerd|node] [--write] [--no-typecheck]` — the development server
 * of a tile palette or a site. Node serves rendered pages, tile artifacts, content and SSE live
 * reload on one port. Application code runs in workerd by default. Choose `--runtime node` or
 * `MOSETTA_DEV_RUNTIME=node` to run it in Node worker threads. A missing or invalid workerd
 * executable stops startup. A failed build keeps the previous one serving, and the page shows
 * the error in an overlay. A type check runs beside it
 * (`tsc --watch`), its errors shown in the same overlay; `--no-typecheck` turns it off. `--write`
 * mirrors the build to `<root>/dist` for inspection.
 */

/**
 * @pitfall The port is already taken
 *
 * A busy port means another `mosetta dev` or local server is already listening on it. Stop the
 * old one, or pick another port with `--port`.
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { startDevBuilder } from './devBuilder.mjs';
import { devPreflight } from './devPreflight.mjs';
import { DEV_RUNTIME_ENTRY, importServer } from './serverPackage.mjs';
import { loadDevKeys, devRegistry } from './devKeys.mjs';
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

// Keep native runtime resources beside the installed package, outside the temporary dev bundle.
async function devExecutor(runtime) {
  if (runtime === 'node') return {};
  if (runtime !== 'workerd') throw new Error('Expected --runtime workerd or --runtime node');
  const { createMosettaLoader, createPublicFetch } = await import('@mosetta/node-host');
  return {
    createLoader: createMosettaLoader,
    publicFetch: createPublicFetch(),
  };
}

export async function importLocalSite(root, filename) {
  const runtime = await loadDevRuntime();
  return runtime.importDevSiteArchive(root, filename);
}

function probePort(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (busy) => {
      socket.destroy();
      resolve(busy);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

export async function startDev({
  root, port, write = false, open = false, typecheck = true, quiet = false, contentRoot,
  fileSystem, engine, frameworkDir, limits, runtime = process.env.MOSETTA_DEV_RUNTIME ?? 'workerd',
}) {
  // NO port default here: 3000 is the DEVELOPER's port, and the human-facing default lives in
  // the CLI bin alone. Every other caller — tests, harnesses, tooling — states its port, and
  // takes a dynamic one (freePort). A library default would let any of them land on 3000 by
  // simply forgetting the field.
  if (!Number.isInteger(port)) throw new Error('startDev: an explicit port is required (the CLI default lives in bin/mosetta.mjs)');
  const clog = sectionLog('cli');
  if (port && await probePort(port)) {
    const stale = await fetch(`http://127.0.0.1:${port}/__mosetta_ping__`).then((r) => r.status === 204).catch(() => false);
    throw new Error(stale
      ? `port ${port} is taken by a previous mosetta dev process — close it (or pick another: --port <n>)`
      : `port ${port} is taken by another process — pick a free one: --port <n>`);
  }
  const executor = await devExecutor(runtime);
  const plog = quiet ? silentLog : sectionLog('tiles');
  const appRoot = fs.realpathSync(root);
  // where content writes land: the app's source folders by default; tests substitute a temp
  // dir so writes don't mutate the fixture
  const contentSource = contentRoot ? fs.realpathSync(contentRoot) : appRoot;
  const devRuntime = await loadDevRuntime();
  const buildStore = devRuntime.createMemoryBuildStore();
  // content bindings point at specific folders — they must exist even if the app has not created them yet
  // media: pictures uploaded from the workbench — the dev's stand-in for the CDN folder
  for (const dir of ['pages', 'prefabs', 'media']) fs.mkdirSync(path.join(contentSource, dir), { recursive: true });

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

  // dev is closed by default: keys always exist, the credentials registry is seeded into env
  const keys = loadDevKeys(appRoot, clog);

  // An explicit local profile owns its source and its private metadata. No HTTP identity header
  // is a write principal. The browser's one-use login URL stays in a private local file.
  let writer;
  try {
    writer = devRuntime.acquireDevProfileWriter(contentSource);
  } catch (error) {
    tsWatch?.stop();
    builder.close();
    throw error;
  }
  const metadataDir = writer.directory;
  const browserKey = crypto.randomBytes(48).toString('hex');
  let browserLink, registry;
  const browserLinkPath = path.join(metadataDir, 'developer-login.url');
  function providersForOrigin(origin) {
    registry = devRegistry(origin, keys);
    browserLink = new URL('/__mosetta__/dev/session', origin);
    browserLink.searchParams.set('key', browserKey);
    fs.writeFileSync(browserLinkPath, browserLink.toString() + '\n', { mode: 0o600 });
    fs.chmodSync(browserLinkPath, 0o600);
    return JSON.stringify(registry);
  }
  const contentProfile = { root: crypto.createHash('sha256').update(contentSource).digest('hex'), bootstrap: browserKey,
    expiresAtMs: Date.now() + 8 * 60 * 60 * 1000, stateDir: path.join(metadataDir, 'state') };
  const releaseProfile = () => {
    writer.release();
    try { if (browserLink && fs.readFileSync(browserLinkPath, 'utf8').trim() === browserLink.toString()) fs.unlinkSync(browserLinkPath); } catch { /* Already removed. */ }
  };

  const starting = devRuntime.startDevServer({
    ...executor,
    port,
    buildStore,
    appRoot,
    contentRoot: contentSource,
    providersForOrigin,
    contentProfile,
    limits,
    log: sectionLog('runtime'),
  });
  // Handle signals while the native loader verifies and starts its first process.
  let closing;
  const bye = () => { shutdown().then(() => process.exit(0), () => process.exit(1)); };
  const shutdown = () => {
    if (closing) return closing;
    process.off('SIGINT', bye);
    process.off('SIGTERM', bye);
    // startDevServer releases its own loader on startup failure. The caller below reports the error.
    closing = starting.then(server => server.close(), () => undefined).finally(async () => {
      tsWatch?.stop();
      try { await builder.close(); } finally { releaseProfile(); }
    });
    return closing;
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);

  try {
    const server = await starting;
    const { origin } = server;
    if (closing) throw new Error('Development server stopped during startup');
    if (!quiet) clog(`dev: ${origin}  (application runtime: ${runtime})`);
    if (!quiet) clog(`workbench: ${browserLink.toString()}  (one-time login; also saved in ${browserLinkPath})`);
    if (open === true) openInBrowser(browserLink.toString());
    else if (typeof open === 'function') open(browserLink.toString());
    return { builder, buildStore, server, runtime, origin, keys, registry, browserLink: browserLink.toString(), browserLinkPath, shutdown };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
