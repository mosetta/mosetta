import {
  parseReleaseManifest,
  parseStoreIndex,
  RELEASE_MANIFEST_NAME,
  releaseManifestKeyOf,
  STORE_INDEX_KEY,
} from '@mosetta/core/catalog';
import type { IStoreIndex } from '@mosetta/core/catalog';
import { BLOCK_ORIGIN_HEADER } from '@mosetta/server-action/core';
import { PRIMARY_TILE_HOST, tileHostsOf, StoreConnectors, publicBaseOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { LruCache } from '../internal/lruCache';
import { ssrFullIdOf } from '../router/closure';
import { parsePreviewToken, previewDocPath } from '../previewToken';
import { draftSourceOf, overlayOf, overridesOf } from '../previewOverride';
import type { IPreviewOverride } from '../previewOverride';
import { tileDescriptorsOf, fullGraphOf } from '../scriptEntries';
import type { ITileDescriptor, TTileDescriptors } from '../scriptEntries';
import type { IFactoryTileDescriptor } from '../siteComposition';
import { descriptorOffers } from '../siteEndpoints';
import { mergeTileHosts } from '../tileHosts';
import { registerTrustedSystemHostsFromRegistry } from './actionBundle';
import { completeSharedDescriptors } from './sharedDescriptors';
import { toolLeadOf } from '../versionAlignment';

export type TManifestCache = LruCache<string, readonly ITileDescriptor[]>;
export type TNeededVersions = ReadonlyMap<string, ReadonlySet<string>>;

interface IReadSourceOptions {
  readonly manager: StoreConnectors;
  readonly registry: readonly IStoreConnector[];
  readonly source: string;
  readonly store: 'public-code' | 'private-code';
  readonly isDraft: boolean;
  readonly neededVersions?: TNeededVersions | null;
  readonly manifestCache?: TManifestCache | null;
}

function allowedPalettesFor(registry: readonly IStoreConnector[], source: string, store: 'public-code' | 'private-code'): ReadonlySet<string> | null {
  const matched = registry.filter((entry) => (entry.source ?? PRIMARY_TILE_HOST) === source && entry.store === store);
  if (matched.length === 0 || matched.some((entry) => !Array.isArray(entry.palettes))) return null;
  return new Set(matched.flatMap((entry) => entry.palettes!));
}

function baseHostKeyFor(registry: readonly IStoreConnector[], namespace: string): string {
  const matched = registry.find((entry) => (entry.store === 'public-code' || entry.store === 'private-code')
    && (entry.palettes ? entry.palettes.includes(namespace) : entry.source === namespace));
  return matched?.source ?? namespace;
}

function versionsToLoad(
  pkg: string,
  entry: IStoreIndex['palettes'][string],
  neededVersions: TNeededVersions | null | undefined,
): string[] {
  if (!neededVersions) return [...new Set([entry.latest, ...entry.versions])].filter(Boolean);
  const picked = new Set<string>();
  if (entry.latest) picked.add(entry.latest);
  const asked = neededVersions.get(pkg);
  if (asked) {
    for (const ver of asked) {
      if (entry.versions.includes(ver)) picked.add(ver);
    }
  }
  return [...picked];
}

async function readManifestFile(options: {
  readonly handle: NonNullable<ReturnType<StoreConnectors['pickIn']>>;
  readonly key: string;
  readonly cache?: TManifestCache | null;
  readonly immutable: boolean;
}): Promise<readonly ITileDescriptor[] | null> {
  const { handle, key, cache, immutable } = options;
  const cacheKey = immutable ? handle.urlFor(key) : '';
  if (immutable && cache) {
    const cached = cache.get(cacheKey);
    if (cached) return cached;
  }
  const res = await handle.get(key);
  if (res.status === 404) {
    await res.body?.cancel();
    return [];
  }
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const isImmutableResponse = (res.headers.get('cache-control') ?? '').includes('immutable');
  const parsed = parseReleaseManifest<ITileDescriptor>(await res.json());
  if (!parsed) return null;
  if (immutable && isImmutableResponse && cache) cache.set(cacheKey, parsed.entities);
  return parsed.entities;
}

function prefabDescriptorsFromIndex(index: IStoreIndex, allowed: ReadonlySet<string> | null): ITileDescriptor[] {
  const out: ITileDescriptor[] = [];
  for (const prefab of Object.values(index.prefabs ?? {})) {
    const ns = prefab?.reference?.namespace;
    if (allowed && ns && !allowed.has(ns)) continue;
    if (prefab?.id && prefab.reference) {
      out.push({ id: prefab.id, reference: prefab.reference, assets: [], dependencies: [] });
    }
  }
  return out;
}

function manifestKeysForSource(
  index: IStoreIndex,
  allowed: ReadonlySet<string> | null,
  neededVersions: TNeededVersions | null | undefined,
): string[] {
  const keys: string[] = [];
  for (const [pkg, entry] of Object.entries(index.palettes)) {
    if (allowed && !allowed.has(pkg)) continue;
    for (const ver of versionsToLoad(pkg, entry, neededVersions)) keys.push(releaseManifestKeyOf(pkg, ver));
  }
  return keys;
}

function mergeSourceEntities(options: {
  readonly lists: readonly (readonly ITileDescriptor[] | null)[];
  readonly index: IStoreIndex;
  readonly allowed: ReadonlySet<string> | null;
  readonly includePrefabs: boolean;
}): ITileDescriptor[] | null {
  const { lists, index, allowed, includePrefabs } = options;
  if (lists.some((list) => list === null)) return null;
  const merged = new Map<string, ITileDescriptor>();
  for (const entity of lists.flat()) {
    if (entity?.id && !merged.has(entity.id)) merged.set(entity.id, entity);
  }
  if (includePrefabs) {
    for (const prefab of prefabDescriptorsFromIndex(index, allowed)) {
      if (!merged.has(prefab.id)) merged.set(prefab.id, prefab);
    }
  }
  return [...merged.values()];
}

interface ISourceCatalogRead {
  readonly entities: ITileDescriptor[];
  readonly latest: ReadonlyMap<string, string>;
}

function latestByPackageOf(index: IStoreIndex, allowed: ReadonlySet<string> | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const [pkg, entry] of Object.entries(index.palettes)) {
    if (allowed && !allowed.has(pkg)) continue;
    if (entry.latest) out.set(pkg, entry.latest);
  }
  return out;
}

