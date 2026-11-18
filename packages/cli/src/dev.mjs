/**
 * @doc mosetta dev
 *
 * `mosetta dev [--root <dir>] [--port <n>] [--write] [--no-typecheck]` — the development server
 * of a tile palette or a site. One process owns one port: the factory runs in workerd and serves
 * the rendered pages, the tile artifacts, the content write channel the editor saves through and
 * live reload; node only builds, watches the files and writes generations of the build to disk —
 * it opens no socket. Every build is all or nothing: a failed build keeps the previous one
 * serving, and the page shows the error in an overlay. A type check runs beside it (`tsc --watch`),
 * its errors shown in the same overlay; `--no-typecheck` turns it off. `--write` mirrors the build
 * to `<root>/dist` for inspection.
 */

/**
 * @pitfall The port is already taken
 *
 * A busy port is almost always a workerd left over from a previous run. The server says so at
 * start instead of waiting for a readiness that never comes: stop the old one, or pick another
 * port with `--port`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startDevBuilder } from './devBuilder.mjs';
import { buildRenderWorker } from './buildWorker.mjs';
import { resolveWorkerdBin, writeWorkerdConfig, spawnWorkerd, killWorkerd, probePort } from './workerd.mjs';
import { createStaticDir } from './devStaticDir.mjs';
import { loadDevKeys, devRegistry } from './devKeys.mjs';
import { startTypecheckWatch } from './typecheck.mjs';
import { sectionLog, silentLog, renderBuildReport } from './log.mjs';

// Dev orchestration: ONE process owns the network.
//
//   workerd (:port) — render, static assets (disk service over the generations dir), the content
//                     channel (writable disk services on pages/ and prefabs/) and SSE reload
//   node            — builds, watches files, writes generations. OPENS NO SOCKETS.
//
// The dev environment is exposed via a tunnel (cloudflared/ngrok) so code on the developer's
// machine joins the prod app as a regular provider — a single address gets tunneled. There used
// to be two ports, then node stayed on loopback only for disk writes; now the worker can write
// too (`disk (writable = true)`), so the node server is gone entirely.
//
// Coordination between them is FILE-based, in the generations dir: `lock` (build in progress),
// `current` (generation pointer), `reload` (counter, bumped only on CODE edits). The worker polls
// them, node only writes — there is no back channel.
export async function startDev({
  root, port, write = false, typecheck = true, quiet = false, contentRoot,
  fileSystem, engine, frameworkDir,
}) {
  // NO port default here: 3000 is the DEVELOPER's port, and the human-facing default lives in
  // the CLI bin alone. Every other caller — tests, harnesses, tooling — states its port, and
  // takes a dynamic one (freePort). A library default would let any of them land on 3000 by
  // simply forgetting the field.
  if (!Number.isInteger(port)) throw new Error('startDev: an explicit port is required (the CLI default lives in bin/mosetta.mjs)');
  // quiet (tests): mute summaries — [assets], static counters, the dev address; warnings
  // ([cli] warnings, [workerd], [esbuild]) stay loud
  const clog = sectionLog('cli');
  // port busy — almost always a workerd copy that survived a previous run. Saying so directly
  // is cheaper than leaving the user with a bare "readiness timed out"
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
  const staticDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-static-')));
  const store = createStaticDir(staticDir);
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
    // lock for the whole rebuild: while the file exists the worker serves neither static nor render
    onRebuildStart: () => store.lock(),
    onRebuild: (state, { codeChange }) => {
      const { written, linked } = store.publish(state.fs.files);
      if (codeChange) store.bumpReload(); // content edits come from the editor — do not reload it
      plog(`static: ${written} written, ${linked} linked`);
    },
    // ALWAYS: the lock is released here, and a build error goes into status — the overlay shows it
    onRebuildEnd: ({ error }) => {
      store.report('build', error);
      store.unlock();
    },
  });

  // live typecheck companion: types never gate the dev loop — errors land in this log as [types]
  // and INTO STATUS, where the overlay picks them up (typecheck runs its own cycle, decoupled from builds)
  const tsWatch = typecheck ? startTypecheckWatch({ root, onResult: (errors) => store.report('typescript', errors) }) : null;

  // initial tree — before the worker starts: it resolves its directory at startup
  const first = store.publish(builder.getState().fs.files);
  plog(`static: ${first.written} written`);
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
    tsWatch?.stop(); builder.close(); fs.rmSync(staticDir, { recursive: true, force: true }); throw error;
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

  let dir; let configPath;
  try {
    const workerCode = await buildRenderWorker({ mode: 'development', dev: true });
    ({ dir, configPath } = writeWorkerdConfig({
    workerCode,
    port,
    // the provider for both browser and runner is the worker ITSELF (one origin, no cross-origin)
    providerOrigin: `${origin}/`,
    staticDir,
    appRoot,
    contentRoot: contentSource,
    providersJson: JSON.stringify(registry),
    contentProfile,
    }));
  } catch (error) {
    releaseProfile(); tsWatch?.stop(); builder.close(); fs.rmSync(staticDir, { recursive: true, force: true }); throw error;
  }

  const binPath = resolveWorkerdBin();
  let child;
  const cleanup = (release = true) => {
    tsWatch?.stop();
    builder.close();
    if (release) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(staticDir, { recursive: true, force: true });
      releaseProfile();
    }
  };
  try {
    child = await spawnWorkerd({ binPath, configPath, port, log: sectionLog('workerd') });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, childPid: child.pid, id: lockId }), { mode: 0o600 });
  } catch (e) {
    cleanup(await killWorkerd(child));
    throw e;
  }

  if (!quiet) clog(`dev: ${origin}  (single port: render, static, content; node holds no sockets)`);
  if (!quiet) clog(`developer access: open the local URL kept in ${browserLinkPath}`);

  let down = false;
  // GUARANTEED kill: SIGTERM → wait → SIGKILL. A surviving workerd holds the port and the next
  // `mosetta dev` fails to start; so exiting waits for the child to actually die.
  const shutdown = async () => {
    if (down) return;
    down = true;
    const dead = await killWorkerd(child);
    if (!dead) clog(`workerd (pid ${child.pid}) did not exit — port ${port} may stay taken`);
    cleanup(dead);
  };
  const bye = () => { shutdown().finally(() => process.exit(0)); };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
  // last safety net: synchronous SIGKILL on process exit — this also covers crashes where the
  // async shutdown never gets to finish
  process.on('exit', () => {
    try { if (child.exitCode === null && child.signalCode === null) process.kill(child.pid, 'SIGKILL'); } catch { /* ignore */ }
  });
  child.on('exit', (code, signal) => {
    if (!down) clog(`workerd exited (code=${code} signal=${signal})`);
  });

  return { builder, child, dir, origin, staticDir, keys, registry, browserLinkPath, shutdown };
}
