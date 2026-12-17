import { EMPTY_SITE_MANIFEST, MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import { compareVersions } from '@mosetta/content/versions';
import { extractPackageVersionsFromRefs, parseReleaseManifest, releaseManifestKeyOf } from '@mosetta/core/catalog';
import type { ITileDescriptorLike } from '@mosetta/core/internal';
import { parseBlueprintRef, parseTileId } from '@mosetta/core/naming';
import { StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord } from '@mosetta/tenancy';
import type { TReadExternalPaletteOffers } from './paletteReleaseOffers';
import { readStoreIndexCached } from './storeCatalogCache';
import { allowedPalettesOf } from './storeCatalogReader';

export interface ILegacyVersionPageRef {
  readonly name: string;
  readonly path: string;
  readonly title?: string;
}

export interface ILegacyVersionEndpointRef {
  readonly name: string;
  readonly path: string;
  readonly method?: string;
}

export interface ILegacyVersionPrefabRef {
  readonly id: string;
  readonly name: string;
}

export interface ILegacyServerVersion {
  readonly version: string;
  readonly pages: readonly ILegacyVersionPageRef[];
  readonly endpoints: readonly ILegacyVersionEndpointRef[];
  readonly prefabs: readonly ILegacyVersionPrefabRef[];
  readonly retired: boolean;
}

export interface IPaletteServerVersionsSummary {
  readonly palette: string;
  readonly source: string | null;
  readonly external: boolean;
  readonly activeVersion: string | null;
  readonly hasServerActions: boolean;
  readonly legacyVersions: readonly ILegacyServerVersion[];
}

interface IMutableVersionRefs {
  readonly pages: Map<string, ILegacyVersionPageRef>;
  readonly endpoints: Map<string, ILegacyVersionEndpointRef>;
  readonly prefabs: Map<string, ILegacyVersionPrefabRef>;
}

function versionBucket(buckets: Map<string, IMutableVersionRefs>, version: string): IMutableVersionRefs {
  let held = buckets.get(version);
  if (!held) {
    held = { pages: new Map(), endpoints: new Map(), prefabs: new Map() };
    buckets.set(version, held);
  }
  return held;
}

interface IVersionCollectionContext {
  readonly manifest: ISiteManifest;
  readonly palette: string;
  readonly activeVersion: string | null;
  readonly buckets: Map<string, IMutableVersionRefs>;
}

function collectPageAndEndpointVersions(ctx: IVersionCollectionContext): void {
  const { manifest, palette, activeVersion, buckets } = ctx;
  const routesByName = new Map(manifest.routes.map((route) => [route.name, route]));
  for (const [name, entry] of Object.entries(manifest.roots.pages)) {
    if (entry.endpoint?.module) {
      const parsed = parseTileId(entry.endpoint.module) ?? parseBlueprintRef(entry.endpoint.module);
      if (parsed && parsed.pkg === palette && parsed.version !== 'live' && parsed.version !== activeVersion) {
        const bucket = versionBucket(buckets, parsed.version);
        bucket.endpoints.set(name, { name, path: entry.endpoint.pattern });
      }
      continue;
    }
    const refs = entry.root ? [entry.root, ...entry.refs] : entry.refs;
    const versions = extractPackageVersionsFromRefs(refs).get(palette);
    if (!versions) continue;
    const routePath = routesByName.get(name)?.pattern ?? `/${name}`;
    for (const ver of versions) {
      if (ver === activeVersion) continue;
      versionBucket(buckets, ver).pages.set(name, { name, path: routePath, title: name });
    }
  }
}

function collectPrefabVersions(ctx: IVersionCollectionContext): void {
  const { manifest, palette, activeVersion, buckets } = ctx;
  for (const [name, entry] of Object.entries(manifest.roots.prefabs)) {
    const versions = extractPackageVersionsFromRefs(entry.refs).get(palette);
    if (!versions) continue;
    for (const ver of versions) {
      if (ver === activeVersion) continue;
      versionBucket(buckets, ver).prefabs.set(name, { id: name, name });
    }
  }
}

/**
 * Pure O(1)-I/O aggregation of legacy versions kept alive by published `manifest.json`
 * pages, API endpoints, and prefabs for one palette.
 */
export function computeLegacyServerVersions(options: {
  readonly palette: string;
  readonly activeVersion: string | null;
  readonly external: boolean;
  readonly hasServerActions: boolean;
  readonly manifest: ISiteManifest;
  readonly retiredPaletteVersions?: readonly string[];
}): ILegacyServerVersion[] {
  if (options.external || !options.hasServerActions) return [];
  const buckets = new Map<string, IMutableVersionRefs>();
  const ctx: IVersionCollectionContext = {
    manifest: options.manifest,
    palette: options.palette,
    activeVersion: options.activeVersion,
    buckets,
  };
  collectPageAndEndpointVersions(ctx);
  collectPrefabVersions(ctx);
  const retiredSet = new Set(options.retiredPaletteVersions ?? []);
  return [...buckets.entries()]
    .sort(([a], [b]) => compareVersions(b, a))
    .map(([version, refs]) => ({
      version,
      pages: [...refs.pages.values()].sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name)),
      endpoints: [...refs.endpoints.values()].sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name)),
      prefabs: [...refs.prefabs.values()].sort((a, b) => a.name.localeCompare(b.name)),
      retired: retiredSet.has(`${options.palette}@${version}`),
    }));
}

