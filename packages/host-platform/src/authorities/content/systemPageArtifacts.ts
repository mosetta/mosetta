import { pageReferences, prefabAsPage, variantTilesOf } from '@mosetta/content';
import type { IPageDoc, IPrefabDoc } from '@mosetta/content';
import { endpointSpecOf } from '@mosetta/content/endpoints';
import { AppError } from '@mosetta/core';
import { mergeTileHosts } from '@mosetta/core/internal';
import type { ITileDescriptorLike } from '@mosetta/core/internal';
import { formatTileId, parseBlueprintRef, parsePrefabRef, parseTileId, tileArtifactPath } from '@mosetta/core/naming';
import { IdentityError } from '@mosetta/identity';
import { tileHostsOf } from '@mosetta/stores';
import type { ConnectorHandle, IStoreConnector, StoreConnectors } from '@mosetta/stores';
import { allowedPalettesOf, readStoreCatalog } from '../../palettes/storeCatalogReader';
import { isTrustedSystemPaletteSource } from '../../palettes/systemPaletteOwners';
import { readBoundedResponseBody } from '../resourceReadAuthority';
import type { ISystemPageEntry } from './systemPageBundle';

export class SystemPageError extends AppError {
  constructor(readonly code: string, message: string, readonly status: number = 409) {
    super({ appErrorType: 'SYSTEM_PAGE_' + code, message, status, exposure: 'public' });
  }
}

export async function readSystemPageJson(handle: ConnectorHandle, key: string): Promise<unknown> {
  const res = await handle.get(key);
  if (!res.ok) {
    await res.body?.cancel();
    throw new SystemPageError('MISSING_ARTIFACT', `Cannot read published artifact ${key}`);
  }
  const { bytes } = await readBoundedResponseBody(res);
  try {
    return JSON.parse(new TextDecoder().decode(bytes ?? undefined));
  } catch {
    throw new SystemPageError('INVALID_BUNDLE', `Invalid JSON for ${key}`);
  }
}

interface ISystemPageCatalog {
  readonly variantTiles: ReadonlyMap<string, string>;
  readonly byId: ReadonlyMap<string, { readonly handle: ConnectorHandle; readonly entity: IPageTileDescriptor }>;
  readonly prefabHandles: ReadonlyMap<string, ConnectorHandle>;
}

interface IPageTileDescriptor extends ITileDescriptorLike {
  readonly offers?: {
    readonly handlers?: readonly { readonly name: string }[];
    readonly actions?: readonly { readonly name: string }[];
  };
}

