import { parseReleaseManifest, parseReleaseManifestKey, releaseManifestKeyOf } from '@mosetta/core/catalog';
import { parseExtendsSlot, parseExtensionPoints } from '@mosetta/core/internal';
import type { ITileDescriptorLike } from '@mosetta/core/internal';
import { parseTileId } from '@mosetta/core/naming';
import type { TActionCapability } from '@mosetta/server-action/core';
import { StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { paletteCapabilitiesOf } from '@mosetta/tenancy';
import { readStoreIndexCached } from './storeCatalogCache';
import type { IStoreGetHandle } from './storeCatalogCache';
import { allowedPalettesOf } from './storeCatalogReader';

export interface IPaletteActionOffer {
  readonly moduleId: string;
  readonly name: string;
  readonly required: readonly TActionCapability[];
  readonly optional: readonly TActionCapability[];
  readonly remote?: boolean;
  readonly legacy?: true;
}

export interface IPaletteSlotOffer {
  readonly id: string;
  readonly tile: string;
  readonly target: string;
  readonly order: number;
}

export interface IPalettePointOffer {
  readonly moduleId: string;
  readonly action: string;
  readonly point: string;
  readonly description: string;
}

export interface IPaletteReleaseOffers {
  readonly palette: string;
  readonly version: string;
  readonly tiles: readonly { readonly id: string; readonly tile: string }[];
  readonly actions: readonly IPaletteActionOffer[];
  readonly slots: readonly IPaletteSlotOffer[];
  readonly points: readonly IPalettePointOffer[];
}

function tilesOf(descriptors: readonly ITileDescriptorLike[], palette: string, version: string): Map<string, { id: string; tile: string }> {
  const tiles = new Map<string, { id: string; tile: string }>();
  for (const entity of descriptors) {
    if (typeof entity?.id !== 'string') continue;
    const ref = parseTileId(entity.id);
    if (ref?.pkg === palette && ref.version === version && ref.facet === 'component') {
      tiles.set(ref.tile, { id: entity.id, tile: ref.tile });
    }
  }
  return tiles;
}

const LEGACY_ACTION_CAPABILITIES: readonly TActionCapability[] = [
  'block.settings',
  'content.read',
  'actions.invoke',
];

function normalizedOfferCapabilities(value: unknown): TActionCapability[] {
  if (!Array.isArray(value)) return [];
  // Compat shim for un-rebuilt stage palette manifests still listing legacy `host.outbound`.
  const mapped: unknown[] = (value as readonly unknown[]).map((cap) => (cap === 'host.outbound' ? 'actions.invoke' : cap));
  return paletteCapabilitiesOf(mapped);
}

function parseAction(moduleId: string, raw: unknown): IPaletteActionOffer | null {
  if (!raw || typeof raw !== 'object') return null;
  const { name, capabilities, optionalCapabilities, remote } = raw as {
    name?: unknown; capabilities?: unknown; optionalCapabilities?: unknown; remote?: unknown;
  };
  if (typeof name !== 'string' || name.length === 0) return null;
  const declared = Array.isArray(capabilities);
  return {
    moduleId,
    name,
    required: declared ? normalizedOfferCapabilities(capabilities) : [...LEGACY_ACTION_CAPABILITIES],
    optional: normalizedOfferCapabilities(optionalCapabilities),
    ...(typeof remote === 'boolean' ? { remote } : {}),
    ...(declared ? {} : { legacy: true }),
  };
}

function actionsOf(descriptors: readonly ITileDescriptorLike[], palette: string, version: string): IPaletteActionOffer[] {
  const actions = new Map<string, IPaletteActionOffer>();
  for (const entity of descriptors) {
    if (typeof entity?.id !== 'string') continue;
    const ref = parseTileId(entity.id);
    if (ref?.pkg !== palette || ref.version !== version || ref.facet !== 'server') continue;
    const module = entity as ITileDescriptorLike & { offers?: { actions?: unknown } };
    if (!Array.isArray(module.offers?.actions)) continue;
    for (const raw of module.offers.actions as readonly unknown[]) {
      const action = parseAction(entity.id, raw);
      if (action) actions.set(`${entity.id}\0${action.name}`, action);
    }
  }
  return [...actions.values()].sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.name.localeCompare(b.name));
}

function slotsOf(descriptors: readonly ITileDescriptorLike[], palette: string, version: string): IPaletteSlotOffer[] {
  const out = new Map<string, IPaletteSlotOffer>();
  for (const entity of descriptors) {
    if (typeof entity?.id !== 'string') continue;
    const ref = parseTileId(entity.id);
    if (ref?.pkg !== palette || ref.version !== version || ref.facet !== 'component') continue;
    const slot = parseExtendsSlot(entity.extendsSlot);
    if (!slot) continue;
    out.set(`${entity.id}\0${slot.target}`, { id: entity.id, tile: ref.tile, target: slot.target, order: slot.order ?? 0 });
  }
  return [...out.values()].sort((a, b) => a.target.localeCompare(b.target) || a.order - b.order || a.tile.localeCompare(b.tile));
}

function pointsOfAction(moduleId: string, raw: unknown): IPalettePointOffer[] {
  if (!raw || typeof raw !== 'object') return [];
  const { name, description, provides } = raw as { name?: unknown; description?: unknown; provides?: unknown };
  if (typeof name !== 'string' || !name) return [];
  const points = [...(parseExtensionPoints(provides) ?? [])];
  if ('mcp' in raw && raw.mcp) points.push('mosetta.mcp-tools');
  if (!points?.length) return [];
  const text = typeof description === 'string' ? description : '';
  return points.map((point) => ({ moduleId, action: name, point, description: text }));
}

