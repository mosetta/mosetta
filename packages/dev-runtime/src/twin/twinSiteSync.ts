// Orchestrates remote site twin sync over the unified Capabilities HTTP API, SHA-256 palette caching, offline recovery, and secret diagnostics.
import fs from 'node:fs';
import path from 'node:path';
import type { ICapabilitiesPaletteEntry } from '@mosetta/host-platform/dev-palettes';
import { DevTwinCacheStore, defaultTwinCacheDir } from './twinCache';
import type { ICachedPaletteRelease, ICachedSiteTwinSnapshot } from './twinCache';
import { DevTwinError } from './twinErrors';
import { materializeTwinWorkspace } from './twinMaterialize';
import type { IMaterializedTwinWorkspace } from './twinMaterialize';
import { syncRemotePaletteToCache } from './twinPaletteSync';
import { createReadOnlyRemoteFetch } from './twinReadOnlyGuard';
import { capabilitiesHeadersFor, downscopeRemoteToken, fetchRemoteTwinDescriptor, pullRemoteReadOnlySnapshot } from './twinRemoteContent';
import type { IRemoteAuthConfig } from './twinRemoteContent';
import { diagnoseTwinSecrets, formatMissingSecretHints } from './twinSecrets';
import type { ISecretDiagnosticsResult } from './twinSecrets';

export interface ISyncLocalSiteTwinOptions {
  readonly appRoot: string;
  readonly siteOrigin: string;
  readonly subdomain: string;
  readonly cabinetOrigin?: string | null;
  readonly apiOrigin?: string | null;
  readonly codeOrigin?: string | null;
  readonly token?: string | null;
  readonly allowedTokenOrigins?: readonly string[];
  readonly localFiles?: ReadonlyMap<string, Uint8Array | string>;
  readonly cacheDir?: string;
  readonly offline?: boolean;
  readonly remoteWrite?: boolean;
  readonly localDb?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
}

export interface ISyncedLocalSiteTwin {
  readonly offline: boolean;
  readonly remoteWrite: boolean;
  readonly localDb: boolean;
  readonly cacheDir: string;
  readonly cache: DevTwinCacheStore;
  readonly snapshot: ICachedSiteTwinSnapshot;
  readonly releases: readonly ICachedPaletteRelease[];
  readonly skippedLocalPalettes: readonly string[];
  readonly remotePalettes: readonly string[];
  readonly workspace: IMaterializedTwinWorkspace;
  readonly secrets: ISecretDiagnosticsResult;
  readonly secretHints: readonly string[];
  readonly remoteAuth: IRemoteAuthConfig;
}

interface IResolvedTwinState {
  readonly snapshot: ICachedSiteTwinSnapshot;
  readonly releases: ICachedPaletteRelease[];
  readonly skippedLocalPalettes: string[];
  readonly remotePalettes: string[];
  readonly effectiveAuth: IRemoteAuthConfig;
}

function readLocalPackageInfo(appRoot: string): { readonly name: string; readonly version: string } | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')) as {
      readonly name?: unknown;
      readonly version?: unknown;
    };
    if (typeof pkg.name === 'string' && pkg.name.trim()) {
      const version = typeof pkg.version === 'string' && /^\d+\.\d+\.\d+$/.test(pkg.version) ? pkg.version : '0.0.1';
      return { name: pkg.name.trim(), version };
    }
  } catch {
    // fallback: absent or malformed package.json means no local palette override package
  }
  return null;
}

function buildAllowedTokenOrigins(options: ISyncLocalSiteTwinOptions): Set<string> {
  const origins = new Set<string>();
  const sources = options.allowedTokenOrigins?.length
    ? options.allowedTokenOrigins
    : [options.siteOrigin, options.cabinetOrigin, options.apiOrigin].filter((v): v is string => Boolean(v));
  for (const raw of sources) {
    try {
      origins.add(new URL(raw).origin);
    } catch {
      // safe: ignore invalid origin
    }
  }
  return origins;
}

