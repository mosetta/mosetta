import { purgeRetiredCode } from '@mosetta/host-platform';
import type { IGcBindingInventory } from '@mosetta/host-platform';
import { vpsPublicFetch } from './publicFetch';
import {
  IdentityApiAccess,
  apiIdentityDiscovery,
  identityConsumerConfigOf,
  identityVerifierOf,
} from '@mosetta/auth-service';
import type { IIdentityConsumerEnv } from '@mosetta/auth-service';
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
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IWorkerLoader } from '@mosetta/server/types';
import { VPS_CLIENT_IP_HEADER, caddyClientIp } from './clientIp';
import { vpsDatabaseGrant } from './vpsDatabaseRegistry';
import type { VpsDatabaseRegistry } from './vpsDatabaseRegistry';
import { optStr, strOr } from './vpsEnvConfig';
import type { IVpsResolvedConfig } from './vpsEnvConfig';
import type { IVpsProviderStrings } from './vpsProviders';
import type { VpsMutableObjects } from './vpsMutableObjects';

// Only the host attaches the private credential, after validating the exact broker target.
export function brokerTransport(baseUrl: string, token: string | undefined, send: typeof fetch): typeof fetch {
  if (!token) return send;
  const origin = new URL(baseUrl).origin;
  return (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const valid = request.method === 'GET' ? url.pathname === '/ping'
      : request.method === 'POST' && ['/build', '/build-sources'].includes(url.pathname);
    if (url.origin !== origin || !valid || url.search || url.hash) return Promise.resolve(new Response(null, { status: 403 }));
    request.headers.set('authorization', 'Bearer ' + token);
    return send(request, { redirect: 'error' });
  };
}

export interface IVpsApiGatewayOptions {
  readonly config: IVpsResolvedConfig;
  readonly providers: IVpsProviderStrings;
  readonly db: VpsDatabaseRegistry;
  readonly loader: IWorkerLoader;
  readonly platformFetcher: IHttpFetcher;
  readonly identityConsumerEnv: IIdentityConsumerEnv;
  readonly baseFetch: typeof fetch;
  readonly storeFetch?: typeof fetch;
  readonly bindingInventory?: () => Promise<IGcBindingInventory>;
  readonly publicFetch?: (request: Request) => Promise<Response>;
  readonly publicReadFetch?: (request: Request) => Promise<Response>;
  readonly getPlatformCtx: () => IHostContext;
}

type TServeMcpArgs = Parameters<NonNullable<Parameters<typeof serveApiGateway>[1]['serveMcp']>>;

/** Handles `api.<PLATFORM_DOMAIN>` requests via `@mosetta/host-platform` API gateway and `@mosetta/mcp`. */
export class VpsApiGateway {
  private readonly opts: IVpsApiGatewayOptions;

  constructor(options: IVpsApiGatewayOptions) {
    this.opts = options;
  }

  apiEnvOf(): IPortableApiEnv {
    const { config: cfg, providers, db, loader, platformFetcher } = this.opts;
    const { env } = cfg;
    const platformHost = cfg.projectsDomain || cfg.platformDomain || 'platform.internal';
    return {
      PROVIDERS: providers.apiProvidersRaw,
      PUBLISH_TARGETS: providers.publishTargetsRaw,
      PLATFORM_CODE: optStr(cfg.platformCodeBase),
      PLATFORM: platformFetcher,
      PLATFORM_ORIGIN: `${cfg.scheme}://${platformHost}`,
      PROJECTS_DOMAIN: optStr(cfg.projectsDomain),
      PLATFORM_DOMAIN: optStr(cfg.platformDomain),
      CABINET_PROJECT: db.currentCabinetProjectIdSync(),
      CABINET_ORIGIN: optStr(cfg.cabinetOrigin),
      OPERATOR_PERMISSION: env.OPERATOR_PERMISSION === '@mosetta/cabinet.operate' ? '@mosetta/platform.operate' : optStr(env.OPERATOR_PERMISSION),
      SOURCE_MAP_TOKEN: optStr(env.SOURCE_MAP_TOKEN),
      PALETTE_FRAMEWORK_VERSION: optStr(env.PALETTE_FRAMEWORK_VERSION),
      BUILDER_VERSION: strOr(env.BUILDER_VERSION, '0.0.14'),
      NPM_REGISTRY: optStr(env.NPM_REGISTRY),
      ROOT_SOURCE_MODE: strOr(env.ROOT_SOURCE_MODE, 'origin'),
      IDENTITY_ISSUER: optStr(cfg.authOrigin),
      IDENTITY_INTERNAL_SECRET: cfg.internalSecret,
      ALLOWED_IPS: env.ALLOWED_IPS,
      SCREENSHOT_SERVICE_URL: optStr(env.SCREENSHOT_SERVICE_URL),
      SCREENSHOT_SERVICE_TOKEN: optStr(env.SCREENSHOT_SERVICE_TOKEN),
      CLOUDFLARE_API_TOKEN: optStr(env.CLOUDFLARE_API_TOKEN),
      CLOUDFLARE_ACCOUNT_ID: optStr(env.CLOUDFLARE_ACCOUNT_ID),
      LOADER: loader,
    };
  }

