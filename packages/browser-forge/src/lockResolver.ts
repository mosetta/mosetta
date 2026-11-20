import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { crypto as browserCrypto } from './nodeApiBrowser';

/** pnpm's default peer suffix hash cutoff — matches @mosetta/build/scanner. */
const PEER_DIR_MAX_LENGTH = 120;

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

const EXOTIC_SPEC_RE = /^(?:git\+|git:\/\/|github:|gitlab:|bitbucket:|https?:|file:|link:|workspace:|npm:|patch:|jsr:|catalog:)/i;
const VALID_PKG_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export interface INpmAbbreviatedVersion {
  readonly version: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
  readonly bundledDependencies?: readonly string[] | boolean;
  readonly dist?: {
    readonly integrity?: string;
    readonly shasum?: string;
    readonly tarball?: string;
  };
  readonly deprecated?: string;
}

export interface INpmAbbreviatedMetadata {
  readonly name: string;
  readonly 'dist-tags'?: Readonly<Record<string, string>>;
  readonly versions: Readonly<Record<string, INpmAbbreviatedVersion>>;
}

export type TMetadataFetcher = (pkgName: string) => Promise<INpmAbbreviatedMetadata | null>;

export interface ILockResolveOptions {
  readonly packageJson: string;
  readonly existingLock?: string | null;
  readonly fetchMetadata?: TMetadataFetcher;
  readonly registryUrl?: string;
  readonly maxPackages?: number;
}

export type TLockResolveResult
  = | { readonly ok: true; readonly lockYaml: string; readonly packageCount: number; readonly resolved: Readonly<Record<string, string>> }
    | { readonly ok: false; readonly fallback: true; readonly reason: string }
    | { readonly ok: false; readonly fallback: false; readonly error: string };

export interface ILockPackageEntry {
  readonly name: string;
  readonly version: string;
  readonly depPath: string;
  readonly integrity: string | null;
  /** Relative path inside the virtual root where this package's files live (e.g. `node_modules/.pnpm/.../node_modules/<name>`). */
  readonly dirRel: string;
}

interface ISemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

export function isValidNpmPackageName(name: string): boolean {
  return VALID_PKG_NAME_RE.test(name) && !name.includes('..');
}

export function parseSemver(raw: string): ISemver | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  const prerelease = m[4]
    ? m[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  };
}

export function compareSemver(a: ISemver, b: ISemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (!aPre.length && !bPre.length) return 0;
  if (!aPre.length) return 1;
  if (!bPre.length) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const x = aPre[i];
    const y = bPre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

interface IComparator {
  readonly op: '=' | '>' | '>=' | '<' | '<=';
  readonly target: ISemver;
}

function parsePartialVersion(raw: string): { readonly major: number | null; readonly minor: number | null; readonly patch: number | null; readonly prerelease: readonly (number | string)[] } | null {
  const cleaned = raw.trim().replace(/^[v=]+/, '');
  if (!cleaned || cleaned === '*' || cleaned.toLowerCase() === 'x') {
    return { major: null, minor: null, patch: null, prerelease: [] };
  }
  const [core, prePart] = cleaned.split('-', 2);
  const parts = core.split('.');
  if (parts.length > 3) return null;
  const toNum = (s: string | undefined): number | null | undefined => {
    if (s === undefined) return null;
    if (s === '*' || s.toLowerCase() === 'x') return null;
    if (!/^\d+$/.test(s)) return undefined;
    return Number(s);
  };
  const major = toNum(parts[0]);
  const minor = toNum(parts[1]);
  const patch = toNum(parts[2]);
  if (major === undefined || minor === undefined || patch === undefined) return null;
  const prerelease = prePart
    ? prePart.split('+')[0].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p))
    : [];
  return { major, minor, patch, prerelease };
}

