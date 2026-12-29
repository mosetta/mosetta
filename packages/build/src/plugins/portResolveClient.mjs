import { path } from '../nodeApi.mjs';
import { CLIENT_CONDITIONS } from '../conditions.mjs';
import { applyBrowserField, applyBrowserEntry, applyBrowserBareMap, BROWSER_EMPTY } from '../browserField.mjs';
import { probeFile, isDirectoryRequest } from '../probeFile.mjs';
import { inlineInputSourcemap } from './portResolveEsbuild.mjs';

const LOADER = { '.ts': 'ts', '.tsx': 'tsx', '.js': 'js', '.jsx': 'jsx', '.mjs': 'js', '.cjs': 'js', '.json': 'json' };

/**
 * Client-side esbuild resolver & loader ON TOP OF THE PORT.
 *
 * Handles both:
 *  - `externalizeBare: true` (tiles and external dependency artifacts): relative/absolute imports
 *    resolve through `fileSystem` with `browser` field support; bare imports are externalized and
 *    rewritten to version-qualified full-ids, split into `eagerExternalMap` vs `lazyExternalMap`
 *    (`args.kind === 'dynamic-import'`).
 *  - `externalizeBare: false` (self-contained IIFE such as `loader.js`): bare imports are resolved
 *    and bundled in via `resolver` + `CLIENT_CONDITIONS` + `browser` field.
 */
export function portResolveClient(fileSystem, resolver, baseDir, {
  externalizeBare = true,
  resolveExternal = null,
  eagerExternalMap = null,
  lazyExternalMap = null,
  watched = null,
} = {}) {
  const canonical = (file) => {
    try {
      return fileSystem.realPath(file);
    } catch {
      return file;
    }
  };

  return {
    name: 'mosetta-port-resolve-client',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') {
          const p = canonical(args.path);
          watched?.add(p);
          return { path: p };
        }

        const fromDir = args.resolveDir
          || (args.importer && path.isAbsolute(args.importer) ? path.dirname(args.importer) : baseDir);

        if (args.path.startsWith('.') || path.isAbsolute(args.path)) {
          const target = path.isAbsolute(args.path) ? args.path : path.resolve(fromDir, args.path);
          const found = probeFile(fileSystem, target, { directoryOnly: isDirectoryRequest(args.path), watched });
          if (!found) return null;
          const mapped = applyBrowserField(fileSystem, canonical(found), CLIENT_CONDITIONS);
          if (mapped === BROWSER_EMPTY) return { path: BROWSER_EMPTY, namespace: 'mosetta-browser-empty' };
          watched?.add(mapped);
          return { path: mapped };
        }

        if (externalizeBare) {
          // Check package-level `browser` map first (e.g. `"crypto": false` inside a package).
          const browserMapped = applyBrowserBareMap(fileSystem, args.path, fromDir, CLIENT_CONDITIONS);
          if (browserMapped === BROWSER_EMPTY) {
            return { path: BROWSER_EMPTY, namespace: 'mosetta-browser-empty' };
          }
          if (typeof browserMapped === 'string') {
            watched?.add(browserMapped);
            return { path: browserMapped };
          }
          // Bare specifier: external! Rewrite to version-qualified full-id.
          const full = (resolveExternal && resolveExternal(args.path)) || args.path;
          if (args.kind === 'dynamic-import') {
            lazyExternalMap?.set(args.path, full);
          } else {
            eagerExternalMap?.set(args.path, full);
          }
          return { path: full, external: true };
        }

        // Self-contained bundle (e.g. loader.js): resolve bare imports through the catalog.
        try {
          const resolved = canonical(resolver.resolve(args.path, fromDir, CLIENT_CONDITIONS));
          const entry = applyBrowserEntry(fileSystem, args.path, resolved, CLIENT_CONDITIONS);
          const mapped = applyBrowserField(fileSystem, entry, CLIENT_CONDITIONS);
          if (mapped === BROWSER_EMPTY) return { path: BROWSER_EMPTY, namespace: 'mosetta-browser-empty' };
          watched?.add(mapped);
          return { path: mapped };
        } catch {
          return null;
        }
      });

      build.onLoad({ filter: /.*/, namespace: 'mosetta-browser-empty' }, () => ({
        contents: 'export default {};\n',
        loader: 'js',
      }));

      build.onLoad({ filter: /.*/ }, (args) => {
        watched?.add(args.path);
        const raw = fileSystem.readFile(args.path, 'utf8');
        return {
          contents: inlineInputSourcemap(fileSystem, args.path, raw, watched),
          loader: LOADER[path.extname(args.path)] ?? 'js',
          resolveDir: path.dirname(args.path),
        };
      });
    },
  };
}
