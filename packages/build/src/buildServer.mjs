import { path } from './nodeApi.mjs';
import { normalizeSourcemap } from './sourcemap.mjs';
import { fullTileName } from './moduleName.mjs';
import { portResolveEsbuild } from './plugins/portResolveEsbuild.mjs';
import { monolithCompat, monolithCompatOptions } from './plugins/monolithCompat.mjs';
import { MONOLITH_CONDITIONS } from './conditions.mjs';
import { mtimeStamp } from './artifactCache.mjs';
import { applyEsbuildOptions, userPluginsFor } from './buildConfig.mjs';
import { emittedExternalImports } from './serverImports.mjs';
import { checkForbiddenHostImports } from './preflight.mjs';

// Private monoliths are built by esbuild (self-contained ESM, everything inside), but it no
// longer resolves BY ITSELF — all I/O goes through the port via `portResolveEsbuild`, and the
// engine itself is injected from outside (`engine.bundle`). `absWorkingDir` is pinned to the
// distributive root: esbuild bakes the path into module identity (`__commonJS` keys, comments),
// and without pinning the shape depends on the working directory — engines diverge and the
// build stops being reproducible.
// `frameworkDir` — the directory GENERATED facets resolve their imports from (the default
// the generated ssr default is built from a string source, which imports framework packages,
// `@mosetta/server` and react). It used to be derived from `import.meta.url` — and that broke
// exactly like the `fileSystem`/`engine` defaults did: the binding came from the CODE's location
// instead of being supplied from outside, and did not survive bundling into an isolate.
function stripPrivatePrefix(p) {
  return typeof p === 'string' && p.startsWith('/private/') ? p.slice('/private'.length) : p;
}

function directImportsPlugin(packageDir, collected) {
  if (!packageDir || !collected) return null;
  const normalizedRoot = stripPrivatePrefix(packageDir.endsWith('/') ? packageDir : `${packageDir}/`);
  return {
    name: 'mosetta-direct-imports-audit',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        const importer = stripPrivatePrefix(args.importer || '');
        if (importer.startsWith(normalizedRoot) && !importer.slice(normalizedRoot.length).includes('node_modules/')) {
          collected.add(args.path);
        }
        return null;
      });
    },
  };
}