function expandToken(token: string): IComparator[] | null {
  const trimmed = token.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'x' || trimmed === 'latest') return [];

  if (trimmed.startsWith('^')) {
    const p = parsePartialVersion(trimmed.slice(1));
    if (!p || p.major === null) return p ? [] : null;
    const lower: ISemver = { major: p.major, minor: p.minor ?? 0, patch: p.patch ?? 0, prerelease: p.prerelease };
    let upper: ISemver;
    if (p.major > 0) upper = { major: p.major + 1, minor: 0, patch: 0, prerelease: [] };
    else if (p.minor === null) upper = { major: 1, minor: 0, patch: 0, prerelease: [] };
    else if (p.minor > 0) upper = { major: 0, minor: p.minor + 1, patch: 0, prerelease: [] };
    else if (p.patch === null) upper = { major: 0, minor: 1, patch: 0, prerelease: [] };
    else upper = { major: 0, minor: 0, patch: p.patch + 1, prerelease: [] };
    return [{ op: '>=', target: lower }, { op: '<', target: upper }];
  }

  if (trimmed.startsWith('~')) {
    const p = parsePartialVersion(trimmed.slice(1));
    if (!p || p.major === null) return p ? [] : null;
    const lower: ISemver = { major: p.major, minor: p.minor ?? 0, patch: p.patch ?? 0, prerelease: p.prerelease };
    const upper: ISemver = p.minor === null
      ? { major: p.major + 1, minor: 0, patch: 0, prerelease: [] }
      : { major: p.major, minor: p.minor + 1, patch: 0, prerelease: [] };
    return [{ op: '>=', target: lower }, { op: '<', target: upper }];
  }

  const opMatch = /^(>=|<=|>|<|=)(.+)$/.exec(trimmed);
  if (opMatch) {
    const op = opMatch[1] as IComparator['op'];
    const p = parsePartialVersion(opMatch[2]);
    if (!p || p.major === null) return null;
    return [{ op, target: { major: p.major, minor: p.minor ?? 0, patch: p.patch ?? 0, prerelease: p.prerelease } }];
  }

  const p = parsePartialVersion(trimmed);
  if (!p) return null;
  if (p.major === null) return [];
  if (p.minor === null) {
    return [
      { op: '>=', target: { major: p.major, minor: 0, patch: 0, prerelease: [] } },
      { op: '<', target: { major: p.major + 1, minor: 0, patch: 0, prerelease: [] } },
    ];
  }
  if (p.patch === null) {
    return [
      { op: '>=', target: { major: p.major, minor: p.minor, patch: 0, prerelease: [] } },
      { op: '<', target: { major: p.major, minor: p.minor + 1, patch: 0, prerelease: [] } },
    ];
  }
  return [{ op: '=', target: { major: p.major, minor: p.minor, patch: p.patch, prerelease: p.prerelease } }];
}

function parseComparatorSet(clause: string): IComparator[] | null {
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(clause.trim());
  if (hyphen) {
    const lo = parsePartialVersion(hyphen[1]);
    const hi = parsePartialVersion(hyphen[2]);
    if (!lo || !hi || lo.major === null || hi.major === null) return null;
    const out: IComparator[] = [{ op: '>=', target: { major: lo.major, minor: lo.minor ?? 0, patch: lo.patch ?? 0, prerelease: lo.prerelease } }];
    if (hi.minor === null) out.push({ op: '<', target: { major: hi.major + 1, minor: 0, patch: 0, prerelease: [] } });
    else if (hi.patch === null) out.push({ op: '<', target: { major: hi.major, minor: hi.minor + 1, patch: 0, prerelease: [] } });
    else out.push({ op: '<=', target: { major: hi.major, minor: hi.minor, patch: hi.patch, prerelease: hi.prerelease } });
    return out;
  }
  const tokens = clause.trim().split(/\s+/).filter(Boolean);
  const comparators: IComparator[] = [];
  for (const token of tokens) {
    const expanded = expandToken(token);
    if (!expanded) return null;
    comparators.push(...expanded);
  }
  return comparators;
}

