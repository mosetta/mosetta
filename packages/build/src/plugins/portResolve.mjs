import { path } from '../nodeApi.mjs';
import { CLIENT_CONDITIONS } from '../conditions.mjs';
import { applyBrowserField, applyBrowserEntry, BROWSER_EMPTY } from '../browserField.mjs';
import { probeFile, isDirectoryRequest } from '../probeFile.mjs';

const isOwnedByAnotherPlugin = (id) => id.includes('\0') || id.includes('?');

/**
 * Resolver and loader of the module graph ON TOP OF THE PORT.
 *
 * Replaces two at once: `@rollup/plugin-node-resolve` and rollup's BUILT-IN resolver — both hit
 * the disk past the port, so "a builder without node" held only at the outer layer. Now all
 * module-graph I/O goes through `fileSystem`, and a second port implementation gets the graph
 * for free.
 *
 * The position in the plugin list is SIGNIFICANT and mirrors the old one: where `nodeResolve`
 * stood — in its place; where there was no resolver and the built-in worked — last. Otherwise
 * we would intercept what used to reach `cssIntercept`, `assets`, `commonjs` or the transpiler.
 */
export function portResolve(fileSystem, resolver, baseDir) {
  // Symlinks are dereferenced DELIBERATELY: rollup and node-resolve do this by default
  // (`preserveSymlinks: false`), and the whole graph currently lives in realpath form — a
  // workspace package is seen as `packages/react/src/...`, not as a path inside node_modules.
  // Without this, ids would fork and the same file would enter the bundle twice.
  const canonical = (file) => {
    try {
      return fileSystem.realPath(file);
    } catch {
      return file;
    }
  };

  return {
    name: 'distrojs-port-resolve',

    resolveId(source, importer) {
      if (isOwnedByAnotherPlugin(source)) return null;

      const fromDir = importer && !isOwnedByAnotherPlugin(importer)
        ? path.dirname(importer)
        : baseDir;

      if (path.isAbsolute(source) || source.startsWith('.')) {
        const target = path.isAbsolute(source) ? source : path.resolve(fromDir, source);
        // a trailing slash disables node's file branch — decide by the ORIGINAL specifier
        const found = probeFile(fileSystem, target, { directoryOnly: isDirectoryRequest(source) });
        // the owning package's legacy `browser` map also hits the package's INTERNAL paths
        return found ? applyBrowserField(fileSystem, canonical(found), CLIENT_CONDITIONS) : null;
      }

      // bare: exports maps and conditions are policy over the package catalog — the resolver's job
      try {
        const resolved = canonical(resolver.resolve(source, fromDir, CLIENT_CONDITIONS));
        const entry = applyBrowserEntry(fileSystem, source, resolved, CLIENT_CONDITIONS);
        return applyBrowserField(fileSystem, entry, CLIENT_CONDITIONS);
      } catch {
        return null; // let rollup decide: an external import or an honest error
      }
    },

    load(id) {
      // `"…": false` in the browser map — the module does not exist in the browser, serve a stub
      if (id === BROWSER_EMPTY) return 'export default {};\n';
      if (isOwnedByAnotherPlugin(id)) return null;
      try {
        const code = fileSystem.readFile(id, 'utf8');
        // The file was read by US, not by rollup — so WE must also put it into the watch list:
        // rollup fills `bundle.watchFiles` only from its own loader, which never runs with the
        // port. Without this line the list is empty, and everything resting on it silently
        // breaks: mtime cache invalidation and the dev server's watching of sources OUTSIDE
        // `modules/` (in the monorepo that is every workspace library). The path here is already
        // dereferenced (`canonical`), so a workspace symlink points at the real file.
        this.addWatchFile(id);
        return code;
      } catch {
        return null;
      }
    },
  };
}
