import { path } from './nodeApi.mjs';
import { packageDirOf } from './packageMeta.mjs';
import { fullTileName, tileCssFilename, tileScopeClass } from './moduleName.mjs';
import { cssIntercept } from './plugins/cssIntercept.mjs';
import { assets } from './plugins/assets.mjs';
import { portResolveClient } from './plugins/portResolveClient.mjs';
import { rewriteDynamicImportsWithMap } from './plugins/dynamicImport.mjs';
import { processCss } from './css.mjs';
import { resolveSpecifier } from './specifiers.mjs';
import { applyEsbuildOptions, assertFactoryArtifact, userPluginsFor } from './buildConfig.mjs';
import { normalizeSourcemap } from './sourcemap.mjs';

function useLocalPaths(mode, config) {
  return mode === 'development' && !config?.plugins && !config?.esbuildOptions;
}

const CLIENT_TARGET = 'es2020';
const CLIENT_TSCONFIG = { compilerOptions: { experimentalDecorators: true } };

/**
 * Bundle one client entry (tile side or external dependency) into a passive factory artifact:
 *
 *   (globalThis.__mosetta__=globalThis.__mosetta__||{})["<full-id>"]=[function(require,exports,module,__meta){
 *     ...cjs output...
 *   },["<eager-dep-1>",...]];
 *
 * - `banner` shifts sourcemap line numbers automatically; the trailing `},[deps]];` sits after
 *   the body so sourcemap mappings remain intact.
 * - Eager dependencies are sorted for byte-for-byte determinism between native esbuild and
 *   esbuild-wasm.
 * - Dynamic `import(...)` expressions are rewritten via AST (`acorn`) to `__meta.import(...)`,
 *   keeping lazy external packages out of the eager `deps` array while still returning them in
 *   `lazyImports` and `rawImports` so the build includes them in the distributive closure.
 */
export async function generateFactory({
  engine,
  fileSystem,
  resolver,
  sourceBase,
  baseDir,
  resourceDir = baseDir,
  input,
  name,
  extraPlugins = [],
  wantSourcemap = true,
  resolveExternal,
  minified = false,
  buildConfig = null,
  target = 'module',
  mode = 'development',
  watched = new Set(),
}) {
  const eagerExternalMap = new Map(); // rawSpecifier -> fullId
  const lazyExternalMap = new Map(); // rawSpecifier -> fullId (from dynamic import())
  const nodeEnv = mode === 'production' ? 'production' : 'development';
  // In unminified CJS, esbuild embeds paths relative to its working directory
  // in both comments and function names. Keep map paths relative to the app
  // through outdir. Custom hooks retain the application's working directory.
  const localFactory = sourceBase && useLocalPaths(mode, buildConfig);
  const localRoot = localFactory && target === 'module'
    ? packageDirOf(fileSystem, fileSystem.realPath(input)) ?? sourceBase
    : baseDir;
  const banner = `(globalThis.__mosetta__=globalThis.__mosetta__||{})[${JSON.stringify(name)}]=[function(require,exports,module,__meta){`;

  const options = await applyEsbuildOptions(buildConfig, {
    entryPoints: [input],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: CLIENT_TARGET,
    jsx: 'automatic',
    tsconfigRaw: CLIENT_TSCONFIG,
    minify: minified,
    sourcemap: wantSourcemap ? 'external' : false,
    sourcesContent: wantSourcemap,
    outdir: localFactory ? sourceBase : '.',
    ...(sourceBase ? { absWorkingDir: localFactory ? localRoot : sourceBase } : {}),
    define: {
      'process.env.NODE_ENV': JSON.stringify(nodeEnv),
      'import.meta.url': '__meta.url',
    },
    banner: { js: banner },
    plugins: [
      ...userPluginsFor(buildConfig, target, mode),
      ...extraPlugins,
      portResolveClient(fileSystem, resolver, baseDir, {
        externalizeBare: true,
        resolveExternal,
        eagerExternalMap,
        lazyExternalMap,
        watched,
      }),
    ],
    logLevel: 'silent',
  }, target, mode);

  const result = await engine.bundle(options);
  const jsFile = result.outputFiles.find((f) => !f.path.endsWith('.map'));
  const mapFile = result.outputFiles.find((f) => f.path.endsWith('.map'));

  // Any dependency imported both statically and dynamically is eager, not lazy.
  const eagerSet = new Set(eagerExternalMap.values());
  const eagerDeps = [...eagerSet].sort();
  const lazyDeps = [...new Set(lazyExternalMap.values())].filter((id) => !eagerSet.has(id)).sort();
  const rawImports = [...new Set([...eagerExternalMap.keys(), ...lazyExternalMap.keys()])].sort();

  // Rewrite `import(...)` -> `__meta.import(...)` on the complete syntactically-valid script,
  // shifting generated columns in the sourcemap so minified stack traces stay column-accurate.
  const wrapped = `${jsFile.text}\n},${JSON.stringify(eagerDeps)}];\n`;
  const rawMap = wantSourcemap && mapFile ? mapFile.text : null;
  const { code, map: shiftedMap } = rewriteDynamicImportsWithMap(wrapped, rawMap);

  assertFactoryArtifact(code, name, buildConfig);

  // The resolver watches physical paths. Label only files reached inside a
  // linked tile by their logical paths, without changing cache invalidation.
  let labels;
  if (shiftedMap && sourceBase && resourceDir !== baseDir) {
    labels = new Map();
    for (const file of watched) {
      const rel = path.relative(resourceDir, file);
      if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) continue;
      labels.set(path.relative(sourceBase, file).split(path.sep).join('/'), path.join(baseDir, rel));
    }
  }
  const map = shiftedMap ? normalizeSourcemap(shiftedMap, sourceBase, labels) : null;
  return {
    code,
    map,
    imports: eagerDeps,
    lazyImports: lazyDeps,
    rawImports,
    watchFiles: [...watched],
  };
}