function restoreOfflineTwin(options: {
  readonly cache: DevTwinCacheStore;
  readonly siteOrigin: string;
  readonly localPkgName: string | null;
  readonly auth: IRemoteAuthConfig;
  readonly log?: (line: string) => void;
}): IResolvedTwinState | null {
  const snapshot = options.cache.getSiteSnapshot(options.siteOrigin);
  if (!snapshot) return null;
  const releases: ICachedPaletteRelease[] = [];
  const skippedLocalPalettes: string[] = [];
  const remotePalettes: string[] = [];
  for (const entry of snapshot.palettes) {
    remotePalettes.push(entry.palette);
    if (options.localPkgName && entry.palette === options.localPkgName) {
      skippedLocalPalettes.push(entry.palette);
      continue;
    }
    const release = options.cache.getRelease(entry.palette, entry.version, entry.integrity)
      ?? options.cache.getLatestRelease(entry.palette, entry.sourceUrl);
    if (release) releases.push(release);
  }
  options.log?.(`offline: using cached snapshot for ${snapshot.siteOrigin} (${releases.length} cached palette(s))`);
  return { snapshot, releases, skippedLocalPalettes, remotePalettes, effectiveAuth: options.auth };
}

async function syncOnePalette(
  palette: ICapabilitiesPaletteEntry,
  ctx: {
    readonly privateCodeBase: string | null;
    readonly effectiveAuth: IRemoteAuthConfig;
    readonly cache: DevTwinCacheStore;
    readonly safeFetch: typeof fetch;
    readonly log?: (line: string) => void;
  },
): Promise<ICachedPaletteRelease | null> {
  const privBase = palette.hasPrivateCode && ctx.privateCodeBase
    ? `${ctx.privateCodeBase}${encodeURIComponent(palette.source)}/`
    : null;
  try {
    const synced = await syncRemotePaletteToCache({
      spec: {
        palette: palette.palette,
        source: palette.source,
        publicBase: palette.publicBase,
        privateBase: privBase,
        privateHeaders: privBase ? capabilitiesHeadersFor(privBase, ctx.effectiveAuth) : undefined,
      },
      cache: ctx.cache,
      fetchImpl: ctx.safeFetch,
    });
    const mode = synced.cacheHit ? 'cache hit' : 'downloaded';
    ctx.log?.(`palette ${synced.release.palette}@${synced.release.version} (${mode}, sha256 verified)`);
    return synced.release;
  } catch (caught) {
    if (caught instanceof DevTwinError && caught.code === 'CACHE_INTEGRITY_MISMATCH') throw caught;
    // fallback: optional system palettes not installed on the site are skipped cleanly
    ctx.log?.(`palette ${palette.palette}: skipped (${caught instanceof Error ? caught.message : String(caught)})`);
    return null;
  }
}

async function syncOnlineTwin(options: {
  readonly safeFetch: typeof fetch;
  readonly auth: IRemoteAuthConfig;
  readonly cache: DevTwinCacheStore;
  readonly localPkgName: string | null;
  readonly log?: (line: string) => void;
}): Promise<IResolvedTwinState> {
  const { safeFetch, cache, localPkgName, log } = options;
  const scopedAuth = await downscopeRemoteToken(safeFetch, options.auth);
  const { descriptor, privateCodeBase } = await fetchRemoteTwinDescriptor(safeFetch, scopedAuth);
  const effectiveAuth: IRemoteAuthConfig = {
    ...scopedAuth,
    apiOrigin: scopedAuth.apiOrigin ?? descriptor.site.apiOrigin,
    cabinetOrigin: scopedAuth.cabinetOrigin ?? descriptor.site.platformOrigin,
  };
  const content = await pullRemoteReadOnlySnapshot(safeFetch, effectiveAuth, descriptor.site.subdomain);

  const releases: ICachedPaletteRelease[] = [];
  const skippedLocalPalettes: string[] = [];
  const remotePalettes: string[] = [];
  const snapshotPalettes: ICachedSiteTwinSnapshot['palettes'][number][] = [];

  for (const palette of descriptor.palettes) {
    remotePalettes.push(palette.palette);
    if (localPkgName && palette.palette === localPkgName) {
      skippedLocalPalettes.push(palette.palette);
      log?.(`override: local palette "${palette.palette}" takes precedence over remote (${palette.source})`);
      continue;
    }
    const release = await syncOnePalette(palette, { privateCodeBase, effectiveAuth, cache, safeFetch, log });
    if (!release) continue;
    releases.push(release);
    snapshotPalettes.push({
      palette: release.palette, version: release.version, source: release.source,
      sourceUrl: release.sourceUrl, integrity: release.integrity,
    });
  }

  const snapshot: ICachedSiteTwinSnapshot = {
    format: 1,
    siteOrigin: descriptor.site.origin,
    subdomain: descriptor.site.subdomain,
    namespace: descriptor.site.namespace,
    platformOrigin: descriptor.site.platformOrigin,
    apiOrigin: descriptor.site.apiOrigin,
    fetchedAt: new Date().toISOString(),
    disabledDistributions: descriptor.disabledDistributions,
    palettes: snapshotPalettes,
    servedServices: descriptor.servedServices,
    declaredSecrets: descriptor.declaredSecrets,
    pages: content.pages,
    prefabs: content.prefabs,
    media: content.media,
    mediaBase: descriptor.mediaBase,
  };
  cache.putSiteSnapshot(snapshot);
  return { snapshot, releases, skippedLocalPalettes, remotePalettes, effectiveAuth };
}

