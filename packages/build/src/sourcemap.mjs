import { path } from './nodeApi.mjs';

/**
 * Unified `sources` form in sourcemaps.
 *
 * The engines relativize paths differently and both badly: native rollup — against
 * `process.cwd()` (the form depends on which directory the build runs from), `@rollup/browser` —
 * against `/`, because it has no `cwd` at all. We normalize to a path RELATIVE TO THE ROOT of
 * the distributive: the engines start to agree, and the form stops depending on the machine and
 * the launch directory.
 *
 * The engines can be told apart by what they put in `sourcemapPath`: the native one gives an
 * absolute path (and `rel` relative to it), the wasm one — a bare file name (and `rel` = an
 * absolute path without the leading slash). This contract is pinned by `sourcemapForm`.
 *
 * Changing the form is safe: `sourcesContent` is inlined into the maps, so `sources` acts as a
 * label in devtools, not as a load address.
 */
export function sourcemapPathTransformFor(sourceBase) {
  return (relativeSourcePath, sourcemapPath) => {
    const absolute = sourcemapPath && path.isAbsolute(sourcemapPath)
      ? path.resolve(path.dirname(sourcemapPath), relativeSourcePath)
      : path.resolve('/', relativeSourcePath);
    return path.relative(sourceBase, absolute).split(path.sep).join('/');
  };
}
