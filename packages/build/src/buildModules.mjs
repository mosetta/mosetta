import commonjs from '@rollup/plugin-commonjs';
import { path } from './nodeApi.mjs';
import { packageDirOf } from './packageMeta.mjs';
import { fullModuleName } from './moduleName.mjs';
import { cssIntercept } from './plugins/cssIntercept.mjs';
import { assets } from './plugins/assets.mjs';
import { defineEnv } from './plugins/defineEnv.mjs';
import { portResolve } from './plugins/portResolve.mjs';
import { processCss } from './css.mjs';
import { resolveSpecifier } from './specifiers.mjs';
import { assertNamedRegister } from './buildConfig.mjs';
import { sourcemapPathTransformFor } from './sourcemap.mjs';
import { transformTs, minifyChunk } from './plugins/transform.mjs';
import { mtimeStamp } from './artifactCache.mjs';

// Every bare specifier (npm AND framework packages) is external — they become
// import-map-resolved System deps. Relative/absolute imports are bundled into the module.
// css is NEVER external: rollup consults `external` BEFORE plugin resolveId hooks, and a bare
// css import ('@distrojs/ui/ui.css') must reach cssIntercept, not the dep closure.
const isExternal = (id) =>
  !id.endsWith('.css') && !id.startsWith('.') && !path.isAbsolute(id) && !id.startsWith('\0');

// external maps in EVERY mode: the map is a separate artifact the build places into
// the store's private counterpart; dev DX comes from the dev server's SourceMap response header
export const sourcemapFor = () => true;

// user hooks: plugins from distro.build.mjs land BEFORE the framework ones (React
// Compiler wants original JSX, an scss plugin must run before cssIntercept), the rollupOptions
// escape hatch transforms the composed INPUT options (output shape is protocol — not exposed)
export function userPluginsFor(buildConfig, target, mode) {
  return buildConfig?.clientPlugins?.({ target, mode }) ?? [];
}
function applyOptionsHook(buildConfig, options, target, mode) {
  return buildConfig?.rollupOptions?.(options, { target, mode }) ?? options;
}

// production minify is a render-chunk post-pass — mangling touches only artifact-internal scope:
// the System.register name, dep specifiers and export names are string literals, so the
// cross-artifact runtime linkage survives untouched
async function generateSystem({ engine, sourceBase, input, name, plugins, sourcemap = 'inline', resolveExternal, minified = false, buildConfig = null, target = 'module', mode = 'development' }) {
  const bundle = await engine.rollup(applyOptionsHook(buildConfig, {
    input,
    external: isExternal,
    plugins,
    onwarn(w, warn) {
      if (w.code === 'UNRESOLVED_IMPORT' || w.code === 'CIRCULAR_DEPENDENCY') return;
      warn(w);
    },
  }, target, mode));
  // output.paths rewrites every emitted external `bare` → version-qualified full-id,
  // and records the (bare → full) of externals actually rendered into this artifact.
  const externalMap = new Map();
  const paths = (id) => {
    const full = (resolveExternal && resolveExternal(id)) || id;
    externalMap.set(id, full);
    return full;
  };
  // NAMED register (SSR epic stage 1): `System.register('<full-id>', …)` — the artifact is
  // self-identified, executable by the server mini-System AND concatenable into bundles later.
  // The client keeps loading by URL: the named-register extra links the URL load to the name
  // (one instance), so the browser path needs no changes.
  const { output } = await bundle.generate({
    format: 'system', name, exports: 'named', sourcemap, paths,
    sourcemapPathTransform: sourcemapPathTransformFor(sourceBase),
    plugins: minified ? [minifyChunk(engine)] : [],
  });
  const watchFiles = bundle.watchFiles.slice();
  await bundle.close();
  const chunk = output.find((o) => o.type === 'chunk');
  assertNamedRegister(chunk.code, name, buildConfig); // protocol invariant
  // sourcemap:'inline' embeds the map in chunk.code; true → external map returned separately
  const map = sourcemap === true && chunk.map ? chunk.map.toString() : null;
  return {
    code: chunk.code,
    map,
    imports: [...externalMap.values()], // full-ids (the artifact's resolved dependencies)
    rawImports: [...externalMap.keys()], // bare specifiers (for closure traversal)
    watchFiles,
  };
}

/**
 * Build one module to a System artifact. Returns code + descriptor (no disk write).
 */
