import type { IIdentityConsumerEnv } from '@mosetta/auth-service';
import { IdentityHostAccess } from '@mosetta/auth-service/consumer';
import type { IRootSourceAdmission } from '@mosetta/host-platform/bridges';
import { closedTo } from '@mosetta/host-platform/host';
import type { IHttpFetcher } from '@mosetta/host-platform/internal';
import {
  HostRunnerCache,
  handleHostCallerOutbound,
  platformSourcePoliciesOf,
  portableProjectConfigOf,
  serveDedicatedProject,
} from '@mosetta/host-platform/wiring';
import type { IPortableProjectEnv } from '@mosetta/host-platform/wiring';
import { HostMediaBridge } from '@mosetta/media';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IResponseCache } from '@mosetta/server/types';
import { VPS_CLIENT_IP_HEADER, caddyClientIp } from './clientIp';
import type { EdgeRuntimeWorkerLoader } from './edgeRuntimeLoader';
import { createVpsHostContext, createVpsHostExports } from './exportsBridge';
import type { IVpsHostExportsOptions } from './exportsBridge';
import { vpsDatabaseGrant } from './vpsDatabaseRegistry';
import type { VpsDatabaseRegistry } from './vpsDatabaseRegistry';
import { hostIdentityDiscoveryFor, normalizeHostname, optStr } from './vpsEnvConfig';
import type { IVpsResolvedConfig } from './vpsEnvConfig';
import type { VpsPlatformAuthorities } from './vpsPlatformAuthorities';
import type { IVpsProviderStrings } from './vpsProviders';

export interface IVpsCabinetHostOptions {
  readonly config: IVpsResolvedConfig;
  readonly providers: IVpsProviderStrings;
  readonly db: VpsDatabaseRegistry;
  readonly loader: EdgeRuntimeWorkerLoader;
  readonly authorities: VpsPlatformAuthorities;
  readonly platformFetcher: IHttpFetcher;
  readonly identityConsumerEnv: IIdentityConsumerEnv;
  readonly baseExports: IVpsHostExportsOptions;
  readonly responseCache?: IResponseCache | null;
  readonly waitUntil?: (work: Promise<unknown>) => void;
}

/** Handles `platform.<PLATFORM_DOMAIN>` and apex `<PLATFORM_DOMAIN>` cabinet/front-door requests. */
export class VpsCabinetHost {
  readonly cabinetCtx: IHostContext;

  private readonly opts: IVpsCabinetHostOptions;

  private readonly runnerCache: HostRunnerCache;

  constructor(options: IVpsCabinetHostOptions) {
    this.opts = options;
    this.runnerCache = new HostRunnerCache(options.baseExports.storeFetch?.());
    this.cabinetCtx = createVpsHostContext(
      createVpsHostExports({
        ...options.baseExports,
        callerOutbound: (req, props) => handleHostCallerOutbound(
          req,
          props,
          (forwarded, content) => this.serve(forwarded, content),
          { clientIpHeader: VPS_CLIENT_IP_HEADER, onError: (error) => IdentityHostAccess.failure(error) },
        ),
      }),
      options.waitUntil,
    );
  }

  readonly serve = async (request: Request, contentSource?: IRootSourceAdmission): Promise<Response> => {
    const { config: cfg, db, identityConsumerEnv } = this.opts;
    const cabinetId = await db.resolveCabinetProjectId();
    const cabinetEnv = this.buildCabinetEnv(cabinetId);
    const closed = closedTo(request, cabinetEnv.ALLOWED_IPS, caddyClientIp);
    if (closed) return closed;

    return serveDedicatedProject(request, {
      env: cabinetEnv,
      ctx: this.cabinetCtx,
      contentSource,
      config: () => portableProjectConfigOf(cabinetEnv, {
        registryDb: db.registryDb,
        databaseGrant: vpsDatabaseGrant,
        clientIp: caddyClientIp,
      }),
      runner: (config) => this.runnerCache.get(config, this.opts.responseCache ?? null),
      identityDiscovery: (req) => hostIdentityDiscoveryFor(req, cfg.authOrigin, cfg.allowInsecure),
      createIdentity: (req, config) => (cfg.authOrigin
        ? new IdentityHostAccess(req, config.projectId ?? 'site', identityConsumerEnv, { editPages: config.editPages })
        : null),
      createMediaFetch: (...args) => {
        const [projectId, origin, identity, binding, previewSecret, source] = args;
        return new HostMediaBridge({ projectId, origin, identity, binding, previewSecret, source }).handler();
      },
      onError: (error) => IdentityHostAccess.failure(error),
    });
  };

  private buildCabinetEnv(cabinetId: string | undefined): IPortableProjectEnv {
    const { config: cfg, providers, loader, authorities, platformFetcher } = this.opts;
    const { env } = cfg;
    const configuredSite = env.CABINET_SITE === `cabinet.${cfg.projectsDomain}` ? undefined : env.CABINET_SITE;
    const cabinetSite = normalizeHostname(configuredSite, cfg.projectsDomain ? `platform.${cfg.projectsDomain}` : '');
    const landingSite = normalizeHostname(env.LANDING_SITE, cfg.projectsDomain ? `landing.${cfg.projectsDomain}` : '');
    const platformHost = cfg.projectsDomain || cfg.platformDomain || 'platform.internal';
    return {
      ALLOWED_IPS: env.ALLOWED_IPS,
      PROJECT_ID: cabinetId,
      CABINET_PROJECT: cabinetId,
      CABINET_ORIGIN: optStr(cfg.cabinetOrigin),
      CABINET_SITE: optStr(cabinetSite),
      FRONT_HOST: optStr(cfg.platformDomain),
      LANDING_SITE: optStr(landingSite),
      TEMPLATE_PROJECT: cfg.templateData.templateSubdomain,
      NEWCOMER_PROJECT_LIMIT: String(cfg.templateData.newcomerLimit),
      PLATFORM: platformFetcher,
      PLATFORM_ORIGIN: `${cfg.scheme}://${platformHost}`,
      PLATFORM_PROVIDERS: providers.platformProvidersRaw,
      PROJECTS_DOMAIN: optStr(cfg.projectsDomain),
      PLATFORM_DOMAIN: optStr(cfg.platformDomain),
      PUBLIC_ORIGIN: optStr(cfg.cabinetOrigin),
      AUTH_ORIGIN: optStr(cfg.authOrigin),
      IDENTITY_ISSUER: optStr(cfg.authOrigin),
      IDENTITY_INTERNAL_SECRET: cfg.internalSecret,
      ROOT_SOURCE_POLICIES: platformSourcePoliciesOf(authorities.platformEnvOf()),
      SESSION_SECRET: optStr(env.PREVIEW_SIGNING_KEY) ?? optStr(env.COOKIE_SIGNING_KEY),
      SECRETS_KEY: env.SECRETS_KEY,
      EDIT_PAGES: env.EDIT_PAGES,
      LOADER: loader,
    };
  }
}