async function readSourceCatalog(options: IReadSourceOptions): Promise<ISourceCatalogRead | null> {
  const handle = options.manager.pickIn(options.source, options.store, 'get');
  if (!handle) return { entities: [], latest: new Map() };
  try {
    if (options.isDraft) {
      const entities = await readManifestFile({ handle, key: RELEASE_MANIFEST_NAME, immutable: false });
      return entities ? { entities: [...entities], latest: new Map() } : null;
    }
    const indexRes = await handle.get(STORE_INDEX_KEY);
    if (indexRes.status === 404) {
      await indexRes.body?.cancel();
      return { entities: [], latest: new Map() };
    }
    if (!indexRes.ok) {
      await indexRes.body?.cancel();
      return null;
    }
    const index = parseStoreIndex(await indexRes.json());
    if (!index) return null;
    const allowed = allowedPalettesFor(options.registry, options.source, options.store);
    const keys = manifestKeysForSource(index, allowed, options.neededVersions);
    const lists = await Promise.all(
      keys.map((key) => readManifestFile({ handle, key, cache: options.manifestCache, immutable: true })),
    );
    const entities = mergeSourceEntities({ lists, index, allowed, includePrefabs: options.store === 'public-code' });
    return entities ? { entities, latest: latestByPackageOf(index, allowed) } : null;
  } catch {
    // fallback: unreachable code store returns null so caller serves previous catalog rather than caching empty
    return null;
  }
}

