import { egressPort } from './publicFetch';
import { scheduleMediaMaintenance } from '@mosetta/media';
// Layer 1 VPS host entrypoint invariants:
// - Zero Durable Objects: all host state is mediated through stateless portable ports
//   (`IDatabaseRpc`, `IStoreCapability`, `IRateLimiter`, `IBrowserSessionBinding`, `IWorkerLoader`).
// - Per-request capabilities stay bound until streaming/SSE responses finish or abort (`AbortSignal`).
// - `devIdp` is strictly for `deploy/local` development; single-container deployments support local and external sign-in.
// - Optional multi-node clustering (`NATS_URL` / `SQLD_SHARDS`) binds cluster traffic exclusively to
//   `CLUSTER_BIND_IP` and degrades transparently to single-node local behavior when unset.
import type { IIdentityConsumerEnv } from '@mosetta/auth-service';
import type { IHttpFetcher } from '@mosetta/host-platform/internal';
import { createDevIdp } from './devIdp';
import type { IDevIdp } from './devIdp';
import { EdgeRuntimeWorkerLoader, VPS_CAPABILITY_PATH } from './edgeRuntimeLoader';
import { createVpsResponseCache } from './fsResponseCache';
import { VpsApiGateway } from './vpsApiGateway';
import { VpsAuthRouter } from './vpsAuthService';
import { VpsClusterCoordinator } from './vpsClusterCoordinator';
import { VpsDatabaseRegistry } from './vpsDatabaseRegistry';
import {
  VPS_HEALTH_PATH,
  isLoopbackCapabilityRequest,
  isLoopbackHost,
  parsePositiveInt,
  resolveVpsConfig,
} from './vpsEnvConfig';
import type {
  IVpsEnv,
  IVpsNamespaceDatabasePool,
  IVpsResolvedConfig,
  IVpsRuntime,
  TVpsMainHandler,
} from './vpsEnvConfig';
import { VpsInternalLoopback } from './vpsInternalLoopback';
import { VpsMutableObjects } from './vpsMutableObjects';
import { VpsPlatformAuthorities } from './vpsPlatformAuthorities';
import { VpsPlatformHost } from './vpsPlatformHost';
import { resolveVpsProviders } from './vpsProviders';
import { VPS_TLS_ASK_PATH, handleVpsTlsAsk } from './vpsTlsAsk';

export { VPS_HEALTH_PATH, VPS_TLS_ASK_PATH };
export type { IVpsEnv, IVpsNamespaceDatabasePool, IVpsRuntime, TVpsMainHandler };

function normalizeExternalProto(request: Request, scheme: 'http' | 'https'): Request {
  const url = new URL(request.url);
  if (isLoopbackHost(url.hostname)) return request;
  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const targetProto = forwardedProto === 'https' || (forwardedProto !== 'http' && scheme === 'https')
    ? 'https:'
    : url.protocol;
  if (url.protocol === targetProto) return request;
  url.protocol = targetProto;
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers: request.headers,
    ...(hasBody ? { body: request.body, duplex: 'half' as const } : {}),
  };
  return new Request(url.toString(), init);
}

function createOptionalDevIdp(cfg: IVpsResolvedConfig, now?: () => number): IDevIdp | null {
  if (!cfg.devIdpEnabled) return null;
  return createDevIdp({
    issuer: cfg.devIdpOrigin,
    clientId: cfg.env.OIDC_CLIENT_ID?.trim() || 'mosetta-local',
    clientSecret: cfg.env.OIDC_CLIENT_SECRET?.trim() || 'mosetta-local-secret',
    privateJwkJson: cfg.env.DEV_IDP_PRIVATE_JWK,
    now,
  });
}

interface IHostDispatcherDeps {
  readonly cfg: IVpsResolvedConfig;
  readonly db: VpsDatabaseRegistry;
  readonly loader: EdgeRuntimeWorkerLoader;
  readonly cluster: VpsClusterCoordinator;
  readonly devIdp: IDevIdp | null;
  readonly authRouter: VpsAuthRouter;
  readonly apiGateway: VpsApiGateway;
  readonly platformHost: VpsPlatformHost;
  readonly loopback: VpsInternalLoopback;
  readonly mutableObjects?: VpsMutableObjects;
}

function notFoundResponse(): Response {
  return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
}

function matchesHost(host: string, expected: string): boolean {
  return Boolean(expected) && host === expected;
}

function isProjectsHost(host: string, projectsDomain: string): boolean {
  return Boolean(projectsDomain) && (host === projectsDomain || host.endsWith(`.${projectsDomain}`));
}