export async function buildModule(fileSystem, mod, { resolver, mode = 'development', buildConfig = null, engine, sourceBase, assetExtensions = [] } = {}) {
  const full = fullModuleName(mod);
  // externals resolve from the MODULE's own package — the full-id rewritten into the
  // artifact must match what the closure walk resolves and builds from the same context
  const baseDir = path.dirname(mod.file);
  const cssRefs = [];
  const jsAssets = new Map(); // out -> srcAbs (assets imported from JS)
  const { code, map, imports, rawImports, watchFiles } = await generateSystem({
    engine,
    sourceBase,
    input: mod.file,
    name: full,
    plugins: [
      ...userPluginsFor(buildConfig, 'module', mode),
      defineEnv(mode), assets(jsAssets, assetExtensions, fileSystem), cssIntercept(cssRefs, resolver, baseDir), transformTs(engine),
      // LAST: rollup's built-in resolver used to work here, and it runs after all plugins —
      // placing it earlier would intercept css, assets and the transpiler
      portResolve(fileSystem, resolver, baseDir),
    ],
    sourcemap: sourcemapFor(mode),
    resolveExternal: (id) => resolveSpecifier(fileSystem, resolver, id, baseDir)?.full,
    minified: mode === 'production',
    buildConfig,
    target: 'module',
    mode,
  });

  // css partition: a file from the module's own package is authored styles (a scoped per-module
  // artifact, as before); a file from a FOREIGN package is dependency css and leaves as one
  // shared artifact per closure (emitted by build()). realpath — because of workspace symlinks.
  const ownPkg = packageDirOf(fileSystem, fileSystem.realPath(mod.file));
  const ownCss = [];
  const sharedCss = []; // {file, specifier: '<pkg>/<rel>', version}
  for (const ref of cssRefs) {
    const real = fileSystem.realPath(ref);
    const pkgDir = packageDirOf(fileSystem, real);
    if (!pkgDir || pkgDir === ownPkg) {
      ownCss.push(ref);
      continue;
    }
    const pkg = fileSystem.readJson(path.join(pkgDir, 'package.json'));
    sharedCss.push({
      file: real,
      specifier: `${pkg.name}/${path.relative(pkgDir, real).split(path.sep).join('/')}`,
      version: pkg.version ?? '0.0.0',
    });
  }

  let css = null;
  const allAssets = new Map(jsAssets);
  if (ownCss.length) {
    const r = await processCss({ fileSystem, cssFiles: ownCss, scopeClass: full, engine, mode });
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
    assets: [...(css ? [`${full}.css`] : []), ...allAssets.keys()],
    dependencies: imports, // version-qualified full-ids (declared intent)
    // A PAGE ROOT is a component facet only by file type: it takes the page's tree as a prop,
    // it is what `page.reference` names, and it can never be someone's child — so the editor
    // must not offer it as a block to place. Read off the import the facet actually made:
    // the binding is emitted as a property access on the imported namespace, which survives
    // minification (property names are not renamed), and merely importing the definer IS the
    // declaration. Absent rather than false — descriptors stay free of noise.
    ...(ROOT_DEFINER_RE.test(code) ? { isRoot: true } : {}),
  };

  return { full, descriptor, jsCode: code, map, css, sharedCss, assets: allAssets, watchFiles, rawImports };
}

/** how `import { defineRootComponentModule } from '@distrojs/react'` looks once bundled */
const ROOT_DEFINER_RE = /\.defineRootComponentModule\b/;

const VIRTUAL_PROLOG = '\0distrojs-loader-prolog-entry';

// identical across modules, roots and rebuilds — built once per mode, but VALIDATED by the
// mtimes of its own source graph: the dev server process is long-lived, and a checkout (or
// framework-source edit in this repo) must not keep serving a stale prolog until restart
let prologCache = null; // { mode, jsCode, watchFiles, stamp }

/**
 * The loader PROLOG: the idempotent resolver installation
 * (`installResolverFromPage()`) bundled as a self-contained IIFE. build() concatenates it after
 * `systemjs + named-register` into the `system.js` co-located with every script facet — the
 * prolog runs before any `systemjs-module` entry is processed, so the resolve hook is always
 * installed first.
 */
