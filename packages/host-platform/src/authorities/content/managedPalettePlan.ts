import type { IPageDoc, IPrefabDoc, TContentKind } from '@mosetta/content';
import { contentBlobOf } from '@mosetta/content/manifest';
import { formatPrefabRef, formatTileId, parseBlueprintRef, parsePrefabRef } from '@mosetta/core/naming';
import type { IContentEntityRecord, IContentPaletteOrigin } from '@mosetta/tenancy';
import { managedRouteConflicts, managedRouteKey } from './managedRoutes';
import { SystemPageError } from './systemPageArtifacts';
import { systemEntryEndpoint } from './systemPageBundle';
import type { ISystemPageEntry } from './systemPageBundle';
import type { ISystemPageChange } from './systemPageRelease';

export interface IManagedPaletteRelease {
  readonly palette: string;
  readonly version: string;
  readonly bytes: Uint8Array;
  readonly assetBase?: string;
  /** Resolved by the host from its own providers, never from a bundle. */
  readonly source?: string;
}

export interface IManagedEntrySelection {
  readonly kind: TContentKind;
  readonly name: string;
  readonly newName?: string;
  readonly pattern?: string;
}

export interface IManagedPageSelection {
  readonly digest: string;
  readonly entries: readonly IManagedEntrySelection[];
}

export const managedEntryKey = ({ kind, name }: { readonly kind: TContentKind; readonly name: string }): string => `${kind}/${name}`;
export const managedEntryPattern = (entry: ISystemPageEntry): string | null => entry.kind === 'pages' ? (entry.document as IPageDoc).pattern : null;

/** Legacy locked Workbench slots handed off from `@mosetta/editor` to dedicated palettes, or locked `/workbench/*` source migrations. */
export function isLegacySlotHandoff(
  entity: IContentEntityRecord,
  release: { readonly source?: string; readonly palette: string },
): boolean {
  if (entity.kind !== 'pages' || !entity.locked || !entity.paletteOrigin || entity.paletteOrigin.routeOverride) return false;
  const live = entity.versions.find((record) => record.rev === entity.liveRev);
  if (release.palette === '@mosetta/media-library' && entity.name === 'workbenchMedia'
    && entity.paletteOrigin.palette === '@mosetta/editor' && entity.paletteOrigin.entry === 'workbenchMedia') {
    return live?.pattern === '/workbench/media';
  }
  return entity.paletteOrigin.palette === release.palette && Boolean(live?.pattern?.startsWith('/workbench/'));
}

function originsOf(
  entities: readonly IContentEntityRecord[],
  release: { readonly source?: string; readonly palette: string },
): Map<string, IContentEntityRecord> {
  const result = new Map<string, IContentEntityRecord>();
  for (const entity of entities) {
    const owned = entity.paletteOrigin?.palette === release.palette;
    if (!owned && !isLegacySlotHandoff(entity, release)) continue;
    const key = managedEntryKey({ kind: entity.kind, name: entity.paletteOrigin!.entry });
    if (owned || !result.has(key)) result.set(key, entity);
  }
  return result;
}

const EDITOR_SHELL_TILES = new Set(['page', 'hostFallback']);

function resolveLiveTileReference(value: string, input: {
  readonly release: IManagedPaletteRelease;
  readonly editorVersion?: string;
  readonly liveSharedVersions?: ReadonlyMap<string, string>;
  readonly catalogById?: ReadonlyMap<string, unknown>;
}): string | null {
  const tile = parseBlueprintRef(value);
  if (!tile || tile.pkg === input.release.palette || tile.facet !== 'component' || tile.version === 'live') return null;
  if (tile.pkg === '@mosetta/editor' && input.editorVersion && EDITOR_SHELL_TILES.has(tile.tile)) {
    return `@mosetta/editor@${input.editorVersion}/${tile.tile}`;
  }
  const liveVersion = input.liveSharedVersions?.get(tile.pkg);
  if (!liveVersion || tile.version === liveVersion || !input.catalogById) return null;
  if (input.catalogById.has(formatTileId(tile)) || !input.catalogById.has(formatTileId({ ...tile, version: liveVersion }))) return null;
  return `${tile.pkg}@${liveVersion}/${tile.tile}`;
}