function routeHostRequest(deps: IHostDispatcherDeps, request: Request, host: string): Promise<Response> {
  const { cfg, db, devIdp, authRouter, apiGateway, platformHost } = deps;
  if (matchesHost(host, cfg.idpHost)) {
    return devIdp ? devIdp.fetch(request) : Promise.resolve(notFoundResponse());
  }
  if (matchesHost(host, cfg.authHost)) return authRouter.handle(request);
  if (matchesHost(host, cfg.apiHost)) return apiGateway.handle(request);
  if (matchesHost(host, cfg.cabinetHost) || matchesHost(host, cfg.platformDomain)) {
    return platformHost.serveCabinet(request);
  }
  if (isProjectsHost(host, cfg.projectsDomain)) return platformHost.handlePlatformRequest(request);
  return db.registryDb ? platformHost.handlePlatformRequest(request) : Promise.resolve(notFoundResponse());
}

function createHostDispatcher(deps: IHostDispatcherDeps): (rawRequest: Request) => Promise<Response> {
  const { cfg, db, loader, cluster, loopback, mutableObjects } = deps;
  return async (rawRequest: Request): Promise<Response> => {
    const request = normalizeExternalProto(rawRequest, cfg.scheme);
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === VPS_HEALTH_PATH) {
      const ready = await mutableObjects?.ready().then(() => true, () => false) ?? true;
      return Response.json(
        {
          ok: ready,
          mode: 'vps',
          devIdp: cfg.devIdpEnabled,
          mutableObjectsSql: Boolean(mutableObjects),
          codeStoreRevision: mutableObjects ? 2 : 0,
          nodeId: cluster.nodeId,
          cluster: {
            natsConfigured: cluster.natsConfigured,
            natsConnected: cluster.natsConnected,
          },
        },
        { status: ready ? 200 : 503, headers: { 'cache-control': 'no-store' } },
      );
    }
    if (url.pathname === VPS_CAPABILITY_PATH) {
      if (!isLoopbackCapabilityRequest(request, url)) {
        return Response.json(
          { error: 'Capability endpoint is restricted to loopback' },
          { status: 403, headers: { 'cache-control': 'no-store' } },
        );
      }
      return loader.handleCapabilityRequest(request);
    }
    if (url.pathname === VPS_TLS_ASK_PATH) {
      return handleVpsTlsAsk(request, { config: cfg, registryDb: db.registryDb });
    }
    return loopback.publicCodeIndex(request) ?? routeHostRequest(deps, request, url.hostname.toLowerCase());
  };
}

function createVpsLoader(options: {
  readonly env: IVpsEnv;
  readonly cfg: IVpsResolvedConfig;
  readonly runtime: IVpsRuntime;
  readonly publicReadFetch: (req: Request) => Promise<Response>;
}): EdgeRuntimeWorkerLoader {
  const { env, cfg, runtime, publicReadFetch } = options;
  return runtime.loader ?? new EdgeRuntimeWorkerLoader(runtime.edgeHost, {
    isolatesDir: env.EDGE_ISOLATES_DIR?.trim() || '/var/lib/mosetta/isolates',
    maxWarmIsolates: parsePositiveInt(env.EDGE_MAX_WARM_ISOLATES, 64),
    capHost: env.EGRESS_HOST,
    capPort: egressPort(env.EGRESS_PORT ?? env.EDGE_EGRESS_PORT, parsePositiveInt(env.PORT, 9000)),
    now: runtime.now,
    publicReadOrigins: [cfg.codeOrigin, cfg.cdnOrigin].filter(Boolean),
    publicReadFetch,
  });
}

function createIdentityConsumerEnv(
  env: IVpsEnv,
  cfg: IVpsResolvedConfig,
  authFetcher: IHttpFetcher,
): IIdentityConsumerEnv {
  return {
    IDENTITY_ISSUER: cfg.authOrigin || undefined,
    IDENTITY_AUDIENCE: env.IDENTITY_AUDIENCE?.trim() || 'mosetta',
    AUTHORIZATION_TTL_MS: env.AUTHORIZATION_TTL_MS,
    IDENTITY_INTERNAL_SECRET: cfg.internalSecret,
    IDENTITY_AUTHORITY: authFetcher,
  };
}

/**
 * Creates the unified multi-host VPS request handler for `supabase/edge-runtime`.
 *
 * Routes:
 * - `GET /__mosetta_vps_health__`: liveness + mode probe
 * - `/__mosetta_vps_cap__`: loopback-only capability bridge for dynamic user isolates
 * - `/__mosetta_vps_tls_ask__`: internal Caddy `on_demand_tls` domain approval endpoint
 * - `idp.<PLATFORM_DOMAIN>`: opt-in local Dev OIDC IdP (strictly gated by `DEV_IDP_ENABLED === '1'`)
 * - `auth.<PLATFORM_DOMAIN>`: `@mosetta/auth-service` (`AuthServiceHttp`)
 * - `api.<PLATFORM_DOMAIN>`: `@mosetta/host-platform` API gateway + `@mosetta/mcp`
 * - `platform.<PLATFORM_DOMAIN>` / `<PLATFORM_DOMAIN>`: cabinet & front-door host
 * - `*.<PROJECTS_DOMAIN>`, `<PROJECTS_DOMAIN>`, and verified custom domains: shared multi-tenant platform host
 */
