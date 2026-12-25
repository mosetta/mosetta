// Read-only local site twin metadata & private palette code proxy (zero secrets values, zero DB dumps).
import type { IDisabledExtension } from '@mosetta/core/internal';
import { MEDIA_RESOURCE_PATH } from '@mosetta/content/media';
import { publicBaseOf, StoreConnectors, tileHostOf, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord } from '@mosetta/tenancy';
import { allowedPalettesOf } from '../palettes/storeCatalogReader';

export const DEV_TWIN_PATH = '/__mosetta__/dev-twin';
export const DEV_TWIN_CODE_PREFIX = '/__mosetta__/dev-twin/code/';

const SAFE_KEY_RE = /^(?:@?[A-Za-z0-9_][A-Za-z0-9_@.+-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;
const SAFE_SOURCE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

const CODE_CONTENT_TYPES: Readonly<Record<string, string>> = {
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  css: 'text/css; charset=utf-8', map: 'application/json; charset=utf-8', md: 'text/markdown; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  avif: 'image/avif', gif: 'image/gif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf',
};

export interface IDevTwinPaletteEntry {
  readonly palette: string;
  readonly source: string;
  readonly publicBase: string;
  readonly hasPrivateCode: boolean;
  readonly external?: true;
}

export interface IDevTwinServedService {
  readonly brand: string;
  readonly publisher: string;
  readonly version?: string;
}

export interface IDevTwinDeclaredSecret {
  readonly scope: string;
  readonly name: string;
}

export interface IDevTwinSnapshot {
  readonly version: 1;
  readonly site: {
    readonly id: string;
    readonly subdomain: string;
    readonly namespace: string;
    readonly origin: string;
    readonly publicOrigin: string;
    readonly platformOrigin: string | null;
    readonly apiOrigin: string | null;
  };
  readonly disabledDistributions: readonly string[];
  readonly disabledExtensions: readonly IDisabledExtension[];
  readonly palettes: readonly IDevTwinPaletteEntry[];
  readonly servedServices: readonly IDevTwinServedService[];
  readonly declaredSecrets: readonly IDevTwinDeclaredSecret[];
  readonly mediaBase: string;
}

export interface IDevTwinHere {
  snapshot(options: { readonly includeDeclaredSecrets: boolean }): Promise<IDevTwinSnapshot>;
  readPrivateCode(source: string, key: string): Promise<Response | null>;
}

export interface IDevTwinActor {
  readonly owner: boolean;
  readonly canManageSecrets: boolean;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' },
  });
}

function isAllowedPrivateCodeKey(key: string, allowedPalettes: ReadonlySet<string> | null): boolean {
  if (!SAFE_KEY_RE.test(key) || key.includes('..') || key.includes('%')) return false;
  if (key === 'index.json' || key === 'deps/index.json' || key.startsWith('deps/')) return true;
  const at = key.indexOf('@', key.startsWith('@') ? 1 : 0);
  const slash = at > 0 ? key.indexOf('/', at) : -1;
  if (at <= 0 || slash <= at + 1) return false;
  const pkg = key.slice(0, at);
  return !allowedPalettes || allowedPalettes.has(pkg);
}