function pointsOf(descriptors: readonly ITileDescriptorLike[], palette: string, version: string): IPalettePointOffer[] {
  const out = new Map<string, IPalettePointOffer>();
  for (const entity of descriptors) {
    if (typeof entity?.id !== 'string') continue;
    const ref = parseTileId(entity.id);
    if (ref?.pkg !== palette || ref.version !== version || ref.facet !== 'server') continue;
    const actions = (entity as ITileDescriptorLike & { offers?: { actions?: unknown } }).offers?.actions;
    if (!Array.isArray(actions)) continue;
    for (const raw of actions as readonly unknown[]) {
      for (const item of pointsOfAction(entity.id, raw)) {
        out.set(`${item.moduleId}\0${item.action}\0${item.point}`, item);
      }
    }
  }
  return [...out.values()].sort((a, b) => a.point.localeCompare(b.point) || a.moduleId.localeCompare(b.moduleId) || a.action.localeCompare(b.action));
}

/** Projects the exact release manifests into the installation and policy consent screens. */
export function paletteReleaseOffersOf(
  ...[publicDescriptors, privateDescriptors, palette, version]: [
    readonly ITileDescriptorLike[], readonly ITileDescriptorLike[], string, string,
  ]
): IPaletteReleaseOffers {
  return {
    palette,
    version,
    tiles: [...tilesOf(publicDescriptors, palette, version).values()].sort((a, b) => a.tile.localeCompare(b.tile)),
    actions: actionsOf(privateDescriptors, palette, version),
    slots: slotsOf(publicDescriptors, palette, version),
    points: pointsOf(privateDescriptors, palette, version),
  };
}

async function manifestOf(handle: IStoreGetHandle | null, palette: string, version: string): Promise<readonly ITileDescriptorLike[] | null> {
  if (!handle) return [];
  const reply = await handle.get(releaseManifestKeyOf(palette, version));
  if (!reply.ok) {
    await reply.body?.cancel();
    return reply.status === 404 ? [] : null;
  }
  const manifest = parseReleaseManifest(await reply.json());
  return manifest?.pkg === palette && manifest.release === version ? manifest.entities : null;
}

export type TReadExternalPaletteOffers = (palette: string, source: string, version?: string) => Promise<IPaletteReleaseOffers | null>;

export interface IPaletteReleaseSelection {
  readonly palette: string;
  readonly source?: string;
  readonly version?: string;
}

type TInstalledOffers = IPaletteReleaseOffers & { readonly source: string };

function selectsPalette(...[providers, source, store, palette]: [readonly IStoreConnector[], string, 'public-code' | 'private-code', string]): boolean {
  const allowed = allowedPalettesOf(providers, source, store);
  return !allowed || allowed.has(palette);
}

async function releaseAt(handle: IStoreGetHandle, palette: string, version?: string): Promise<string | null | undefined> {
  const { index } = await readStoreIndexCached(handle, {});
  const entry = index && Object.hasOwn(index.palettes, palette) ? index.palettes[palette] : undefined;
  if (!entry) return undefined;
  const release = version ?? entry.latest;
  return parseReleaseManifestKey(releaseManifestKeyOf(palette, release))
    && (release === entry.latest || entry.versions.includes(release)) ? release : null;
}

async function catalogedOffers(
  ...[stores, providers, key, selection]: [StoreConnectors, readonly IStoreConnector[], string, IPaletteReleaseSelection]
): Promise<TInstalledOffers | null | undefined> {
  const { palette, version } = selection;
  if (!selectsPalette(providers, key, 'public-code', palette)) return undefined;
  const publicStore = stores.pickIn(key, 'public-code', 'get');
  if (!publicStore) return undefined;
  const release = await releaseAt(publicStore, palette, version);
  if (release === null || release === undefined) return release;
  const privateStore = selectsPalette(providers, key, 'private-code', palette) ? stores.pickIn(key, 'private-code', 'get') : null;
  const [publicDescriptors, privateDescriptors] = await Promise.all([
    manifestOf(publicStore, palette, release),
    manifestOf(privateStore, palette, release),
  ]);
  if (!publicDescriptors || !privateDescriptors || publicDescriptors.length + privateDescriptors.length === 0) return null;
  return { ...paletteReleaseOffersOf(publicDescriptors, privateDescriptors, palette, release), source: key };
}

/** Discovers the first installed source of a palette, then reads only the selected release. */
export function installedPaletteOffersOf(
  providers: readonly IStoreConnector[],
  readExternal: TReadExternalPaletteOffers | undefined,
  fetchImpl?: typeof fetch,
): (selected: IPaletteReleaseSelection) => Promise<TInstalledOffers | null> {
  const stores = new StoreConnectors(providers, fetchImpl);
  return async (selection) => {
    const { palette, source, version } = selection;
    const sources = source ? [source] : tileHostsOf(providers);
    for (const key of sources) {
      if (key.startsWith('ext/')) {
        const external = await readExternal?.(palette, key, version);
        if (external) return { ...external, source: key };
        continue;
      }
      const installed = await catalogedOffers(stores, providers, key, selection);
      if (installed !== undefined) return installed;
    }
    return null;
  };
}
