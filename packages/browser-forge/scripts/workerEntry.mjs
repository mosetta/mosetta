// Web Worker entry point bundled by scripts/buildAssets.mjs into `worker.bundle.mjs`.
// Runs `@mosetta/build` (`@rollup/browser` + `esbuild-wasm` with dedicated worker), warm
// `PaletteTypeChecker`, `PackageStore` (Cache API), and sandboxed `evaluate()` over MessagePort.
import { rollup } from '@rollup/browser';
import * as esbuild from 'esbuild-wasm/esm/browser.min.js';
import { build, INERT_BUILD_CONFIG } from '../../build/src/build.mjs';
import { ArtifactCache } from '../../build/src/artifactCache.mjs';
import { FRAMEWORK_RESOLUTIONS, PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { BUILD_CONFIG_FILE, scanCatalog } from '../../build/src/scanner.mjs';
import { gunzip, parseTar } from '@mosetta/tar';
import { parseLockPackages } from '../src/lockResolver.ts';
import { MutableMemoryFileSystem } from '../src/mutableMemoryFileSystem.ts';
import { path } from '../src/nodeApiBrowser.ts';
import { PackageStore } from '../src/packageStore.ts';
import { createPortEvaluate } from '../src/sandboxEvaluate.ts';
import { PaletteTypeChecker } from '../src/tsLanguageService.ts';

const ROOT = '/palette';
const LIB_DIR = '/ts-lib';
const TYPES_DIR = '/palette/node_modules/@types';

const encoder = new TextEncoder();

let engine = null;
let tsMod = null;
let evaluateFn = null;
let fs = null;
let artifactCache = null;
let packageStore = null;
let checker = null;
let lastLock = null;
let lastResolver = null;
let tsLibsLoaded = false;
let tarballTemplate = '';

function makeTarballUrl(name, version) {
  return tarballTemplate
    .replace('__PKG__', encodeURIComponent(name))
    .replace('__VER__', encodeURIComponent(version));
}

async function initWorker(payload, port) {
  if (!engine) {
    // Dedicated nested worker avoids Chrome's 4ms timer clamping on Go Wasm scheduling
    await esbuild.initialize({ wasmURL: payload.esbuildWasmUrl, worker: true });
    engine = {
      rollup,
      transform: (code, options) => esbuild.transform(code, options),
      bundle: (options) => esbuild.build(options),
    };
  }
  if (!tsMod && payload.typescriptUrl) {
    const imported = await import(/* @vite-ignore */ payload.typescriptUrl);
    tsMod = imported.default ?? imported;
  }
  if (port) {
    evaluateFn = createPortEvaluate(port);
  }
  if (!fs) {
    fs = new MutableMemoryFileSystem();
    artifactCache = new ArtifactCache(fs);
  }
  tarballTemplate = payload.tarballUrlTemplate;
  const cache = typeof caches !== 'undefined' && payload.cacheName
    ? await caches.open(payload.cacheName)
    : null;
  packageStore = new PackageStore({
    cache,
    tarballUrl: makeTarballUrl,
    frameworkBundleUrl: payload.frameworkBundleUrl ?? null,
  });
  if (!tsLibsLoaded && payload.tsLibsUrl) {
    const res = await fetch(payload.tsLibsUrl);
    if (res.ok) {
      const tarBytes = await gunzip(new Uint8Array(await res.arrayBuffer()));
      for (const entry of parseTar(tarBytes)) {
        if (!entry.name || entry.name.endsWith('/')) continue;
        fs.set(path.join(LIB_DIR, entry.name), entry.data);
      }
      tsLibsLoaded = true;
    }
  }
  return { ok: true };
}

function frameworkDirOf(lockPackages) {
  const buildPkg = lockPackages.find((p) => p.name === '@mosetta/build');
  return buildPkg ? path.join(ROOT, buildPkg.dirRel) : ROOT;
}

/**
 * Populates `catalog.framework` (`FRAMEWORK_RESOLUTIONS`) purely from the hydrated virtual FS,
 * without Node `createRequire`, so loaders, bootstrap and default SSR facets resolve identically
 * to `@mosetta/build/node`.
 */
function resolveVirtualFramework(fileSystem, catalog, frameworkDir, lockPackages) {
  const bootstrapResolver = new PackagesResolver({ fileSystem, catalog });
  const framework = {};
  for (const spec of FRAMEWORK_RESOLUTIONS) {
    try {
      framework[spec] = bootstrapResolver.resolve(spec, frameworkDir, ['import']);
      continue;
    } catch {
      // fall back to resolving directly from the lock package dir in the virtual FS
    }
    const parts = spec.split('/');
    const pkgName = spec.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
    const subPath = spec.slice(pkgName.length).replace(/^\/+/, '');
    const match = lockPackages.find((p) => p.name === pkgName);
    if (!match) continue;
    const pkgDir = path.join(ROOT, match.dirRel);
    if (subPath) {
      const direct = path.join(pkgDir, subPath);
      if (fileSystem.exists(direct)) {
        framework[spec] = direct;
        continue;
      }
    }
    try {
      framework[spec] = bootstrapResolver.resolve(spec, pkgDir, ['import']);
    } catch {
      // leave unresolved if optional for this palette
    }
  }
  return framework;
}

async function buildPalette(payload) {
  const started = performance.now();
  const files = payload.files ?? {};
  if (files[BUILD_CONFIG_FILE] !== undefined) {
    return {
      ok: false,
      stage: 'lock',
      output: `palette uses custom ${BUILD_CONFIG_FILE} — deferring build to container`,
      times: { totalMs: +(performance.now() - started).toFixed(1) },
    };
  }
  const lockYaml = files['pnpm-lock.yaml'];
  if (!lockYaml) {
    return {
      ok: false,
      stage: 'lock',
      output: 'palette snapshot has no pnpm-lock.yaml',
      times: { totalMs: +(performance.now() - started).toFixed(1) },
    };
  }

  const diff = fs.syncPrefix(ROOT, files);
  const lockPackages = parseLockPackages(lockYaml);

  const tHydrate = performance.now();
  const hydration = await packageStore.hydratePackages(fs, ROOT, lockPackages, {
    frameworkBundleUrl: payload.frameworkBundleUrl ?? null,
  });
  const hydrateMs = +(performance.now() - tHydrate).toFixed(1);

  const lockChanged = lockYaml !== lastLock;
  const mode = payload.mode === 'development' ? 'development' : 'production';
  const frameworkDir = frameworkDirOf(lockPackages);

  if (lockChanged || !lastResolver) {
    const catalog = scanCatalog({
      fileSystem: fs,
      root: ROOT,
      frameworkDir,
      includeDev: mode !== 'production',
      log: () => {},
    });
    const framework = resolveVirtualFramework(fs, catalog, frameworkDir, lockPackages);
    lastResolver = new PackagesResolver({ fileSystem: fs, catalog: { ...catalog, framework } });
    lastLock = lockYaml;
    if (checker) {
      checker.dispose();
      checker = null;
    }
  }

  // 1. Typecheck via warm TypeScript Language Service
  let typecheckMs = 0;
  let typeOutput = '';
  if (tsMod) {
    if (!checker) {
      checker = new PaletteTypeChecker({
        ts: tsMod,
        fs,
        root: ROOT,
        resolver: lastResolver,
        libDir: LIB_DIR,
        typesDir: TYPES_DIR,
      });
    }
    // Check changed files first on warm edits, full palette on cold start or lock changes
    const changedTs = [...diff.added, ...diff.updated].filter((f) => /\.(?:ts|tsx)$/.test(f));
    const tc = lockChanged || !changedTs.length ? checker.check(null) : checker.check(changedTs);
    typecheckMs = tc.ms;
    if (!tc.ok) {
      return {
        ok: false,
        stage: 'typecheck',
        output: checker.formatText(tc.diagnostics),
        diagnostics: tc.diagnostics,
        hydration,
        times: { hydrateMs, typecheckMs, totalMs: +(performance.now() - started).toFixed(1) },
      };
    }
    typeOutput = '';
  }

  // 2. Build via @mosetta/build + ArtifactCache + null-origin sandboxed evaluate()
  const tBuild = performance.now();
  const lines = [];
  const released = Array.isArray(payload.released) ? new Set(payload.released) : null;
  let built;
  try {
    built = await build(ROOT, {
      mode,
      log: (line) => lines.push(String(line)),
      fileSystem: fs,
      resolver: lastResolver,
      engine,
      frameworkDir,
      buildConfig: INERT_BUILD_CONFIG,
      cache: artifactCache,
      evaluate: evaluateFn,
      released,
    });
  } catch (e) {
    return {
      ok: false,
      stage: 'build',
      output: `${lines.join('\n')}\n${String(e?.stack ?? e?.message ?? e)}`.trim(),
      hydration,
      times: {
        hydrateMs,
        typecheckMs,
        buildMs: +(performance.now() - tBuild).toFixed(1),
        totalMs: +(performance.now() - started).toFixed(1),
      },
    };
  }
  const buildMs = +(performance.now() - tBuild).toFixed(1);

  const emitted = payload.check
    ? []
    : [...built.fs.files.entries()]
      .filter(([name]) => !name.startsWith('public/pages/'))
      .map(([name, value]) => ({
        path: name,
        data: typeof value === 'string' ? encoder.encode(value) : new Uint8Array(value),
      }));

  return {
    ok: true,
    output: [typeOutput, ...lines].filter(Boolean).join('\n'),
    files: emitted,
    hydration,
    times: {
      hydrateMs,
      typecheckMs,
      buildMs,
      totalMs: +(performance.now() - started).toFixed(1),
    },
  };
}

self.onmessage = async (event) => {
  const { id, op, payload, port } = event.data;
  try {
    let result;
    if (op === 'init') result = await initWorker(payload, port);
    else if (op === 'buildPalette') result = await buildPalette(payload);
    else throw new Error(`browser forge worker: unknown op "${op}"`);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.stack ?? err?.message ?? err) });
  }
};
