import { parse as parseYaml } from 'yaml';
import { crypto as browserCrypto } from './nodeApiBrowser';
import { parseSemver } from './semverRange';

/** pnpm's default peer suffix hash cutoff — matches @mosetta/build/scanner. */
const PEER_DIR_MAX_LENGTH = 120;
const VALID_PKG_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;

export interface ILockPackageEntry {
  readonly name: string;
  readonly version: string;
  readonly depPath: string;
  readonly integrity: string | null;
  /** Relative path inside the virtual root where this package's files live (e.g. `node_modules/.pnpm/.../node_modules/<name>`). */
  readonly dirRel: string;
}

interface ILockImporterEntry {
  readonly specifier?: string;
  readonly version?: string;
}

interface ILockImporter {
  readonly dependencies?: Readonly<Record<string, ILockImporterEntry>>;
  readonly devDependencies?: Readonly<Record<string, ILockImporterEntry>>;
}

interface IParsedLockDocument {
  readonly lockfileVersion?: string | number;
  readonly importers?: Readonly<Record<string, ILockImporter>>;
  readonly packages?: Readonly<Record<string, { readonly resolution?: { readonly integrity?: string } }>>;
  readonly snapshots?: Readonly<Record<string, unknown>>;
}

/**
 * Pure portable implementation of pnpm's `depPathToFilename` (zero Node/fs dependencies,
 * byte-identical to `@pnpm/dependency-path`).
 */
export function depPathToFilename(depPath: string, maxLengthWithoutHash = PEER_DIR_MAX_LENGTH): string {
  const unescaped = depPath.startsWith('file:')
    ? depPath.replace(':', '+')
    : depPath.startsWith('/')
      ? depPath.slice(1)
      : depPath;
  let filename = unescaped.replace(/[\\/:*?"<>|#]/g, '+');
  if (filename.includes('(')) {
    filename = filename
      .replace(/\)$/, '')
      .replace(/\)\(|\(|\)/g, '_');
  }
  if (filename.length > maxLengthWithoutHash || (filename !== filename.toLowerCase() && !filename.startsWith('file+'))) {
    const shortHash = browserCrypto.createHash('sha256').update(filename).digest('hex').slice(0, 32);
    return `${filename.slice(0, maxLengthWithoutHash - 33)}_${shortHash}`;
  }
  return filename;
}

export function isValidNpmPackageName(name: string): boolean {
  return VALID_PKG_NAME_RE.test(name) && !name.includes('..');
}

function isLockfileV9(lock: IParsedLockDocument | null): lock is IParsedLockDocument {
  return Boolean(lock && String(lock.lockfileVersion ?? '').startsWith('9'));
}

function parseLockDocument(yamlText: string): IParsedLockDocument | null {
  return parseYaml(yamlText) as IParsedLockDocument | null;
}

export function parseExistingDirectVersions(existingLock?: string | null): Map<string, string> {
  const preferred = new Map<string, string>();
  if (!existingLock) return preferred;
  try {
    const doc = parseLockDocument(existingLock);
    const root = doc?.importers?.['.'];
    for (const section of [root?.dependencies, root?.devDependencies]) {
      for (const [name, entry] of Object.entries(section ?? {})) {
        if (typeof entry?.version !== 'string') continue;
        const clean = entry.version.split('(')[0] ?? '';
        if (parseSemver(clean)) preferred.set(name, clean);
      }
    }
  } catch {
    // fallback: corrupt existing lockfile is ignored so resolution starts fresh
  }
  return preferred;
}

function sectionMatches(
  declared: Readonly<Record<string, string>> | undefined,
  locked: Readonly<Record<string, ILockImporterEntry>> | undefined,
): boolean {
  const lockedMap = locked ?? {};
  for (const [name, spec] of Object.entries(declared ?? {})) {
    const entry = lockedMap[name];
    if (!entry || entry.specifier !== spec || typeof entry.version !== 'string') return false;
  }
  return true;
}

/**
 * Checks whether an existing `pnpm-lock.yaml` v9 already covers every direct dependency declared in
 * `package.json` with a matching specifier. Used by the browser client to decide whether a lock
 * refresh is needed before building.
 */
export function lockMatchesPackageJson(packageJsonText: string, lockYamlText: string | null | undefined): boolean {
  if (!lockYamlText) return false;
  try {
    const pkg = JSON.parse(packageJsonText) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const lock = parseLockDocument(lockYamlText);
    if (!isLockfileV9(lock)) return false;
    const root = lock.importers?.['.'];
    if (!root) return false;
    return sectionMatches(pkg.dependencies, root.dependencies)
      && sectionMatches(pkg.devDependencies, root.devDependencies);
  } catch {
    // fallback: malformed package.json or lockfile cannot match
    return false;
  }
}

function collectIntegrities(
  packages: IParsedLockDocument['packages'],
): Map<string, string> {
  const integrities = new Map<string, string>();
  for (const [pkgKey, meta] of Object.entries(packages ?? {})) {
    if (typeof meta?.resolution?.integrity === 'string') {
      integrities.set(pkgKey, meta.resolution.integrity);
    }
  }
  return integrities;
}

function parseDepPath(depPath: string): { readonly name: string; readonly version: string } | null {
  const cut = depPath.indexOf('@', 1);
  if (cut <= 0) return null;
  const name = depPath.slice(0, cut);
  const verWithPeers = depPath.slice(cut + 1);
  const paren = verWithPeers.indexOf('(');
  const version = paren >= 0 ? verWithPeers.slice(0, paren) : verWithPeers;
  if (!isValidNpmPackageName(name) || !parseSemver(version)) return null;
  return { name, version };
}

/**
 * Extracts every concrete package tarball entry from a `pnpm-lock.yaml` v9 file, together with its
 * `.pnpm` virtual layout path (matching `@mosetta/build/scanner`).
 */
export function parseLockPackages(lockYamlText: string): readonly ILockPackageEntry[] {
  const lock = parseLockDocument(lockYamlText);
  if (!isLockfileV9(lock)) return [];

  const integrities = collectIntegrities(lock.packages);
  const depPaths = Object.keys(lock.snapshots ?? {});
  const keys = depPaths.length ? depPaths : Object.keys(lock.packages ?? {});
  const entries: ILockPackageEntry[] = [];
  for (const depPath of keys) {
    const parsed = parseDepPath(depPath);
    if (!parsed) continue;
    const baseKey = `${parsed.name}@${parsed.version}`;
    const dirRel = `node_modules/.pnpm/${depPathToFilename(depPath, PEER_DIR_MAX_LENGTH)}/node_modules/${parsed.name}`;
    entries.push({
      name: parsed.name,
      version: parsed.version,
      depPath,
      integrity: integrities.get(baseKey) ?? null,
      dirRel,
    });
  }
  return entries;
}