export async function buildLoaderProlog(fileSystem, { resolver, mode = 'development', buildConfig = null, engine } = {}) {
  if (prologCache && prologCache.mode === mode
    && prologCache.configStamp === (buildConfig?.stamp ?? 'none')
    && mtimeStamp(fileSystem, prologCache.watchFiles) === prologCache.stamp) return prologCache;
  // livereload is BUILD knowledge: the dev prolog itself listens to the provider's SSE
  // (the dev provider's /__distrojs__/reload endpoint, base — from the envelope), prod is clean
  // by construction; the cross-cutting machinery (verdicts/env/shells) knows nothing about dev
  // mode. The guard — one connection per page (as many prologs as script facets).
  // The page's dev companions: SSE reload and the ERROR OVERLAY. The overlay lives here rather
  // than as a distributive module precisely because it is needed when the build is BROKEN: there
  // are no new artifacts, yet the prolog arrived with the last successful build and keeps
  // working. The status sits next to the artifact tree and survives a build failure.
  // ONE connection per ORIGIN, not per realm. A browser gives an origin about six sockets and
  // SHARES them across tabs; an EventSource holds one of them for its whole life. The editor
  // alone is three realms (the page plus a preview frame per canvas), so two open tabs used to
  // pin six permanent subscriptions and the origin ran dry — a sibling frame's document could
  // then never load (a gray canvas, an eternal spinner). So: whoever wins the web lock talks to
  // the server and fans the news out over a BroadcastChannel; every other realm only listens.
  const livereloadSnippet = mode === 'development'
    ? 'try {\n'
      + '  if (!globalThis.__distrojsReload) {\n'
      + '    globalThis.__distrojsReload = true;\n'
      + '    var show = function (status) {\n'
      + "      var id = 'distrojs-dev-overlay';\n"
      + '      var node = document.getElementById(id);\n'
      + '      var broken = status && status.ok === false;\n'
      + '      if (!broken) { if (node) node.remove(); return; }\n'
      + '      if (globalThis.__distrojsOverlayHidden === status.stamp) return;\n'
      + "      if (!node) { node = document.createElement('div'); node.id = id; document.body.appendChild(node); }\n"
      + "      node.setAttribute('style', 'position:fixed;inset:0;z-index:2147483647;overflow:auto;"
      + "background:rgba(20,20,24,.96);color:#f5f5f5;font:12px/1.5 ui-monospace,monospace;padding:24px');\n"
      + "      var parts = [];\n"
      + "      if (status.build) parts.push('<b style=\"color:#ff8080\">Build failed</b>\\n\\n' + esc(status.build));\n"
      + "      if (status.typescript) parts.push('<b style=\"color:#ffd280\">Type errors</b>\\n\\n' + esc(status.typescript));\n"
      + "      node.innerHTML = '<button style=\"position:sticky;top:0;float:right;cursor:pointer\">close</button>"
      + "<pre style=\"white-space:pre-wrap;margin:0\">' + parts.join('\\n\\n') + '</pre>';\n"
      + "      node.querySelector('button').onclick = function () {\n"
      + '        globalThis.__distrojsOverlayHidden = status.stamp;\n'
      + '        node.remove();\n'
      + '      };\n'
      + '    };\n'
      + "    var esc = function (s) { return String(s).replace(/[&<>]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]; }); };\n"
      // the fan-out: news reaches every realm of the origin over the channel, so only the realm
      // holding the lock ever opens a socket. A late-arriving realm asks for the last status
      // instead of fetching it (`ask`), and the leader answers off its own memory
      + "    var chan = typeof BroadcastChannel === 'function' ? new BroadcastChannel('distrojs-dev') : null;\n"
      + '    var leading = false;\n'
      + '    var last = null;\n'
      + '    var apply = function (msg) {\n'
      + '      if (msg.reload) { location.reload(); return; }\n'
      + '      show(msg.status);\n'
      + '    };\n'
      + '    var tell = function (msg) {\n'
      + '      if (chan) chan.postMessage({ distrojs: true, reload: msg.reload, status: msg.status });\n'
      + '      apply(msg);\n'
      + '    };\n'
      + '    if (chan) chan.onmessage = function (e) {\n'
      + '      var msg = e.data;\n'
      + '      if (!msg || !msg.distrojs) return;\n'
      + '      if (msg.ask) {\n'
      + '        if (leading && last) chan.postMessage({ distrojs: true, status: last });\n'
      + '        return;\n'
      + '      }\n'
      + '      apply(msg);\n'
      + '    };\n'
      // one poll IN FLIGHT at a time, with a hard timeout: a slow dev (mid-rebuild, a wedged
      // worker) must not accumulate a pending request per second — stacked polls eat the
      // browser's per-origin connection budget and starve every OTHER tab of the same dev
      + '    var lead = function () {\n'
      + '      leading = true;\n'
      + "      new EventSource(new URL('__distrojs__/reload', base).href).onmessage = function (e) {\n"
      + "        if (e.data === 'reload') tell({ reload: true });\n"
      + '      };\n'
      + '      var polling = false;\n'
      + '      var poll = function () {\n'
      + '        if (polling) return;\n'
      + '        polling = true;\n'
      + "        var ctl = typeof AbortController === 'function' ? new AbortController() : null;\n"
      + '        var bail = ctl ? setTimeout(function () { ctl.abort(); }, 4000) : null;\n'
      + '        var done = function () { polling = false; if (bail) clearTimeout(bail); };\n'
      + "        fetch(new URL('__distrojs_dev__/status.json', base).href, ctl ? { cache: 'no-store', signal: ctl.signal } : { cache: 'no-store' })\n"
      + '          .then(function (r) { return r.json(); })\n'
      + '          .then(function (status) { last = status; tell({ status: status }); })\n'
      + '          .catch(function () {})\n'
      + '          .then(done, done);\n'
      + '      };\n'
      + '      poll();\n'
      + '      setInterval(poll, 1000);\n'
      + '    };\n'
      // the lock is held for the life of the realm and released by the browser when the realm
      // dies, so a closed (or reloaded) leader hands the connection to the next realm by itself.
      // Without a channel there is nobody to fan out to, and without locks nobody to elect —
      // then every realm speaks for itself, as it did before
      + "    var locks = typeof navigator === 'object' && navigator ? navigator.locks : null;\n"
      + '    if (chan && locks && typeof locks.request === "function") {\n'
      + "      locks.request('distrojs-dev-channel', function () {\n"
      + '        lead();\n'
      + '        return new Promise(function () {});\n'
      + '      }).catch(function () { if (!leading) lead(); });\n'
      + '      chan.postMessage({ distrojs: true, ask: true });\n'
      + '    } else {\n'
      + '      lead();\n'
      + '    }\n'
      + '  }\n'
      + '} catch (e) { /* dev-only, optional */ }\n'
    : '';
  const bootstrapEntry = resolver.resolveFramework('@distrojs/runtime/bootstrap');
  const source =
    `import { installResolverFromPage } from ${JSON.stringify(bootstrapEntry)};\n`
    + `const { base } = installResolverFromPage();\n${livereloadSnippet}`;
  const bundle = await engine.rollup({
    input: VIRTUAL_PROLOG,
    plugins: [
      {
        name: 'distrojs-loader-prolog',
        resolveId: (id) => (id === VIRTUAL_PROLOG ? id : null),
        load: (id) => (id === VIRTUAL_PROLOG ? source : null),
      },
      ...userPluginsFor(buildConfig, 'prolog', mode),
      defineEnv(mode),
      portResolve(fileSystem, resolver, path.dirname(bootstrapEntry)),
      commonjs(),
      transformTs(engine),
    ],
    onwarn(w, warn) {
      if (w.code === 'CIRCULAR_DEPENDENCY') return;
      warn(w);
    },
  });
  const { output } = await bundle.generate({
    format: 'iife', name: 'distrojsLoaderProlog', plugins: mode === 'production' ? [minifyChunk(engine)] : [],
  });
  const watchFiles = bundle.watchFiles.slice();
  // the GENERATOR is part of the prolog's graph: the livereload/overlay snippet is authored
  // right here as a string, invisible to rollup — without this line an edit to it would keep
  // serving stale cached prologs (in-memory AND on-disk) until the cache is wiped by hand.
  // Non-file realms (an in-browser build) skip it: a missing path stamps as a constant.
  if (import.meta.url.startsWith('file:')) watchFiles.push(new URL(import.meta.url).pathname);
  await bundle.close();
  prologCache = {
    mode,
    jsCode: output.find((o) => o.type === 'chunk').code,
    watchFiles,
    stamp: mtimeStamp(fileSystem, watchFiles),
    configStamp: buildConfig?.stamp ?? 'none',
  };
  return prologCache;
}