function contentTypeForKey(key: string): string {
  const ext = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  return CODE_CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

function privateSourcesOf(providers: readonly IStoreConnector[]): Set<string> {
  const sources = new Set<string>();
  for (const provider of providers) {
    if (provider.store !== 'private-code') continue;
    const source = tileHostOf(provider);
    if (source && !source.startsWith('ext/')) sources.add(source);
  }
  return sources;
}

interface ITwinPaletteAcc {
  readonly privSources: ReadonlySet<string>;
  readonly served: ReadonlySet<string>;
  readonly seen: Set<string>;
  readonly entries: IDevTwinPaletteEntry[];
}

function addProviderPalettes(providers: readonly IStoreConnector[], acc: ITwinPaletteAcc): void {
  for (const source of tileHostsOf(providers)) {
    const base = publicBaseOf(providers, source);
    if (!base) continue;
    const normalizedBase = base.endsWith('/') ? base : `${base}/`;
    const allowed = allowedPalettesOf(providers, source, 'public-code');
    for (const palette of allowed ? [...allowed] : []) {
      if (acc.seen.has(palette) || acc.served.has(palette)) continue;
      acc.seen.add(palette);
      acc.entries.push({
        palette,
        source,
        publicBase: normalizedBase,
        hasPrivateCode: acc.privSources.has(source),
        ...(source.startsWith('ext/') ? { external: true as const } : {}),
      });
    }
  }
}

function addProjectPalettes(
  project: Pick<IProjectRecord, 'subdomain' | 'palettes' | 'paletteOwners'>,
  providers: readonly IStoreConnector[],
  acc: ITwinPaletteAcc,
): void {
  for (const brand of project.palettes ?? []) {
    if (acc.seen.has(brand) || acc.served.has(brand)) continue;
    const owner = project.paletteOwners?.[brand] ?? project.subdomain;
    const base = publicBaseOf(providers, owner) || publicBaseOf(providers);
    if (!base) continue;
    acc.seen.add(brand);
    acc.entries.push({
      palette: brand,
      source: owner,
      publicBase: base.endsWith('/') ? base : `${base}/`,
      hasPrivateCode: acc.privSources.has(owner),
    });
  }
}

function addExternalPalettes(
  project: Pick<IProjectRecord, 'externalTileHosts'>,
  providers: readonly IStoreConnector[],
  acc: ITwinPaletteAcc,
): void {
  for (const host of project.externalTileHosts ?? []) {
    const palette = host.pin?.palette;
    if (!host.enabled || !palette || acc.seen.has(palette)) continue;
    const source = `ext/${host.id}`;
    const base = publicBaseOf(providers, source);
    if (!base) continue;
    acc.seen.add(palette);
    acc.entries.push({
      palette, source, publicBase: base.endsWith('/') ? base : `${base}/`,
      hasPrivateCode: Boolean(host.allowServerActions), external: true,
    });
  }
}

function twinPalettesOf(
  project: Pick<IProjectRecord, 'subdomain' | 'palettes' | 'paletteOwners' | 'servedPalettes' | 'externalTileHosts'>,
  providers: readonly IStoreConnector[],
): IDevTwinPaletteEntry[] {
  const acc: ITwinPaletteAcc = {
    privSources: privateSourcesOf(providers), served: new Set(project.servedPalettes ?? []), seen: new Set<string>(), entries: [],
  };
  addProviderPalettes(providers, acc);
  addProjectPalettes(project, providers, acc);
  addExternalPalettes(project, providers, acc);
  return acc.entries;
}

function servedServicesOf(
  project: Pick<IProjectRecord, 'servedPalettes' | 'paletteOwners'>,
  defaultServices: readonly { readonly brand: string; readonly publisher: string }[],
): IDevTwinServedService[] {
  const services: IDevTwinServedService[] = [];
  const seen = new Set<string>();
  for (const brand of project.servedPalettes ?? []) {
    const fromDefault = defaultServices.find((item) => item.brand === brand);
    const publisher = fromDefault?.publisher ?? project.paletteOwners?.[brand] ?? '';
    if (!publisher || !/^https?:\/\//i.test(publisher) || seen.has(brand)) continue;
    seen.add(brand);
    services.push({ brand, publisher: publisher.replace(/\/+$/, '') });
  }
  return services;
}

/** Builds a portable read-only `IDevTwinHere` port for a shared platform project. */
export function createDevTwinPort(options: {
  readonly project: IProjectRecord;
  readonly providers: readonly IStoreConnector[];
  readonly origin: string;
  readonly publicOrigin: string;
  readonly platformOrigin: string | null;
  readonly apiOrigin: string | null;
  readonly defaultServices?: readonly { readonly brand: string; readonly publisher: string }[];
  readonly listSecretNames?: () => Promise<readonly IDevTwinDeclaredSecret[]>;
  readonly fetchImpl?: typeof fetch;
}): IDevTwinHere {
  const { project, providers, origin, publicOrigin, platformOrigin, apiOrigin } = options;
  const normalizedOrigin = origin.replace(/\/+$/, '');
  const stores = new StoreConnectors(providers, options.fetchImpl);
  const allowedPrivateSources = privateSourcesOf(providers);

  return {
    async snapshot({ includeDeclaredSecrets }): Promise<IDevTwinSnapshot> {
      const declaredSecrets = includeDeclaredSecrets && options.listSecretNames
        ? (await options.listSecretNames()).map(({ scope, name }) => ({ scope, name }))
        : [];
      return {
        version: 1,
        site: {
          id: project.id,
          subdomain: project.subdomain,
          namespace: project.namespace,
          origin: normalizedOrigin,
          publicOrigin: publicOrigin.replace(/\/+$/, ''),
          platformOrigin,
          apiOrigin,
        },
        disabledDistributions: project.disabledDistributions ?? [],
        disabledExtensions: project.disabledExtensions ?? [],
        palettes: twinPalettesOf(project, providers),
        servedServices: servedServicesOf(project, options.defaultServices ?? []),
        declaredSecrets,
        mediaBase: `${normalizedOrigin}${MEDIA_RESOURCE_PATH}`,
      };
    },

    async readPrivateCode(source: string, key: string): Promise<Response | null> {
      if (!SAFE_SOURCE_RE.test(source) || !allowedPrivateSources.has(source)) return null;
      const allowedPalettes = allowedPalettesOf(providers, source, 'private-code');
      if (!isAllowedPrivateCodeKey(key, allowedPalettes)) return null;
      const handle = stores.pickIn(source, 'private-code', 'get');
      if (!handle) return null;
      const reply = await handle.get(key);
      if (!reply.ok) {
        await reply.body?.cancel();
        return new Response(null, { status: reply.status === 404 ? 404 : 502, headers: { 'cache-control': 'private, no-store' } });
      }
      return new Response(reply.body, {
        status: 200,
        headers: {
          'content-type': contentTypeForKey(key),
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    },
  };
}

/** Handles read-only `GET`/`HEAD` requests to `/__mosetta__/dev-twin` and `/__mosetta__/dev-twin/code/<source>/<key>`. */
export async function handleDevTwin(
  request: Request,
  here: IDevTwinHere | null | undefined,
  actor: IDevTwinActor,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse(405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET or HEAD only' } });
  }
  if (!here) {
    return jsonResponse(501, { error: { code: 'DEV_TWIN_UNAVAILABLE', message: 'this host does not provide dev-twin snapshots' } });
  }
  const { pathname } = new URL(request.url);
  if (pathname === DEV_TWIN_PATH) {
    const snapshot = await here.snapshot({ includeDeclaredSecrets: actor.owner || actor.canManageSecrets });
    const body = request.method === 'HEAD' ? null : JSON.stringify(snapshot);
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' },
    });
  }
  if (!pathname.startsWith(DEV_TWIN_CODE_PREFIX)) {
    return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'unknown dev-twin path' } });
  }
  const rest = pathname.slice(DEV_TWIN_CODE_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash >= rest.length - 1) {
    return jsonResponse(400, { error: { code: 'BAD_REQUEST', message: 'expected /__mosetta__/dev-twin/code/<source>/<key>' } });
  }
  const source = rest.slice(0, slash);
  const key = rest.slice(slash + 1);
  const reply = await here.readPrivateCode(source, key);
  if (!reply) return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'private code object not found' } });
  if (request.method === 'HEAD') {
    await reply.body?.cancel();
    return new Response(null, { status: reply.status, headers: reply.headers });
  }
  return reply;
}
