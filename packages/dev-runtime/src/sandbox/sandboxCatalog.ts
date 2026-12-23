// Builds the offline palette sandbox catalog from the three-tier dev catalog (`index.json`, manifests, `deps/index.json`).
import fs from 'node:fs';
import path from 'node:path';
import type { IModuleDescriptor } from '@mosetta/content';
import { DEPS_INDEX_KEY, parseDepsIndex, parseReleaseManifest, parseStoreIndex, releaseManifestKeyOf, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import {
  canonicalDepSpecifier,
  cssScopeClass,
  depAliasesOf,
  depCdnPath,
  entityArtifactPath,
  isDepId,
  parseDepId,
  parseTileId,
} from '@mosetta/core/naming';
import { readDevPublicCatalog } from '../devCatalogReader';
import type { IFetcher } from '../diskFetcher';

export interface ISandboxEntityEntry {
  readonly id: string;
  readonly jsPath: string;
  readonly cssPaths: readonly string[];
  readonly scopeClass: string;
  readonly integrity?: string;
  readonly dependencies: readonly string[];
  readonly isDep: boolean;
  readonly specKey?: string;
  readonly aliases?: readonly string[];
  readonly isCss?: boolean;
}

export interface ISandboxTileEntry {
  readonly id: string;
  readonly ref: string;
  readonly name: string;
  readonly pkg: string;
  readonly version: string;
  readonly local: boolean;
  readonly hasEditor: boolean;
  readonly editorId?: string;
  readonly hasServer: boolean;
  readonly serverId?: string;
  readonly hasStyles: boolean;
  readonly previewSize?: unknown;
  readonly settingsSchema?: Readonly<Record<string, unknown>>;
}

export interface ISandboxCatalog {
  readonly paletteName: string;
  readonly paletteVersion: string;
  readonly paletteTitle: string;
  readonly rootRef: string | null;
  readonly tiles: readonly ISandboxTileEntry[];
  readonly entities: readonly ISandboxEntityEntry[];
}

interface ICatalogDescriptor extends IModuleDescriptor {
  readonly integrity?: string;
  readonly isRoot?: boolean;
  readonly root?: boolean;
}

interface ILocalPackageMeta {
  readonly name: string;
  readonly version: string;
  readonly title: string;
}

function readLocalPackageMeta(appRoot: string | undefined): ILocalPackageMeta | null {
  if (!appRoot) return null;
  const pkgPath = path.join(appRoot, 'package.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      readonly name?: unknown;
      readonly version?: unknown;
      readonly mosetta?: { readonly title?: unknown };
    };
    const name = typeof parsed.name === 'string' ? parsed.name : '';
    const version = typeof parsed.version === 'string' ? parsed.version : '0.0.1';
    const title = typeof parsed.mosetta?.title === 'string' ? parsed.mosetta.title : name;
    return name ? { name, version, title } : null;
  } catch {
    // fallback: missing or invalid local package.json falls back to index metadata.
    return null;
  }
}

function entityDirOf(id: string): string {
  if (isDepId(id)) {
    const cdn = depCdnPath(id);
    if (!cdn) return id;
    const slash = cdn.lastIndexOf('/');
    return slash >= 0 ? cdn.slice(0, slash) : cdn;
  }
  const tile = parseTileId(id);
  if (!tile) return id;
  if (tile.facet === 'distribution') return `${tile.pkg}@${tile.version}`;
  return `${tile.pkg}@${tile.version}/${tile.tile}`;
}

function cssPathsOf(desc: IModuleDescriptor): readonly string[] {
  const dir = entityDirOf(desc.id);
  return (Array.isArray(desc.assets) ? desc.assets : [])
    .filter((asset): asset is string => typeof asset === 'string' && asset.endsWith('.css'))
    .map((asset) => `/${dir}/${asset}`);
}

