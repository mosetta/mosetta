import { path } from './nodeApi.mjs';
import { fullModuleName } from './moduleName.mjs';
import { portResolveEsbuild } from './plugins/portResolveEsbuild.mjs';
import { monolithCompat, monolithCompatOptions } from './plugins/monolithCompat.mjs';
import { MONOLITH_CONDITIONS } from './conditions.mjs';
import { mtimeStamp } from './artifactCache.mjs';

// Private monoliths are built by esbuild (self-contained ESM, everything inside), but it no
// longer resolves BY ITSELF — all I/O goes through the port via `portResolveEsbuild`, and the
// engine itself is injected from outside (`engine.bundle`). `absWorkingDir` is pinned to the
// distributive root: esbuild bakes the path into module identity (`__commonJS` keys, comments),
// and without pinning the shape depends on the working directory — engines diverge and the
// build stops being reproducible.
// `frameworkDir` — the directory GENERATED facets resolve their imports from (the default
// router and ssr are built from string sources, which import `@distrojs/router`,
// `@distrojs/server` and react). It used to be derived from `import.meta.url` — and that broke
// exactly like the `fileSystem`/`engine` defaults did: the binding came from the CODE's location
// instead of being supplied from outside, and did not survive bundling into an isolate.
const portOptions = (fileSystem, resolver, sourceBase, frameworkDir, wasmAssets = null, watched = null) => ({
  plugins: [
    ...(wasmAssets ? [wasmAssetsPlugin(resolver, frameworkDir, wasmAssets)] : []),
    // workerd compatibility — BEFORE the port resolver: package substitutions and onLoad patches
    // must fire before the port resolves/reads the files itself
    monolithCompat(fileSystem, resolver),
    portResolveEsbuild(fileSystem, resolver, frameworkDir, MONOLITH_CONDITIONS, watched),
  ],
  ...monolithCompatOptions(),
  ...(sourceBase ? { absWorkingDir: sourceBase } : {}),
});

// Wasm assets of a server facet: a `*.wasm` import is NOT bundled — runtime wasm compilation is
// forbidden in workerd, an engine can only exist as a declared bundle module. The import
// resolves to a file, the file travels as an asset next to the monolith (and into
// descriptor.assets — the runner puts it into the bundle as `{ wasm }`), while the code keeps
// `./<name>.wasm` — exactly the specifier the runner will declare the module under. Placed
// FIRST in the chain: otherwise the port resolver would resolve .wasm to a path and esbuild
// would try to read it as js.
function wasmAssetsPlugin(resolver, frameworkDir, collected) {
  return {
    name: 'distrojs-wasm-assets',
    setup(build) {
      build.onResolve({ filter: /\.wasm$/ }, (args) => {
        const fromDir = args.resolveDir || frameworkDir;
        const file = resolver.resolve(args.path, fromDir, MONOLITH_CONDITIONS);
        const name = file.slice(file.lastIndexOf('/') + 1);
        const known = collected.get(name);
        if (known && known !== file) {
          throw new Error(`wasm assets with the same name: ${name} (${known} and ${file})`);
        }
        collected.set(name, file);
        return { path: `./${name}`, external: true };
      });
    },
  };
}

// server artifacts get EXTERNAL maps in every mode: they live in a private store, so
// the map sits right next to them (writeJs appends the co-located sourceMappingURL). esbuild with
// write:false emits two virtual files — pick them apart. `outdir` only shapes the virtual paths.
const SOURCEMAP = { sourcemap: 'external', outdir: '.' };
const pickOutputs = (result) => ({
  jsCode: result.outputFiles.find((f) => !f.path.endsWith('.map')).text,
  map: result.outputFiles.find((f) => f.path.endsWith('.map'))?.text ?? null,
});

// Build a server-action module into a SELF-CONTAINED monolith. Unlike client modules
// (Rollup → SystemJS, deps externalized for singleton sharing), a server module runs alone in a Worker
// Loader isolate — no sharing concern — so we bundle EVERYTHING in (`external: []`) into one ESM. Web
// API only (`platform: 'neutral'`) → runs unchanged in the workerd isolate. The coder authors
// `export default defineServerActionsModule({ services })`; the monolith re-exports `module`,
// which the static Worker-Loader glue imports.
// user hook: transforms the composed esbuild options of a server-side monolith build
function applyServerHook(buildConfig, options, target, mode) {
  return buildConfig?.serverEsbuild?.(options, { target, mode }) ?? options;
}

export async function buildServerModule(fileSystem, { file, name, type, namespace, version }, { resolver, mode = 'development', buildConfig = null, engine, sourceBase, frameworkDir } = {}) {
  const full = fullModuleName({ namespace, type, name, version });
  const wasmAssets = new Map(); // asset name -> absolute source file
  const watched = new Set(); // the monolith's source graph — for invalidation and watching
  const result = await engine.bundle(applyServerHook(buildConfig, {
    ...portOptions(fileSystem, resolver, sourceBase, frameworkDir, wasmAssets, watched),
    entryPoints: [file],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    write: false,
    minify: mode === 'production',
    logLevel: 'silent', // the caller reports a concise warn-skip on failure; suppress esbuild's own dump
    ...SOURCEMAP,
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true, jsx: 'automatic' } },
  }, 'server', mode));
  return { full, wasmAssets, watchFiles: [...watched], ...pickOutputs(result) };
}

