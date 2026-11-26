import { path } from './nodeApi.mjs';
import { packageDirOf } from './packageMeta.mjs';

/**
 * Legacy `browser` field in package.json.
 *
 * This is NOT an `exports` condition but an older, entirely different mechanism — a substitution
 * map inside the package:
 *
 *     "browser": { "./lib/node.js": "./lib/browser.js", "crypto": false }
 *
 * The value `false` means "this does not exist in the browser, substitute a stub". There is also
 * a string form (`"browser": "./dist/browser.js"`) — an alternative package ENTRY; it applies
 * only when there is no `exports` map, because `exports` is more modern and overrides the
 * legacy fields.
 *
 * This used to be handled by `@rollup/plugin-node-resolve({ browser: true })`. After moving
 * resolution onto the port the mechanism got lost: nothing in the current closure uses it
 * (otherwise the artifact comparison would not have matched), but on a new dependency it would
 * misfire as quietly as zod's conditional `exports` did.
 *
 * Lives OUTSIDE the port: it only needs `readJson` and the upward walk (`packageMeta`), so it
 * works with any port implementation.
 */

/** Stub specifier: `"…": false` in the map. The plugin serves an empty module for it. */
export const BROWSER_EMPTY = '\0mosetta-browser-empty';

const EXTENSIONS = ['', '.mjs', '.js', '.ts', '.tsx', '.json'];

function readPackage(fileSystem, dir) {
  try {
    return fileSystem.readJson(path.join(dir, 'package.json'));
  } catch {
    return null;
  }
}

// map keys are written inconsistently: './lib/x.js', 'lib/x.js', './lib/x' — normalize both sides
function lookup(map, relative) {
  const candidates = [relative, relative.replace(/^\.\//, '')];
  for (const base of candidates) {
    for (const ext of EXTENSIONS) {
      const withExt = base.endsWith(ext) ? base : base + ext;
      for (const key of [withExt, `./${withExt.replace(/^\.\//, '')}`]) {
        if (Object.hasOwn(map, key)) return map[key];
      }
    }
    // and the reverse case: the map has the path WITHOUT an extension, we have it with one
    const stripped = base.replace(/\.(mjs|js|ts|tsx|json)$/, '');
    for (const key of [stripped, `./${stripped.replace(/^\.\//, '')}`]) {
      if (Object.hasOwn(map, key)) return map[key];
    }
  }
  return undefined;
}

/**
 * Apply the owning package's `browser` map to an already resolved ABSOLUTE path.
 * Returns the path (possibly substituted), or `BROWSER_EMPTY` for `false`.
 * Without the `browser` condition in the set — identity.
 */
export function applyBrowserField(fileSystem, file, conditions) {
  if (!conditions?.includes('browser')) return file;
  const dir = packageDirOf(fileSystem, file);
  if (!dir) return file;
  const pkg = readPackage(fileSystem, dir);
  const map = pkg?.browser;
  if (!map || typeof map !== 'object') return file;
  const relative = `./${path.relative(dir, file).split(path.sep).join('/')}`;
  const hit = lookup(map, relative);
  if (hit === undefined) return file;
  if (hit === false) return BROWSER_EMPTY;
  return path.resolve(dir, hit);
}

/**
 * The string form — an alternative package entry. Applies only to the ROOT specifier
 * (`'lodash'` but not `'lodash/get'`) and only when there is no `exports` map.
 */
export function applyBrowserEntry(fileSystem, specifier, file, conditions) {
  if (!conditions?.includes('browser')) return file;
  if (specifier.startsWith('.') || path.isAbsolute(specifier)) return file;
  const dir = packageDirOf(fileSystem, file);
  if (!dir) return file;
  const pkg = readPackage(fileSystem, dir);
  if (!pkg || pkg.exports || typeof pkg.browser !== 'string') return file;
  if (pkg.name && specifier !== pkg.name) return file; // subpath — the root entry does not apply
  return path.resolve(dir, pkg.browser);
}

/**
 * Bare-specifier substitution inside a package's own `browser` map (e.g. `"crypto": false`).
 * Returns `BROWSER_EMPTY`, a substituted absolute path, or `null` when untouched.
 */
export function applyBrowserBareMap(fileSystem, specifier, fromDir, conditions) {
  if (!conditions?.includes('browser')) return null;
  if (specifier.startsWith('.') || path.isAbsolute(specifier)) return null;
  const dir = packageDirOf(fileSystem, path.join(fromDir, '_'));
  if (!dir) return null;
  const pkg = readPackage(fileSystem, dir);
  const map = pkg?.browser;
  if (!map || typeof map !== 'object' || !Object.hasOwn(map, specifier)) return null;
  const hit = map[specifier];
  if (hit === false) return BROWSER_EMPTY;
  if (typeof hit === 'string' && hit.startsWith('.')) return path.resolve(dir, hit);
  return null;
}
