import { parseReleaseManifest, releaseManifestKeyOf } from '@mosetta/core/catalog';
import { formatTileId, isValidPackageName, parseBlueprintRef, parsePrefabRef } from '@mosetta/core/naming';
import type { ISiteManifestRoute } from './manifest';
import type { IModuleDescriptor } from './modelCatalog';

/** Only palette-qualified identifiers may enter the route and the internal variant header. */
export function isVariantId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256) return false;
  const colon = value.indexOf(':');
  return colon > 0 && isValidPackageName(value.slice(0, colon)) && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value.slice(colon + 1));
}

/** Read the key from the released component descriptor, never from a convention in a page. */
export function variantTilesOf(descriptors: readonly Pick<IModuleDescriptor, 'id' | 'variantSlotSwitch'>[]): Map<string, string> {
  const tiles = new Map<string, string>();
  for (const { id, variantSlotSwitch } of descriptors) {
    const key = variantSlotSwitch?.settingKey;
    if (typeof key !== 'string' || !key) continue;
    const parsed = parseBlueprintRef(id);
    if (parsed?.facet === 'component') tiles.set(formatTileId(parsed), key);
  }
  return tiles;
}

interface IVariantNode {
  readonly reference?: unknown;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly children?: readonly IVariantNode[];
}

/** Stored with the existing publication hint. Only the resolved list is exposed in manifest.json. */
export interface IVariantHints {
  readonly variants?: readonly string[];
  readonly variantPrefabs?: readonly string[];
}

// Client-only and lazy nodes also need their branch chosen before downloading code.
export function variantHintsOf(root: IVariantNode | undefined, tiles: ReadonlyMap<string, string>): IVariantHints {
  const ids = new Set<string>();
  const prefabs = new Set<string>();
  function visit(node: IVariantNode): void {
    const parsed = typeof node.reference === 'string' && parseBlueprintRef(node.reference);
    if (parsed && parsed.facet === 'prefab' && parsed.version === 'live') prefabs.add(node.reference);
    if (parsed && parsed.facet === 'component' && node.settings) {
      const key = tiles.get(formatTileId(parsed));
      const id = key && node.settings[key];
      if (isVariantId(id)) ids.add(id);
    }
    for (const child of node.children ?? []) visit(child);
  }
  if (root) visit(root);
  return {
    ...(ids.size ? { variants: [...ids].sort() } : {}),
    ...(prefabs.size ? { variantPrefabs: [...prefabs] } : {}),
  };
}

function variantIdsOf(raw: unknown): string[] {
  const list = (raw as IVariantHints | null)?.variants;
  return Array.isArray(list) ? list.filter(isVariantId) : [];
}

/** Re-evaluate the project's live prefab references at each manifest swap, without reading any blobs. */
export function routeVariantFields(
  raw: unknown,
  prefabs?: Readonly<Record<string, unknown>>,
  namespace?: string | null,
): Pick<IVariantHints, 'variants'> {
  if (!raw || typeof raw !== 'object' || (!('variants' in raw) && !('variantPrefabs' in raw))) return {};
  const ids = new Set(variantIdsOf(raw));
  const refs = (raw as IVariantHints).variantPrefabs;
  if (prefabs && namespace && Array.isArray(refs)) {
    for (const ref of refs) {
      const prefab = typeof ref === 'string' ? parsePrefabRef(ref) : null;
      if (prefab?.pkg !== namespace) continue;
      for (const id of variantIdsOf(prefabs[prefab.name])) ids.add(id);
    }
  }
  return ids.size ? { variants: [...ids].sort() } : {};
}

export interface IVariantDocuments {
  readonly pages: Record<string, IVariantNode>;
  readonly prefabs: Record<string, IVariantNode>;
  readonly namespace?: string | null;
}

interface IVariantCatalog {
  readonly release: (key: string) => Promise<unknown>;
  readonly attached?: { descriptors(refs: readonly string[]): Promise<readonly IModuleDescriptor[]> };
}

// A local manifest is derived directly from disk. Avoid catalog I/O for ordinary pages.
function collectCandidates(node: IVariantNode, refs: Set<string>): void {
  if (typeof node.reference === 'string' && node.settings && Object.values(node.settings).some(isVariantId)) refs.add(node.reference);
  for (const child of node.children ?? []) collectCandidates(child, refs);
}

async function variantCatalogTiles(catalog: IVariantCatalog, refs: Set<string>): Promise<ReadonlyMap<string, string>> {
  const keys = new Set<string>();
  for (const ref of refs) {
    const parsed = parseBlueprintRef(ref);
    if (parsed?.facet === 'component') keys.add(releaseManifestKeyOf(parsed.pkg, parsed.version));
  }
  async function localEntities(key: string): Promise<readonly IModuleDescriptor[]> {
    const manifest = parseReleaseManifest<IModuleDescriptor>(await catalog.release(key));
    if (!manifest || releaseManifestKeyOf(manifest.pkg, manifest.release) !== key) return [];
    return manifest.entities;
  }
  const [local, attached] = await Promise.all([
    Promise.all([...keys].map(localEntities)), catalog.attached?.descriptors([...refs]),
  ]);
  const entities = local.flat();
  const owned = new Set(entities.map(({ id }) => id));
  return variantTilesOf([...entities, ...(attached ?? []).filter(({ id }) => !owned.has(id))]);
}

export async function projectVariantRoutes(
  catalog: IVariantCatalog,
  docs: IVariantDocuments,
  routes: ISiteManifestRoute[],
): Promise<ISiteManifestRoute[]> {
  const refs = new Set<string>();
  for (const node of [...Object.values(docs.pages), ...Object.values(docs.prefabs)]) collectCandidates(node, refs);
  if (!refs.size) return routes;
  const tiles = await variantCatalogTiles(catalog, refs);
  if (!tiles.size) return routes;
  const prefabs = Object.fromEntries(Object.entries(docs.prefabs).map(([name, root]) => [name, variantHintsOf(root, tiles)]));
  return routes.map((route) => ({
    ...route, ...routeVariantFields(variantHintsOf(docs.pages[route.name], tiles), prefabs, docs.namespace),
  }));
}
