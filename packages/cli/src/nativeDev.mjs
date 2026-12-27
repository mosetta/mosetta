import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { importServer } from './serverPackage.mjs';
import { startDevBuilder } from './devBuilder.mjs';
import { openInBrowser } from './login.mjs';
import { startTypecheckWatch } from './typecheck.mjs';
import { sectionLog, silentLog, renderBuildReport } from './log.mjs';

let cachedNativeDevPromise = null;

function resolveRuntimeHostDevEntry() {
  try {
    const req = createRequire(import.meta.url);
    return req.resolve('@mosetta/runtime-host/dev');
  } catch {
    // fallback: local workspace source path when @mosetta/runtime-host is not in cli dependencies
    const workspaceEntry = path.resolve(import.meta.dirname, '../../runtime-host/src/dev.ts');
    if (fs.existsSync(workspaceEntry)) return workspaceEntry;
    throw new Error('Native runtime requested (--runtime native), but @mosetta/runtime-host is not installed.');
  }
}

async function loadNativeDevModule() {
  if (!cachedNativeDevPromise) {
    const entry = resolveRuntimeHostDevEntry();
    cachedNativeDevPromise = importServer(entry, { platform: 'node' }).then(({ module, cleanup }) => {
      cleanup();
      return module;
    }).catch((error) => {
      cachedNativeDevPromise = null;
      throw error;
    });
  }
  return cachedNativeDevPromise;
}

/**
 * Thin opt-in adapter for `mosetta dev --runtime native`.
 * Node runs ONLY the esbuild file-watcher + Control Plane; browsers hit `mosetta-rt` directly.
 */
export async function startNativeDev({
  root, port, write = false, open = false, typecheck = true, quiet = false,
  fileSystem, engine, frameworkDir, env = process.env,
}) {
  const clog = quiet ? silentLog : sectionLog('cli');
  const plog = quiet ? silentLog : sectionLog('tiles');
  const nativeDevMod = await loadNativeDevModule();

  let nativeHandle = null;
  let tsWatch = null;

  const builder = await startDevBuilder({
    root,
    write,
    quiet,
    fileSystem,
    engine,
    frameworkDir,
    onRebuild: async (state, { codeChange }) => {
      if (!nativeHandle) return;
      const sync = await nativeHandle.syncBuild(state.fs.files, { ok: true, buildError: null });
      plog(`native hot reload: v${sync.version} in ${sync.deployMs}ms (${sync.uploaded} updated, ${sync.unchanged} cached${codeChange ? '' : ', content'})`);
    },
    onRebuildEnd: async ({ ok, error }) => {
      if (!nativeHandle || ok) return;
      await nativeHandle.reportStatus({ ok: false, buildError: error });
    },
  });

  try {
    nativeHandle = await nativeDevMod.startNativeDevRuntime({
      port,
      internalPort: 0,
      env,
    });
    const initial = await nativeHandle.syncBuild(builder.getState().fs.files, { ok: true, buildError: null });
    plog(`native: ${initial.uploaded} artifacts deployed to mosetta-rt in ${initial.deployMs}ms`);
    const report = renderBuildReport(builder.getState().report);
    if (report && !quiet) sectionLog('assets')(report);

    tsWatch = typecheck
      ? startTypecheckWatch({
        root,
        onResult: (errors) => {
          void nativeHandle?.reportStatus({ typescriptError: errors || null }).catch(() => undefined);
        },
      })
      : null;
  } catch (error) {
    tsWatch?.stop();
    await builder.close();
    await nativeHandle?.close();
    throw error;
  }

  let closing = null;
  const shutdown = () => {
    if (closing) return closing;
    closing = Promise.resolve()
      .then(() => tsWatch?.stop())
      .then(() => builder.close())
      .finally(() => nativeHandle?.close())
      .finally(() => {
        process.off('SIGINT', bye);
        process.off('SIGTERM', bye);
      });
    return closing;
  };
  const bye = () => {
    shutdown().then(() => process.exit(0), () => process.exit(1));
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);

  const { origin } = nativeHandle;
  if (!quiet) {
    clog(`dev: ${origin}  (application runtime: native mosetta-rt pid=${nativeHandle.pid}; 0 data-plane bytes via Node)`);
  }
  if (open === true) openInBrowser(origin);
  else if (typeof open === 'function') open(origin);

  return {
    builder,
    server: nativeHandle,
    runtime: 'native',
    sandbox: false,
    origin,
    shutdown,
  };
}
