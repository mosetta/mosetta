import { projectTsconfig } from './projectTsconfig.mjs';
import { path } from './nodeApi.mjs';
import { normalizeSourcemap } from './sourcemap.mjs';
import { fullTileName } from './moduleName.mjs';
import { portResolveEsbuild } from './plugins/portResolveEsbuild.mjs';
import { monolithCompat, monolithCompatOptions } from './plugins/monolithCompat.mjs';
import { MONOLITH_CONDITIONS } from './conditions.mjs';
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

// Only the built-in development resolver owns these labels. A user plugin
// may depend on seeing the original importer, namespace and entry path.
function developmentPaths(mode, config, sourceBase) {
  return mode === 'development' && sourceBase && !config?.plugins && !config?.esbuildOptions
    ? new Map()
    : null;
}

function directImportsPlugin(packageDir, collected, paths) {
  if (!packageDir || !collected) return null;
  const normalizedRoot = stripPrivatePrefix(packageDir.endsWith('/') ? packageDir : `${packageDir}/`);
  return {
    name: 'mosetta-direct-imports-audit',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        const importer = stripPrivatePrefix(paths?.get(args.namespace + ':' + args.importer) ?? args.importer ?? '');
        if (importer.startsWith(normalizedRoot) && !importer.slice(normalizedRoot.length).includes('node_modules/')) {
          collected.add(args.path);
        }
        return null;
      });
    },
  };
}

const portOptions = (fileSystem, resolver, sourceBase, frameworkDir, paths, wasmAssets = null, watched = null, userPlugins = [], auditPlugin = null) => ({
  plugins: [
    ...(auditPlugin ? [auditPlugin] : []),
    ...userPlugins,
    ...(wasmAssets ? [wasmAssetsPlugin(resolver, frameworkDir, wasmAssets)] : []),
    // workerd compatibility — BEFORE the port resolver: package substitutions and onLoad patches
    // must fire before the port resolves/reads the files itself
    monolithCompat(),
    portResolveEsbuild(fileSystem, resolver, frameworkDir, MONOLITH_CONDITIONS, watched, paths),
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
const pickOutputs = (result, buildConfig, sourceBase, paths) => ({
  externalImports: emittedExternalImports(result, buildConfig),
  jsCode: result.outputFiles.find((f) => !f.path.endsWith('.map')).text,
  map: normalizeSourcemap(result.outputFiles.find((f) => f.path.endsWith('.map'))?.text ?? null, sourceBase, paths),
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
  const paths = developmentPaths(mode, buildConfig, sourceBase);
  const auditPlugin = directImportsPlugin(packageDir ?? sourceBase, directImports, paths);
  let result;
  try {
    result = await engine.bundle(await applyServerHook(buildConfig, {
      ...portOptions(fileSystem, resolver, sourceBase, frameworkDir, paths, wasmAssets, watched, userPluginsFor(buildConfig, 'server', mode), auditPlugin),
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
  // Parallel plugin callbacks can resolve imports in any order.
  const orderedWasm = new Map([...wasmAssets.keys()].sort().map((key) => [key, wasmAssets.get(key)]));
  return { full, wasmAssets: orderedWasm, watchFiles: [...watched], directImports: [...directImports], ...pickOutputs(result, buildConfig, sourceBase, paths) };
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

export async function buildSsrModule(fileSystem, { file, name, namespace, version, ssrFile = null, packageDir }, options = {}) {
  const full = fullTileName({ namespace, type: 'ssr', name, version });
  const grain = ssrFile ?? path.join(path.dirname(file), `${name}.ssr.tsx`);
  const custom = Boolean(grain && fileSystem.exists(grain));

  const { defaults = {} } = options;
  const compiled = custom
    ? await compileSsr(fileSystem, grain, packageDir, options)
    : await (defaults.ssr ??= compileSsr(fileSystem, null, null, options));
  // A new sibling replaces the default even if no previously read file changed.
  const watchFiles = custom ? compiled.watchFiles : [...compiled.watchFiles, grain];
  return { full, custom, ...compiled, watchFiles, watchFile: custom ? grain : null };
}

async function compileSsr(fileSystem, grain, packageDir, {
  resolver, mode = 'development', buildConfig = null, engine, sourceBase, frameworkDir,
}) {
  const custom = grain !== null;
  const watched = new Set();
  const directImports = new Set();
  const paths = developmentPaths(mode, buildConfig, sourceBase);
  const auditPlugin = custom ? directImportsPlugin(packageDir ?? sourceBase, directImports, paths) : null;
  const result = await engine.bundle(await applyServerHook(buildConfig, {
    ...portOptions(fileSystem, resolver, sourceBase, frameworkDir, paths, null, watched, userPluginsFor(buildConfig, 'ssr', mode), auditPlugin),
    // The generated entry compiles framework code only. Tenant compiler
    // settings belong to the authored SSR facet.
    ...(custom
      ? { entryPoints: [grain], ...projectTsconfig(fileSystem, sourceBase, grain, watched, resolver) }
      : { tsconfigRaw: {}, stdin: { contents: DEFAULT_SSR_SOURCE, resolveDir: sourceBase ?? frameworkDir, sourcefile: 'default.ssr.ts', loader: 'ts' } }),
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
  const outputs = pickOutputs(result, buildConfig, sourceBase, paths);
  return { ...outputs, watchFiles: [...watched], directImports: [...directImports] };
}
