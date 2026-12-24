import { MAX_PUBLISHED_BYTES, pageReferences, prefabAsPage, publishedFormOf } from '@mosetta/content';
import type { IPageDoc, IPrefabDoc, TContentKind } from '@mosetta/content';
import { contentBlobOf } from '@mosetta/content/manifest';
import { mediaReferences } from '@mosetta/content/media';
import { compareSemverStrings } from '@mosetta/core/catalog';
import { parseBlueprintRef, parseTileId } from '@mosetta/core/naming';
import { IdentityError } from '@mosetta/identity';
import { StoreCapabilityCore, StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { SqlContentManifest } from '@mosetta/tenancy';
import type { IContentEntityRecord, IProjectRecord, ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { isManagedRoute, managedRouteConflicts } from './managedRoutes';
import { availableCatalogs, checkPageArtifact, pageArtifacts, SystemPageError } from './systemPageArtifacts';
import { parsePalettePageBundle, preparePageBundleEntry } from './systemPageBundle';
import type { ISystemPageEntry } from './systemPageBundle';
import { commitPageBundleChanges } from './systemPageRelease';
import { isLegacySlotHandoff, makeManagedPaletteChanges, managedEntryKey, managedEntryPattern } from './managedPalettePlan';
import type { IManagedEntrySelection, IManagedPageSelection, IManagedPaletteRelease } from './managedPalettePlan';

export type { IManagedPageSelection };
import type { ISystemPageChange } from './systemPageRelease';

const ENTITY_NAME = /^[a-z][A-Za-z0-9]{0,199}$/;
const MAX_ENTRIES = 256;
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;

interface IManagedPaletteReader {
  readonly database: ISqlDatabase;
  readonly project: IProjectRecord;
}

interface IManagedPaletteWriter extends IManagedPaletteReader {
  readonly providers: readonly IStoreConnector[];
  readonly fetch: typeof fetch;
  readonly allowServerActions: boolean;
  readonly guards?: readonly ISqlStatement[];
  readonly assertPublishedMedia?: (document: IPageDoc | IPrefabDoc) => Promise<void>;
}

export interface IManagedPageOffer {
  readonly digest: string;
  readonly entries: readonly {
    readonly kind: TContentKind;
    readonly name: string;
    readonly pattern: string | null;
    readonly nameConflict: boolean;
    readonly routeConflict: boolean;
    readonly serverRequired: boolean;
  }[];
}

interface IManagedPageReceipt {
  readonly kind: TContentKind;
  readonly name: string;
  readonly pattern: string | null;
  readonly operation: ISystemPageChange['operation'];
}

const pageOf = (entry: ISystemPageEntry): IPageDoc => entry.kind === 'pages' ? entry.document as IPageDoc : prefabAsPage(entry.document as IPrefabDoc);

function serverRequired(entry: ISystemPageEntry): boolean {
  return pageReferences(pageOf(entry)).some((ref) => parseBlueprintRef(ref)?.facet === 'server');
}

function isEntityName(value: unknown): value is string {
  return typeof value === 'string' && ENTITY_NAME.test(value);
}

function parseManagedEntry(value: unknown): IManagedEntrySelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IdentityError('INVALID_REQUEST');
  const { kind, name, newName, pattern } = value as Record<string, unknown>;
  if (Object.keys(value).some((key) => !['kind', 'name', 'newName', 'pattern'].includes(key))
    || (kind !== 'pages' && kind !== 'prefabs')
    || !isEntityName(name) || (newName !== undefined && !isEntityName(newName))
    || (pattern !== undefined && (kind !== 'pages' || !isManagedRoute(pattern)))) throw new IdentityError('INVALID_REQUEST');
  return { kind, name, newName, pattern };
}

export function parseManagedPageSelection(value: unknown): IManagedPageSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IdentityError('INVALID_REQUEST');
  const { digest, entries } = value as Record<string, unknown>;
  if (Object.keys(value).some((key) => key !== 'digest' && key !== 'entries')
    || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)
    || !Array.isArray(entries) || entries.length > MAX_ENTRIES) throw new IdentityError('INVALID_REQUEST');
  const selection = entries.map(parseManagedEntry);
  if (new Set(selection.map(managedEntryKey)).size !== selection.length) throw new IdentityError('INVALID_REQUEST');
  return { digest, entries: selection };
}

