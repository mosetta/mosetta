import { path } from '../nodeApi.mjs';
import { CLIENT_CONDITIONS } from '../conditions.mjs';

/**
 * Esbuild plugin: keep `*.css` imports OUT of the module JS (factory artifact carries no CSS),
 * while recording their resolved paths so the CSS pipeline can emit co-located or shared
 * stylesheet artifacts.
 *
 * Uses a relative virtual path so dev comments and sourcemaps never leak host-specific paths.
 */
export function cssIntercept(collected, resolver, baseDir, watched, fileSystem) {
  return {
    name: 'mosetta-css-intercept',
    setup(build) {
      // onResolve can finish in any order. Recover the cascade from the
      // ordered import edges, including styles reached through sibling JS files.
      build.initialOptions.metafile = true;
      const styles = new Map();
      build.onResolve({ filter: /\.css$/ }, (args) => {
        const fromDir = args.resolveDir || baseDir;
        const isPathLike = args.path.startsWith('.') || path.isAbsolute(args.path);
        let resolved;
        if (isPathLike) {
          resolved = path.isAbsolute(args.path) ? args.path : path.resolve(fromDir, args.path);
        } else {
          resolved = resolver.resolve(args.path, fromDir, CLIENT_CONDITIONS);
        }
        watched?.add(resolved);
        const rel = isPathLike ? path.relative(baseDir, resolved).split(path.sep).join('/') : args.path;
        const key = `mosetta-css:${rel}`;
        const refs = styles.get(key) ?? new Map();
        refs.set(args.importer, resolved);
        styles.set(key, refs);
        return { path: rel, namespace: 'mosetta-css' };
      });

      build.onEnd(({ metafile, errors }) => {
        if (errors.length || !styles.size) return;
        if (!metafile) throw new Error('CSS import order requires esbuild metafile output');
        const visited = new Set();
        const ordered = new Set();
        const pending = Object.values(metafile.outputs).filter((out) => out.entryPoint)
          .map((out) => ({ file: out.entryPoint })).reverse();
        while (pending.length) {
          const { file, importer } = pending.pop();
          const refs = styles.get(file);
          if (refs) {
            // A bare specifier can resolve to different package versions in
            // different importers. The virtual module name alone is ambiguous.
            let ref;
            if (refs.size === 1) {
              ref = refs.values().next().value;
            } else {
              // Metafile paths can use the checkout alias, while the resolver
              // keys each edge by its physical importer.
              const key = path.resolve(build.initialOptions.absWorkingDir ?? baseDir, importer);
              ref = refs.get(key) ?? (fileSystem.exists(key) ? refs.get(fileSystem.realPath(key)) : undefined);
            }
            if (!ref) throw new Error(`Ambiguous CSS import ${file} from ${importer}`);
            ordered.add(ref);
            continue;
          }
          if (visited.has(file)) continue;
          visited.add(file);
          const imports = metafile.inputs[file]?.imports ?? [];
          for (let i = imports.length - 1; i >= 0; i--) {
            const edge = imports[i];
            if (!edge.external) pending.push({ file: edge.path, importer: file });
          }
        }
        collected.push(...ordered);
      });

      build.onLoad({ filter: /.*/, namespace: 'mosetta-css' }, () => ({
        contents: 'export default undefined;',
        loader: 'js',
      }));
    },
  };
}
