/**
 * @doc mosetta dev
 *
 * `mosetta dev [--root <dir>] [--port <n>] [--write] [--no-typecheck]` — the development server
 * of a tile palette or a site. Runs in pure JS on Node 22+/24 (`@mosetta/dev-runtime`): one port
 * serves rendered pages, tile artifacts, the content write channel the editor saves through, and
 * SSE live reload, while user tiles execute in isolated `worker_threads` enforcing strict
 * Cloudflare Workers ∩ VPS limits. Every build is all or nothing: a failed build keeps the
 * previous one serving, and the page shows the error in an overlay. A type check runs beside it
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
import { DEV_RUNTIME_ENTRY, importServer } from './serverPackage.mjs';
import { loadDevKeys, devRegistry } from './devKeys.mjs';
import { openInBrowser } from './login.mjs';
import { startTypecheckWatch } from './typecheck.mjs';
import { sectionLog, silentLog, renderBuildReport } from './log.mjs';

let cachedRuntimePromise = null;

async function loadDevRuntime() {
  if (!cachedRuntimePromise) {
    cachedRuntimePromise = importServer(DEV_RUNTIME_ENTRY, { platform: 'node' }).then(({ module }) => module);
  }
  return cachedRuntimePromise;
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
  fileSystem, engine, frameworkDir, limits,
}) {
  // NO port default here: 3000 is the DEVELOPER's port, and the human-facing default lives in
  // the CLI bin alone. Every other caller — tests, harnesses, tooling — states its port, and
  // takes a dynamic one (freePort). A library default would let any of them land on 3000 by
  // simply forgetting the field.
  if (!Number.isInteger(port)) throw new Error('startDev: an explicit port is required (the CLI default lives in bin/mosetta.mjs)');
  const clog = sectionLog('cli');
  if (await probePort(port)) {
    const stale = await fetch(`http://127.0.0.1:${port}/__mosetta_ping__`).then((r) => r.status === 204).catch(() => false);
    throw new Error(stale
      ? `port ${port} is taken by a previous mosetta dev process — close it (or pick another: --port <n>)`
      : `port ${port} is taken by another process — pick a free one: --port <n>`);
  }
  const plog = quiet ? silentLog : sectionLog('tiles');
  const origin = `http://127.0.0.1:${port}`;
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
  plog(`static: ${first.written} artifacts ready in RAM`);
  const report = renderBuildReport(builder.getState().report);
  if (report && !quiet) sectionLog('assets')(report);

  // dev is closed by default: keys always exist, the credentials registry is seeded into env
  const keys = loadDevKeys(appRoot, clog);
  const registry = devRegistry(origin, keys);

  // An explicit local profile owns its source and its private metadata. No HTTP identity header
  // is a write principal. The browser's one-use login URL stays in a private local file.
  const metadataDir = path.join(contentSource, '.mosetta', 'content-profile');
  fs.mkdirSync(metadataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(metadataDir, 0o700);
  const lockPath = path.join(metadataDir, 'writer.lock');
  const lockId = crypto.randomUUID();
  let lock;
  try {
    try { lock = fs.openSync(lockPath, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previous = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      for (const pid of [previous.pid, previous.childPid].filter((value) => Number.isSafeInteger(value) && value > 0)) {
        try { process.kill(pid, 0); throw new Error('this content root already has a managed dev writer'); }
        catch (running) { if (running.code !== 'ESRCH') throw running; }
      }
      fs.unlinkSync(lockPath);
      lock = fs.openSync(lockPath, 'wx', 0o600);
    }
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, id: lockId }));
    fs.closeSync(lock);
  } catch (error) {
    tsWatch?.stop(); builder.close(); throw error;
  }
  const browserKey = crypto.randomBytes(48).toString('hex');
  const browserLink = new URL('/__mosetta__/dev/session', origin); browserLink.searchParams.set('key', browserKey);
  const browserLinkPath = path.join(metadataDir, 'developer-login.url');
  fs.writeFileSync(browserLinkPath, browserLink.toString() + '\n', { mode: 0o600 });
  fs.chmodSync(browserLinkPath, 0o600);
  const contentProfile = { root: crypto.createHash('sha256').update(contentSource).digest('hex'), bootstrap: browserKey,
    expiresAtMs: Date.now() + 8 * 60 * 60 * 1000, stateDir: path.join(metadataDir, 'state') };
  const releaseProfile = () => {
    try { if (JSON.parse(fs.readFileSync(lockPath, 'utf8')).id === lockId) fs.unlinkSync(lockPath); } catch { /* Another process never loses its lock. */ }
    try { if (fs.readFileSync(browserLinkPath, 'utf8').trim() === browserLink.toString()) fs.unlinkSync(browserLinkPath); } catch { /* Already removed. */ }
  };

  let server;
  const cleanup = () => {
    tsWatch?.stop();
    builder.close();
    releaseProfile();
  };
  try {
    server = await devRuntime.startDevServer({
      port,
      providerOrigin: `${origin}/`,
      buildStore,
      appRoot,
      contentRoot: contentSource,
      providersJson: JSON.stringify(registry),
      contentProfile,
      limits,
      log: sectionLog('runtime'),
    });
  } catch (e) {
    cleanup();
    throw e;
  }

  if (!quiet) clog(`dev: ${origin}  (pure-JS runtime: render, static, content; strict CF ∩ VPS limits)`);
  if (!quiet) clog(`workbench: ${browserLink.toString()}  (one-time login; also saved in ${browserLinkPath})`);
  if (open === true) {
    openInBrowser(browserLink.toString());
  } else if (typeof open === 'function') {
    open(browserLink.toString());
  }

  let down = false;
  const bye = () => { shutdown().finally(() => process.exit(0)); };
  const shutdown = async () => {
    if (down) return;
    down = true;
    process.off('SIGINT', bye);
    process.off('SIGTERM', bye);
    try {
      await server.close();
    } finally {
      cleanup();
    }
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);

  return { builder, buildStore, server, origin, keys, registry, browserLink: browserLink.toString(), browserLinkPath, shutdown };
}
