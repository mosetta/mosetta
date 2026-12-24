import { createContentSchemas, endpointIssues } from '@mosetta/content';
import type { IPageDoc, IPrefabDoc, TContentKind } from '@mosetta/content';
import { endpointSpecOf, isReservedRoute } from '@mosetta/content/endpoints';
import { compareSemverStrings, parseReleaseManifest, parseStoreIndex, releaseManifestKeyOf } from '@mosetta/core/catalog';
import { formatTileId, parseBlueprintRef, parseTileId } from '@mosetta/core/naming';
import { IdentityError } from '@mosetta/identity';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import { publicBaseOf, StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector, ConnectorHandle } from '@mosetta/stores';
import { allowedPalettesOf } from '../../palettes/storeCatalogReader';
import { paletteOfSystemSite, SYSTEM_SITE_PALETTES } from '../../palettes/systemPaletteOwners';
import { readBoundedResponseBody } from '../resourceReadAuthority';
import { validateContentDocument } from './contentExecutorHelpers';
import { availableCatalogs, checkPageArtifact, pageArtifacts, readSystemPageJson, SystemPageError } from './systemPageArtifacts';

const SCHEMAS = createContentSchemas(serverSchemaBuilder);
const MAX_ENTRIES = 256;
const VERSION = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/;
const SITE_NAMES = new Set(Object.keys(SYSTEM_SITE_PALETTES));

export interface ISystemPageCommand {
  readonly site: string;
  readonly version: string;
  readonly action: 'plan' | 'apply';
  readonly cursor?: string;
  readonly digest?: string;
}

export interface ISystemPageEntry {
  readonly name: string;
  readonly kind: TContentKind;
  readonly locked: boolean;
  readonly type?: 'page' | 'unit';
  readonly document: IPageDoc | IPrefabDoc;
}

function editorCommand(value: Record<string, unknown>): ISystemPageCommand {
  const { version, action, digest, cursor } = value;
  if (Object.keys(value).some((key) => !['site', 'version', 'action', 'digest', 'cursor'].includes(key))
    || typeof cursor !== 'string' || cursor.length > 200 || typeof version !== 'string' || !VERSION.test(version)
    || action !== 'apply' || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new IdentityError('INVALID_REQUEST');
  return { site: 'editor', version, action, digest, cursor };
}

function validSystemAction(action: unknown, digest: unknown): action is ISystemPageCommand['action'] {
  return action === 'plan' && digest === undefined || action === 'apply' && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest);
}

export function systemPageCommand(value: unknown): ISystemPageCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IdentityError('INVALID_REQUEST');
  const { site, version, action, digest } = value as Record<string, unknown>;
  if (site === 'editor') return editorCommand(value as Record<string, unknown>);
  if (Object.keys(value).some((key) => !['site', 'version', 'action', 'digest'].includes(key))
    || typeof site !== 'string' || !SITE_NAMES.has(site) || typeof version !== 'string' || !VERSION.test(version)
    || !validSystemAction(action, digest)) {
    throw new IdentityError('INVALID_REQUEST');
  }
  return { site, version, action, ...(typeof digest === 'string' ? { digest } : {}) };
}