/**
 * Build one client tile side to a factory artifact. Returns code + descriptor (no disk write).
 */
export async function buildModule(fileSystem, mod, { resolver, mode = 'development', buildConfig = null, engine, sourceBase, assetExtensions = [] } = {}) {
  const full = fullTileName(mod);
  const baseDir = path.dirname(mod.file);
  // portResolveClient resolves imports from the canonical entry. Anchor
  // virtual asset and CSS names there, too. Preserve user hook conventions.
  const resourceDir = buildConfig?.plugins || buildConfig?.esbuildOptions
    ? baseDir : path.dirname(fileSystem.realPath(mod.file));
  const cssRefs = [];
  const jsAssets = new Map(); // out -> srcAbs (assets imported from JS)
  const watched = new Set();

  const { code, map, imports, lazyImports, rawImports, watchFiles } = await generateFactory({
    engine,
    fileSystem,
    resolver,
    sourceBase,
    baseDir,
    resourceDir,
    input: mod.file,
    name: full,
    extraPlugins: [
      assets(jsAssets, assetExtensions, fileSystem, resourceDir, watched),
      cssIntercept(cssRefs, resolver, resourceDir, watched, fileSystem),
    ],
    wantSourcemap: true,
    resolveExternal: (id) => resolveSpecifier(fileSystem, resolver, id, baseDir)?.full,
    minified: mode === 'production',
    buildConfig,
    target: 'module',
    mode,
    watched,
  });

  // css partition: a file from the module's own package is authored styles (a scoped per-module
  // artifact); a file from a FOREIGN package is dependency css and leaves as one shared artifact
  // per closure (emitted by build()). realpath — because of workspace symlinks.
  const ownPkg = packageDirOf(fileSystem, fileSystem.realPath(mod.file));
  const ownCss = [];
  const ownCssReal = new Set();
  const sharedCss = []; // {file, specifier: '<pkg>/<rel>', version}
  for (const ref of cssRefs) {
    const real = fileSystem.realPath(ref);
    const pkgDir = packageDirOf(fileSystem, real);
    if (!pkgDir || pkgDir === ownPkg) {
      if (!ownCssReal.has(real)) {
        ownCssReal.add(real);
        ownCss.push(ref);
      }
      continue;
    }
    const pkg = fileSystem.readJson(path.join(pkgDir, 'package.json'));
    sharedCss.push({
      file: real,
      specifier: `${pkg.name}/${path.relative(pkgDir, real).split(path.sep).join('/')}`,
      version: pkg.version ?? '0.0.0',
    });
  }
  if (mod.stylesFile && fileSystem.exists(mod.stylesFile)) {
    const realStyles = fileSystem.realPath(mod.stylesFile);
    if (!ownCssReal.has(realStyles)) {
      ownCssReal.add(realStyles);
      ownCss.push(mod.stylesFile);
      watched.add(realStyles);
    }
  }

  let css = null;
  const cssFilename = tileCssFilename(mod.name, mod.type);
  const allAssets = new Map(jsAssets);
  if (ownCss.length) {
    const r = await processCss({ fileSystem, cssFiles: ownCss, scopeClass: tileScopeClass(full), engine, mode });
    css = r.css;
    for (const [out, src] of r.assets) allAssets.set(out, src);
  }

  // entity descriptor: id + reference + assets (css is injected, the rest is preload) +
  // graph edges; css dependencies are appended by build() (known only after the partition)
  const descriptor = {
    id: full,
    reference: {
      namespace: mod.namespace,
      name: mod.name,
      type: mod.type,
      version: mod.version,
    },
    assets: [...(css ? [cssFilename] : []), ...[...allAssets.keys()].sort()],
    dependencies: imports, // version-qualified full-ids (eager dependencies)
    ...(lazyImports.length ? { lazyDependencies: lazyImports } : {}),
    ...(ROOT_DEFINER_RE.test(code) ? { isRoot: true } : {}),
    ...(INTERNAL_MARK_RE.test(code) ? { internal: true } : {}),
  };

  return { full, cssFilename, descriptor, jsCode: code, map, css, sharedCss, assets: allAssets, watchFiles: [...watched], rawImports };
}