/** Reads and merges every tile host's public and private three-tier catalogs, applying preview draft overlays. */
export async function mergeSiteCatalogs(options: {
  readonly manager: StoreConnectors;
  readonly registry: readonly IStoreConnector[];
  readonly selector: string;
  readonly override: IPreviewOverride | null;
  readonly neededVersions?: TNeededVersions | null;
  readonly manifestCache?: TManifestCache | null;
}): Promise<{ readonly snap: IFactoryTileDescriptor; readonly incompleteOverlay: boolean } | null> {
  const { manager, registry, selector, override, neededVersions, manifestCache } = options;
  const draftOf = new Map((override?.rules ?? []).map((rule) => [draftSourceOf(rule.namespace, rule.draft), rule]));
  const sources = tileHostsOf(registry);
  const parts = await Promise.all(sources.map(async (key): Promise<{ key: string; public: ITileDescriptor[] | null; private: ITileDescriptor[] | null; privateLatest: ReadonlyMap<string, string>; over?: string }> => {
    const draft = draftOf.get(key);
    const isDraft = Boolean(draft);
    const [pub, priv] = await Promise.all([
      readSourceCatalog({ manager, registry, source: key, store: 'public-code', isDraft, neededVersions, manifestCache }),
      readSourceCatalog({ manager, registry, source: key, store: 'private-code', isDraft, neededVersions, manifestCache }),
    ]);
    if (!draft || pub === null || priv === null) {
      return { key, public: pub?.entities ?? null, private: priv?.entities ?? null, privateLatest: priv?.latest ?? new Map() };
    }
    const over = baseHostKeyFor(registry, draft.namespace);
    return { key, ...overlayOf(override!, draft.namespace, draft.draft, { public: pub.entities, private: priv.entities }), privateLatest: new Map(), over };
  }));
  if (parts.some((part) => part.public === null || part.private === null)) return null;
  const merged = mergeTileHosts(parts.map((part) => ({ key: part.key, public: part.public!, private: part.private!, ...(part.over ? { over: part.over } : {}) })));
  for (const warning of merged.warnings) console.warn(`[mosetta factory gate] ${selector}: ${warning}`);
  const primary = sources.length ? manager.pickIn(sources[0], 'public-code', 'get') : null;
  const entities = primary
    ? await completeSharedDescriptors(merged.public.entities, (key) => primary.get(key))
    : merged.public.entities;
  const catalog = tileDescriptorsOf(entities);
  const overlays = parts.filter((part) => part.over);
  const snap: IFactoryTileDescriptor = {
    entities,
    catalog,
    graph: fullGraphOf(catalog),
    sources: sources.map((key) => {
      const palettes = allowedPalettesFor(registry, key, 'public-code');
      return {
        key,
        publicBase: publicBaseOf(registry, key),
        ...(palettes?.size ? { palettes: [...palettes] } : {}),
        ...(draftOf.has(key) ? { overlay: true as const } : {}),
      };
    }),
    privateTileHostOf: merged.private.tileHostOf,
    privateLatestOf: new Map(parts.map((part) => [part.key, part.privateLatest])),
    privateCatalog: tileDescriptorsOf(merged.private.entities),
    offers: new Map(merged.private.entities.flatMap((entity) => {
      const offers = descriptorOffers(entity);
      return offers ? [[entity.id, offers] as const] : [];
    })),
    ...(override ? { overrides: overridesOf(overlays.map((part) => ({ public: part.public! }))) } : {}),
  };
  registerTrustedSystemHostsFromRegistry(snap, { registry, sources, draftOf });
  return { snap, incompleteOverlay: overlays.some((part) => !part.public!.length) };
}

/** Reads per-draft palette override rules from the previewed page draft document, if present. */
export async function readDraftOverrides(request: Request, manager: StoreConnectors): Promise<string | null> {
  const reads = request.method === 'GET' || request.method === 'HEAD';
  const token = reads
    ? new URL(request.url).searchParams.get('previewToken')
    : new URLSearchParams(request.headers.get(BLOCK_ORIGIN_HEADER) ?? '').get('preview');
  const target = token ? parsePreviewToken(token) : null;
  if (!target || target.kind !== 'pages' || target.rev !== undefined) return null;
  const content = manager.pick('content', 'get');
  if (!content) return null;
  try {
    const res = await content.get(previewDocPath(target));
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const doc = await res.json() as { previewOverride?: unknown };
    return typeof doc.previewOverride === 'string' && doc.previewOverride ? doc.previewOverride : null;
  } catch {
    // fallback: unreadable draft document means no page-level override rules
    return null;
  }
}

/** Resolves the SSR engine facet of a previewed draft's root node. */
export async function readPreviewRootRenderer(manager: StoreConnectors, url: URL, catalog: TTileDescriptors): Promise<string | null> {
  const target = parsePreviewToken(url.searchParams.get('previewToken') ?? '');
  const get = manager.pick('content', 'get');
  if (!target || !get) return null;
  try {
    const res = await get.get(previewDocPath(target));
    if (!res.ok) return null;
    const doc = (await res.json()) as { reference?: unknown; root?: { reference?: unknown } };
    return ssrFullIdOf(toolLeadOf(catalog)(target.kind === 'prefabs' ? doc.root?.reference : doc.reference));
  } catch {
    // fallback: unreadable preview document resolves to no engine override
    return null;
  }
}
