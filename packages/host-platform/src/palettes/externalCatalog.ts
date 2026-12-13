import { parseDepsIndex, parseReleaseManifest, parseReleaseManifestKey, parseStoreIndex, releaseManifestKeyOf } from '@mosetta/core/catalog';
import type { IReleaseManifest, IStoreIndex } from '@mosetta/core/catalog';
import type { ITileDescriptorLike } from '@mosetta/core/internal';
import { entityArtifactPath, isDepId, parseTileId } from '@mosetta/core/naming';
import { ACTION_CAPABILITIES } from '@mosetta/server-action/core';
import type { IDescribedAction, IModuleDescription, TActionCapability } from '@mosetta/server-action/core';
import type { IExternalCatalogPin } from '@mosetta/tenancy';
import { HostPlatformError } from '../errors';
import { ExternalTileHostPolicy } from './externalTileHostPolicy';

export const MOSETTA_RELEASE_CATALOG = 'https://raw.githubusercontent.com/mosetta/mosetta/refs/heads/main/';

const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
const MAX_RELEASE_BYTES = 48 * 1024 * 1024;
const MAX_RELEASE_FILES = 240;
const SHA256 = /^sha256-[A-Za-z0-9+/]{43}=$/;
const SIMPLE_ASSET = /^[A-Za-z0-9_.-]+\.(?:png|avif|gif|jpe?g|webp|svg|ico|woff2?|ttf|webm|mp4)$/i;
const PUBLIC_FACETS = new Set(['component', 'editor', 'settings', 'events', 'styles', 'doc', 'distribution']);
const SESSION_CODE_TYPES: Readonly<Record<string, string>> = {
  js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml',
  png: 'image/png', avif: 'image/avif', gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf',
  webm: 'video/webm', mp4: 'video/mp4',
};

export class ExternalCatalogError extends HostPlatformError {
  constructor(message: string) {
    super({ appErrorType: 'EXTERNAL_CATALOG_ERROR', message, status: 422, exposure: 'public' });
  }
}

export interface IExternalCatalogEntity extends ITileDescriptorLike {
  readonly assets?: readonly string[];
  readonly dependencies?: readonly string[];
  readonly lazyDependencies?: readonly string[];
  readonly offers?: IModuleDescription;
}

export interface IExternalCatalogRelease {
  readonly url: string;
  readonly pin: IExternalCatalogPin;
  readonly index: IStoreIndex;
  readonly publicManifest: IReleaseManifest<IExternalCatalogEntity>;
  readonly privateManifest: IReleaseManifest<IExternalCatalogEntity>;
  readonly pages: Uint8Array<ArrayBuffer> | null;
}

interface IExternalFile {
  readonly key: string;
  readonly remote?: string;
  readonly integrity?: string;
  readonly bytes?: string | Uint8Array<ArrayBuffer>;
  readonly optional?: boolean;
}

export const externalContentType = (key: string): string | undefined => SESSION_CODE_TYPES[key.split('.').at(-1)?.toLowerCase() ?? ''];

export async function readExternalBytes(response: Response, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > max) throw new ExternalCatalogError('A catalog file exceeds its size limit');
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const text = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const parsedJson = (bytes: Uint8Array | null): unknown => bytes ? JSON.parse(text(bytes)) as unknown : null;

async function sri(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return `sha256-${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))))}`;
}

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, MAX_RELEASE_FILES) : [];
}

function declaredCapabilities(value: unknown): readonly TActionCapability[] | null {
  if (!Array.isArray(value)) return null;
  const known = ACTION_CAPABILITIES.filter((capability) => (value as readonly unknown[]).includes(capability));
  return value.length === known.length ? known : null;
}

function declaredAction(value: unknown): IDescribedAction | null {
  if (!value || typeof value !== 'object') return null;
  const { name, description, capabilities, optionalCapabilities } = value as Record<string, unknown>;
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(name)) return null;
  const required = declaredCapabilities(capabilities);
  const optional = declaredCapabilities(optionalCapabilities ?? []);
  return required && optional ? {
    name, description: typeof description === 'string' ? description.slice(0, 500) : '', input: {},
    capabilities: required, optionalCapabilities: optional,
  } : null;
}