function toSandboxEntity(desc: ICatalogDescriptor): ISandboxEntityEntry {
  const dep = isDepId(desc.id);
  const rawPath = entityArtifactPath(desc.id) ?? `${desc.id}.js`;
  const parsedDep = dep ? parseDepId(desc.id) : null;
  return {
    id: desc.id,
    jsPath: rawPath.startsWith('/') ? rawPath : `/${rawPath}`,
    cssPaths: cssPathsOf(desc),
    scopeClass: cssScopeClass(desc.id),
    ...(desc.integrity ? { integrity: desc.integrity } : {}),
    dependencies: Array.isArray(desc.dependencies) ? desc.dependencies : [],
    isDep: dep,
    ...(parsedDep ? { specKey: canonicalDepSpecifier(parsedDep), aliases: depAliasesOf(desc.id) } : {}),
    ...(desc.reference?.type === 'css' ? { isCss: true } : {}),
  };
}

async function fetchJsonOrNull(files: IFetcher, url: string): Promise<unknown> {
  const res = await files.fetch(url);
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  return res.json().catch(() => null);
}

async function readPrivateServerIds(files: IFetcher | undefined): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!files) return out;
  const index = parseStoreIndex(await fetchJsonOrNull(files, `http://files/current/private/${STORE_INDEX_KEY}`));
  if (!index) return out;
  for (const [pkg, entry] of Object.entries(index.palettes)) {
    const manifest = parseReleaseManifest<IModuleDescriptor>(
      await fetchJsonOrNull(files, `http://files/current/private/${releaseManifestKeyOf(pkg, entry.latest)}`),
    );
    for (const entity of manifest?.entities ?? []) {
      const parsed = parseTileId(entity.id);
      if (parsed?.facet === 'server') out.set(`${parsed.pkg}@${parsed.version}/${parsed.tile}`, entity.id);
    }
  }
  return out;
}

async function readDepsDescriptors(files: IFetcher | undefined): Promise<IModuleDescriptor[]> {
  if (!files) return [];
  const parsed = parseDepsIndex<IModuleDescriptor>(await fetchJsonOrNull(files, `http://files/current/public/${DEPS_INDEX_KEY}`));
  return parsed ? Object.values(parsed.entries) : [];
}

async function readPrimaryPaletteMeta(files: IFetcher | undefined, localMeta: ILocalPackageMeta | null): Promise<ILocalPackageMeta> {
  if (localMeta) return localMeta;
  if (files) {
    const res = await files.fetch(`http://files/current/public/${STORE_INDEX_KEY}`);
    if (res.ok) {
      const idx = parseStoreIndex(await res.json().catch(() => null));
      const first = idx ? Object.entries(idx.palettes)[0] : undefined;
      if (first) return { name: first[0], version: first[1].latest, title: first[1].title ?? first[0] };
    } else {
      await res.body?.cancel();
    }
  }
  return { name: 'palette', version: '0.0.1', title: 'Mosetta Palette' };
}

function isRootTile(entry: ICatalogDescriptor): boolean {
  return entry.isRoot === true || entry.root === true;
}

function pickRootRef(entities: readonly ICatalogDescriptor[], paletteName: string): string | null {
  const roots = entities.filter((entry) => isRootTile(entry) && entry.reference?.type === 'component');
  const own = roots.find((entry) => entry.reference?.namespace === paletteName);
  const chosen = own ?? roots[0];
  if (!chosen?.reference) return null;
  return `${chosen.reference.namespace}@${chosen.reference.version}/${chosen.reference.name}`;
}

interface ITileFacetIndex {
  editor?: string;
  server?: string;
  styles: boolean;
}

