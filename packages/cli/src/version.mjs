/**
 * @doc mosetta version
 *
 * `mosetta version <patch|minor|major> [--package <package name>]` — raises the version
 * of a tile palette where it lives, the `version` of its `package.json`, and nothing else: the
 * build names every tile after it. Without `--package`, the palette at the root; with one, the
 * dependency package `name` points at (scoped `@scope/pkg` or unscoped `pkg`). A deployed version
 * never changes — a change ships under a new one, so this comes before {@link push|mosetta push}
 * or a deploy.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { sectionLog } from './log.mjs';

const LEVELS = ['patch', 'minor', 'major'];

/** the next X.Y.Z at `level` */
export function nextVersion(version, level) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '');
  if (!match) throw new Error(`version "${version}" is not X.Y.Z`);
  if (!LEVELS.includes(level)) throw new Error(`"${level}" is not one of ${LEVELS.join(', ')}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (level === 'major') return `${major + 1}.0.0`;
  if (level === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Resolve the directory of `name` (`@scope/pkg` or `pkg`) even when `exports["."]` is absent. */
function packageDirOfName(root, name) {
  const requireFromRoot = createRequire(path.join(root, 'package.json'));

  try {
    const pkgJsonPath = requireFromRoot.resolve(`${name}/package.json`);
    const dir = path.dirname(fs.realpathSync(pkgJsonPath));
    if (readJson(path.join(dir, 'package.json')).name === name) return dir;
  } catch { /* fall through to node_modules walk & entrypoint resolution */ }

  const nameParts = name.split('/');
  let cursor = path.resolve(root);
  for (;;) {
    const candidate = path.join(cursor, 'node_modules', ...nameParts, 'package.json');
    if (fs.existsSync(candidate) && readJson(candidate).name === name) {
      return path.dirname(fs.realpathSync(candidate));
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  try {
    let dir = path.dirname(fs.realpathSync(requireFromRoot.resolve(name)));
    for (;;) {
      const file = path.join(dir, 'package.json');
      if (fs.existsSync(file) && readJson(file).name === name) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch { /* throw standard error below */ }

  throw new Error(`package ${name}: its package.json was not found`);
}

/**
 * The directory of what `target` names: the root package itself (if omitted or matching root `name`)
 * or a resolved dependency package (`@scope/pkg` or `pkg`).
 */
export function distributionDir(root, target) {
  if (!target) return root;
  const rootPkgPath = path.join(root, 'package.json');
  if (fs.existsSync(rootPkgPath)) {
    try {
      const rootPkg = readJson(rootPkgPath);
      if (rootPkg?.name === target) return root;
    } catch { /* fall through */ }
  }
  return packageDirOfName(root, target);
}

/** raise the version of `target` at `level`; the package.json keeps its own formatting */
export function raiseVersion(root, { target, level, log = sectionLog('version') } = {}) {
  const dir = distributionDir(root, target);
  const file = path.join(dir, 'package.json');
  const text = fs.readFileSync(file, 'utf8');
  const { name, version } = JSON.parse(text);
  const next = nextVersion(version, level);
  fs.writeFileSync(file, text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${next}$2`));
  log(`${name}: ${version} → ${next}`);
  return { name, from: version, to: next, dir };
}