function approvedOffers(raw: IExternalCatalogEntity['offers']): IModuleDescription {
  const rows: readonly unknown[] = Array.isArray(raw?.actions) ? raw.actions : [];
  return { actions: rows.map(declaredAction).filter((action) => action !== null), handlers: [] };
}

function descriptorFor(descriptor: IExternalCatalogEntity, tile: NonNullable<ReturnType<typeof parseTileId>>, side: 'public' | 'private'): IExternalCatalogEntity {
  const fields = { ...descriptor } as Record<string, unknown>;
  // Executable editor extensions and permission declarations for the platform are curated by the host.
  for (const key of ['provider', 'internal', 'base', 'permissions', 'service', 'workbench', 'offers']) delete fields[key];
  return {
    ...fields, id: descriptor.id,
    reference: { namespace: tile.pkg, version: tile.version, name: tile.tile, type: tile.facet } as IExternalCatalogEntity['reference'],
    dependencies: stringList(descriptor.dependencies), lazyDependencies: stringList(descriptor.lazyDependencies),
    assets: side === 'public' ? stringList(descriptor.assets).filter((asset) => SIMPLE_ASSET.test(asset) && !asset.startsWith('.')) : [],
  };
}

function selectedEntity(descriptor: IExternalCatalogEntity, release: { palette: string; version: string }, side: 'public' | 'private'): IExternalCatalogEntity | null {
  if (!descriptor || typeof descriptor.id !== 'string') throw new ExternalCatalogError('Invalid tile descriptor');
  const tile = parseTileId(descriptor.id);
  if (!tile || tile.pkg !== release.palette || tile.version !== release.version) return null;
  if (side === 'private' ? tile.facet !== 'server' : !PUBLIC_FACETS.has(tile.facet)) return null;
  if (tile.facet !== 'distribution' && !SHA256.test(descriptor.integrity ?? '')) throw new ExternalCatalogError(`Missing SHA-256 integrity for ${descriptor.id}`);
  if (side === 'public') return descriptorFor(descriptor, tile, side);
  const offers = approvedOffers(descriptor.offers);
  return offers.actions.length ? { ...descriptorFor(descriptor, tile, side), offers } : null;
}

function selectedEntities(raw: readonly IExternalCatalogEntity[], release: { palette: string; version: string }, side: 'public' | 'private'): IExternalCatalogEntity[] {
  const entities = new Map<string, IExternalCatalogEntity>();
  for (const descriptor of raw) {
    const entity = selectedEntity(descriptor, release, side);
    if (!entity) continue;
    if (entities.has(entity.id)) throw new ExternalCatalogError(`Duplicate descriptor ${entity.id}`);
    entities.set(entity.id, entity);
  }
  return [...entities.values()];
}

function dependencyClosure(entities: readonly IExternalCatalogEntity[], raw: unknown): IExternalCatalogEntity[] {
  const deps = parseDepsIndex<IExternalCatalogEntity>(raw);
  const pending = entities.flatMap((entity) => [...(entity.dependencies ?? []), ...(entity.lazyDependencies ?? [])]);
  const selected = new Map<string, IExternalCatalogEntity>();
  for (const id of pending) {
    if (!isDepId(id) || selected.has(id)) continue;
    const entity = deps?.entries[id];
    if (!entity) continue; // shared dependency was already published on a platform tile host
    if (entity.id !== id || !SHA256.test(entity.integrity ?? '')) throw new ExternalCatalogError(`Missing SHA-256 integrity for ${id}`);
    const dependencies = stringList(entity.dependencies);
    const lazyDependencies = stringList(entity.lazyDependencies);
    selected.set(id, { id, integrity: entity.integrity, dependencies, lazyDependencies, assets: [] });
    if (selected.size > MAX_RELEASE_FILES) throw new ExternalCatalogError('The release contains too many files');
    pending.push(...dependencies, ...lazyDependencies);
  }
  return [...selected.values()];
}

