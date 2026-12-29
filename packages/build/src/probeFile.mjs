import { path } from './nodeApi.mjs';

/**
 * The extension probing order is build POLICY, inherited from the former
 * `@rollup/plugin-node-resolve({ extensions })` setting. This is NOT node's list:
 * `require.resolve` knows only `.js`/`.json`/`.node` and would never find `.ts`.
 */
export const PROBE_EXTENSIONS = ['.mjs', '.js', '.ts', '.tsx', '.json'];

// depth of the `main` → directory → `main` chain: protects against a self-pointing package.json
const MAX_MAIN_DEPTH = 8;

/**
 * Was a directory requested EXPLICITLY? In node a trailing slash (and also `.` and `..`)
 * completely disables the file branch: `./lib/` must resolve to the directory even when
 * `lib.js` sits next to it. The check must use the ORIGINAL specifier — `path.resolve`
 * strips the slash.
 */
export function isDirectoryRequest(source) {
  return /(?:^|\/)\.{0,2}$/.test(source) || source.endsWith('/');
}

function directoryMain(fileSystem, dir) {
  try {
    const pkg = fileSystem.readJson(path.join(dir, 'package.json'));
    return typeof pkg?.main === 'string' && pkg.main ? pkg.main : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a path to a concrete file — the shared probing for both resolvers (rollup and
 * esbuild), so the rule is ONE and directly testable.
 *
 * Replays node's order (`Module._findPath` → `tryExtensions` / `tryPackage`):
 *   LOAD_AS_FILE      — the exact file, then `+extension`;
 *   LOAD_AS_DIRECTORY — `main` from the directory's package.json, and only then `index.*`.
 *
 * Every item here cost a found bug: directory-over-file priority sent `./foo` to
 * `foo/index.js` past `foo.js`; skipping `main` sent a directory with its own package.json to
 * `index.js` past the declared entry; ignoring the trailing slash turned `./lib/` into
 * `lib.js`. All three — silently.
 *
 * Returns an absolute path or null.
 */
export function probeFile(fileSystem, target, { directoryOnly = false, depth = 0, watched = null } = {}) {
  if (!directoryOnly) {
    // a directory is not a file: `exists` does not know that, so we ask separately
    if (fileSystem.exists(target) && !fileSystem.isDirectory(target)) return target;

    const withExtension = PROBE_EXTENSIONS.map((e) => target + e).find((f) => fileSystem.exists(f));
    if (withExtension) return withExtension;
    // TypeScript ESM sources commonly import the emitted .js name. Resolve
    // through the supplied port before native esbuild can fall back to disk.
    if (target.endsWith('.js')) {
      // A subsequently emitted .js file supersedes the TypeScript fallback.
      watched?.add(target);
      const stem = target.slice(0, -3);
      for (const file of [stem + '.ts', stem + '.tsx']) {
        watched?.add(file);
        if (fileSystem.exists(file) && !fileSystem.isDirectory(file)) return file;
      }
    }
  }

  if (!fileSystem.isDirectory(target)) return null;

  const main = depth < MAX_MAIN_DEPTH ? directoryMain(fileSystem, target) : null;
  if (main) {
    const viaMain = probeFile(fileSystem, path.resolve(target, main), { depth: depth + 1 });
    if (viaMain) return viaMain;
  }

  return PROBE_EXTENSIONS.map((e) => path.join(target, `index${e}`)).find((f) => fileSystem.exists(f)) ?? null;
}