// ---- router module --------------------------------------------------------------------------

// The DEFAULT router composition: both framework strategies, nothing else. Generated when the app
// has no modules/router/router.router.ts facet of its own — the coder overrides by authoring the
// facet under the SAME canonical identity (the worker entry stays internal forever).
const DEFAULT_ROUTER_SOURCE = `import { defineRouterModule } from '@distrojs/router';
import { ServerActionStrategy } from '@distrojs/server-action/router';
import { PageRenderStrategy, SeoStrategy } from '@distrojs/server/router';

export default defineRouterModule({ services: [ServerActionStrategy, PageRenderStrategy, SeoStrategy] });
`;

// Build a router FACET (or the generated default when `file` is absent) into a SELF-CONTAINED
// monolith DEFAULT-exporting fetch (the routing aspect bundles in — defineRouterModule). Ships to
// provider-private modules/<full-id>/ (the canonical one doubles as defaultRouter.js);
// the runner composes it with the universal glue. Router monoliths stay zod-free — the verdict
// schema is runner-side only.
export async function buildRouterModule(fileSystem, { resolver, file = null, mode = 'development', buildConfig = null, engine, sourceBase, frameworkDir } = {}) {
  const custom = !!file;
  const watched = new Set();
  const result = await engine.bundle(applyServerHook(buildConfig, {
    ...portOptions(fileSystem, resolver, sourceBase, frameworkDir, null, watched),
    ...(custom
      ? { entryPoints: [file] }
      : { stdin: { contents: DEFAULT_ROUTER_SOURCE, resolveDir: frameworkDir, sourcefile: 'router.default.ts', loader: 'ts' } }),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    write: false,
    minify: mode === 'production',
    logLevel: 'silent',
    ...SOURCEMAP,
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
  }, 'router', mode));
  return { custom, ...pickOutputs(result), watchFiles: [...watched], watchFile: custom ? file : null };
}

// ---- ssr facet of app modules (the shell is a degenerate SSR case) --------------------------

// The DEFAULT ssr grain: generated when the app module has no <name>.ssr.tsx of its own
// (convention-with-override, like the router facet). A coder's grain replaces it entirely — that
// is also where another binding plugs in: the definer lives WITH its binding (@distrojs/react/ssr
// over the server's engine), so a preact page writes preact's.
//
// It resolves from the APP's directory, not the framework's, precisely because of that import:
// which binding renders a page is the APP's choice, and the app is what has it installed. The
// router's generated facet stays framework-resolved — what it imports is framework-internal.
const DEFAULT_SSR_SOURCE = `import { defineSsrModule } from '@distrojs/react/ssr';

export default defineSsrModule();
`;

// the default bundles react-dom/server — identical across app modules and rebuilds, so memoize
// (keyed by the build-config stamp too: a serverEsbuild hook edit must not serve a stale default).
// VALIDATED by its graph's mtime, like the prolog: the dev server lives long, and the default
// facet is built from the FRAMEWORK's sources — in the monorepo they are hand-edited and must
// be picked up.
let defaultSsrCache = null; // { mode, configStamp, jsCode, map, watchFiles, stamp }

export async function buildSsrModule(fileSystem, { file, name, namespace, version }, { resolver, mode = 'development', buildConfig = null, engine, sourceBase, frameworkDir } = {}) {
  const full = fullModuleName({ namespace, type: 'ssr', name, version });
  const grain = path.join(path.dirname(file), `${name}.ssr.tsx`);
  const custom = fileSystem.exists(grain);

  const configStamp = buildConfig?.stamp ?? 'none';
  if (!custom && defaultSsrCache && defaultSsrCache.mode === mode && defaultSsrCache.configStamp === configStamp
    && mtimeStamp(fileSystem, defaultSsrCache.watchFiles) === defaultSsrCache.stamp) {
    return {
      full, custom, jsCode: defaultSsrCache.jsCode, map: defaultSsrCache.map,
      watchFiles: defaultSsrCache.watchFiles, watchFile: null,
    };
  }
  const watched = new Set();
  const result = await engine.bundle(applyServerHook(buildConfig, {
    ...portOptions(fileSystem, resolver, sourceBase, frameworkDir, null, watched),
    ...(custom
      ? { entryPoints: [grain] }
      : { stdin: { contents: DEFAULT_SSR_SOURCE, resolveDir: sourceBase ?? frameworkDir, sourcefile: `${name}.ssr.default.ts`, loader: 'ts' } }),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    write: false,
    minify: mode === 'production',
    logLevel: 'silent',
    ...SOURCEMAP,
    // react packages branch on it; workerd has no `process`
    define: { ...monolithCompatOptions().define, 'process.env.NODE_ENV': JSON.stringify(mode) },
    tsconfigRaw: { compilerOptions: { jsx: 'automatic' } },
  }, 'ssr', mode));
  const { jsCode, map } = pickOutputs(result);
  const watchFiles = [...watched];
  if (!custom) {
    defaultSsrCache = { mode, configStamp, jsCode, map, watchFiles, stamp: mtimeStamp(fileSystem, watchFiles) };
  }
  return { full, custom, jsCode, map, watchFiles, watchFile: custom ? grain : null };
}
