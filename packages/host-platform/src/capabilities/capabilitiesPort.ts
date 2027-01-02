// Portable `ICapabilitiesPort` factory projecting a project's stores, palettes, secrets, and lazy per-palette databases.
import type { IDisabledExtension } from '@mosetta/core/internal';
import { MEDIA_RESOURCE_PATH } from '@mosetta/content/media';
import type { IIdentityDelegatedAccess, IIdentityDelegationRequest } from '@mosetta/identity';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { publicBaseOf, StoreConnectors, tileHostOf, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord } from '@mosetta/tenancy';
import { allowedPalettesOf } from '../palettes/storeCatalogReader';
import type { ICapabilitiesDatabasePort } from './capabilitiesDatabaseHttp';
import type { TSiteResourceCapability } from './capabilitiesModel';

const SAFE_KEY_RE = /^(?:@?[A-Za-z0-9_][A-Za-z0-9_@.+-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;
const SAFE_SOURCE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

const CODE_CONTENT_TYPES: Readonly<Record<string, string>> = {
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  css: 'text/css; charset=utf-8', map: 'application/json; charset=utf-8', md: 'text/markdown; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  avif: 'image/avif', gif: 'image/gif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf',
};

export interface ICapabilitiesPaletteEntry {
  readonly palette: string;
  readonly source: string;
  readonly publicBase: string;
  readonly hasPrivateCode: boolean;
  readonly external?: true;
}

export interface ICapabilitiesServedService {
  readonly brand: string;
  readonly publisher: string;
  readonly version?: string;
}

export interface ICapabilitiesDeclaredSecret {
  readonly scope: string;
  readonly name: string;
}

export interface ICapabilitiesSiteSnapshot {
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
  readonly capabilities: readonly TSiteResourceCapability[];
  readonly readOnly: boolean;
  readonly disabledDistributions: readonly string[];
  readonly disabledExtensions: readonly IDisabledExtension[];
  readonly palettes: readonly ICapabilitiesPaletteEntry[];
  readonly servedServices: readonly ICapabilitiesServedService[];
  readonly declaredSecrets: readonly ICapabilitiesDeclaredSecret[];
  readonly mediaBase: string;
}

export interface ICapabilitiesActor {
  readonly capabilities: ReadonlySet<TSiteResourceCapability>;
  readonly readOnly: boolean;
  readonly owner: boolean;
  readonly canManageSecrets: boolean;
}

export interface ICapabilitiesPort {
  readonly projectId: string;
  snapshot(actor: ICapabilitiesActor): Promise<ICapabilitiesSiteSnapshot>;
  readContent(key: string): Promise<Response | null>;
  writeContent?(request: Request, subpath: string): Promise<Response>;
  handleMedia?(request: Request, subpath: string): Promise<Response>;
  sharePreview?(request: Request): Promise<Response>;
  readCode(source: string, key: string): Promise<Response | null>;
  handleRepositories?(request: Request): Promise<Response>;
  readonly database?: ICapabilitiesDatabasePort | null;
  handleAction?(request: Request, subpath: string, options: { readonly readOnly: boolean }): Promise<Response>;
  delegate?(selection: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess>;
}

function isAllowedCodeKey(key: string, allowedPalettes: ReadonlySet<string> | null): boolean {
  if (!SAFE_KEY_RE.test(key) || key.includes('..') || key.includes('%')) return false;
  if (key === 'index.json' || key === 'deps/index.json' || key.startsWith('deps/')) return true;
  const at = key.indexOf('@', key.startsWith('@') ? 1 : 0);
  const slash = at > 0 ? key.indexOf('/', at) : -1;
  if (at <= 0 || slash <= at + 1) return false;
  const pkg = key.slice(0, at);
  return !allowedPalettes || allowedPalettes.has(pkg);
}

function contentTypeOf(key: string): string {
  const ext = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  return CODE_CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

function collectPalettes(project: IProjectRecord, providers: readonly IStoreConnector[]): ICapabilitiesPaletteEntry[] {
  const privSources = new Set(
    providers.filter((p) => p.store === 'private-code').map((p) => tileHostOf(p)).filter((s) => Boolean(s) && !s.startsWith('ext/')),
  );
  const served = new Set(project.servedPalettes ?? []);
  const seen = new Set<string>();
  const entries: ICapabilitiesPaletteEntry[] = [];
  for (const source of tileHostsOf(providers)) {
    const base = publicBaseOf(providers, source);
    if (!base) continue;
    const publicBase = base.endsWith('/') ? base : `${base}/`;
    const allowed = allowedPalettesOf(providers, source, 'public-code');
    const names = allowed ? [...allowed] : [project.namespace];
    for (const palette of names) {
      if (!palette || seen.has(palette) || served.has(palette)) continue;
      seen.add(palette);
      entries.push({
        palette,
        source,
        publicBase,
        hasPrivateCode: privSources.has(source),
        ...(source.startsWith('ext/') ? { external: true } : {}),
      });
    }
  }
  return entries;
}

function collectServedServices(
  defaults: readonly { readonly brand: string; readonly publisher: string }[],
): ICapabilitiesServedService[] {
  const seen = new Set<string>();
  const out: ICapabilitiesServedService[] = [];
  for (const entry of defaults) {
    if (!entry.brand || !/^https?:\/\//i.test(entry.publisher) || seen.has(entry.brand)) continue;
    seen.add(entry.brand);
    out.push({ brand: entry.brand, publisher: entry.publisher.replace(/\/+$/, '') });
  }
  return out;
}

async function readStoreContent(stores: StoreConnectors, key: string): Promise<Response | null> {
  if (!SAFE_KEY_RE.test(key) || key.includes('..') || key.includes('%')) return null;
  const handle = stores.pick('content', 'get');
  if (!handle) return null;
  const reply = await handle.get(key);
  if (!reply.ok) {
    await reply.body?.cancel();
    return new Response(null, { status: reply.status === 404 ? 404 : 502, headers: { 'cache-control': 'private, no-store' } });
  }
  return new Response(reply.body, {
    status: 200,
    headers: { 'content-type': reply.headers.get('content-type') ?? contentTypeOf(key), 'cache-control': 'private, no-store' },
  });
}

async function readStoreCode(
  stores: StoreConnectors,
  providers: readonly IStoreConnector[],
  target: { readonly source: string; readonly key: string; readonly privSources: ReadonlySet<string> },
): Promise<Response | null> {
  const { source, key, privSources } = target;
  if (!SAFE_SOURCE_RE.test(source) || !privSources.has(source)) return null;
  const allowed = allowedPalettesOf(providers, source, 'private-code');
  if (!isAllowedCodeKey(key, allowed)) return null;
  const handle = stores.pickIn(source, 'private-code', 'get');
  if (!handle) return null;
  const reply = await handle.get(key);
  if (!reply.ok) {
    await reply.body?.cancel();
    return new Response(null, { status: reply.status === 404 ? 404 : 502, headers: { 'cache-control': 'private, no-store' } });
  }
  return new Response(reply.body, {
    status: 200,
    headers: { 'content-type': contentTypeOf(key), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' },
  });
}

/** Builds a portable `ICapabilitiesPort` for a site served by host-platform (zero Cloudflare DO assumptions). */
export function createCapabilitiesPort(options: {
  readonly project: IProjectRecord;
  readonly providers: readonly IStoreConnector[];
  readonly origin: string;
  readonly publicOrigin: string;
  readonly platformOrigin: string | null;
  readonly apiOrigin: string | null;
  readonly defaultServices?: readonly { readonly brand: string; readonly publisher: string }[];
  readonly listSecretNames?: () => Promise<readonly ICapabilitiesDeclaredSecret[]>;
  readonly openDatabase?: (dbId: string) => IDatabaseRpc | null;
  readonly fetchImpl?: typeof fetch;
}): ICapabilitiesPort {
  const { project, providers, origin, publicOrigin, platformOrigin, apiOrigin } = options;
  const normalizedOrigin = origin.replace(/\/+$/, '');
  const stores = new StoreConnectors(providers, options.fetchImpl);
  const palettes = collectPalettes(project, providers);
  const disabledDistributions = new Set(project.disabledDistributions ?? []);
  const privSources = new Set(
    providers.filter((p) => p.store === 'private-code').map((p) => tileHostOf(p)).filter((s) => Boolean(s) && !s.startsWith('ext/')),
  );
  const database: ICapabilitiesDatabasePort | null = options.openDatabase
    ? {
      projectId: project.id,
      listPalettes: () => Promise.resolve(
        palettes.map((p) => ({ palette: p.palette, hasDatabase: !disabledDistributions.has(p.palette) && !p.external })),
      ),
      openDatabase: options.openDatabase,
    }
    : null;
  return {
    projectId: project.id,
    database,
    async snapshot(actor) {
      const declaredSecrets = (actor.owner || actor.canManageSecrets) && options.listSecretNames
        ? (await options.listSecretNames()).map(({ scope, name }) => ({ scope, name }))
        : [];
      return {
        version: 1,
        site: {
          id: project.id, subdomain: project.subdomain, namespace: project.namespace,
          origin: normalizedOrigin, publicOrigin: publicOrigin.replace(/\/+$/, ''), platformOrigin, apiOrigin,
        },
        capabilities: [...actor.capabilities],
        readOnly: actor.readOnly,
        disabledDistributions: project.disabledDistributions ?? [],
        disabledExtensions: project.disabledExtensions ?? [],
        palettes,
        servedServices: collectServedServices(options.defaultServices ?? []),
        declaredSecrets,
        mediaBase: `${normalizedOrigin}${MEDIA_RESOURCE_PATH}`,
      };
    },
    readContent: (key) => readStoreContent(stores, key),
    readCode: (source, key) => readStoreCode(stores, providers, { source, key, privSources }),
  };
}