function siteFiles(pin: IExternalCatalogPin, pages: Uint8Array<ArrayBuffer>): IExternalFile[] {
  const base = `${pin.palette}@${pin.version}`;
  const files: IExternalFile[] = [{ key: `public/${base}/site-pages.json`, bytes: pages }];
  const references = text(pages).matchAll(/mosetta-palette-asset:([a-f0-9]{64})\.(png|jpe?g|webp|svg|avif|gif)/g);
  for (const [_, digest, ext] of references) {
    const remote = `${base}/site-assets/${digest}.${ext}`;
    const bytes = Uint8Array.from(digest.match(/.{2}/g)!, (pair) => Number.parseInt(pair, 16));
    files.push({ key: `public/${remote}`, remote, integrity: `sha256-${btoa(String.fromCharCode(...bytes))}` });
  }
  return files;
}

function exactManifest(bytes: Uint8Array | null, palette: string, version: string): IReleaseManifest<IExternalCatalogEntity> | null {
  if (!bytes) return null;
  const manifest = parseReleaseManifest<IExternalCatalogEntity>(parsedJson(bytes));
  if (manifest?.pkg !== palette || manifest.release !== version) throw new ExternalCatalogError('Manifest does not match the selected release');
  return manifest;
}

function releaseFiles(release: IExternalCatalogRelease): IExternalFile[] {
  const { pin, index, pages, publicManifest, privateManifest } = release;
  const manifestKey = releaseManifestKeyOf(pin.palette, pin.version);
  const files: IExternalFile[] = [
    { key: 'public/index.json', bytes: JSON.stringify(index) },
    { key: 'private/index.json', bytes: JSON.stringify(index) },
    { key: `public/${manifestKey}`, bytes: JSON.stringify(publicManifest) },
    { key: `private/${manifestKey}`, bytes: JSON.stringify(privateManifest) },
  ];
  if (pages) files.push(...siteFiles(pin, pages));
  for (const [side, manifest] of [['public', publicManifest], ['private', privateManifest]] as const) {
    for (const entity of manifest.entities) {
      const tile = parseTileId(entity.id);
      if (tile?.facet === 'distribution') continue;
      const key = entityArtifactPath(entity.id);
      if (!key || !externalContentType(key)) throw new ExternalCatalogError(`Invalid artifact ${entity.id}`);
      files.push({ key: `${side}/${key}`, remote: `${side === 'private' ? 'private/' : ''}${key}`, integrity: entity.integrity });
      const folder = key.slice(0, key.lastIndexOf('/') + 1);
      for (const asset of entity.assets ?? []) files.push({ key: `${side}/${folder}${asset}`, remote: `${folder}${asset}` });
      const path = tile?.facet === 'component' ? entityArtifactPath(entity.id, 'json') : null;
      if (path) files.push({ key: `public/${path}`, remote: path, optional: true });
    }
  }
  const unique = [...new Map(files.map((file) => [file.key, file])).values()];
  if (unique.length > MAX_RELEASE_FILES) throw new ExternalCatalogError('The release contains too many files');
  return unique;
}