/** how `import { defineRootComponentSide } from '@mosetta/react'` looks once bundled */
const ROOT_DEFINER_RE = /\.defineRootComponentSide\b/;
/** …and `markInternalTile(...)` — a block the picker leaves out */
const INTERNAL_MARK_RE = /\.markInternalTile\b/;

/**
 * The self-contained page LOADER (`loader.js`) co-located with every script facet: installs the
 * factory module loader (`@mosetta/runtime/loader`) from `#pageContent`, boots all
 * `<script type="mosetta-module">` entries with native SRI, and in dev attaches the SSE livereload
 * + error overlay companion. Replaces `system.js + named-register.js + prolog`.
 */
export async function buildLoader(fileSystem, { resolver, mode = 'development', buildConfig = null, engine, sourceBase } = {}) {
  const livereloadSnippet = mode === 'development'
    ? 'try {\n'
      + '  if (!globalThis.__mosettaReload) {\n'
      + '    globalThis.__mosettaReload = true;\n'
      + '    var show = function (status) {\n'
      + "      var id = 'mosetta-dev-overlay';\n"
      + '      var node = document.getElementById(id);\n'
      + '      var broken = status && status.ok === false;\n'
      + '      if (!broken) { if (node) node.remove(); return; }\n'
      + '      if (globalThis.__mosettaOverlayHidden === status.stamp) return;\n'
      + "      if (!node) { node = document.createElement('div'); node.id = id; document.body.appendChild(node); }\n"
      + "      node.setAttribute('style', 'position:fixed;inset:0;z-index:2147483647;overflow:auto;"
      + "background:rgba(20,20,24,.96);color:#f5f5f5;font:12px/1.5 ui-monospace,monospace;padding:24px');\n"
      + "      var parts = [];\n"
      + "      if (status.build) parts.push('<b style=\"color:#ff8080\">Build failed</b>\\n\\n' + esc(status.build));\n"
      + "      if (status.typescript) parts.push('<b style=\"color:#ffd280\">Type errors</b>\\n\\n' + esc(status.typescript));\n"
      + "      node.innerHTML = '<button style=\"position:sticky;top:0;float:right;cursor:pointer\">close</button>"
      + "<pre style=\"white-space:pre-wrap;margin:0\">' + parts.join('\\n\\n') + '</pre>';\n"
      + "      node.querySelector('button').onclick = function () {\n"
      + '        globalThis.__mosettaOverlayHidden = status.stamp;\n'
      + '        node.remove();\n'
      + '      };\n'
      + '    };\n'
      + "    var esc = function (s) { return String(s).replace(/[&<>]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]; }); };\n"
      + "    var chan = typeof BroadcastChannel === 'function' ? new BroadcastChannel('mosetta-dev') : null;\n"
      + '    var leading = false;\n'
      + '    var last = null;\n'
      + '    var apply = function (msg) {\n'
      + '      if (msg.reload) { location.reload(); return; }\n'
      + '      show(msg.status);\n'
      + '    };\n'
      + '    var tell = function (msg) {\n'
      + '      if (chan) chan.postMessage({ mosetta: true, reload: msg.reload, status: msg.status });\n'
      + '      apply(msg);\n'
      + '    };\n'
      + '    if (chan) chan.onmessage = function (e) {\n'
      + '      var msg = e.data;\n'
      + '      if (!msg || !msg.mosetta) return;\n'
      + '      if (msg.ask) {\n'
      + '        if (leading && last) chan.postMessage({ mosetta: true, status: last });\n'
      + '        return;\n'
      + '      }\n'
      + '      apply(msg);\n'
      + '    };\n'
      + '    var lead = function () {\n'
      + '      leading = true;\n'
      + "      var src = new EventSource(new URL('__mosetta__/reload', base).href);\n"
      + '      src.onmessage = function (e) {\n'
      + "        if (e.data === 'reload') tell({ reload: true });\n"
      + '      };\n'
      + "      src.addEventListener('status', function (e) {\n"
      + '        var status = null;\n'
      + '        try { status = JSON.parse(e.data); } catch (err) { return; }\n'
      + '        last = status;\n'
      + '        tell({ status: status });\n'
      + '      });\n'
      + '    };\n'
      + "    var locks = typeof navigator === 'object' && navigator ? navigator.locks : null;\n"
      + '    if (chan && locks && typeof locks.request === "function") {\n'
      + "      locks.request('mosetta-dev-channel', function () {\n"
      + '        lead();\n'
      + '        return new Promise(function () {});\n'
      + '      }).catch(function () { if (!leading) lead(); });\n'
      + '      chan.postMessage({ mosetta: true, ask: true });\n'
      + '    } else {\n'
      + '      lead();\n'
      + '    }\n'
      + '  }\n'
      + '} catch (e) { /* dev-only, optional */ }\n'
    : '';

  const bootstrapEntry = resolver.resolveFramework('@mosetta/runtime/bootstrap');
  const source =
    `import { bootPageLoader } from ${JSON.stringify(bootstrapEntry)};\n`
    + `const { base } = bootPageLoader();\n${livereloadSnippet}`;
  const watched = new Set();
  const baseDir = path.dirname(bootstrapEntry);
  const nodeEnv = mode === 'production' ? 'production' : 'development';

  const result = await engine.bundle(await applyEsbuildOptions(buildConfig, {
    stdin: {
      contents: source,
      resolveDir: baseDir,
      sourcefile: 'mosetta-loader.entry.ts',
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: CLIENT_TARGET,
    tsconfigRaw: CLIENT_TSCONFIG,
    minify: mode === 'production',
    ...(sourceBase ? { absWorkingDir: useLocalPaths(mode, buildConfig) ? baseDir : sourceBase } : {}),
    define: { 'process.env.NODE_ENV': JSON.stringify(nodeEnv) },
    plugins: [
      ...userPluginsFor(buildConfig, 'loader', mode),
      portResolveClient(fileSystem, resolver, baseDir, {
        externalizeBare: false,
        watched,
      }),
    ],
    logLevel: 'silent',
  }, 'loader', mode));

  const watchFiles = [...watched];
  if (import.meta.url.startsWith('file:')) watchFiles.push(new URL(import.meta.url).pathname);
  return { jsCode: result.outputFiles[0].text, watchFiles };
}