function rebindPrefabs(entry: ISystemPageEntry, input: {
  readonly release: IManagedPaletteRelease;
  readonly namespace: string;
  readonly declaredPrefabs: ReadonlySet<string>;
  readonly placedPrefabs: ReadonlyMap<string, string>;
  readonly editorVersion?: string;
  readonly liveSharedVersions?: ReadonlyMap<string, string>;
  readonly catalogById?: ReadonlyMap<string, unknown>;
}): ISystemPageEntry {
  const document = JSON.parse(JSON.stringify(entry.document), (key, value: unknown): unknown => {
    if ((key !== 'reference' && key !== 'fallback') || typeof value !== 'string') return value;
    const upgraded = resolveLiveTileReference(value, input);
    if (upgraded) return upgraded;
    const prefab = parsePrefabRef(value);
    if (!prefab || prefab.pkg !== input.release.palette || !input.declaredPrefabs.has(prefab.name)) return value;
    const placed = input.placedPrefabs.get(prefab.name);
    if (!placed) throw new SystemPageError('PREFAB_REQUIRED', `${managedEntryKey(entry)} needs prefab ${prefab.name}`);
    return formatPrefabRef(input.namespace, placed);
  }) as IPageDoc | IPrefabDoc;
  return { ...entry, document };
}

function chooseEntries(input: {
  readonly declared: readonly ISystemPageEntry[];
  readonly origins: ReadonlyMap<string, IContentEntityRecord>;
  readonly selection?: IManagedPageSelection;
}): readonly IManagedEntrySelection[] {
  if (input.selection) return input.selection.entries;
  const incomingKeys = new Set(input.declared.map(managedEntryKey));
  const selections: IManagedEntrySelection[] = [];
  for (const [key, entity] of input.origins) {
    if (!incomingKeys.has(key)) throw new SystemPageError('MANAGED_ENTRY_REMOVED', `Detach ${entity.kind}/${entity.name} before upgrading this palette`);
    selections.push({ kind: entity.kind, name: entity.paletteOrigin!.entry });
  }
  return selections;
}

interface IPlacement {
  readonly entry: ISystemPageEntry;
  readonly existing?: IContentEntityRecord;
  readonly paletteOrigin: IContentPaletteOrigin;
  readonly pattern: string | null;
}

function isConflictingRetry(options: {
  readonly item: IManagedEntrySelection;
  readonly existing?: IContentEntityRecord;
  readonly release: IManagedPaletteRelease;
  readonly name: string;
}): boolean {
  const { item, existing, release, name } = options;
  const origin = existing?.paletteOrigin;
  if (!origin) return false;
  const renamesOrReroutes = (item.newName !== undefined && item.newName !== name)
    || (item.pattern !== undefined && item.pattern !== origin.routeOverride);
  if (renamesOrReroutes) return true;
  if (isLegacySlotHandoff(existing, release)) return false;
  return origin.version !== release.version;
}

function reservePlacement(options: {
  readonly item: IManagedEntrySelection;
  readonly declared: ISystemPageEntry;
  readonly existing?: IContentEntityRecord;
  readonly release: IManagedPaletteRelease;
  readonly retry: boolean;
}): IPlacement {
  const { item, declared, existing, release, retry } = options;
  const name = existing?.name ?? item.newName ?? declared.name;
  const override = existing?.paletteOrigin?.routeOverride ?? item.pattern;
  if (retry && isConflictingRetry({ item, existing, release, name })) {
    throw new SystemPageError('NAME_IN_USE', `Managed document ${managedEntryKey(item)} is already installed`);
  }
  const pattern = override ?? managedEntryPattern(declared);
  return {
    entry: { ...declared, name }, pattern, existing,
    paletteOrigin: { palette: release.palette, version: release.version, entry: declared.name, routeOverride: override },
  };
}

