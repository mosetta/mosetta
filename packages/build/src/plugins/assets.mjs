import { path } from '../nodeApi.mjs';
import { hashedAssetName } from '../hash.mjs';

export const ASSET_RE = /\.(png|jpe?g|gif|svg|webp|avif|ico|bmp|woff2?|ttf|eot|otf|mp4|webm|mp3|wav|ogg|pdf)$/i;

/**
 * Esbuild plugin: turn `import x from './img.png'` into a value resolved at runtime by
 * `@mosetta/runtime`'s `__asset(rel, import.meta.url)`. Records `{ out -> srcAbs }` so the asset
 * file is copied co-located with the module.
 *
 * Uses a relative virtual path (via `pluginData.abs` for reading) so dev comments and sourcemaps
 * in non-file namespaces never leak host-specific absolute paths.
 */
export function assets(collected, extraExtensions, fileSystem, baseDir, watched) {
  const extraRe = extraExtensions?.length
    ? new RegExp(`\\.(${extraExtensions.map((e) => e.replace(/^\./, '')).join('|')})$`, 'i')
    : null;
  const filter = extraRe
    ? new RegExp(`(?:${ASSET_RE.source}|${extraRe.source})`, 'i')
    : ASSET_RE;

  return {
    name: 'mosetta-assets',
    setup(build) {
      build.onResolve({ filter }, (args) => {
        const fromDir = args.resolveDir || baseDir;
        const abs = path.isAbsolute(args.path) ? args.path : path.resolve(fromDir, args.path);
        const rel = path.relative(baseDir, abs).split(path.sep).join('/');
        return { path: rel, namespace: 'mosetta-asset', pluginData: { abs } };
      });

      build.onLoad({ filter: /.*/, namespace: 'mosetta-asset' }, (args) => {
        const abs = args.pluginData?.abs ?? path.resolve(baseDir, args.path);
        const buf = fileSystem.readFile(abs);
        watched?.add(abs);
        const out = hashedAssetName(abs, buf);
        collected.set(out, abs);
        return {
          contents:
            `import { __asset } from '@mosetta/runtime';\n` +
            `export default __asset(${JSON.stringify('./' + out)}, import.meta.url);\n`,
          loader: 'js',
          resolveDir: baseDir,
        };
      });
    },
  };
}