/** A bounded reader for a controlled HTTPS origin. Runtime reads use the stored snapshot. */
export class ExternalCatalog {
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch, private readonly trustedBases: ReadonlySet<string>) {
    this.fetchImpl = fetchImpl.bind(globalThis);
  }

  normalize(value: string): string {
    const normalized = ExternalTileHostPolicy.normalizeUrl(value);
    if (!normalized.ok) throw new ExternalCatalogError(normalized.message);
    if (new URL(normalized.url).pathname.includes('%') || ![...this.trustedBases].some((base) => normalized.url.startsWith(base))) {
      throw new ExternalCatalogError('Choose a catalog published by Mosetta on the platform code store or GitHub');
    }
    return normalized.url;
  }

  private async get(base: string, key: string, { max = MAX_CATALOG_BYTES, optional = false } = {}): Promise<Uint8Array<ArrayBuffer> | null> {
    const url = new URL(key, base);
    if (!url.href.startsWith(base) || ![...this.trustedBases].some((trusted) => url.href.startsWith(trusted))) throw new ExternalCatalogError('Invalid catalog file path');
    const res = await this.fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(6000) });
    if (!res.ok) {
      await res.body?.cancel();
      if (optional && res.status === 404) return null;
      throw new ExternalCatalogError(`Catalog file ${key} returned HTTP ${res.status}`);
    }
    return readExternalBytes(res, max);
  }

  async index(url: string): Promise<IStoreIndex> {
    const index = parseStoreIndex(parsedJson(await this.get(url, 'index.json')));
    if (!index || Object.keys(index.palettes).length > MAX_RELEASE_FILES) throw new ExternalCatalogError('Invalid Mosetta catalog index');
    return index;
  }

  async inspect(url: string, palette: string, version: string): Promise<IExternalCatalogRelease> {
    const key = releaseManifestKeyOf(palette, version);
    const parsed = parseReleaseManifestKey(key);
    if (parsed?.pkg !== palette || parsed.version !== version) throw new ExternalCatalogError('Choose a palette and an exact release version');
    const [index, pubRaw, privRaw, depsRaw, pages] = await Promise.all([
      this.index(url), this.get(url, key), this.get(url, `private/${key}`, { optional: true }),
      this.get(url, 'deps/index.json', { optional: true }), this.get(url, `${palette}@${version}/site-pages.json`, { optional: true }),
    ]);
    const entry = index.palettes[palette];
    if (!entry?.versions.includes(version) && entry?.latest !== version) throw new ExternalCatalogError('Release is absent from the catalog index');
    const pub = exactManifest(pubRaw, palette, version);
    const priv = exactManifest(privRaw, palette, version);
    const selected = { palette, version };
    const pubEntities = selectedEntities(pub?.entities ?? [], selected, 'public');
    const privEntities = selectedEntities(priv?.entities ?? [], selected, 'private');
    if (pubEntities.length === 0) throw new ExternalCatalogError('The release has no supported public tiles');
    const deps = dependencyClosure(pubEntities, parsedJson(depsRaw));
    const hashes = await Promise.all([pubRaw, privRaw, depsRaw, pages].map(async (raw) => raw ? sri(raw) : null));
    const pinnedIndex: IStoreIndex = { version: 1, palettes: { [palette]: { latest: version, versions: [version], title: entry.title } } };
    const metadata = JSON.stringify([url, palette, version, pinnedIndex, hashes]);
    const integrity = await sri(new TextEncoder().encode(metadata));
    return {
      url, pin: { palette, version, integrity }, index: pinnedIndex, pages,
      publicManifest: { version: 1, pkg: palette, release: version, entities: [...pubEntities, ...deps] },
      privateManifest: { version: 1, pkg: palette, release: version, entities: privEntities },
    };
  }

  async copy(release: IExternalCatalogRelease, put: (file: { key: string; bytes: string | Uint8Array<ArrayBuffer> }) => Promise<void>): Promise<void> {
    const files = releaseFiles(release);
    let total = 0;
    for (let cursor = 0; cursor < files.length; cursor += 6) {
      const copied = await Promise.allSettled(files.slice(cursor, cursor + 6).map(async (file) => {
        const bytes = file.bytes ?? await this.get(release.url, file.remote!, { max: MAX_ARTIFACT_BYTES, optional: file.optional });
        if (bytes === null) return;
        total += typeof bytes === 'string' ? new TextEncoder().encode(bytes).byteLength : bytes.byteLength;
        if (total > MAX_RELEASE_BYTES) throw new ExternalCatalogError('The release exceeds its total size limit');
        if (file.integrity && (typeof bytes === 'string' || await sri(bytes) !== file.integrity)) throw new ExternalCatalogError(`Integrity check failed for ${file.key}`);
        await put({ key: file.key, bytes });
      }));
      const failure = copied.find((part) => part.status === 'rejected');
      if (failure) throw failure.reason;
    }
  }
}
