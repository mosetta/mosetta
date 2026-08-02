import commonjs from '@rollup/plugin-commonjs';
import { path } from './nodeApi.mjs';
import { packageDirOf } from './packageMeta.mjs';
import { defineEnv } from './plugins/defineEnv.mjs';
import { portResolve } from './plugins/portResolve.mjs';
import { resolveSpecifier } from './specifiers.mjs';
import { assertNamedRegister } from './buildConfig.mjs';
import { userPluginsFor } from './buildModules.mjs';
import { sourcemapPathTransformFor } from './sourcemap.mjs';
import { transformTs, minifyChunk } from './plugins/transform.mjs';

const isBareExternal = (id) =>
  !id.startsWith('.') && !path.isAbsolute(id) && !id.startsWith('\0');

const FACADE_ID = '\0distrojs-facade';

/**
 * Build one external dependency (npm or framework package) into a System artifact.
 * Internal/relative imports are bundled; cross-package bare imports stay external
 * (→ their own artifacts, resolved by the import map).
 * For CJS deps, `namedExports` (enumerated via Node) generates a facade so the artifact
 * exposes real named exports (needed for cross-artifact `import { x } from 'pkg'`).
 * Returns { full, code, imports } where imports = bare deps of this artifact.
 */
export async function buildDependency(fileSystem, { resolver, specifier, resolvedFile, full, namedExports, mode = 'development', buildConfig = null, engine, sourceBase }) {
  // this dependency's OWN transitives resolve from ITS package — dockview finds
  // dockview-core in its .pnpm neighbourhood, no app-level declarations
  const baseDir = packageDirOf(fileSystem, resolvedFile) ?? path.dirname(resolvedFile);
  // maps are always EXTERNAL (placed into the private counterpart by writeJs); in dev,
  // heavy vendor deps (react) skip map generation entirely — nobody debugs their internals
  const isTS = /\.tsx?$/.test(resolvedFile);
  const sourcemap = mode === 'production' || isTS;
  const useFacade = Array.isArray(namedExports) && namedExports.length > 0;
  const facadeCode = useFacade
    ? `import __cjs from ${JSON.stringify(resolvedFile)};\n`
      + `export default __cjs;\n`
      + `export const { ${namedExports.join(', ')} } = __cjs;\n`
    : null;

  // the rollupOptions escape hatch transforms the composed INPUT options; user
  // plugins land after the facade virtual entry (it must keep resolving first) and before the
  // framework chain
  const optionsHook = (o) => buildConfig?.rollupOptions?.(o, { target: 'dependency', mode }) ?? o;
  const bundle = await engine.rollup(optionsHook({
    input: useFacade ? FACADE_ID : resolvedFile,
    external: isBareExternal,
    plugins: [
      {
        name: 'distrojs-facade',
        resolveId(id) {
          return id === FACADE_ID ? id : null;
        },
        load(id) {
          return id === FACADE_ID ? facadeCode : null;
        },
      },
      ...userPluginsFor(buildConfig, 'dependency', mode),
      defineEnv(mode),
      portResolve(fileSystem, resolver, baseDir),
      commonjs(),
      transformTs(engine), // .js (CJS deps like react) is handled by @rollup/plugin-commonjs
    ],
    onwarn(w, warn) {
      if (w.code === 'UNRESOLVED_IMPORT' || w.code === 'CIRCULAR_DEPENDENCY') return;
      warn(w);
    },
  }));

  // rewrite cross-package externals `bare` → version-qualified full-id
  const externalMap = new Map();
  const paths = (id) => {
    const f = resolveSpecifier(fileSystem, resolver, id, baseDir)?.full || id;
    externalMap.set(id, f);
    return f;
  };
  // named register (SSR epic stage 1) — same rationale as buildModules.generateSystem; production
  // minify mangles only artifact-internal scope (linkage names are string literals)
  const { output } = await bundle.generate({
    format: 'system', name: full, exports: 'named', sourcemap, paths,
    sourcemapPathTransform: sourcemapPathTransformFor(sourceBase),
    plugins: mode === 'production' ? [minifyChunk(engine)] : [],
  });
  const watchFiles = bundle.watchFiles.slice();
  await bundle.close();

  const chunk = output.find((o) => o.type === 'chunk');
  assertNamedRegister(chunk.code, full, buildConfig); // protocol invariant
  const map = sourcemap === true && chunk.map ? chunk.map.toString() : null;
  return {
    full,
    jsCode: chunk.code,
    map,
    imports: [...externalMap.values()], // full-ids
    rawImports: [...externalMap.keys()], // bare specifiers (for closure traversal)
    watchFiles,
  };
}
