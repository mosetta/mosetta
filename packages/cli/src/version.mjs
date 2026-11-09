/**
 * @doc mosetta version
 *
 * `mosetta version <patch|minor|major> [--package <brand | package name>]` — raises the version
 * of a tile palette where it lives, the `version` of its `package.json`, and nothing else: the
 * build names every tile after it. Without `--package`, the palette at the root; with one, the
 * palette the name or brand points at. A deployed version never changes — a change ships under a
 * new one, so this comes before {@link push|mosetta push} or a deploy.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { sectionLog } from './log.mjs';

// `mosetta version <patch|minor|major> [--package <namespace | package name>]`: a deployed
// version never changes (deploy.mjs refuses new bytes under it), so a change ships under a new
// one. This raises it where it lives — the `version` of the distribution's package.json — and
// nothing else: the build names every module after it.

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

/** the directory of a package resolved from the app's root — walked up from its entry */
function packageDirOfName(root, name) {
  const requireFromRoot = createRequire(path.join(root, 'package.json'));
  let dir = path.dirname(fs.realpathSync(requireFromRoot.resolve(name)));
  for (;;) {
    const file = path.join(dir, 'package.json');
    if (fs.existsSync(file) && readJson(file).name === name) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`package ${name}: its package.json was not found`);
    dir = parent;
  }
}

/**
 * The directory of what `target` names: a package name (`@acme/ui`), a tile palette's brand
 * (`acme-ui` — the app itself or one of its libraries), or — nothing named — the app itself.
 */
export function distributionDir(root, target) {
  if (!target) return root;
  if (target.startsWith('@') || target.includes('/')) return packageDirOfName(root, target);
  const config = readJson(path.join(root, 'mosetta.json'));
  if (config.brand === target) return root;
  for (const library of [...(config.libraries ?? []), ...(config.devLibraries ?? [])]) {
    const dir = packageDirOfName(root, library);
    const own = path.join(dir, 'mosetta.json');
    if (fs.existsSync(own) && readJson(own).brand === target) return dir;
  }
  throw new Error(`no tile palette of ${root} has the brand "${target}"`);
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
