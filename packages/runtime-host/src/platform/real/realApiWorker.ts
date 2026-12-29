import {
  IdentityApiAccess,
  apiIdentityDiscovery,
  identityConsumerConfigOf,
  identityVerifierOf,
} from '@mosetta/auth-service';
import { codeIoFetch, rootCodeIoRuntime } from '@mosetta/host-platform/authorities';
import type { IHttpFetcher } from '@mosetta/host-platform/internal';
import { HttpBuildCoordinator } from '@mosetta/host-platform/platform';
import {
  apiIdentitySettingsOf,
  createApiCodeReach,
  createApiReady,
  createApiSiteReach,
  portableApiCodeIoConfigOf,
  portableApiConfigOf,
  portableApiMigrationTargetOf,
  portableProjectConfigOf,
  projectSecretsOf,
  serveApiGateway,
} from '@mosetta/host-platform/wiring';
import type { IPortableApiEnv } from '@mosetta/host-platform/wiring';
import {
  CODE_INSTRUCTIONS,
  MCP_PATH,
  MEMORY_INSTRUCTIONS,
  McpCodeToolset,
  McpContentToolset,
  McpMemoryToolset,
  McpPaletteToolset,
  McpProtocolServer,
  McpSiteCaller,
  SERVER_INSTRUCTIONS,
} from '@mosetta/mcp';
import type { TDatabaseGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IWorkerLoader } from '@mosetta/server/types';
import { SqlRegistry } from '@mosetta/tenancy';
import { createNativeInvokeFetcher, createNativeSqlDatabase } from '../sqlAdapter';
import { createNativeHostContext, createNativeLoopbackFetch, handleNativeCapabilityRequest } from './nativeHostContext';
import type { INativeHostExportsOptions } from './nativeHostContext';
import { NativeWorkerLoader } from './nativeLoader';
import { resolveNativeProviders } from './nativeProviders';
import type { INativeProviderStrings } from './nativeProviders';
import {
  createIdentityConsumerEnv,
  createNativeDatabaseRpc,
  loadNativeRealConfig,
  nativeClientIp,
  optStr,
  strOr,
} from './nativeTypes';
import type { INativeRealConfig, INativeRealEnv } from './nativeTypes';

const CLIENT_IP_HEADER = 'x-real-ip';
type TServeMcpArgs = Parameters<NonNullable<Parameters<typeof serveApiGateway>[1]['serveMcp']>>;

function brokerTransport(baseUrl: string, token: string | undefined, send: typeof fetch): typeof fetch {
  if (!token) return send;
  const origin = new URL(baseUrl).origin;
  return (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const valid = request.method === 'GET'
      ? url.pathname === '/ping'
      : request.method === 'POST' && ['/build', '/build-sources'].includes(url.pathname);
    if (url.origin !== origin || !valid || url.search || url.hash) {
      return Promise.resolve(new Response(null, { status: 403 }));
    }
    request.headers.set('authorization', `Bearer ${token}`);
    return send(request, { redirect: 'error' });
  };
}

function nativeDatabaseGrant(projectId: string, ctx?: IHostContext): TDatabaseGrant | undefined {
  const entrypoint = ctx?.exports?.DatabaseCapability as
    ((options: { readonly props: { readonly project: string } }) => unknown) | undefined;
  if (typeof entrypoint !== 'function' || !projectId) return undefined;
  return () => entrypoint({ props: { project: projectId } });
}

let cachedCfg: INativeRealConfig | null = null;
let cachedCabinetId: { readonly value: string | undefined; readonly at: number } | null = null;

async function resolveCabinetId(cfg: INativeRealConfig, env: INativeRealEnv): Promise<string | undefined> {
  if (cfg.raw.CABINET_PROJECT) return cfg.raw.CABINET_PROJECT;
  const now = Date.now();
  if (cachedCabinetId && now - cachedCabinetId.at < 10_000) return cachedCabinetId.value;
  try {
    const registryDb = createNativeSqlDatabase(env.DATABASE.open('registry'));
    const found = await new SqlRegistry(registryDb).bySubdomain('platform');
    const id = found?.status === 'active' && found.ready === true ? found.id : undefined;
    cachedCabinetId = { value: id, at: now };
    return id;
  } catch {
    // fallback: transient registry lookup failure defers cabinet discovery
    return undefined;
  }
}