export async function availableCatalogs(stores: StoreConnectors, providers: readonly IStoreConnector[], disabled: ReadonlySet<string>): Promise<ISystemPageCatalog> {
  const byId = new Map<string, { handle: ConnectorHandle; entity: IPageTileDescriptor }>();
  const prefabHandles = new Map<string, ConnectorHandle>();
  const catalogs = await Promise.all(tileHostsOf(providers).map(async (key) => {
    const read = async (side: 'public-code' | 'private-code'): Promise<IPageTileDescriptor[]> => {
      const handle = stores.pickIn(key, side, 'get');
      if (!handle) return [];
      const catalog = await readStoreCatalog<IPageTileDescriptor>(handle, {
        allowedPalettes: allowedPalettesOf(providers, key, side), includePrefabs: side === 'public-code', allowMissing: true,
      });
      if (catalog === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return catalog;
    };
    const [pub, priv] = await Promise.all([read('public-code'), read('private-code')]);
    return { key, public: pub, private: priv };
  }));
  const merged = mergeTileHosts(catalogs);
  for (const side of ['public', 'private'] as const) {
    for (const entity of merged[side].entities) {
      const source = merged[side].tileHostOf.get(entity.id);
      const handle = source && stores.pickIn(source, `${side}-code`, 'get');
      const tile = parseTileId(entity.id);
      if (!handle || !tile || disabled.has(tile.pkg)) continue;
      if (tile.facet === 'prefab' && side === 'public') {
        prefabHandles.set(`${tile.pkg}/${tile.tile}`, handle);
      } else if (tile.facet === 'server' ? side === 'private' : side === 'public') {
        byId.set(entity.id, { handle, entity });
      }
    }
  }
  // The editor publishes its live prefab as a library file beside the three-tier
  // catalog. Bind it only to a trusted editor source (`editor` or legacy `host`).
  // pageArtifacts still reads the JSON and verifies the entire nested dependency graph before any write.
  const editorCatalog = !disabled.has('@mosetta/editor')
    ? catalogs.find(({ key, public: entries }) => (
      isTrustedSystemPaletteSource(key, '@mosetta/editor')
      && entries.some(({ id }) => parseTileId(id)?.pkg === '@mosetta/editor')
    ))
    : undefined;
  if (editorCatalog) {
    const editorStore = stores.pickIn(editorCatalog.key, 'public-code', 'get');
    if (editorStore) prefabHandles.set('@mosetta/editor/workbench', editorStore);
  }
  return { byId, prefabHandles, variantTiles: variantTilesOf([...byId.values()].map(({ entity }) => entity)) };
}

function checkEndpoints(entries: readonly ISystemPageEntry[], catalog: ISystemPageCatalog): void {
  for (const entry of entries) {
    if (entry.kind !== 'pages') continue;
    const { reference } = entry.document as IPageDoc;
    const endpoint = endpointSpecOf(entry.document);
    if (!endpoint) continue;
    const entity = catalog.byId.get(reference)?.entity;
    const names = endpoint.kind === 'handler' ? entity?.offers?.handlers : entity?.offers?.actions;
    const name = endpoint.kind === 'handler' ? endpoint.handler : endpoint.action;
    if (!Array.isArray(names) || !names.some((offer: { name?: unknown } | null) => offer?.name === name)) {
      throw new SystemPageError('MISSING_REFERENCE', `Missing ${endpoint.kind} ${name} in ${reference}`);
    }
  }
}

export async function pageArtifacts(
  entries: readonly ISystemPageEntry[],
  catalog: Awaited<ReturnType<typeof availableCatalogs>>,
  input: { readonly namespace: string; readonly existingPrefabs: ReadonlySet<string> },
): Promise<Map<string, ConnectorHandle>> {
  const { byId, prefabHandles } = catalog;
  const ownPrefabs = new Set([...input.existingPrefabs, ...entries.filter((entry) => entry.kind === 'prefabs').map((entry) => entry.name)]);
  const refs = new Set(entries.flatMap((entry) => pageReferences(entry.kind === 'pages'
    ? entry.document as IPageDoc : prefabAsPage(entry.document as IPrefabDoc))));
  const checkedPrefabs = new Set<string>();
  const artifacts = new Map<string, ConnectorHandle>();
  for (const ref of refs) {
    const prefab = parsePrefabRef(ref);
    if (prefab) {
      if (prefab.pkg === input.namespace && ownPrefabs.has(prefab.name)) continue;
      const key = `${prefab.pkg}/${prefab.name}`;
      if (checkedPrefabs.has(key)) continue;
      const prefabStore = prefabHandles.get(key);
      if (!prefabStore) throw new SystemPageError('MISSING_REFERENCE', `Missing prefab ${ref}`);
      checkedPrefabs.add(key);
      const body = await readSystemPageJson(prefabStore, `prefabs/${key}.json`) as IPrefabDoc;
      for (const nested of pageReferences(prefabAsPage(body))) refs.add(nested);
      continue;
    }
    const tile = parseBlueprintRef(ref);
    const id = tile && formatTileId(tile);
    const module = id && byId.get(id);
    if (!tile || !id || !module) throw new SystemPageError('MISSING_REFERENCE', `Missing tile ${ref}`);
    artifacts.set(id, module.handle);
  }
  checkEndpoints(entries, catalog);
  return artifacts;
}

export async function checkPageArtifact([id, module]: [string, ConnectorHandle]): Promise<void> {
  const side = parseTileId(id)?.facet === 'server' ? 'server' : 'public';
  const key = tileArtifactPath(id, side === 'server' ? 'mjs' : 'js');
  if (!key) throw new SystemPageError('MISSING_REFERENCE', `Missing ${side} artifact ${id}`);
  const response = await module.get(key);
  await response.body?.cancel();
  if (!response.ok) throw new SystemPageError('MISSING_REFERENCE', `Missing ${side} artifact ${id}`);
}
