import { path } from '../nodeApi.mjs';
import { CLIENT_CONDITIONS } from '../conditions.mjs';

/**
 * Esbuild plugin: keep `*.css` imports OUT of the module JS (factory artifact carries no CSS),
 * while recording their resolved paths so the CSS pipeline can emit co-located or shared
 * stylesheet artifacts.
 *
 * Uses a relative virtual path so dev comments and sourcemaps never leak host-specific paths.
 */
export function cssIntercept(collected, resolver, baseDir, watched) {
  return {
    name: 'mosetta-css-intercept',
    setup(build) {
      build.onResolve({ filter: /\.css$/ }, (args) => {
        const fromDir = args.resolveDir || baseDir;
        const isPathLike = args.path.startsWith('.') || path.isAbsolute(args.path);
        let resolved;
        if (isPathLike) {
          resolved = path.isAbsolute(args.path) ? args.path : path.resolve(fromDir, args.path);
        } else {
          resolved = resolver.resolve(args.path, fromDir, CLIENT_CONDITIONS);
        }
        collected.push(resolved);
        watched?.add(resolved);
        const rel = isPathLike ? path.relative(baseDir, resolved).split(path.sep).join('/') : args.path;
        return { path: rel, namespace: 'mosetta-css' };
      });

      build.onLoad({ filter: /.*/, namespace: 'mosetta-css' }, () => ({
        contents: 'export default undefined;',
        loader: 'js',
      }));
    },
  };
}