  apiProjectConfigOf(): ReturnType<typeof portableProjectConfigOf> {
    return portableProjectConfigOf(this.apiEnvOf(), {
      registryDb: this.opts.db.strongRegistryDb,
      databaseGrant: vpsDatabaseGrant,
      clientIp: caddyClientIp,
    });
  }

  apiConfigOf(): ReturnType<typeof portableApiConfigOf> {
    const { config: cfg, db, baseFetch } = this.opts;
    const builderUrl = cfg.env.BUILDER_URL?.trim();
    const builderVersion = cfg.env.BUILDER_VERSION?.trim() || '0.0.14';
    return portableApiConfigOf(this.apiEnvOf(), {
      project: this.apiProjectConfigOf(),
      registryDb: db.strongRegistryDb,
      storeFetch: this.opts.storeFetch,
      allowHttpLocalIssuer: cfg.allowInsecure,
      builder: builderUrl
        ? {
          version: builderVersion,
          coordinator: () => new HttpBuildCoordinator({
            baseUrl: builderUrl,
            fetchImpl: brokerTransport(builderUrl, cfg.env.MOSETTA_BUILDER_TOKEN, baseFetch),
          }),
        }
        : null,
    });
  }

  readonly apiCodeIoConfigOf = (): ReturnType<typeof portableApiCodeIoConfigOf> => {
    const { db, identityConsumerEnv } = this.opts;
    const config = portableApiCodeIoConfigOf({
      env: this.apiEnvOf(),
      database: db.strongRegistryDb,
      configured: this.apiConfigOf(),
      rawProjectProviders: this.apiProjectConfigOf().providers,
      verifier: identityVerifierOf(identityConsumerEnv),
      ttlMs: identityConsumerConfigOf(identityConsumerEnv).ttlMs,
    });
    return { ...config, bindingInventory: this.opts.bindingInventory };
  };

  async purgeCode(projectId: string, storeFetch: typeof fetch, mutable?: VpsMutableObjects): Promise<void> {
    const config = { ...this.apiCodeIoConfigOf(), storeFetch, bindingInventory: undefined };
    const purge = () => purgeRetiredCode(config, projectId);
    if (mutable) return mutable.purgeRetiredProject(projectId, purge);
    await purge();
  }

  readonly handle = async (request: Request): Promise<Response> => {
    const { config: cfg, db, identityConsumerEnv } = this.opts;
    await db.resolveCabinetProjectId();
    const apiEnv = this.apiEnvOf();
    return serveApiGateway(request, {
      env: apiEnv,
      ctx: this.opts.getPlatformCtx(),
      clientIp: caddyClientIp,
      clientIpHeader: VPS_CLIENT_IP_HEADER,
      scheme: cfg.scheme,
      identityDiscovery: (req) => apiIdentityDiscovery(
        req,
        apiIdentitySettingsOf(apiEnv, { allowHttpLocal: cfg.allowInsecure }).issuer,
      ),
      migrationTarget: () => portableApiMigrationTargetOf(
        apiEnv,
        db.registryRpc ? () => db.registryRpc! : null,
      ),
      createIdentity: (req, domain) => new IdentityApiAccess(req, identityConsumerEnv, { projectsDomain: domain }),
      readyOf: () => createApiReady(this.apiConfigOf(), this.apiCodeIoConfigOf, McpSiteCaller.latestEditorContent),
      mcpPath: MCP_PATH,
      serveMcp: (...args: TServeMcpArgs) => this.handleMcp(args),
    });
  };

  private handleMcp(args: TServeMcpArgs): Promise<Response> {
    const [req, ready, identity, eventCtx] = args;
    const { sites, editorContent } = ready;
    if (!sites || !editorContent) {
      return Promise.resolve(new Response('mosetta API: sites reach is not configured', { status: 503 }));
    }
    const { scheme } = this.opts.config;
    return new McpProtocolServer({
      name: 'mosetta',
      version: '0.1.0',
      instructions: `${SERVER_INSTRUCTIONS}\n\n${CODE_INSTRUCTIONS}\n\n${MEMORY_INSTRUCTIONS}`,
      authenticate: () => identity.person(),
      tools: (caller, toolReq) => {
        const reachOpts = { clientIp: caddyClientIp, clientIpHeader: VPS_CLIENT_IP_HEADER, scheme };
        const outbound = vpsPublicFetch(this.opts.config, this.opts.publicReadFetch, this.opts.publicFetch);
        const publicFetch: typeof fetch = (input, init) => outbound(new Request(input, init));
        const site = { ...createApiSiteReach(sites, editorContent, toolReq, identity, reachOpts), publicFetch };
        const codeReach = createApiCodeReach(
          ready,
          sites,
          site,
          eventCtx,
          identity,
          new URL(toolReq.url).origin,
          reachOpts,
        );
        return {
          palettes: new McpPaletteToolset(site, caller, scheme),
          tools: [
            ...McpContentToolset.forReach(site, caller, {}).tools(),
            ...new McpCodeToolset(codeReach, caller).tools(),
            ...new McpMemoryToolset(new McpSiteCaller(site, caller, {}).asCallback(), site.contentModule).tools(),
          ],
        };
      },
    }).serve(req);
  }
}
