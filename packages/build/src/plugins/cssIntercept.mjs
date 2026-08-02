import { path } from '../nodeApi.mjs';
import { CLIENT_CONDITIONS } from '../conditions.mjs';

/**
 * Rollup plugin: keep `*.css` imports OUT of the module JS (System artifact carries no CSS),
 * but record their resolved paths so the CSS pipeline can emit a co-located stylesheet artifact.
 * Relative imports resolve against the importer; BARE imports ('@distrojs/ui/ui.css')
 * resolve through the fileSystem FROM the importer's directory — library css lands in the consuming
 * MODULE's scoped artifact (dependency artifacts carry no css; duplication accepted).
 * `baseDir` — resolution context for the entry (it has no importer).
 */
export function cssIntercept(collected, resolver, baseDir) {
  return {
    name: 'distrojs-css-intercept',
    resolveId(source, importer) {
      if (!source.endsWith('.css')) return null;
      const isPathLike = source.startsWith('.') || path.isAbsolute(source);
      let resolved;
      if (isPathLike) {
        resolved = importer
          ? path.resolve(path.dirname(importer), source)
          : path.resolve(source);
      } else {
        // resolve from the importing file's package first (pnpm: deps live per-package)
        resolved = resolver.resolve(source, importer ? path.dirname(importer) : baseDir, CLIENT_CONDITIONS);
      }
      collected.push(resolved);
      // css is read by `processCss`, not rollup (a stub is served below) — so we add it to the
      // watch list here, otherwise a style edit would not invalidate the module artifact
      this.addWatchFile(resolved);
      return { id: resolved, external: false };
    },
    load(id) {
      if (id.endsWith('.css')) return 'export default undefined;';
      return null;
    },
  };
}