function buildApiEnv(opts: {
  readonly cfg: INativeRealConfig;
  readonly providers: INativeProviderStrings;
  readonly cabinetId: string | undefined;
  readonly platformFetcher: IHttpFetcher;
  readonly loader: IWorkerLoader | undefined;
}): IPortableApiEnv {
  const { cfg, providers, cabinetId, platformFetcher, loader } = opts;
  const { raw } = cfg;
  const platformHost = cfg.projectsDomain || cfg.platformDomain || 'platform.internal';
  return {
    PROVIDERS: providers.apiProvidersRaw,
    PUBLISH_TARGETS: providers.publishTargetsRaw,
    PLATFORM_CODE: `${cfg.codeOrigin}/projects/platform/`,
    PLATFORM: platformFetcher,
    PLATFORM_ORIGIN: `${cfg.scheme}://${platformHost}`,
    PROJECTS_DOMAIN: optStr(cfg.projectsDomain),
    PLATFORM_DOMAIN: optStr(cfg.platformDomain),
    CABINET_PROJECT: cabinetId,
    CABINET_ORIGIN: optStr(cfg.cabinetOrigin),
    OPERATOR_PERMISSION: raw.OPERATOR_PERMISSION === '@mosetta/cabinet.operate'
      ? '@mosetta/platform.operate'
      : optStr(raw.OPERATOR_PERMISSION),
    SOURCE_MAP_TOKEN: optStr(raw.SOURCE_MAP_TOKEN),
    PALETTE_FRAMEWORK_VERSION: optStr(raw.PALETTE_FRAMEWORK_VERSION),
    BUILDER_VERSION: strOr(raw.BUILDER_VERSION, '0.0.14'),
    NPM_REGISTRY: optStr(raw.NPM_REGISTRY),
    ROOT_SOURCE_MODE: strOr(raw.ROOT_SOURCE_MODE, 'origin'),
    IDENTITY_ISSUER: optStr(cfg.authOrigin),
    IDENTITY_INTERNAL_SECRET: cfg.internalSecret,
    ALLOWED_IPS: raw.ALLOWED_IPS,
    SCREENSHOT_SERVICE_URL: optStr(raw.SCREENSHOT_SERVICE_URL),
    SCREENSHOT_SERVICE_TOKEN: optStr(raw.SCREENSHOT_SERVICE_TOKEN),
    LOADER: loader,
  };
}

function serveApiMcp(cfg: INativeRealConfig, loopbackFetch: typeof fetch, args: TServeMcpArgs): Promise<Response> {
  const [req, ready, identity, eventCtx] = args;
  const { sites, editorContent } = ready;
  if (!sites || !editorContent) {
    return Promise.resolve(new Response('mosetta API: sites reach is not configured', { status: 503 }));
  }
  return new McpProtocolServer({
    name: 'mosetta',
    version: '0.1.0',
    instructions: `${SERVER_INSTRUCTIONS}\n\n${CODE_INSTRUCTIONS}\n\n${MEMORY_INSTRUCTIONS}`,
    authenticate: () => identity.person(),
    tools: (caller, toolReq) => {
      const reachOpts = { clientIp: nativeClientIp, clientIpHeader: CLIENT_IP_HEADER, scheme: cfg.scheme };
      const site = { ...createApiSiteReach(sites, editorContent, toolReq, identity, reachOpts), publicFetch: loopbackFetch };
      const codeReach = createApiCodeReach(ready, sites, site, eventCtx, identity, new URL(toolReq.url).origin, reachOpts);
      return {
        palettes: new McpPaletteToolset(site, caller, cfg.scheme),
        tools: [
          ...McpContentToolset.forReach(site, caller, {}).tools(),
          ...new McpCodeToolset(codeReach, caller).tools(),
          ...new McpMemoryToolset(new McpSiteCaller(site, caller, {}).asCallback(), site.contentModule).tools(),
        ],
      };
    },
  }).serve(req);
}

/**
 * Production `sys:api` worker bundle for standalone `mosetta-rt serve`.
 * Runs real `@mosetta/host-platform` API Gateway + `@mosetta/mcp` over native SQLite and storage.
 */