async function selectRelease(stores: StoreConnectors, providers: readonly IStoreConnector[], release: { palette: string; version: string }) {
  const { palette, version } = release;
  for (const source of tileHostsOf(providers)) {
    if (allowedPalettesOf(providers, source, 'public-code')?.has(palette) === false) continue;
    const handle = stores.pickIn(source, 'public-code', 'get');
    if (!handle) continue;
    const res = await handle.get('index.json');
    if (res.status === 404) {
      await res.body?.cancel();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const index = parseStoreIndex(await res.json());
    if (!index) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (!index.palettes[palette]) continue;
    if (index.palettes[palette].latest !== version) throw new SystemPageError('RELEASE_NOT_CURRENT', `${palette}@${version} is not the active release`);
    const manifest = parseReleaseManifest(await readSystemPageJson(handle, releaseManifestKeyOf(palette, version)));
    if (manifest?.pkg !== palette || manifest.release !== version) throw new SystemPageError('INVALID_BUNDLE', 'Release manifest does not match');
    return { source, handle };
  }
  throw new SystemPageError('NO_RELEASE', `No attached release for ${palette}`, 404);
}

type TRawSystemPageEntry = Omit<ISystemPageEntry, 'document'> & { readonly document: unknown };

function prefabTypeOf(entry: Record<string, unknown>): 'page' | 'unit' | undefined {
  if (entry.type === undefined) return undefined;
  if (entry.kind === 'prefabs' && (entry.type === 'page' || entry.type === 'unit')) return entry.type;
  throw new SystemPageError('INVALID_BUNDLE', 'Invalid prefab type');
}

function unmarshalEntries(value: unknown, options: {
  readonly palette: string;
  readonly version: string;
  readonly allowEmpty?: boolean;
}): TRawSystemPageEntry[] {
  const { palette, version, allowEmpty } = options;
  if (!value || typeof value !== 'object') throw new SystemPageError('INVALID_BUNDLE', 'Expected a system page bundle');
  const bundle = value as { format?: unknown; palette?: unknown; version?: unknown; entries?: unknown };
  if (bundle.format !== 1 || bundle.palette !== palette || bundle.version !== version
    || !Array.isArray(bundle.entries) || (!allowEmpty && !bundle.entries.length) || bundle.entries.length > MAX_ENTRIES) {
    throw new SystemPageError('INVALID_BUNDLE', 'Wrong palette, version, or page set');
  }
  return bundle.entries.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new SystemPageError('INVALID_BUNDLE', 'Invalid system page entry');
    const entry = raw as Record<string, unknown>;
    if (typeof entry.name !== 'string' || !/^[a-z][A-Za-z0-9]{0,199}$/.test(entry.name)
      || (entry.kind !== 'pages' && entry.kind !== 'prefabs')
      || (entry.locked !== undefined && typeof entry.locked !== 'boolean')
      || !entry.document || typeof entry.document !== 'object'
      || Object.keys(entry).some((key) => !['kind', 'name', 'locked', 'type', 'document'].includes(key))) {
      throw new SystemPageError('INVALID_BUNDLE', 'Invalid system page entry');
    }
    return {
      name: entry.name, kind: entry.kind, locked: entry.locked === true,
      type: prefabTypeOf(entry), document: entry.document,
    };
  });
}

export function preparePageBundleEntry(entry: TRawSystemPageEntry, options: {
  readonly resolveLink: (value: string) => string;
}): ISystemPageEntry {
  const expanded = JSON.parse(JSON.stringify(entry.document), (_key, value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    return options.resolveLink(value);
  }) as unknown;
  let document: IPageDoc | IPrefabDoc;
  try {
    document = validateContentDocument(SCHEMAS, entry.kind, expanded) as IPageDoc | IPrefabDoc;
  } catch {
    throw new SystemPageError('INVALID_DOCUMENT', `Invalid ${entry.kind}/${entry.name}`);
  }
  if (entry.kind === 'pages') {
    const page = document as IPageDoc;
    if (isReservedRoute(page.pattern) || page.endpoint && endpointIssues(page).length) {
      throw new SystemPageError('INVALID_DOCUMENT', `Invalid route or handler for ${entry.name}`);
    }
  }
  return { ...entry, document };
}

interface ISystemPageBundleInput {
  readonly command: ISystemPageCommand;
  readonly providers: readonly IStoreConnector[];
  readonly disabled: ReadonlySet<string>;
  readonly namespace: string;
  readonly existingPrefabs: ReadonlySet<string>;
  readonly cabinetOrigin?: string | null;
  readonly fetch: typeof fetch;
}

function parsePageBundleJson(bytes: Uint8Array, options: Parameters<typeof unmarshalEntries>[1]): TRawSystemPageEntry[] {
  try {
    return unmarshalEntries(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), options);
  } catch (error) {
    if (error instanceof SystemPageError) throw error;
    throw new SystemPageError('INVALID_BUNDLE', 'Invalid page bundle JSON');
  }
}

export async function parsePalettePageBundle(bytes: Uint8Array, options: {
  readonly palette: string;
  readonly version: string;
  readonly digest?: string;
  readonly allowEmpty?: boolean;
}): Promise<{ readonly digest: string; readonly entries: readonly TRawSystemPageEntry[] }> {
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes))),
    (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (options.digest && options.digest !== digest) throw new SystemPageError('RELEASE_CHANGED', 'The page bundle differs from the plan');
  const entries = parsePageBundleJson(bytes, options);
  if (new Set(entries.map((entry) => `${entry.kind}/${entry.name}`)).size !== entries.length) {
    throw new SystemPageError('INVALID_BUNDLE', 'Duplicate page or prefab');
  }
  return { digest, entries };
}