function indexTileFacets(
  entities: readonly ICatalogDescriptor[],
  privateServers: ReadonlyMap<string, string>,
): Map<string, ITileFacetIndex> {
  const byTileKey = new Map<string, ITileFacetIndex>();
  for (const [key, serverId] of privateServers) {
    byTileKey.set(key, { server: serverId, styles: false });
  }
  for (const desc of entities) {
    const parsed = parseTileId(desc.id);
    if (!parsed) continue;
    const key = `${parsed.pkg}@${parsed.version}/${parsed.tile}`;
    const info = byTileKey.get(key) ?? { styles: false };
    if (parsed.facet === 'editor') info.editor = desc.id;
    else if (parsed.facet === 'server') info.server = desc.id;
    else if (parsed.facet === 'styles') info.styles = true;
    byTileKey.set(key, info);
  }
  return byTileKey;
}

function facetFlagsOf(
  desc: ICatalogDescriptor,
  facets: ITileFacetIndex | undefined,
): Pick<ISandboxTileEntry, 'hasEditor' | 'editorId' | 'hasServer' | 'serverId' | 'hasStyles'> {
  const editorId = facets?.editor;
  const serverId = facets?.server;
  const hasCssAsset = (desc.assets ?? []).some((asset) => asset.endsWith('.css'));
  return {
    hasEditor: Boolean(editorId),
    ...(editorId ? { editorId } : {}),
    hasServer: Boolean(serverId),
    ...(serverId ? { serverId } : {}),
    hasStyles: Boolean(facets?.styles || hasCssAsset),
  };
}

function toSandboxTile(
  desc: ICatalogDescriptor,
  byTileKey: ReadonlyMap<string, ITileFacetIndex>,
  paletteName: string,
): ISandboxTileEntry | null {
  if (isRootTile(desc) || desc.internal === true) return null;
  const parsed = parseTileId(desc.id);
  if (!parsed || parsed.facet !== 'component') return null;
  const ref = `${parsed.pkg}@${parsed.version}/${parsed.tile}`;
  return {
    id: desc.id,
    ref,
    name: parsed.tile,
    pkg: parsed.pkg,
    version: parsed.version,
    local: parsed.pkg === paletteName,
    ...facetFlagsOf(desc, byTileKey.get(ref)),
    ...(desc.previewSize !== undefined ? { previewSize: desc.previewSize } : {}),
    ...(desc.settings ? { settingsSchema: desc.settings } : {}),
  };
}

function collectTiles(
  entities: readonly ICatalogDescriptor[],
  privateServers: ReadonlyMap<string, string>,
  paletteName: string,
): ISandboxTileEntry[] {
  const byTileKey = indexTileFacets(entities, privateServers);
  const tiles: ISandboxTileEntry[] = [];
  for (const desc of entities) {
    const entry = toSandboxTile(desc, byTileKey, paletteName);
    if (entry) tiles.push(entry);
  }
  return tiles.sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name));
}

/** Reads the in-memory/disk dev catalog and projects it into the offline sandbox payload. */
export async function buildSandboxCatalog(
  files: IFetcher | undefined,
  appRoot?: string,
): Promise<ISandboxCatalog> {
  const localMeta = readLocalPackageMeta(appRoot);
  const [meta, publicEntities, depEntities, privateServers] = await Promise.all([
    readPrimaryPaletteMeta(files, localMeta),
    readDevPublicCatalog(files),
    readDepsDescriptors(files),
    readPrivateServerIds(files),
  ]);
  const allPublic = (publicEntities ?? []) as readonly ICatalogDescriptor[];
  const merged = new Map<string, ICatalogDescriptor>();
  for (const entry of allPublic) {
    if (entry?.id && !merged.has(entry.id)) merged.set(entry.id, entry);
  }
  for (const entry of depEntities as readonly ICatalogDescriptor[]) {
    if (entry?.id && !merged.has(entry.id)) merged.set(entry.id, entry);
  }

  return {
    paletteName: meta.name,
    paletteVersion: meta.version,
    paletteTitle: meta.title,
    rootRef: pickRootRef(allPublic, meta.name),
    tiles: collectTiles(allPublic, privateServers, meta.name),
    entities: [...merged.values()].map(toSandboxEntity),
  };
}