function matchesComparator(ver: ISemver, comp: IComparator): boolean {
  const cmp = compareSemver(ver, comp.target);
  if (comp.op === '=') return cmp === 0;
  if (comp.op === '>') return cmp > 0;
  if (comp.op === '>=') return cmp >= 0;
  if (comp.op === '<') return cmp < 0;
  return cmp <= 0;
}

function allowsPrerelease(ver: ISemver, set: readonly IComparator[]): boolean {
  if (!ver.prerelease.length) return true;
  return set.some((c) => c.target.prerelease.length > 0
    && c.target.major === ver.major
    && c.target.minor === ver.minor
    && c.target.patch === ver.patch);
}

export function satisfiesRange(version: string, range: string): boolean {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  const trimmed = range.trim();
  if (!trimmed || trimmed === '*' || trimmed === 'latest') return !parsed.prerelease.length;
  const clauses = trimmed.split('||');
  for (const clause of clauses) {
    const set = parseComparatorSet(clause);
    if (!set) continue;
    if (!allowsPrerelease(parsed, set)) continue;
    if (set.every((c) => matchesComparator(parsed, c))) return true;
  }
  return false;
}

export function isSupportedRange(range: string): boolean {
  const trimmed = range.trim();
  if (!trimmed || EXOTIC_SPEC_RE.test(trimmed)) return false;
  if (trimmed === '*' || trimmed === 'latest') return true;
  const clauses = trimmed.split('||');
  return clauses.length > 0 && clauses.every((clause) => parseComparatorSet(clause) !== null);
}

export function selectBestVersion(metadata: INpmAbbreviatedMetadata, range: string, preferred?: string | null): string | null {
  const trimmed = range.trim();
  if (trimmed === 'latest') {
    const tagged = metadata['dist-tags']?.latest;
    if (tagged && metadata.versions[tagged]) return tagged;
  }
  if (preferred && metadata.versions[preferred] && satisfiesRange(preferred, trimmed)) {
    return preferred;
  }
  let bestVer: string | null = null;
  let bestSemver: ISemver | null = null;
  for (const ver of Object.keys(metadata.versions)) {
    if (!satisfiesRange(ver, trimmed)) continue;
    const sv = parseSemver(ver);
    if (!sv) continue;
    if (!bestSemver || compareSemver(sv, bestSemver) > 0) {
      bestSemver = sv;
      bestVer = ver;
    }
  }
  return bestVer;
}

