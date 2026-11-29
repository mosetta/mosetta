import { stringify as stringifyYaml } from 'yaml';
import { Errors } from '@mosetta/core';
import { ForgeLockError } from './errors';
import { isValidNpmPackageName, parseExistingDirectVersions } from './lockfileParser';
import { isSupportedRange, satisfiesRange, selectBestVersion } from './semverRange';
import type {
  ILockResolveOptions,
  INpmAbbreviatedMetadata,
  INpmAbbreviatedVersion,
  TLockResolveResult,
  TMetadataFetcher,
} from './lockTypes';

export { depPathToFilename, isValidNpmPackageName, lockMatchesPackageJson, parseLockPackages } from './lockfileParser';
export type { ILockPackageEntry } from './lockfileParser';
export { compareSemver, isSupportedRange, parseSemver, satisfiesRange, selectBestVersion } from './semverRange';
export type { ISemver } from './semverRange';
export type {
  ILockResolveOptions,
  INpmAbbreviatedMetadata,
  INpmAbbreviatedVersion,
  TLockResolveResult,
  TMetadataFetcher,
};

interface IParsedManifest {
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly overrides?: Record<string, string>;
  readonly pnpm?: { readonly overrides?: Record<string, string> };
}

type TPickOutcome
  = | { readonly version: string; readonly meta: INpmAbbreviatedVersion }
    | { readonly fallback: string }
    | { readonly error: string };

type TBatchOutcome
  = | { readonly key: string; readonly fallback: string }
    | { readonly key: string; readonly error: string }
    | { readonly key: string; readonly verMeta: INpmAbbreviatedVersion; readonly childDeps: Record<string, string> };