export function createVpsMainHandler(env: IVpsEnv, runtime: IVpsRuntime = {}): TVpsMainHandler {
  const cfg = resolveVpsConfig(env);
  const providers = resolveVpsProviders(cfg);
  const baseFetch = runtime.fetchImpl ?? fetch.bind(globalThis);
  const nowFn = runtime.now ?? Date.now;
  const devIdp = createOptionalDevIdp(cfg, runtime.now);
  const db = new VpsDatabaseRegistry({ config: cfg, runtime, mediaProfile: providers.mediaProfile, baseFetch, now: nowFn });
  const mutableObjects = VpsMutableObjects.configured(cfg, db.strongRegistryDb, { fetch: baseFetch, now: nowFn });
  const loopback = new VpsInternalLoopback({ config: cfg, baseFetch, now: nowFn, devIdp, mutableObjects });
  const loader = createVpsLoader({ env, cfg, runtime, publicReadFetch: loopback.publicReadFetch });

  const cluster = new VpsClusterCoordinator({
    env,
    registryDb: db.registryDb,
    cacheScopeKey: 'vps',
    rateLimiter: runtime.rateLimiter,
    webSocketFactory: runtime.natsWebSocketFactory,
    now: runtime.now,
  });

  // Forward-declared in-process fetchers so auth <-> platform <-> api avoid extra TCP/TLS hops.
  let authRouterRef!: VpsAuthRouter;
  let apiGatewayRef!: VpsApiGateway;
  let platformHostRef!: VpsPlatformHost;

  const authFetcher: IHttpFetcher = { fetch: (req) => authRouterRef.handle(req) };
  const apiFetcher: IHttpFetcher = { fetch: (req) => apiGatewayRef.handle(req) };
  const platformFetcher: IHttpFetcher = { fetch: (req) => platformHostRef.handlePlatformRequest(req) };
  const identityConsumerEnv = createIdentityConsumerEnv(env, cfg, authFetcher);
  const shared = { config: cfg, providers, db, loader, identityConsumerEnv };

  const authorities = new VpsPlatformAuthorities({
    ...shared,
    projectPurge: {
      destroyProjectDatabases: db.destroyProjectDatabases,
      storeFetch: loopback.rawStoreFetch,
      purgeCode: (id) => apiGatewayRef.purgeCode(id, loopback.rawStoreFetch, mutableObjects),
      waitUntil: runtime.waitUntil,
    },
    rateLimiter: cluster.rateLimiter,
    onPublicProjectInvalidated: cluster.onPublicProjectInvalidated,
    apiFetcher,
    fetchImpl: loopback.fetch,
  });

  const authRouter = new VpsAuthRouter({
    config: cfg,
    devIdp,
    registryDb: db.strongRegistryDb,
    platformFetcher,
    fetchImpl: loopback.fetch,
    now: runtime.now,
  });
  authRouterRef = authRouter;

  const apiGateway = new VpsApiGateway({
    ...shared,
    publicReadFetch: loopback.publicReadFetch,
    platformFetcher,
    baseFetch,
    storeFetch: loopback.fetch,
    bindingInventory: mutableObjects?.bindingInventory,
    getPlatformCtx: () => platformHostRef.platformCtx,
  });
  apiGatewayRef = apiGateway;

  const responseCache = createVpsResponseCache(env, runtime, parsePositiveInt);
  const platformHost = new VpsPlatformHost({
    ...shared,
    authorities,
    apiGateway,
    platformFetcher,
    fetchImpl: loopback.fetch,
    responseCache,
    waitUntil: runtime.waitUntil,
  });
  platformHostRef = platformHost;

  const handler = createHostDispatcher({ cfg, db, loader, cluster, devIdp, authRouter, apiGateway, platformHost, loopback, mutableObjects });
  loopback.setDispatch(handler);
  const stopMediaMaintenance = db.s3MediaBackend ? scheduleMediaMaintenance(authorities.mediaRuntimeOf) : undefined;

  return Object.assign(handler, {
    loader,
    devIdp,
    internalFetch: loopback.fetch,
    dispose: () => {
      stopMediaMaintenance?.();
      cluster.dispose();
      loader.dispose();
    },
  });
}