function placementChanges(placement: IPlacement, refs: Parameters<typeof rebindPrefabs>[1]): ISystemPageChange {
  const { entry, pattern, existing, paletteOrigin } = placement;
  const incoming = rebindPrefabs({
    ...entry, document: pattern === null ? entry.document : { ...entry.document as IPageDoc, pattern },
  }, refs);
  const blob = contentBlobOf(incoming.document);
  const endpoint = systemEntryEndpoint(incoming);
  const type = incoming.kind === 'prefabs' ? incoming.type ?? 'unit' : null;
  const live = existing?.versions.find((record) => record.rev === existing.liveRev);
  const operation = !existing ? 'add'
    : live?.blobSha256 === blob.sha256 && existing.paletteOrigin?.version === paletteOrigin.version && existing.type === type
      ? 'unchanged' : 'publish';
  return { blob, endpoint, existing, incoming, locked: true, operation, paletteOrigin, pattern, type };
}

function assertFreePlacements(placements: readonly IPlacement[], entities: readonly IContentEntityRecord[], release: IManagedPaletteRelease): void {
  const updatedResources = new Set(placements.map(({ existing }) => existing?.ownership.resourceId));
  const otherEntities = entities.filter((entity) => !updatedResources.has(entity.ownership.resourceId));
  const occupiedNames = new Set(otherEntities.map(managedEntryKey));
  const routeConflicts = managedRouteConflicts(otherEntities, release);
  const occupiedRoutes = new Set<string>();
  for (const { entry, pattern } of placements) {
    const key = managedEntryKey(entry);
    if (occupiedNames.has(key)) throw new SystemPageError('NAME_IN_USE', `Content name already occupied: ${key}`);
    occupiedNames.add(key);
    if (pattern === null) continue;
    const routeKey = managedRouteKey(pattern);
    if (routeConflicts(pattern) || occupiedRoutes.has(routeKey)) {
      throw new SystemPageError('ROUTE_IN_USE', `Route already occupied: ${pattern}`);
    }
    occupiedRoutes.add(routeKey);
  }
}

export function makeManagedPaletteChanges(input: {
  readonly entries: readonly ISystemPageEntry[];
  readonly entities: readonly IContentEntityRecord[];
  readonly namespace: string;
  readonly release: IManagedPaletteRelease;
  readonly selection?: IManagedPageSelection;
  readonly liveSharedVersions?: ReadonlyMap<string, string>;
  readonly catalogById?: ReadonlyMap<string, unknown>;
}): ISystemPageChange[] {
  const { entries, entities, namespace, release, selection } = input;
  const byKey = new Map(entries.map((entry) => [managedEntryKey(entry), entry]));
  const origins = originsOf(entities, release);
  const chosen = chooseEntries({ declared: entries, origins, selection });
  const placements = chosen.map((item) => {
    const key = managedEntryKey(item);
    const declared = byKey.get(key);
    if (!declared) throw new SystemPageError('INVALID_SELECTION', `No managed document ${key} in this release`);
    return reservePlacement({ item, declared, existing: origins.get(key), release, retry: selection !== undefined });
  });
  assertFreePlacements(placements, entities, release);
  const declaredPrefabs = new Set(entries.filter((entry) => entry.kind === 'prefabs').map((entry) => entry.name));
  const placedPrefabs = new Map<string, string>();
  for (const entity of entities) {
    if (entity.detachedPrefabOrigin?.palette === release.palette) {
      placedPrefabs.set(entity.detachedPrefabOrigin.entry, entity.name);
    }
  }
  for (const entity of origins.values()) {
    if (entity.kind === 'prefabs') placedPrefabs.set(entity.paletteOrigin!.entry, entity.name);
  }
  for (const { entry, paletteOrigin } of placements) {
    if (entry.kind === 'prefabs') placedPrefabs.set(paletteOrigin.entry, entry.name);
  }
  const editorVersion = release.palette !== '@mosetta/editor'
    ? entities.find((entity) => entity.kind === 'pages' && entity.liveRev !== null && entity.paletteOrigin?.palette === '@mosetta/editor')?.paletteOrigin?.version
    : undefined;
  return placements.map((placement) => placementChanges(placement, {
    declaredPrefabs,
    placedPrefabs,
    namespace,
    release,
    editorVersion,
    liveSharedVersions: input.liveSharedVersions,
    catalogById: input.catalogById,
  }));
}
