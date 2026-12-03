// VERSIONS of distributions. Canonical references embed dotted semver (`@1.2.0`); a deployed
// version never changes, and versions compare numerically (`0.0.10` is after `0.0.9`).
import { formatBlueprintRef, formatTileId, parseBlueprintRef, parseDepId, parseTileId } from '@mosetta/core/naming';

/** the version a reference names, dotted (`1.2.0`), or null for one that names none (`@live`) */
export function versionOfReference(reference: string): string | null {
  const parsed = parseBlueprintRef(reference) ?? parseDepId(reference);
  return parsed && parsed.version !== 'live' ? parsed.version : null;
}

/** the same module at another version */
export function withVersion(reference: string, version: string): string {
  const parsed = parseBlueprintRef(reference);
  if (!parsed || parsed.version === 'live') return reference;
  const next = { ...parsed, version: version.trim() };
  return parseTileId(reference) ? formatTileId(next) : formatBlueprintRef(next);
}

const NUMERIC_ID_RE = /^[0-9]+$/;

interface IParsedVersion {
  readonly core: number[];
  readonly pre: string[];
}

function parseVersion(version: string): IParsedVersion {
  const noBuild = version.trim().split('+', 1)[0];
  const dash = noBuild.indexOf('-');
  const coreStr = dash >= 0 ? noBuild.slice(0, dash) : noBuild;
  const preStr = dash >= 0 ? noBuild.slice(dash + 1) : '';
  return {
    core: coreStr.split(/[._]/).map((part) => Number.parseInt(part, 10) || 0),
    pre: preStr ? preStr.split('.') : [],
  };
}

function comparePreIdentifier(a: string, b: string): number {
  const aNum = NUMERIC_ID_RE.test(a);
  const bNum = NUMERIC_ID_RE.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  if (aNum !== bNum) return aNum ? -1 : 1;
  return a < b ? -1 : 1;
}

/** < 0 when `a` comes before `b`, > 0 after, 0 for the same version — in either spelling */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < Math.max(left.core.length, right.core.length); i++) {
    const delta = (left.core[i] ?? 0) - (right.core[i] ?? 0);
    if (delta) return delta;
  }
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1;
  if (!right.pre.length) return -1;
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    if (left.pre[i] !== right.pre[i]) return comparePreIdentifier(left.pre[i], right.pre[i]);
  }
  return left.pre.length - right.pre.length;
}

/** the latest of some versions, or undefined for none */
export function latestVersion(versions: Iterable<string>): string | undefined {
  let latest: string | undefined;
  for (const version of versions) {
    if (latest === undefined || compareVersions(version, latest) > 0) latest = version;
  }
  return latest;
}
