/**
 * @doc mosetta dev
 *
 * `mosetta dev [--root <dir>] [--port <n>] [--site <url>] [--sandbox | --no-sandbox] [--offline] [--runtime auto|workerd|node|native] [--write] [--no-typecheck]` — the development server
 * of a tile palette or a site. When `--site <url>` is passed (or `.mosetta/publish.json` links a
 * remote site URL), it launches a safe local twin of that site: remote pre-built palettes
 * (including `@mosetta/editor`) are verified and cached by SHA-256 in `~/.mosetta/cache/` for fast
 * offline restarts, your local palette overrides the remote version (`local > remote`) with live
 * reload, pages and prefabs are loaded as a read-only local snapshot, media is read-through cached,
 * and SQLite plus secrets stay strictly local. When unlinked and without an explicit local
 * `@mosetta/editor` or `pages/workbench/page.json` (or when `--sandbox` is passed), it opens an
 * offline palette sandbox at `http://localhost:3000` with zero sign-in, live SSR + hydration,
 * `.editor.tsx` / schema inspector, local SQLite server actions, and local `devSecrets`. Node
 * serves rendered pages, tile artifacts, content and SSE live reload on one port. The default
 * `auto` uses workerd on supported hosts and Node worker threads elsewhere, including Windows.
 * `--runtime` takes precedence over `MOSETTA_DEV_RUNTIME`. The Node engine is for trusted local
 * code. A missing or invalid workerd executable stops startup. A failed build keeps the previous
 * one serving, and the page shows the error in an overlay. A type check runs beside it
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
import { startDevBuilder } from './devBuilder.mjs';
import { devPreflight } from './devPreflight.mjs';
import { startNativeDev } from './nativeDev.mjs';
import { DEV_RUNTIME_ENTRY, importServer } from './serverPackage.mjs';
import { openInBrowser, tokenFor } from './login.mjs';
import { resolveLinkedSiteTarget } from './siteUrl.mjs';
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

function readLocalPackageName(appRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
    return typeof pkg?.name === 'string' && pkg.name.trim() ? pkg.name.trim() : null;
  } catch {
    return null;
  }
}

async function resolveTwinToken(linkedSite, { token, allowedTokenOrigins, env, dir, fetchImpl }) {
  if (token) {
    const origins = allowedTokenOrigins ?? [linkedSite.cabinet, linkedSite.api, linkedSite.siteOrigin].filter(Boolean);
    return { token, allowedTokenOrigins: origins };
  }
  if (!linkedSite.cabinet) return { token: null, allowedTokenOrigins: allowedTokenOrigins ?? [] };
  try {
    const held = await tokenFor(linkedSite.cabinet, {
      env,
      ...(dir ? { dir } : {}),
      fetchImpl,
      destination: linkedSite.api ?? linkedSite.cabinet,
    });
    if (held) {
      return {
        token: held.token,
        allowedTokenOrigins: allowedTokenOrigins ?? held.destinations ?? [linkedSite.cabinet, ...(linkedSite.api ? [linkedSite.api] : [])],
      };
    }
  } catch {
    // safe: unauthenticated or offline session falls back to public/cached twin sync
  }
  return { token: null, allowedTokenOrigins: allowedTokenOrigins ?? [] };
}

export async function startDev({
  root, port, write = false, open = false, typecheck = true, quiet = false, contentRoot,
  sandbox = 'auto', site, target = 'default', cabinet, api, offline = false, remoteWrite = false, localDb = false, cacheDir,
  token, allowedTokenOrigins, fetchImpl = fetch, env = process.env, configDir,
  fileSystem, engine, frameworkDir, limits, runtime: requested = process.env.MOSETTA_DEV_RUNTIME ?? 'auto',
}) {
  // NO port default here: 3000 is the DEVELOPER's port, and the human-facing default lives in
  // the CLI bin alone. Every other caller — tests, harnesses, tooling — states its port, and
  // takes a dynamic one (freePort). A library default would let any of them land on 3000 by
  // simply forgetting the field.
  if (!Number.isInteger(port)) throw new Error('startDev: an explicit port is required (the CLI default lives in bin/mosetta.mjs)');
  const clog = sectionLog('cli');
  if (!['auto', 'workerd', 'node', 'native'].includes(requested)) throw new Error('Expected --runtime workerd, node, native or auto');
  if (requested === 'native') {
    return startNativeDev({
      root, port, write, open, typecheck, quiet, fileSystem, engine, frameworkDir, env,
    });
  }
  const devRuntime = await loadDevRuntime();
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

  const twinLog = quiet ? silentLog : sectionLog('twin');
  let syncedTwin = null;
  let twinRuntime = null;
  if (!sandboxMode) {
    const linkedSite = resolveLinkedSiteTarget(appRoot, { site, target, cabinet, api });
    if (linkedSite) {
      try {
        const auth = await resolveTwinToken(linkedSite, { token, allowedTokenOrigins, env, dir: configDir, fetchImpl });
        syncedTwin = await devRuntime.syncLocalSiteTwin({
          appRoot,
          siteOrigin: linkedSite.siteOrigin,
          subdomain: linkedSite.subdomain,
          cabinetOrigin: linkedSite.cabinet,
          apiOrigin: linkedSite.api,
          codeOrigin: linkedSite.codeOrigin,
          token: auth.token,
          allowedTokenOrigins: auth.allowedTokenOrigins,
          localFiles: builder.getState().fs.files,
          cacheDir,
          offline,
          remoteWrite,
          localDb,
          fetchImpl,
          log: twinLog,
        });
        const localPkg = readLocalPackageName(appRoot);
        twinRuntime = new devRuntime.DevTwinRuntime(syncedTwin, {
          fetchImpl,
          localPackages: localPkg ? [localPkg] : [],
          remoteWrite,
          localDb,
        });
      } catch (error) {
        tsWatch?.stop();
        await builder.close();
        profile.release();
        throw error;
      }
    }
  }

  const starting = devRuntime.startDevServer({
    engine: runtime,
    port,
    buildStore,
    appRoot,
    contentRoot: contentSource,
    providersForOrigin: profile.providersForOrigin,
    contentProfile: profile.contentProfile,
    sandbox: sandboxMode,
    ...(twinRuntime ? { twin: twinRuntime } : {}),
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
      } else if (syncedTwin) {
        if (syncedTwin.remoteWrite && !syncedTwin.offline) {
          clog(`⚠️  REMOTE WRITE ENABLED against ${syncedTwin.snapshot.siteOrigin} — mutations allowed strictly within token ∩ RBAC`);
        }
        clog(`dev: ${origin}  (application runtime: ${runtime}; local site twin of ${syncedTwin.snapshot.siteOrigin}${syncedTwin.offline ? ' [offline cache]' : ''})`);
        const dbSummary = syncedTwin.localDb || syncedTwin.offline
          ? 'local SQLite (--local-db/offline)'
          : (syncedTwin.remoteWrite ? 'remote palette DB (read-write)' : 'remote palette DB (*.read guard; pass --remote-write or --local-db)');
        clog(`twin: ${syncedTwin.releases.length} remote palette(s) cached in ${syncedTwin.cacheDir}; local > remote override active; DB: ${dbSummary}; secrets strictly local`);
        for (const hint of syncedTwin.secretHints) clog(hint);
        clog(`workbench: ${browserLink}  (one-time login; also saved in ${browserLinkPath})`);
      } else {
        clog(`dev: ${origin}  (application runtime: ${runtime})`);
        clog(`workbench: ${browserLink}  (one-time login; also saved in ${browserLinkPath})`);
      }
    }
    if (open === true) openInBrowser(openUrl);
    else if (typeof open === 'function') open(openUrl);
    return {
      builder, buildStore, server, runtime, sandbox: sandboxMode,
      ...(syncedTwin ? { twin: syncedTwin } : {}),
      origin, keys, registry, browserLink, browserLinkPath, shutdown,
    };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