const portOptions = (fileSystem, resolver, sourceBase, frameworkDir, wasmAssets = null, watched = null, userPlugins = [], auditPlugin = null) => ({
  plugins: [
    ...(auditPlugin ? [auditPlugin] : []),
    ...userPlugins,
    ...(wasmAssets ? [wasmAssetsPlugin(resolver, frameworkDir, wasmAssets)] : []),
    // workerd compatibility — BEFORE the port resolver: package substitutions and onLoad patches
    // must fire before the port resolves/reads the files itself
    monolithCompat(),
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
    name: 'mosetta-wasm-assets',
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
// the map sits next to the module under its artifact path plus .map. esbuild with
// write:false emits two virtual files — pick them apart. `outdir` only shapes the virtual paths.
const SOURCEMAP = { sourcemap: 'external', outdir: '.' };
const pickOutputs = (result, buildConfig, sourceBase) => ({
  externalImports: emittedExternalImports(result, buildConfig),
  jsCode: result.outputFiles.find((f) => !f.path.endsWith('.map')).text,
  map: normalizeSourcemap(result.outputFiles.find((f) => f.path.endsWith('.map'))?.text ?? null, sourceBase),
});

// Build a server-action module into a SELF-CONTAINED monolith. Unlike client modules
// (Rollup → SystemJS, deps externalized for singleton sharing), a server module runs alone in a Worker
// Loader isolate — no sharing concern — so we bundle EVERYTHING in (`external: []`) into one ESM. Web
// API only (`platform: 'neutral'`) → runs unchanged in the workerd isolate. The coder authors
// `export default defineServerSide({ services })`; the monolith re-exports `module`,
// which the static Worker-Loader glue imports.
// user hook: transforms the composed esbuild options of a server-side monolith build
async function applyServerHook(buildConfig, options, target, mode) {
  return { ...await applyEsbuildOptions(buildConfig, options, target, mode), metafile: true };
}

export async function buildServerModule(fileSystem, { file, name, type, namespace, version, packageDir, internalPalette = false }, { resolver, mode = 'development', buildConfig = null, engine, sourceBase, frameworkDir } = {}) {
  const full = fullTileName({ namespace, type, name, version });
  const wasmAssets = new Map(); // asset name -> absolute source file
  const watched = new Set(); // the monolith's source graph — for invalidation and watching
  const directImports = new Set();
  const auditPlugin = directImportsPlugin(packageDir ?? sourceBase, directImports);
  let result;
  try {
    result = await engine.bundle(await applyServerHook(buildConfig, {
      ...portOptions(fileSystem, resolver, sourceBase, frameworkDir, wasmAssets, watched, userPluginsFor(buildConfig, 'server', mode), auditPlugin),
      entryPoints: [file],
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2022',
      jsx: 'automatic',
      write: false,
      minify: mode === 'production',
      logLevel: 'silent', // the caller reports a concise warn-skip on failure; suppress esbuild's own dump
      ...SOURCEMAP,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    }, 'server', mode));
  } catch (err) {
    checkForbiddenHostImports({ full, facet: 'server', imports: [...directImports], internalPalette });
    throw err;
  }
  return { full, wasmAssets, watchFiles: [...watched], directImports: [...directImports], ...pickOutputs(result, buildConfig, sourceBase) };
}

// ---- ssr facet of app modules (the shell is a degenerate SSR case) --------------------------

// The DEFAULT ssr grain: generated when the app module has no <name>.ssr.tsx of its own
// (convention-with-override). A coder's grain replaces it entirely — that
// is also where another binding plugs in: the definer lives WITH its binding (@mosetta/react/ssr
// over the server's engine), so a preact page writes preact's.
//
// It resolves from the APP's directory, not the framework's, precisely because of that import:
// which binding renders a page is the APP's choice, and the app is what has it installed.
const DEFAULT_SSR_SOURCE = `import { defineSsrSide } from '@mosetta/react/ssr';

export default defineSsrSide();
`;

// the default bundles react-dom/server — identical across app modules and rebuilds, so memoize
// (keyed by the build-config stamp too: a serverEsbuild hook edit must not serve a stale default).
// VALIDATED by its graph's mtime, like the prolog: the dev server lives long, and the default
// facet is built from the FRAMEWORK's sources — in the monorepo they are hand-edited and must
// be picked up.
let defaultSsrCache = null; // { mode, configStamp, jsCode, map, watchFiles, stamp }

export async function buildSsrModule(fileSystem, { file, name, namespace, version, ssrFile = null, packageDir }, { resolver, mode = 'development', buildConfig = null, engine, sourceBase, frameworkDir } = {}) {
  const full = fullTileName({ namespace, type: 'ssr', name, version });
  const grain = ssrFile ?? path.join(path.dirname(file), `${name}.ssr.tsx`);
  const custom = Boolean(grain && fileSystem.exists(grain));

  const configStamp = buildConfig?.stamp ?? 'none';
  if (!custom && defaultSsrCache && defaultSsrCache.mode === mode && defaultSsrCache.configStamp === configStamp
    && mtimeStamp(fileSystem, defaultSsrCache.watchFiles) === defaultSsrCache.stamp) {
    return {
      full, custom, jsCode: defaultSsrCache.jsCode, map: defaultSsrCache.map, externalImports: defaultSsrCache.externalImports,
      watchFiles: defaultSsrCache.watchFiles, watchFile: null, directImports: [],
    };
  }
  const watched = new Set();
  const directImports = new Set();
  const auditPlugin = custom ? directImportsPlugin(packageDir ?? sourceBase, directImports) : null;
  const result = await engine.bundle(await applyServerHook(buildConfig, {
    ...portOptions(fileSystem, resolver, sourceBase, frameworkDir, null, watched, userPluginsFor(buildConfig, 'ssr', mode), auditPlugin),
    ...(custom
      ? { entryPoints: [grain] }
      : { stdin: { contents: DEFAULT_SSR_SOURCE, resolveDir: sourceBase ?? frameworkDir, sourcefile: 'default.ssr.ts', loader: 'ts' } }),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    jsx: 'automatic',
    write: false,
    minify: mode === 'production',
    logLevel: 'silent',
    ...SOURCEMAP,
    // react packages branch on it; workerd has no `process`
    define: { ...monolithCompatOptions().define, 'process.env.NODE_ENV': JSON.stringify(mode) },
  }, 'ssr', mode));
  const outputs = pickOutputs(result, buildConfig, sourceBase);
  const watchFiles = [...watched];
  if (!custom) {
    defaultSsrCache = { mode, configStamp, ...outputs, watchFiles, stamp: mtimeStamp(fileSystem, watchFiles) };
  }
  return { full, custom, ...outputs, watchFiles, watchFile: custom ? grain : null, directImports: [...directImports] };
}