async function resolveTwinState(options: {
  readonly offlineRequested: boolean;
  readonly siteOrigin: string;
  readonly cacheDir: string;
  readonly cache: DevTwinCacheStore;
  readonly safeFetch: typeof fetch;
  readonly remoteAuth: IRemoteAuthConfig;
  readonly localPkgName: string | null;
  readonly log?: (line: string) => void;
}): Promise<{ readonly state: IResolvedTwinState; readonly offline: boolean }> {
  const { offlineRequested, siteOrigin, cacheDir, cache, safeFetch, remoteAuth, localPkgName, log } = options;
  if (offlineRequested) {
    const restored = restoreOfflineTwin({ cache, siteOrigin, localPkgName, auth: remoteAuth, log });
    if (!restored) throw new DevTwinError('TWIN_OFFLINE_NO_CACHE', `No cached snapshot found for ${siteOrigin} in ${cacheDir}`);
    return { state: restored, offline: true };
  }
  try {
    const state = await syncOnlineTwin({ safeFetch, auth: remoteAuth, cache, localPkgName, log });
    return { state, offline: false };
  } catch (caught) {
    if (caught instanceof DevTwinError && (caught.code === 'CACHE_INTEGRITY_MISMATCH' || caught.code === 'TWIN_WRITE_BLOCKED')) {
      throw caught;
    }
    const restored = restoreOfflineTwin({ cache, siteOrigin, localPkgName, auth: remoteAuth, log });
    if (!restored) throw caught;
    return { state: restored, offline: true };
  }
}

/** Synchronizes a local twin of `siteOrigin` over the unified Capabilities HTTP API into `~/.mosetta/cache/` and `<appRoot>/.mosetta/twin/`. */
export async function syncLocalSiteTwin(options: ISyncLocalSiteTwinOptions): Promise<ISyncedLocalSiteTwin> {
  const siteOrigin = new URL(options.siteOrigin).origin;
  const cacheDir = options.cacheDir ?? defaultTwinCacheDir();
  const cache = new DevTwinCacheStore(cacheDir);
  const localPackage = readLocalPackageInfo(options.appRoot);
  const remoteWrite = Boolean(options.remoteWrite);
  const localDb = Boolean(options.localDb);
  const remoteAuth: IRemoteAuthConfig = {
    siteOrigin,
    subdomain: options.subdomain,
    cabinetOrigin: options.cabinetOrigin ?? null,
    apiOrigin: options.apiOrigin ?? null,
    codeOrigin: options.codeOrigin ?? null,
    token: options.token ?? null,
    allowedTokenOrigins: buildAllowedTokenOrigins(options),
    remoteWrite,
  };

  const { state: synced, offline } = await resolveTwinState({
    offlineRequested: Boolean(options.offline),
    siteOrigin,
    cacheDir,
    cache,
    safeFetch: createReadOnlyRemoteFetch(options.fetchImpl ?? fetch),
    remoteAuth,
    localPkgName: localPackage?.name ?? null,
    log: options.log,
  });

  const workspace = materializeTwinWorkspace({
    appRoot: options.appRoot, snapshot: synced.snapshot, cache, releases: synced.releases, localPackage,
  });
  const secrets = diagnoseTwinSecrets({
    appRoot: options.appRoot, localPackage: localPackage?.name ?? null, localFiles: options.localFiles,
    cache, cachedReleases: synced.releases, remoteDeclaredSecrets: synced.snapshot.declaredSecrets,
  });
  const effectiveRemoteAuth: IRemoteAuthConfig = {
    ...synced.effectiveAuth,
    apiOrigin: synced.effectiveAuth.apiOrigin ?? synced.snapshot.apiOrigin,
    cabinetOrigin: synced.effectiveAuth.cabinetOrigin ?? synced.snapshot.platformOrigin,
    remoteWrite,
  };

  return {
    offline, remoteWrite, localDb, cacheDir, cache, snapshot: synced.snapshot, releases: synced.releases,
    skippedLocalPalettes: synced.skippedLocalPalettes, remotePalettes: synced.remotePalettes, workspace, secrets,
    secretHints: formatMissingSecretHints(secrets.missing), remoteAuth: effectiveRemoteAuth,
  };
}
