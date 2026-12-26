// Live local site twin overlay runtime: cached remote palette serving, transparent remote palette DB over HTTP,
// non-local ServerAction proxying over Capabilities HTTP API, media delegation, and served_by proxy.
import type { IModuleDescriptor } from '@mosetta/content';
import { parseReleaseManifest, releaseManifestKeyOf } from '@mosetta/core/catalog';
import { parseTileId } from '@mosetta/core/naming';
import { CAPABILITIES_API_PREFIX } from '@mosetta/host-platform/dev-palettes';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { IStoreConnector } from '@mosetta/stores';
import type { IDevContentPrincipal } from '../devContentProject';
import type { ICachedPaletteRelease } from './twinCache';
import { DevTwinMediaHandler } from './twinMedia';
import { createReadOnlyRemoteFetch } from './twinReadOnlyGuard';
import { capabilitiesHeadersFor } from './twinRemoteContent';
import { createRemotePaletteDatabase } from './twinRemoteDatabase';
import type { ISyncedLocalSiteTwin } from './twinSiteSync';

export const TWIN_CODE_PREFIX = '/__mosetta__/twin-code/';
export const TWIN_PRIVATE_ORIGIN = 'https://twin-catalog.invalid';
const SERVICES_PATH = '/__mosetta__/services';
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const NO_STORE = 'private, no-store';
const SAFE_KEY_RE = /^(?:@?[A-Za-z0-9_][A-Za-z0-9_@.+-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;
const DECODER = new TextDecoder();

export interface IDevTwinRuntimeOptions {
  readonly fetchImpl?: typeof fetch;
  readonly localPackages?: readonly string[];
  readonly remoteWrite?: boolean;
  readonly localDb?: boolean;
}

/** Local site twin runtime mounted inside `serveDev` alongside the developer's local `buildStore`. */
export class DevTwinRuntime {
  private readonly bySource = new Map<string, ICachedPaletteRelease>();

  private readonly servedByBrand = new Map<string, { readonly brand: string; readonly publisher: string; readonly version?: string }>();

  private readonly remotePaletteSet: ReadonlySet<string>;

  private readonly localPackageSet: ReadonlySet<string>;

  private readonly remoteDatabases = new Map<string, IDatabaseRpc>();

  private readonly mediaHandler: DevTwinMediaHandler;

  private readonly proxyFetch: typeof fetch;

  readonly remoteWrite: boolean;

  readonly localDb: boolean;

  constructor(
    readonly synced: ISyncedLocalSiteTwin,
    options: IDevTwinRuntimeOptions = {},
  ) {
    const rawFetch = options.fetchImpl ?? fetch;
    this.proxyFetch = rawFetch;
    this.remoteWrite = options.remoteWrite ?? synced.remoteWrite;
    this.localDb = options.localDb ?? synced.localDb;
    this.mediaHandler = new DevTwinMediaHandler(synced, createReadOnlyRemoteFetch(rawFetch));
    this.localPackageSet = new Set(options.localPackages ?? []);
    this.remotePaletteSet = new Set(synced.remotePalettes);
    for (const release of synced.releases) {
      if (this.localPackageSet.has(release.palette)) continue;
      this.bySource.set(release.source, release);
    }
    for (const svc of synced.snapshot.servedServices) {
      if (!this.localPackageSet.has(svc.brand)) this.servedByBrand.set(svc.brand, svc);
    }
  }

  hasRemotePalette(palette: string): boolean {
    return this.remotePaletteSet.has(palette);
  }

  shouldUseRemoteDatabase(palette: string): boolean {
    return !this.synced.offline && !this.localDb && this.remotePaletteSet.has(palette);
  }

  remoteDatabaseFor(palette: string): IDatabaseRpc {
    let db = this.remoteDatabases.get(palette);
    if (!db) {
      db = createRemotePaletteDatabase({
        palette,
        auth: this.synced.remoteAuth,
        fetchImpl: this.proxyFetch,
        remoteWrite: this.remoteWrite,
      });
      this.remoteDatabases.set(palette, db);
    }
    return db;
  }

  editorVersion(): string | null {
    for (const release of this.bySource.values()) {
      if (release.palette === '@mosetta/editor') return release.version;
    }
    return null;
  }

  paletteKey(): string {
    return [...this.bySource.values()]
      .map((r) => `${r.source}:${r.palette}@${r.version}:${r.integrity.slice(0, 16)}`)
      .sort()
      .join(',');
  }

  providers(origin: string, localPackages: ReadonlySet<string> = new Set()): IStoreConnector[] {
    const base = origin.replace(/\/+$/, '');
    const out: IStoreConnector[] = [];
    for (const [source, release] of this.bySource) {
      if (localPackages.has(release.palette) || this.localPackageSet.has(release.palette)) continue;
      const route = `${TWIN_CODE_PREFIX}${encodeURIComponent(source)}/`;
      out.push({
        name: `twin-${source}-public`,
        store: 'public-code',
        intent: 'read',
        source,
        palettes: [release.palette],
        connector: { transport: 'web', url: `${base}${route}` },
      });
      if (release.hasPrivateCode) {
        out.push({
          name: `twin-${source}-private`,
          store: 'private-code',
          intent: 'read',
          source,
          palettes: [release.palette],
          connector: { transport: 'web', url: `${TWIN_PRIVATE_ORIGIN}${route}` },
        });
      }
    }
    return out;
  }

  serveTwinCode(request: Request, pathname: string, side: 'public' | 'private'): Response | null {
    if (!pathname.startsWith(TWIN_CODE_PREFIX)) return null;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    const rest = pathname.slice(TWIN_CODE_PREFIX.length);
    const slash = rest.indexOf('/');
    if (slash <= 0 || slash >= rest.length - 1) return new Response(null, { status: 404 });
    const source = decodeURIComponent(rest.slice(0, slash));
    const key = rest.slice(slash + 1);
    if (!SAFE_KEY_RE.test(key) || key.includes('..')) return new Response(null, { status: 404 });
    const release = this.bySource.get(source);
    const file = release?.files[`${side}/${key}`];
    if (!file) return new Response(null, { status: 404 });
    const bytes = this.synced.cache.readBlob(file.sha256, true);
    if (!bytes) return new Response(null, { status: 404 });
    const body = request.method === 'HEAD' ? null : new Uint8Array(bytes);
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': file.contentType,
        'cache-control': side === 'public' ? IMMUTABLE_CACHE : NO_STORE,
        'access-control-allow-origin': '*',
        'x-content-type-options': 'nosniff',
        etag: `"${file.sha256.slice(0, 16)}"`,
      },
    });
  }

  catalogFetch(baseFetch: typeof fetch, publicOrigin: string): typeof fetch {
    const normalizedOrigin = new URL(publicOrigin).origin;
    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = input instanceof Request && !init ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.startsWith(TWIN_CODE_PREFIX)) {
        if (url.origin === TWIN_PRIVATE_ORIGIN) {
          return this.serveTwinCode(request, url.pathname, 'private') ?? new Response(null, { status: 404 });
        }
        if (url.origin === normalizedOrigin) {
          return this.serveTwinCode(request, url.pathname, 'public') ?? new Response(null, { status: 404 });
        }
      }
      return baseFetch(request);
    };
  }

  descriptors(): IModuleDescriptor[] {
    const out: IModuleDescriptor[] = [];
    for (const release of this.bySource.values()) {
      const key = `public/${releaseManifestKeyOf(release.palette, release.version)}`;
      const entry = release.files[key];
      if (!entry) continue;
      const bytes = this.synced.cache.readBlob(entry.sha256, false);
      if (!bytes) continue;
      try {
        const parsed = parseReleaseManifest<IModuleDescriptor>(JSON.parse(DECODER.decode(bytes)));
        if (parsed?.entities) out.push(...parsed.entities);
      } catch {
        // safe: skip malformed cached manifest
      }
    }
    return out;
  }

  async handleRoute(
    request: Request,
    url: URL,
    options: { readonly principal: IDevContentPrincipal | null; readonly expectedRoot?: string; readonly localPackages?: ReadonlySet<string> },
  ): Promise<Response | null> {
    if (url.pathname.startsWith(TWIN_CODE_PREFIX)) {
      return this.serveTwinCode(request, url.pathname, 'public');
    }
    if (url.pathname === SERVICES_PATH && request.method === 'GET') {
      return Response.json(
        { services: [...this.servedByBrand.values()] },
        { status: 200, headers: { 'cache-control': NO_STORE } },
      );
    }
    if (url.pathname.startsWith('/api/server-action/')) {
      const proxied = await this.tryProxyRemoteAction(request, url, options.localPackages);
      if (proxied) return proxied;
    }
    return this.mediaHandler.handle(request, url, options);
  }

  private resolveRemoteActionUrl(
    url: URL,
    after: string,
    localPackages?: ReadonlySet<string>,
  ): string | null {
    const lastSlash = after.lastIndexOf('/');
    if (lastSlash <= 0) return null;
    const parsed = parseTileId(decodeURIComponent(after.slice(0, lastSlash)));
    if (!parsed || this.localPackageSet.has(parsed.pkg) || localPackages?.has(parsed.pkg)) return null;
    const service = this.servedByBrand.get(parsed.pkg);
    if (service) return `${service.publisher.replace(/\/+$/, '')}${url.pathname}${url.search}`;
    if (!this.synced.offline && this.remotePaletteSet.has(parsed.pkg)) {
      return `${this.synced.remoteAuth.siteOrigin.replace(/\/+$/, '')}${CAPABILITIES_API_PREFIX}/actions/${after}${url.search}`;
    }
    return null;
  }

  private async tryProxyRemoteAction(
    request: Request,
    url: URL,
    localPackages?: ReadonlySet<string>,
  ): Promise<Response | null> {
    const after = url.pathname.slice('/api/server-action/'.length);
    const targetUrl = this.resolveRemoteActionUrl(url, after, localPackages);
    if (!targetUrl) return null;

    const headers = new Headers();
    const contentType = request.headers.get('content-type');
    if (contentType) headers.set('content-type', contentType);
    headers.set('accept', request.headers.get('accept') ?? 'application/json');
    for (const [k, v] of Object.entries(capabilitiesHeadersFor(targetUrl, this.synced.remoteAuth))) {
      headers.set(k, v);
    }
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer();
    return this.proxyFetch(new Request(targetUrl, {
      method: request.method,
      headers,
      ...(body !== undefined ? { body } : {}),
    }));
  }
}
