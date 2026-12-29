import { path } from './nodeApi.mjs';
import { packageDirOf } from './packageMeta.mjs';
import { resolveSpecifier } from './specifiers.mjs';
import { generateFactory } from './buildModules.mjs';

/**
 * Build one external dependency (npm or framework package) into a passive factory artifact.
 * Internal/relative imports are bundled; cross-package bare imports stay external (rewritten to
 * version-qualified full-ids). CJS dependencies (react, react-dom, scheduler) are handled
 * natively by esbuild with no `cjs-module-lexer` facade needed.
 * @param {object} fileSystem
 * @param {{resolver: object, resolvedFile: string, full: string, mode?: string,
 *   buildConfig?: object | null, engine: object, sourceBase: string}} options
 */
export async function buildDependency(fileSystem, { resolver, resolvedFile, full, mode = 'development', buildConfig = null, engine, sourceBase }) {
  // this dependency's OWN transitives resolve from ITS package — dockview finds
  // dockview-core in its .pnpm neighbourhood, no app-level declarations
  const baseDir = packageDirOf(fileSystem, resolvedFile) ?? path.dirname(resolvedFile);
  // maps are always EXTERNAL (placed into the private counterpart by writeJs); in dev,
  // heavy vendor deps (react) skip map generation entirely — nobody debugs their internals
  const isTS = /\.tsx?$/.test(resolvedFile);
  const wantSourcemap = mode === 'production' || isTS;

  const { code, map, imports, lazyImports, rawImports, watchFiles } = await generateFactory({
    engine,
    fileSystem,
    resolver,
    sourceBase,
    baseDir,
    input: resolvedFile,
    name: full,
    wantSourcemap,
    resolveExternal: (id) => resolveSpecifier(fileSystem, resolver, id, baseDir)?.full,
    minified: mode === 'production',
    buildConfig,
    target: 'dependency',
    mode,
  });

  return {
    full,
    jsCode: code,
    map,
    imports,
    lazyImports,
    rawImports,
    watchFiles,
  };
}
