import { parseReleaseManifest, releaseManifestKeyOf } from '@mosetta/core/catalog';
import { StoreConnectors } from '@mosetta/stores';
import type { ConnectorHandle, IStoreConnector } from '@mosetta/stores';
import type { IExternalCatalogPin, IExternalCatalogVersion, IExternalTileHostRecord, IProjectRecord } from '@mosetta/tenancy';
import { ExternalCatalogError, externalContentType, readExternalBytes } from './externalCatalog';
import type { IExternalCatalogEntity } from './externalCatalog';

export const EXTERNAL_CODE_PATH = '/__mosetta__/external-code/';
const PRIVATE_ORIGIN = 'https://external-catalog.invalid';
const STORED_RELEASES = 'external-catalog-releases/';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const missing = (): Response => new Response(null, { status: 404 });
const SAFE_KEY = /^(?:@?[A-Za-z0-9_][A-Za-z0-9_@.+-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;

function tagOf(pin: IExternalCatalogVersion): string {
  return pin.integrity.slice(7, -1).replaceAll('+', '-').replaceAll('/', '_');
}

function storageKey(pin: IExternalCatalogVersion, side: 'public' | 'private', key: string): string {
  return `${STORED_RELEASES}${tagOf(pin)}/${side}/${key}`;
}

function routeOf(host: IExternalTileHostRecord): string {
  return `${EXTERNAL_CODE_PATH}${host.id}/${tagOf(host.pin!)}/`;
}

function servableHosts(project: Pick<IProjectRecord, 'externalTileHosts'>): IExternalTileHostRecord[] {
  return (project.externalTileHosts ?? []).filter((host) => host.enabled && host.pin);
}

export function externalCodeProviders(project: Pick<IProjectRecord, 'externalTileHosts'>, publicOrigin: string): IStoreConnector[] {
  return servableHosts(project).flatMap((host) => {
    const source = `ext/${host.id}`;
    const palettes = [host.pin!.palette];
    const path = routeOf(host);
    const publicCode: IStoreConnector = {
      name: `${host.id}-public`, store: 'public-code', intent: 'read', source, palettes,
      connector: { transport: 'web', url: `${publicOrigin}${path}` },
    };
    if (!host.allowServerActions) return [publicCode];
    return [publicCode, {
      name: `${host.id}-private`, store: 'private-code', intent: 'read', source, palettes,
      connector: { transport: 'web', url: `${PRIVATE_ORIGIN}${path}` },
    }];
  });
}

export function externalReadStore(providers: readonly IStoreConnector[], fetchImpl?: typeof fetch): ConnectorHandle | null {
  return new StoreConnectors(providers, fetchImpl).pick('content', 'get', 'put');
}

export async function putExternalFile(
  store: ConnectorHandle,
  pin: IExternalCatalogPin,
  file: { key: string; bytes: string | Uint8Array<ArrayBuffer> },
): Promise<void> {
  const key = `${STORED_RELEASES}${tagOf(pin)}/${file.key}`;
  const res = await store.put(key, file.bytes, {
    contentType: externalContentType(file.key), cacheControl: IMMUTABLE, ifNoneMatch: '*',
  });
  await res.body?.cancel();
  if (res.ok) return;
  if (res.status === 412) {
    const previous = await store.get(key);
    if (previous.ok) {
      const expected = typeof file.bytes === 'string' ? new TextEncoder().encode(file.bytes) : file.bytes;
      const existing = await readExternalBytes(previous, expected.length);
      if (existing.length === expected.length && existing.every((byte, position) => byte === expected[position])) return;
    } else await previous.body?.cancel();
  }
  throw new ExternalCatalogError('The project store could not save the pinned release');
}

export async function readExternalManifest(
  store: ConnectorHandle,
  pin: IExternalCatalogPin,
  side: 'public' | 'private',
): Promise<readonly IExternalCatalogEntity[] | null> {
  const key = releaseManifestKeyOf(pin.palette, pin.version);
  const res = await store.get(storageKey(pin, side, key));
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  return parseReleaseManifest<IExternalCatalogEntity>(await res.json())?.entities ?? null;
}

interface IExternalFileRequest {
  readonly pins: readonly IExternalCatalogVersion[];
  readonly key: string;
  readonly host: IExternalTileHostRecord & { readonly pin: IExternalCatalogPin };
}

function requestedExternalFile(project: IProjectRecord, path: string, side: 'public' | 'private'): IExternalFileRequest | null {
  const [id, tag, ...tail] = path.slice(EXTERNAL_CODE_PATH.length).split('/');
  const host = servableHosts(project).find((candidate) => candidate.id === id);
  if (!host?.pin || (side === 'private' && !host.allowServerActions)) return null;
  const key = tail.join('/');
  if (!SAFE_KEY.test(key) || !externalContentType(key)) return null;
  const pin = host.pin;
  const versions = side === 'public' ? [pin, ...(pin.previous ?? [])] : [pin];
  const requested = versions.find((candidate) => tagOf(candidate) === tag);
  if (!requested) return null;
  const version = versions.find((candidate) => key.startsWith(`${pin.palette}@${candidate.version}/`));
  const pins = key.startsWith('deps/') ? [requested, ...versions.filter((candidate) => candidate !== requested)] : [version ?? requested];
  return { pins, key, host: { ...host, pin } };
}

async function storedExternalFile(store: ConnectorHandle, found: IExternalFileRequest, side: 'public' | 'private'): Promise<Response> {
  for (const pin of found.pins) {
    const stored = await store.get(storageKey(pin, side, found.key));
    if (stored.ok) return stored;
    await stored.body?.cancel();
  }
  return missing();
}

export async function readExternalPages(store: ConnectorHandle, pin: IExternalCatalogPin): Promise<Uint8Array<ArrayBuffer> | null> {
  const res = await store.get(storageKey(pin, 'public', `${pin.palette}@${pin.version}/site-pages.json`));
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  return readExternalBytes(res, 2 * 1024 * 1024);
}

function historicalIndex(found: IExternalFileRequest, side: 'public' | 'private'): Response | null {
  const pin = found.host.pin;
  if (side !== 'public' || found.key !== 'index.json' || !pin.previous?.length
    || found.pins[0]?.integrity !== pin.integrity) return null;
  return Response.json({ version: 1, palettes: { [pin.palette]: {
    latest: pin.version, versions: [pin.version, ...pin.previous.map((entry) => entry.version)],
  } } });
}

/** A browser can fetch public artifacts only. The caller supplies the project resolved for this host. */
export async function serveExternalCode(request: Request, project: IProjectRecord, store: ConnectorHandle | null): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
  const found = requestedExternalFile(project, new URL(request.url).pathname, 'public');
  if (!found || !store) return missing();
  const stored = historicalIndex(found, 'public') ?? await storedExternalFile(store, found, 'public');
  if (!stored.ok) {
    await stored.body?.cancel();
    return missing();
  }
  if (request.method === 'HEAD') await stored.body?.cancel();
  return new Response(request.method === 'HEAD' ? null : stored.body, {
    headers: {
      'content-type': externalContentType(found.key)!, 'x-content-type-options': 'nosniff',
      'cache-control': IMMUTABLE, 'content-security-policy': 'sandbox; default-src \'none\'',
    },
  });
}

/** Makes browser-only references to retained releases available to the site's current catalog. */
async function historicalPublicManifest(store: ConnectorHandle, found: IExternalFileRequest): Promise<Response | null> {
  const { pin } = found.host;
  if (!pin.previous?.length || found.pins[0]?.integrity !== pin.integrity
    || found.key !== releaseManifestKeyOf(pin.palette, pin.version)) return null;
  const releases = [pin, ...pin.previous.map((version) => ({ ...version, palette: pin.palette }))];
  const [current, ...historical] = await Promise.allSettled(releases.map((release) => readExternalManifest(store, release, 'public')));
  if (current.status !== 'fulfilled' || !current.value) return null;
  const entities = new Map(current.value.map((entity) => [entity.id, entity]));
  for (const result of historical) {
    if (result.status !== 'fulfilled' || !result.value) continue;
    for (const entity of result.value) if (!entities.has(entity.id)) entities.set(entity.id, entity);
  }
  return Response.json({ version: 1, pkg: pin.palette, release: pin.version, entities: [...entities.values()] }, {
    headers: { 'cache-control': IMMUTABLE },
  });
}

/** The gate reads pinned catalog snapshots. Public executable artifacts enter the browser only. */
export function externalCatalogFetch(options: {
  readonly project: IProjectRecord;
  readonly publicOrigin: string;
  readonly store: ConnectorHandle | null;
  readonly fetch: typeof fetch;
  readonly readPublicArtifacts?: boolean;
}): typeof fetch {
  const { project, publicOrigin, store, fetch: fetchImpl, readPublicArtifacts } = options;
  if (servableHosts(project).length === 0) return fetchImpl;
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const side = url.origin === PRIVATE_ORIGIN ? 'private' : 'public';
    if ((url.origin !== publicOrigin && side === 'public') || !url.pathname.startsWith(EXTERNAL_CODE_PATH)) return fetchImpl(request);
    const found = requestedExternalFile(project, url.pathname, side);
    if (!store || !found || (side === 'public' && !readPublicArtifacts && !found.key.endsWith('.json'))) return missing();
    try {
      const historical = historicalIndex(found, side) ?? (side === 'public' ? await historicalPublicManifest(store, found) : null);
      return historical ?? await storedExternalFile(store, found, side);
    } catch (error) {
      // fallback: faults confined to a pinned source cannot invalidate the other catalogs
      console.warn('[mosetta external catalog] pinned file unavailable', {
        side, reason: error instanceof Error ? error.name : 'unknown',
      });
      return missing();
    }
  };
}