export async function handleRealApiRequest(request: Request, env: INativeRealEnv): Promise<Response> {
  const cfg = cachedCfg ?? (cachedCfg = await loadNativeRealConfig(env.SECRETS));
  const providers = resolveNativeProviders(cfg);
  const registryBinding = env.DATABASE.open('registry');
  const registryDb = createNativeSqlDatabase(registryBinding);
  const registryRpc = createNativeDatabaseRpc(registryBinding);
  const cabinetId = await resolveCabinetId(cfg, env);
  const loopbackFetch = createNativeLoopbackFetch(cfg, env.STORE, env.INVOKE);
  const identityConsumerEnv = createIdentityConsumerEnv(cfg, createNativeInvokeFetcher(env.INVOKE, 'sys:auth'));
  const apiEnv = buildApiEnv({
    cfg,
    providers,
    cabinetId,
    platformFetcher: createNativeInvokeFetcher(env.INVOKE, 'sys:platform'),
    loader: env.LOADER ? new NativeWorkerLoader(env.LOADER) : undefined,
  });
  const apiProjectConfig = portableProjectConfigOf(apiEnv, { registryDb, databaseGrant: nativeDatabaseGrant, clientIp: nativeClientIp });
  const builderUrl = optStr(cfg.raw.BUILDER_URL);
  const apiConfig = portableApiConfigOf(apiEnv, {
    project: apiProjectConfig,
    registryDb,
    storeFetch: loopbackFetch,
    allowHttpLocalIssuer: cfg.allowInsecure,
    builder: builderUrl
      ? {
        version: strOr(cfg.raw.BUILDER_VERSION, '0.0.14'),
        coordinator: () => new HttpBuildCoordinator({
          baseUrl: builderUrl,
          fetchImpl: brokerTransport(builderUrl, cfg.raw.MOSETTA_BUILDER_TOKEN, globalThis.fetch.bind(globalThis)),
        }),
      }
      : null,
  });
  const codeIoConfigOf = () => portableApiCodeIoConfigOf({
    env: apiEnv,
    database: registryDb,
    configured: apiConfig,
    rawProjectProviders: apiProjectConfig.providers,
    verifier: identityVerifierOf(identityConsumerEnv),
    ttlMs: identityConsumerConfigOf(identityConsumerEnv).ttlMs,
  });
  const apiExports: INativeHostExportsOptions = {
    codeIo: (req, props) => codeIoFetch(req, (opts) => rootCodeIoRuntime(codeIoConfigOf(), props, opts), loopbackFetch),
    storeFetch: loopbackFetch,
    projectDatabase: (projectId) => createNativeDatabaseRpc(env.DATABASE.open(`app_${projectId}`)),
    secrets: () => projectSecretsOf(registryDb, { SECRETS_KEY: cfg.secretsKey }),
    cabinetProjectId: () => cabinetId,
  };
  // Rust matches the descriptor issued to this invocation before dispatching the capability.
  if (new URL(request.url).pathname.startsWith('/__mosetta_rt_cap__/')) {
    if (request.url !== 'https://cap.internal/__mosetta_rt_cap__/fetcher'
      || request.headers.get('x-mosetta-cap-kind') !== 'CodeIo') return new Response('Forbidden', { status: 403 });
    return handleNativeCapabilityRequest(request, apiExports);
  }
  const apiCtx = createNativeHostContext(apiExports);

  return serveApiGateway(request, {
    env: apiEnv,
    ctx: apiCtx,
    clientIp: nativeClientIp,
    clientIpHeader: CLIENT_IP_HEADER,
    scheme: cfg.scheme,
    identityDiscovery: (req) => apiIdentityDiscovery(req, apiIdentitySettingsOf(apiEnv, { allowHttpLocal: cfg.allowInsecure }).issuer),
    migrationTarget: () => portableApiMigrationTargetOf(apiEnv, () => registryRpc),
    createIdentity: (req, domain) => new IdentityApiAccess(req, identityConsumerEnv, { projectsDomain: domain }),
    readyOf: () => createApiReady(apiConfig, codeIoConfigOf, (base) => McpSiteCaller.latestEditorContent(base, loopbackFetch)),
    mcpPath: MCP_PATH,
    serveMcp: (...args) => serveApiMcp(cfg, loopbackFetch, args),
  });
}

export default {
  fetch(request: Request, env: INativeRealEnv): Promise<Response> {
    return handleRealApiRequest(request, env);
  },
};