export async function readManagedPaletteRelease(release: IManagedPaletteRelease, digest?: string): Promise<{
  readonly digest: string;
  readonly entries: readonly ISystemPageEntry[];
  readonly palette: string;
  readonly source?: string;
}> {
  if (release.bytes.byteLength > MAX_BUNDLE_BYTES) throw new SystemPageError('INVALID_BUNDLE', 'The palette page bundle is too large');
  const bundle = await parsePalettePageBundle(release.bytes, {
    palette: release.palette, version: release.version, digest, allowEmpty: true,
  });
  const entries = bundle.entries.map((entry) => {
    const prepared = preparePageBundleEntry(entry, {
      resolveLink: (value) => value.replace(/mosetta-palette-asset:([a-f0-9]{64}\.(?:png|jpe?g|webp|svg|avif|gif))/g, (_all, file: string) => {
        if (!release.assetBase) throw new SystemPageError('INVALID_BUNDLE', 'The palette has no public asset address');
        return new URL(`${release.palette}@${release.version}/site-assets/${file}`, release.assetBase).href;
      }),
    });
    if (prepared.document.devOnly || prepared.kind === 'pages' && (!isManagedRoute(managedEntryPattern(prepared))
      || (prepared.document as IPageDoc).previewOverride)) {
      throw new SystemPageError('INVALID_DOCUMENT', `Cannot publish ${managedEntryKey(prepared)}`);
    }
    const document = publishedFormOf(prepared.document) as IPageDoc | IPrefabDoc;
    if (contentBlobOf(document).bytes.byteLength > MAX_PUBLISHED_BYTES) {
      throw new SystemPageError('INVALID_DOCUMENT', `Document too large: ${managedEntryKey(prepared)}`);
    }
    return { ...prepared, document };
  });
  return { digest: bundle.digest, entries, palette: release.palette, source: release.source };
}

export function managedPageOffers(
  bundle: Awaited<ReturnType<typeof readManagedPaletteRelease>>, entities: readonly IContentEntityRecord[],
): IManagedPageOffer {
  const remaining = entities.filter((entity) => !isLegacySlotHandoff(entity, bundle));
  const occupiedNames = new Set(remaining.map(managedEntryKey));
  const routeConflicts = managedRouteConflicts(remaining, bundle);
  return {
    digest: bundle.digest,
    entries: bundle.entries.map((entry) => {
      const pattern = managedEntryPattern(entry);
      return {
        kind: entry.kind, name: entry.name, pattern, serverRequired: serverRequired(entry),
        nameConflict: occupiedNames.has(managedEntryKey(entry)), routeConflict: pattern !== null && routeConflicts(pattern),
      };
    }),
  };
}

/** A palette install preview reads one batch of content metadata and no document bodies. */
export async function inspectManagedPalettePages(context: IManagedPaletteReader, release: IManagedPaletteRelease): Promise<IManagedPageOffer> {
  const bundle = await readManagedPaletteRelease(release);
  const entities = await new SqlContentManifest(context.database).listAllEntities(context.project.id);
  return managedPageOffers(bundle, entities);
}

function liveSharedVersionsOf(
  catalog: Awaited<ReturnType<typeof availableCatalogs>>,
  ownPalette: string,
): Map<string, string> {
  const result = new Map<string, string>();
  for (const sharedPkg of ['@mosetta/editor', '@mosetta/ui-kit-react']) {
    if (ownPalette === sharedPkg) continue;
    const latest = [...catalog.byId.keys()]
      .map(parseTileId)
      .filter((tile): tile is NonNullable<ReturnType<typeof parseTileId>> => tile?.pkg === sharedPkg)
      .map((tile) => tile.version)
      .sort((a, b) => compareSemverStrings(b, a))[0];
    if (latest) result.set(sharedPkg, latest);
  }
  return result;
}