async function loadBundle(handle: ConnectorHandle, palette: string, command: ISystemPageCommand) {
  const { version } = command;
  const res = await handle.get(`${palette}@${version}/site-pages.json`);
  if (!res.ok) {
    await res.body?.cancel();
    throw new SystemPageError('MISSING_ARTIFACT', 'The palette release has no page bundle', 404);
  }
  const { bytes } = await readBoundedResponseBody(res);
  if (!bytes) throw new SystemPageError('INVALID_BUNDLE', 'The bundle is empty');
  return parsePalettePageBundle(bytes, { palette, version, digest: command.digest });
}

export async function systemPageBundle(input: ISystemPageBundleInput): Promise<{ readonly digest: string; readonly entries: readonly ISystemPageEntry[]; readonly variantTiles: ReadonlyMap<string, string> }> {
  const { version, site } = input.command;
  const palette = paletteOfSystemSite(site) ?? `@mosetta/${site}`;
  const stores = new StoreConnectors(input.providers, input.fetch);
  const { source, handle } = await selectRelease(stores, input.providers, { palette, version });
  const baseKey = `${palette}@${version}`;
  const [{ digest, entries }, catalog] = await Promise.all([
    loadBundle(handle, palette, input.command), availableCatalogs(stores, input.providers, input.disabled),
  ]);
  const liveSharedVersions = new Map<string, string>();
  for (const sharedPkg of ['@mosetta/editor', '@mosetta/ui-kit-react']) {
    if (palette === sharedPkg) continue;
    const latest = [...catalog.byId.keys()]
      .map(parseTileId)
      .filter((tile): tile is NonNullable<ReturnType<typeof parseTileId>> => tile?.pkg === sharedPkg)
      .map((tile) => tile.version)
      .sort((a, b) => compareSemverStrings(b, a))[0];
    if (latest) liveSharedVersions.set(sharedPkg, latest);
  }
  const assets = new Set<string>();
  const resolveLink = (text: string): string => {
    if (liveSharedVersions.size && text.startsWith('@mosetta/')) {
      const ref = parseBlueprintRef(text);
      const liveVersion = ref ? liveSharedVersions.get(ref.pkg) : undefined;
      if (ref && liveVersion && ref.version !== 'live' && ref.version !== liveVersion) {
        const currentId = formatTileId(ref);
        const liveId = formatTileId({ ...ref, version: liveVersion });
        if (!catalog.byId.has(currentId) && catalog.byId.has(liveId)) {
          return text.replace(`${ref.pkg}@${ref.version}/`, `${ref.pkg}@${liveVersion}/`);
        }
      }
    }
    return text.replace(/mosetta-palette-asset:([a-f0-9]{64}\.(?:png|jpe?g|webp|svg|avif|gif))|mosetta-palette-cabinet:/g, (_value, file: string | undefined) => {
      if (file) {
        const base = publicBaseOf(input.providers, source);
        if (!base) throw new SystemPageError('INVALID_BUNDLE', 'No public code address for palette assets');
        assets.add(file);
        return new URL(`${baseKey}/site-assets/${file}`, base).href;
      }
      if (!input.cabinetOrigin) throw new SystemPageError('INVALID_BUNDLE', 'The cabinet has no public origin');
      return input.cabinetOrigin;
    });
  };
  const prepared = entries.map((entry) => preparePageBundleEntry(entry, { resolveLink }));
  const artifacts = await pageArtifacts(prepared, catalog, input);
  await Promise.all([
    ...[...artifacts].map(checkPageArtifact),
    ...[...assets].map(async (file) => {
      const response = await handle.get(`${baseKey}/site-assets/${file}`);
      await response.body?.cancel();
      if (!response.ok) throw new SystemPageError('MISSING_ARTIFACT', `Missing palette asset ${file}`);
    }),
  ]);
  return { digest, entries: prepared, variantTiles: catalog.variantTiles };
}

export function systemEntryEndpoint(entry: ISystemPageEntry): 'handler' | 'action' | null {
  return endpointSpecOf(entry.document)?.kind ?? null;
}