function defaultMetadataFetcher(registryUrl: string): TMetadataFetcher {
  const base = registryUrl.replace(/\/+$/, '');
  return async (pkgName) => {
    const encoded = pkgName.startsWith('@') ? `@${encodeURIComponent(pkgName.slice(1))}` : encodeURIComponent(pkgName);
    const res = await fetch(`${base}/${encoded}`, {
      headers: { accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9' },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`npm metadata ${pkgName}: HTTP ${res.status}`);
    return await res.json() as INpmAbbreviatedMetadata;
  };
}

function parseExistingDirectVersions(existingLock?: string | null): Map<string, string> {
  const preferred = new Map<string, string>();
  if (!existingLock) return preferred;
  try {
    const doc = parseYaml(existingLock) as { importers?: Record<string, { dependencies?: Record<string, { version?: string }>; devDependencies?: Record<string, { version?: string }> }> } | null;
    const root = doc?.importers?.['.'];
    for (const section of [root?.dependencies, root?.devDependencies]) {
      for (const [name, entry] of Object.entries(section ?? {})) {
        if (typeof entry?.version !== 'string') continue;
        const clean = entry.version.split('(')[0] ?? '';
        if (parseSemver(clean)) preferred.set(name, clean);
      }
    }
  } catch {
    // ignore corrupt existing lock
  }
  return preferred;
}

/**
 * Checks whether an existing `pnpm-lock.yaml` v9 already covers every direct dependency declared in
 * `package.json` with a matching specifier. Used by the browser client to decide whether a lock
 * refresh is needed before building.
 */
export function lockMatchesPackageJson(packageJsonText: string, lockYamlText: string | null | undefined): boolean {
  if (!lockYamlText) return false;
  try {
    const pkg = JSON.parse(packageJsonText) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const lock = parseYaml(lockYamlText) as {
      lockfileVersion?: string | number;
      importers?: Record<string, { dependencies?: Record<string, { specifier?: string; version?: string }>; devDependencies?: Record<string, { specifier?: string; version?: string }> }>;
    } | null;
    if (!lock || !String(lock.lockfileVersion ?? '').startsWith('9')) return false;
    const root = lock.importers?.['.'];
    if (!root) return false;
    for (const [sectionName, declared] of [['dependencies', pkg.dependencies], ['devDependencies', pkg.devDependencies]] as const) {
      const locked = root[sectionName] ?? {};
      for (const [name, spec] of Object.entries(declared ?? {})) {
        const entry = locked[name];
        if (!entry || entry.specifier !== spec || typeof entry.version !== 'string') return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts every concrete package tarball entry from a `pnpm-lock.yaml` v9 file, together with its
 * `.pnpm` virtual layout path (matching `@mosetta/build/scanner`).
 */
export function parseLockPackages(lockYamlText: string): readonly ILockPackageEntry[] {
  const lock = parseYaml(lockYamlText) as {
    lockfileVersion?: string | number;
    packages?: Record<string, { resolution?: { integrity?: string } }>;
    snapshots?: Record<string, unknown>;
  } | null;
  if (!lock || !String(lock.lockfileVersion ?? '').startsWith('9')) return [];

  const integrities = new Map<string, string>();
  for (const [pkgKey, meta] of Object.entries(lock.packages ?? {})) {
    if (typeof meta?.resolution?.integrity === 'string') {
      integrities.set(pkgKey, meta.resolution.integrity);
    }
  }

  const depPaths = Object.keys(lock.snapshots ?? {});
  const keys = depPaths.length ? depPaths : Object.keys(lock.packages ?? {});
  const entries: ILockPackageEntry[] = [];
  for (const depPath of keys) {
    const cut = depPath.indexOf('@', 1);
    if (cut <= 0) continue;
    const name = depPath.slice(0, cut);
    const verWithPeers = depPath.slice(cut + 1);
    const paren = verWithPeers.indexOf('(');
    const version = paren >= 0 ? verWithPeers.slice(0, paren) : verWithPeers;
    if (!isValidNpmPackageName(name) || !parseSemver(version)) continue;
    const baseKey = `${name}@${version}`;
    const dirRel = `node_modules/.pnpm/${depPathToFilename(depPath, PEER_DIR_MAX_LENGTH)}/node_modules/${name}`;
    entries.push({
      name,
      version,
      depPath,
      integrity: integrities.get(baseKey) ?? null,
      dirRel,
    });
  }
  return entries;
}

/**
 * Pure portable JS resolver turning a palette's `package.json` into a `pnpm-lock.yaml` v9 using
 * abbreviated npm registry metadata. Signals `{ ok: false, fallback: true }` whenever it hits
 * exotic specifiers (git/file/link/workspace/npm-alias) or conflicting peer requirements so the
 * caller can delegate that iteration to the build container.
 */
export async function resolvePnpmLockV9(options: ILockResolveOptions): Promise<TLockResolveResult> {
  let pkg: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    overrides?: Record<string, string>;
    pnpm?: { overrides?: Record<string, string> };
  };
  try {
    pkg = JSON.parse(options.packageJson) as typeof pkg;
  } catch (e) {
    return { ok: false, fallback: false, error: `invalid package.json: ${String((e as Error)?.message ?? e)}` };
  }

  if ((pkg.overrides && Object.keys(pkg.overrides).length) || (pkg.pnpm?.overrides && Object.keys(pkg.pnpm.overrides).length)) {
    return { ok: false, fallback: true, reason: 'package.json declares overrides — deferring lock resolution to container' };
  }

  const directDeps = pkg.dependencies ?? {};
  const directDevDeps = pkg.devDependencies ?? {};
  for (const [name, spec] of [...Object.entries(directDeps), ...Object.entries(directDevDeps)]) {
    if (!isValidNpmPackageName(name)) return { ok: false, fallback: false, error: `invalid package name: ${name}` };
    if (!isSupportedRange(spec)) return { ok: false, fallback: true, reason: `unsupported specifier "${spec}" for ${name}` };
  }

  const maxPackages = options.maxPackages ?? 250;
  const fetcher = options.fetchMetadata ?? defaultMetadataFetcher(options.registryUrl ?? 'https://registry.npmjs.org');
  const metaCache = new Map<string, Promise<INpmAbbreviatedMetadata | null>>();
  const getMeta = (name: string): Promise<INpmAbbreviatedMetadata | null> => {
    let pending = metaCache.get(name);
    if (!pending) {
      pending = fetcher(name);
      metaCache.set(name, pending);
    }
    return pending;
  };

  const preferred = parseExistingDirectVersions(options.existingLock);
  const resolvedByName = new Map<string, string>();
  const packages: Record<string, { resolution: { integrity?: string }; bundledDependencies?: readonly string[] }> = {};
  const snapshots: Record<string, { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }> = {};
  const importerDeps: Record<string, { specifier: string; version: string }> = {};
  const importerDevDeps: Record<string, { specifier: string; version: string }> = {};

  const queue: { name: string; version: string }[] = [];
  const queued = new Set<string>();

  const pickVersion = async (name: string, range: string): Promise<{ version: string; meta: INpmAbbreviatedVersion } | { fallback: string } | { error: string }> => {
    if (!isSupportedRange(range)) return { fallback: `unsupported transitive specifier "${range}" for ${name}` };
    const meta = await getMeta(name);
    if (!meta) return { error: `package "${name}" not found in registry` };
    const existing = resolvedByName.get(name) ?? preferred.get(name) ?? null;
    const version = selectBestVersion(meta, range, existing);
    if (!version) return { error: `no version of "${name}" matches "${range}"` };
    const verMeta = meta.versions[version];
    if (!verMeta) return { error: `metadata missing version ${version} for "${name}"` };
    if (!resolvedByName.has(name)) resolvedByName.set(name, version);
    return { version, meta: verMeta };
  };

  // Resolve direct dependencies first so peer lookups see the palette's chosen versions
  const directEntries: { section: 'dependencies' | 'devDependencies'; name: string; spec: string }[] = [
    ...Object.entries(directDeps).map(([name, spec]) => ({ section: 'dependencies' as const, name, spec })),
    ...Object.entries(directDevDeps).map(([name, spec]) => ({ section: 'devDependencies' as const, name, spec })),
  ];

  const directResults = await Promise.all(directEntries.map(async (entry) => ({
    ...entry,
    picked: await pickVersion(entry.name, entry.spec),
  })));

  for (const item of directResults) {
    if ('fallback' in item.picked) return { ok: false, fallback: true, reason: item.picked.fallback };
    if ('error' in item.picked) return { ok: false, fallback: false, error: item.picked.error };
    const target = item.section === 'dependencies' ? importerDeps : importerDevDeps;
    target[item.name] = { specifier: item.spec, version: item.picked.version };
    const key = `${item.name}@${item.picked.version}`;
    if (!queued.has(key)) {
      queued.add(key);
      queue.push({ name: item.name, version: item.picked.version });
    }
  }

  // BFS transitive closure
  let head = 0;
  while (head < queue.length) {
    if (queued.size > maxPackages) {
      return { ok: false, fallback: true, reason: `dependency closure exceeded ${maxPackages} packages — deferring to container` };
    }
    const batch = queue.slice(head, head + 12);
    head += batch.length;

    type TBatchItem
      = | { readonly key: string; readonly fallback: string }
        | { readonly key: string; readonly error: string }
        | { readonly key: string; readonly verMeta: INpmAbbreviatedVersion; readonly childDeps: Record<string, string> };

    const batchRes: TBatchItem[] = await Promise.all(batch.map(async ({ name, version }): Promise<TBatchItem> => {
      const meta = await getMeta(name);
      const verMeta = meta?.versions[version];
      if (!verMeta) return { key: `${name}@${version}`, error: `missing version ${version} of ${name}` };

      // Check required peerDependencies against already-resolved versions
      for (const [peerName, peerRange] of Object.entries(verMeta.peerDependencies ?? {})) {
        const optionalPeer = verMeta.peerDependenciesMeta?.[peerName]?.optional === true;
        const resolvedPeer = resolvedByName.get(peerName);
        if (resolvedPeer && isSupportedRange(peerRange) && !satisfiesRange(resolvedPeer, peerRange)) {
          if (!optionalPeer) {
            return { key: `${name}@${version}`, fallback: `peer conflict: ${name}@${version} requires ${peerName}@${peerRange}, got ${resolvedPeer}` };
          }
        }
      }

      const childDeps: Record<string, string> = {};
      for (const [depName, depRange] of Object.entries(verMeta.dependencies ?? {})) {
        if (!isValidNpmPackageName(depName)) return { key: `${name}@${version}`, fallback: `non-standard dependency name ${depName}` };
        const picked = await pickVersion(depName, depRange);
        if ('fallback' in picked) return { key: `${name}@${version}`, fallback: picked.fallback };
        if ('error' in picked) return { key: `${name}@${version}`, error: picked.error };
        childDeps[depName] = picked.version;
      }

      return { key: `${name}@${version}`, verMeta, childDeps };
    }));

    for (const item of batchRes) {
      if ('fallback' in item) return { ok: false, fallback: true, reason: item.fallback };
      if ('error' in item) return { ok: false, fallback: false, error: item.error };
      const { key, verMeta, childDeps } = item;
      const bundled = Array.isArray(verMeta.bundledDependencies) && verMeta.bundledDependencies.length
        ? verMeta.bundledDependencies
        : undefined;
      packages[key] = {
        resolution: verMeta.dist?.integrity ? { integrity: verMeta.dist.integrity } : {},
        ...(bundled ? { bundledDependencies: bundled } : {}),
      };
      const depKeys = Object.keys(childDeps).sort();
      snapshots[key] = depKeys.length
        ? { dependencies: Object.fromEntries(depKeys.map((k) => [k, childDeps[k]])) }
        : {};
      for (const [depName, depVer] of Object.entries(childDeps)) {
        const childKey = `${depName}@${depVer}`;
        if (!queued.has(childKey)) {
          queued.add(childKey);
          queue.push({ name: depName, version: depVer });
        }
      }
    }
  }

  const sortedEntries = <T>(rec: Record<string, T>): Record<string, T> => Object.fromEntries(
    Object.keys(rec).sort().map((k) => [k, rec[k]]),
  );

  const lockDoc = {
    lockfileVersion: '9.0',
    settings: {
      autoInstallPeers: true,
      excludeLinksFromLockfile: false,
    },
    importers: {
      '.': {
        ...(Object.keys(importerDeps).length ? { dependencies: sortedEntries(importerDeps) } : {}),
        ...(Object.keys(importerDevDeps).length ? { devDependencies: sortedEntries(importerDevDeps) } : {}),
      },
    },
    packages: sortedEntries(packages),
    snapshots: sortedEntries(snapshots),
  };

  return {
    ok: true,
    lockYaml: stringifyYaml(lockDoc),
    packageCount: Object.keys(packages).length,
    resolved: Object.fromEntries([...resolvedByName.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  };
}