async function verifyChanges(context: IManagedPaletteWriter, input: {
  readonly release: IManagedPaletteRelease;
  readonly changes: readonly ISystemPageChange[];
  readonly livePrefabs: ReadonlySet<string>;
  readonly catalog: Awaited<ReturnType<typeof availableCatalogs>>;
}): Promise<ReadonlyMap<string, string> | undefined> {
  const { release, changes, livePrefabs, catalog } = input;
  const entries = changes.filter((change) => change.operation !== 'unchanged').map((change) => change.incoming);
  if (!entries.length) return;
  for (const entry of entries) {
    const refs = pageReferences(pageOf(entry)).map(parseBlueprintRef);
    if (refs.some((ref) => ref?.facet === 'server') && (!context.allowServerActions
      || refs.some((ref) => ref?.facet === 'server' && ref.pkg !== release.palette))) {
      throw new SystemPageError('SERVER_APPROVAL_REQUIRED', `Server approval is required for ${managedEntryKey(entry)}`, 403);
    }
    if (!context.assertPublishedMedia && mediaReferences(entry.document).length) {
      throw new SystemPageError('INVALID_DOCUMENT', `Palette content contains site media in ${managedEntryKey(entry)}`);
    }
  }
  const artifacts = await pageArtifacts(entries, catalog, { namespace: context.project.namespace, existingPrefabs: livePrefabs });
  await Promise.all([
    ...[...artifacts].map(checkPageArtifact),
    ...entries.map((entry) => context.assertPublishedMedia?.(entry.document)),
  ]);
  return catalog.variantTiles;
}

async function applyManagedPalettePages(context: IManagedPaletteWriter, release: IManagedPaletteRelease, selection?: IManagedPageSelection): Promise<readonly IManagedPageReceipt[]> {
  const manifests = new SqlContentManifest(context.database);
  const head = await manifests.readHead(context.project.id);
  const disabled = new Set(context.project.disabledDistributions);
  disabled.delete(release.palette);
  const [bundle, entities, catalog] = await Promise.all([
    readManagedPaletteRelease(release, selection?.digest),
    manifests.listAllEntities(context.project.id),
    availableCatalogs(new StoreConnectors(context.providers, context.fetch), context.providers, disabled),
  ]);
  const changes = makeManagedPaletteChanges({
    entries: bundle.entries,
    entities,
    namespace: context.project.namespace,
    release,
    selection,
    liveSharedVersions: liveSharedVersionsOf(catalog, release.palette),
    catalogById: catalog.byId,
  });
  if (!changes.length) return [];
  const livePrefabs = new Set(entities.filter((entity) => entity.kind === 'prefabs' && entity.liveRev !== null).map((entity) => entity.name));
  const variantTiles = await verifyChanges(context, { release, changes, livePrefabs, catalog });
  const provider = context.providers.find((one) => one.store === 'content' && one.intent === 'read-write');
  if (!provider) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const store = new StoreCapabilityCore({ provider, mode: 'read-write' }, context.fetch);
  await commitPageBundleChanges({
    database: context.database, manifests, project: context.project, revision: head?.revision ?? null,
    store, changes, variantTiles, guards: context.guards,
  });
  return changes.map(({ incoming, operation, pattern }) => ({ kind: incoming.kind, name: incoming.name, operation, pattern }));
}

export async function installManagedPalettePages(context: IManagedPaletteWriter, release: IManagedPaletteRelease, selection: IManagedPageSelection): Promise<readonly IManagedPageReceipt[]> {
  return applyManagedPalettePages(context, release, selection);
}

export async function upgradeManagedPalettePages(context: IManagedPaletteWriter, release: IManagedPaletteRelease): Promise<readonly IManagedPageReceipt[]> {
  return applyManagedPalettePages(context, release);
}
