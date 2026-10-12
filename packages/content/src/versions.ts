// VERSIONS of distributions (ADR-0061). A module's full id carries its distribution's version in
// the encoded form (`…_v_1_2_0`), the catalog names it dotted (`1.2.0`); a deployed version never
// changes, and versions compare as the numbers they are — `0.0.10` is after `0.0.9`.

/** the version a reference names, dotted (`1.2.0`), or null for one that names none (`_v_live`) */
export function versionOfReference(reference: string): string | null {
  const encoded = /_v_(\d+(?:_\d+)*)$/.exec(reference)?.[1];
  return encoded ? encoded.replace(/_/g, '.') : null;
}

/** a version as a full id spells it */
export const encodeVersion = (version: string): string => version.trim().replace(/[^a-zA-Z0-9]/g, '_');

/** the same module at another version */
export function withVersion(reference: string, version: string): string {
  return reference.replace(/_v_[A-Za-z0-9_]+$/, `_v_${encodeVersion(version)}`);
}

/** the numbers of a version, in either spelling (`1.2.0`, `1_2_0`) */
const partsOf = (version: string): number[] => version.split(/[._]/).map((part) => Number.parseInt(part, 10) || 0);

/** < 0 when `a` comes before `b`, > 0 after, 0 for the same version — in either spelling */
export function compareVersions(a: string, b: string): number {
  const left = partsOf(a);
  const right = partsOf(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

/** the latest of some versions, or undefined for none */
export function latestVersion(versions: Iterable<string>): string | undefined {
  let latest: string | undefined;
  for (const version of versions) {
    if (latest === undefined || compareVersions(version, latest) > 0) latest = version;
  }
  return latest;
}