async function readSiteManifest(stores: StoreConnectors): Promise<ISiteManifest> {
  const content = stores.pick('content', 'get');
  if (!content) return EMPTY_SITE_MANIFEST;
  const res = await content.get(MANIFEST_PATH);
  if (res.status === 404) {
    await res.body?.cancel();
    return EMPTY_SITE_MANIFEST;
  }
  if (!res.ok) {
    await res.body?.cancel();
    return EMPTY_SITE_MANIFEST;
  }
  return parseSiteManifest(await res.json()) ?? EMPTY_SITE_MANIFEST;
}

function selectsPalette(options: {
  readonly providers: readonly IStoreConnector[];
  readonly source: string;
  readonly store: 'public-code' | 'private-code';
  readonly palette: string;
}): boolean {
  const allowed = allowedPalettesOf(options.providers, options.source, options.store);
  return !allowed || allowed.has(options.palette);
}

function descriptorsHaveServerCode(descriptors: readonly ITileDescriptorLike[], palette: string, version: string): boolean {
  return descriptors.some((entity) => {
    if (typeof entity?.id !== 'string') return false;
    const parsed = parseTileId(entity.id);
    return parsed?.pkg === palette && parsed.version === version && parsed.facet === 'server';
  });
}

interface IResolvedPaletteRelease {
  readonly source: string;
  readonly external: boolean;
  readonly activeVersion: string;
  readonly hasServerActions: boolean;
}

async function resolveNativeActiveRelease(options: {
  readonly stores: StoreConnectors;
  readonly providers: readonly IStoreConnector[];
  readonly source: string;
  readonly palette: string;
}): Promise<IResolvedPaletteRelease | null> {
  const { stores, providers, source, palette } = options;
  if (!selectsPalette({ providers, source, store: 'public-code', palette })) return null;
  const pubHandle = stores.pickIn(source, 'public-code', 'get');
  if (!pubHandle) return null;
  const { index } = await readStoreIndexCached(pubHandle, {});
  const entry = index && Object.hasOwn(index.palettes, palette) ? index.palettes[palette] : undefined;
  if (!entry?.latest) return null;
  const activeVersion = entry.latest;
  const privHandle = selectsPalette({ providers, source, store: 'private-code', palette })
    ? stores.pickIn(source, 'private-code', 'get')
    : null;
  if (!privHandle) {
    return { source, external: false, activeVersion, hasServerActions: false };
  }
  const privRes = await privHandle.get(releaseManifestKeyOf(palette, activeVersion));
  if (!privRes.ok) {
    await privRes.body?.cancel();
    return { source, external: false, activeVersion, hasServerActions: false };
  }
  const parsed = parseReleaseManifest<ITileDescriptorLike>(await privRes.json());
  const entities = parsed?.pkg === palette && parsed.release === activeVersion ? parsed.entities : [];
  return {
    source,
    external: false,
    activeVersion,
    hasServerActions: descriptorsHaveServerCode(entities, palette, activeVersion),
  };
}

async function resolveActiveRelease(options: {
  readonly stores: StoreConnectors;
  readonly providers: readonly IStoreConnector[];
  readonly palette: string;
  readonly source?: string;
  readonly readExternal?: TReadExternalPaletteOffers;
}): Promise<IResolvedPaletteRelease | null> {
  const { stores, providers, palette, source, readExternal } = options;
  const sources = source ? [source] : tileHostsOf(providers);
  for (const key of sources) {
    if (key.startsWith('ext/')) {
      const external = await readExternal?.(palette, key);
      if (external) {
        return {
          source: key,
          external: true,
          activeVersion: external.version,
          hasServerActions: external.actions.length > 0,
        };
      }
      continue;
    }
    const native = await resolveNativeActiveRelease({ stores, providers, source: key, palette });
    if (native) return native;
  }
  return null;
}

/**
 * Reads a project's `manifest.json` and the palette's active release in O(1) store requests
 * (zero per-page blob reads, zero N+1 SQL) and returns its active and legacy server versions.
 */
export async function readPaletteServerVersions(options: {
  readonly providers: readonly IStoreConnector[];
  readonly project: Pick<IProjectRecord, 'retiredPaletteVersions'>;
  readonly palette: string;
  readonly source?: string;
  readonly readExternal?: TReadExternalPaletteOffers;
  readonly fetchImpl?: typeof fetch;
}): Promise<IPaletteServerVersionsSummary | null> {
  const stores = new StoreConnectors(options.providers, options.fetchImpl);
  const [resolved, manifest] = await Promise.all([
    resolveActiveRelease({
      stores,
      providers: options.providers,
      palette: options.palette,
      source: options.source,
      readExternal: options.readExternal,
    }),
    readSiteManifest(stores),
  ]);
  if (!resolved) return null;
  const legacyVersions = computeLegacyServerVersions({
    palette: options.palette,
    activeVersion: resolved.activeVersion,
    external: resolved.external,
    hasServerActions: resolved.hasServerActions,
    manifest,
    retiredPaletteVersions: options.project.retiredPaletteVersions,
  });
  return {
    palette: options.palette,
    source: resolved.source,
    external: resolved.external,
    activeVersion: resolved.activeVersion,
    hasServerActions: resolved.hasServerActions,
    legacyVersions,
  };
}