function defaultMetadataFetcher(registryUrl: string): TMetadataFetcher {
  const base = registryUrl.replace(/\/+$/, '');
  return async (pkgName) => {
    const encoded = pkgName.startsWith('@') ? `@${encodeURIComponent(pkgName.slice(1))}` : encodeURIComponent(pkgName);
    const res = await fetch(`${base}/${encoded}`, {
      headers: { accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9' },
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new ForgeLockError(`npm metadata ${pkgName}: HTTP ${res.status}`, {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
        details: { pkgName, httpStatus: res.status },
      });
    }
    return await res.json() as INpmAbbreviatedMetadata;
  };
}

function sortedEntries<T>(rec: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.keys(rec).sort().map((k) => [k, rec[k]]));
}

class LockGraphResolver {
  private readonly maxPackages: number;

  private readonly fetcher: TMetadataFetcher;

  private readonly metaCache = new Map<string, Promise<INpmAbbreviatedMetadata | null>>();

  private readonly preferred: Map<string, string>;

  private readonly resolvedByName = new Map<string, string>();

  private readonly packages: Record<string, { resolution: { integrity?: string }; bundledDependencies?: readonly string[] }> = {};

  private readonly snapshots: Record<string, { dependencies?: Record<string, string> }> = {};

  private readonly importerDeps: Record<string, { specifier: string; version: string }> = {};

  private readonly importerDevDeps: Record<string, { specifier: string; version: string }> = {};

  private readonly queue: { name: string; version: string }[] = [];

  private readonly queued = new Set<string>();

  constructor(private readonly options: ILockResolveOptions) {
    this.maxPackages = options.maxPackages ?? 250;
    this.fetcher = options.fetchMetadata ?? defaultMetadataFetcher(options.registryUrl ?? 'https://registry.npmjs.org');
    this.preferred = parseExistingDirectVersions(options.existingLock);
  }

  async resolve(): Promise<TLockResolveResult> {
    const parsed = this.parseAndValidateManifest();
    if ('ok' in parsed) return parsed;

    const directFailure = await this.resolveDirectDependencies(parsed);
    if (directFailure) return directFailure;

    const bfsFailure = await this.resolveTransitiveClosure();
    if (bfsFailure) return bfsFailure;

    return this.buildSuccessResult();
  }

  private parseAndValidateManifest(): IParsedManifest | TLockResolveResult {
    let pkg: IParsedManifest;
    try {
      pkg = JSON.parse(this.options.packageJson) as IParsedManifest;
    } catch (e) {
      return { ok: false, fallback: false, error: `invalid package.json: ${Errors.toError(e).message}` };
    }

    const hasOverrides = Boolean(pkg.overrides && Object.keys(pkg.overrides).length)
      || Boolean(pkg.pnpm?.overrides && Object.keys(pkg.pnpm.overrides).length);
    if (hasOverrides) {
      return { ok: false, fallback: true, reason: 'package.json declares overrides — deferring lock resolution to container' };
    }

    for (const [name, spec] of [...Object.entries(pkg.dependencies ?? {}), ...Object.entries(pkg.devDependencies ?? {})]) {
      if (!isValidNpmPackageName(name)) return { ok: false, fallback: false, error: `invalid package name: ${name}` };
      if (!isSupportedRange(spec)) return { ok: false, fallback: true, reason: `unsupported specifier "${spec}" for ${name}` };
    }
    return pkg;
  }

  private getMeta(name: string): Promise<INpmAbbreviatedMetadata | null> {
    let pending = this.metaCache.get(name);
    if (!pending) {
      pending = this.fetcher(name);
      this.metaCache.set(name, pending);
    }
    return pending;
  }

  private async pickVersion(name: string, range: string): Promise<TPickOutcome> {
    if (!isSupportedRange(range)) return { fallback: `unsupported transitive specifier "${range}" for ${name}` };
    const meta = await this.getMeta(name);
    if (!meta) return { error: `package "${name}" not found in registry` };
    const existing = this.resolvedByName.get(name) ?? this.preferred.get(name) ?? null;
    const version = selectBestVersion(meta, range, existing);
    if (!version) return { error: `no version of "${name}" matches "${range}"` };
    const verMeta = meta.versions[version];
    if (!verMeta) return { error: `metadata missing version ${version} for "${name}"` };
    if (!this.resolvedByName.has(name)) this.resolvedByName.set(name, version);
    return { version, meta: verMeta };
  }

  private enqueuePackage(name: string, version: string): void {
    const key = `${name}@${version}`;
    if (this.queued.has(key)) return;
    this.queued.add(key);
    this.queue.push({ name, version });
  }

  private async resolveDirectDependencies(pkg: IParsedManifest): Promise<TLockResolveResult | null> {
    const directEntries = [
      ...Object.entries(pkg.dependencies ?? {}).map(([name, spec]) => ({ section: 'dependencies' as const, name, spec })),
      ...Object.entries(pkg.devDependencies ?? {}).map(([name, spec]) => ({ section: 'devDependencies' as const, name, spec })),
    ];

    const results = await Promise.all(directEntries.map(async (entry) => ({
      ...entry,
      picked: await this.pickVersion(entry.name, entry.spec),
    })));

    for (const item of results) {
      if ('fallback' in item.picked) return { ok: false, fallback: true, reason: item.picked.fallback };
      if ('error' in item.picked) return { ok: false, fallback: false, error: item.picked.error };
      const target = item.section === 'dependencies' ? this.importerDeps : this.importerDevDeps;
      target[item.name] = { specifier: item.spec, version: item.picked.version };
      this.enqueuePackage(item.name, item.picked.version);
    }
    return null;
  }

  private checkPeerConflict(key: string, verMeta: INpmAbbreviatedVersion): string | null {
    for (const [peerName, peerRange] of Object.entries(verMeta.peerDependencies ?? {})) {
      const optionalPeer = verMeta.peerDependenciesMeta?.[peerName]?.optional === true;
      const resolvedPeer = this.resolvedByName.get(peerName);
      if (resolvedPeer && isSupportedRange(peerRange) && !satisfiesRange(resolvedPeer, peerRange) && !optionalPeer) {
        return `peer conflict: ${key} requires ${peerName}@${peerRange}, got ${resolvedPeer}`;
      }
    }
    return null;
  }

  private async resolveBatchItem(node: { readonly name: string; readonly version: string }): Promise<TBatchOutcome> {
    const key = `${node.name}@${node.version}`;
    const meta = await this.getMeta(node.name);
    const verMeta = meta?.versions[node.version];
    if (!verMeta) return { key, error: `missing version ${node.version} of ${node.name}` };

    const peerConflict = this.checkPeerConflict(key, verMeta);
    if (peerConflict) return { key, fallback: peerConflict };

    const childDeps: Record<string, string> = {};
    for (const [depName, depRange] of Object.entries(verMeta.dependencies ?? {})) {
      if (!isValidNpmPackageName(depName)) return { key, fallback: `non-standard dependency name ${depName}` };
      const picked = await this.pickVersion(depName, depRange);
      if ('fallback' in picked) return { key, fallback: picked.fallback };
      if ('error' in picked) return { key, error: picked.error };
      childDeps[depName] = picked.version;
    }
    return { key, verMeta, childDeps };
  }

  private recordResolvedNode(item: Extract<TBatchOutcome, { readonly verMeta: INpmAbbreviatedVersion }>): void {
    const { key, verMeta, childDeps } = item;
    const bundled = Array.isArray(verMeta.bundledDependencies) && verMeta.bundledDependencies.length
      ? verMeta.bundledDependencies
      : undefined;
    this.packages[key] = {
      resolution: verMeta.dist?.integrity ? { integrity: verMeta.dist.integrity } : {},
      ...(bundled ? { bundledDependencies: bundled } : {}),
    };
    const depKeys = Object.keys(childDeps).sort();
    this.snapshots[key] = depKeys.length
      ? { dependencies: Object.fromEntries(depKeys.map((k) => [k, childDeps[k]])) }
      : {};
    for (const [depName, depVer] of Object.entries(childDeps)) {
      this.enqueuePackage(depName, depVer);
    }
  }

  private async resolveTransitiveClosure(): Promise<TLockResolveResult | null> {
    let head = 0;
    while (head < this.queue.length) {
      if (this.queued.size > this.maxPackages) {
        return { ok: false, fallback: true, reason: `dependency closure exceeded ${this.maxPackages} packages — deferring to container` };
      }
      const batch = this.queue.slice(head, head + 12);
      head += batch.length;
      const batchRes = await Promise.all(batch.map((node) => this.resolveBatchItem(node)));
      for (const item of batchRes) {
        if ('fallback' in item) return { ok: false, fallback: true, reason: item.fallback };
        if ('error' in item) return { ok: false, fallback: false, error: item.error };
        this.recordResolvedNode(item);
      }
    }
    return null;
  }

  private buildSuccessResult(): TLockResolveResult {
    const lockDoc = {
      lockfileVersion: '9.0',
      settings: {
        autoInstallPeers: true,
        excludeLinksFromLockfile: false,
      },
      importers: {
        '.': {
          ...(Object.keys(this.importerDeps).length ? { dependencies: sortedEntries(this.importerDeps) } : {}),
          ...(Object.keys(this.importerDevDeps).length ? { devDependencies: sortedEntries(this.importerDevDeps) } : {}),
        },
      },
      packages: sortedEntries(this.packages),
      snapshots: sortedEntries(this.snapshots),
    };
    return {
      ok: true,
      lockYaml: stringifyYaml(lockDoc),
      packageCount: Object.keys(this.packages).length,
      resolved: Object.fromEntries([...this.resolvedByName.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    };
  }
}

/**
 * Pure portable JS resolver turning a palette's `package.json` into a `pnpm-lock.yaml` v9 using
 * abbreviated npm registry metadata. Signals `{ ok: false, fallback: true }` whenever it hits
 * exotic specifiers (git/file/link/workspace/npm-alias) or conflicting peer requirements so the
 * caller can delegate that iteration to the build container.
 */
export function resolvePnpmLockV9(options: ILockResolveOptions): Promise<TLockResolveResult> {
  return new LockGraphResolver(options).resolve();
}
