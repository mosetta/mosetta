import { identityConsumerOf } from '@mosetta/auth-service';
import type { IIdentityConsumerEnv } from '@mosetta/auth-service';
import { IdentityHostAccess } from '@mosetta/auth-service/consumer';
import { Errors } from '@mosetta/core';
import {
  codeIoFetch,
  personalPlatformRuntimeOf,
  portablePersonalMemoryFetch,
  rootCodeIoRuntime,
} from '@mosetta/host-platform/authorities';
import type { IRootSourceAdmission } from '@mosetta/host-platform/bridges';
import { platformAuthorityFetch } from '@mosetta/host-platform/host';
import type { IHttpFetcher } from '@mosetta/host-platform/internal';
import {
  PlatformRunnerPool,
  handlePlatformCallerOutbound,
  handlePlatformPreviewRead,
  handlePlatformResourceReadInvocation,
  platformAddressListOf,
  platformInternalSecretOf,
  platformPreviewKeyOf,
  platformSourcePoliciesOf,
  portablePlatformContentFor,
  portablePlatformProjectMemoryFor,
  portablePlatformSiteIconFor,
  servePlatformProject,
  servePlatformRequest,
} from '@mosetta/host-platform/wiring';
import type { IPrivateServiceAdmission } from '@mosetta/host-platform/wiring';
import { IdentityError } from '@mosetta/identity';
import { HostMediaBridge, MediaAuthorityServer } from '@mosetta/media';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IResponseCache, IWorkerLoader } from '@mosetta/server/types';
import {
  SERVICE_IO_INTERNAL_MIGRATIONS,
  SERVICE_TECHNICAL_INTERNAL_MIGRATIONS,
  createPlatformServiceHostRuntime,
  serviceCallbackFetch,
  serviceInvocationFetch,
} from '@mosetta/services';
import type { IServiceHostRuntime } from '@mosetta/services';
import { VPS_CLIENT_IP_HEADER, caddyClientIp } from './clientIp';
import { createVpsHostContext, createVpsHostExports } from './exportsBridge';
import type { IVpsHostExportsOptions } from './exportsBridge';
import type { VpsApiGateway } from './vpsApiGateway';
import { VpsFailureProfile } from './vpsFailureProfile';
import { VpsCabinetHost } from './vpsCabinetHost';
import { vpsDatabaseGrant } from './vpsDatabaseRegistry';
import type { VpsDatabaseRegistry } from './vpsDatabaseRegistry';
import { hostIdentityDiscoveryFor } from './vpsEnvConfig';
import type { IVpsResolvedConfig } from './vpsEnvConfig';
import type { VpsPlatformAuthorities } from './vpsPlatformAuthorities';
import { buildPlatformServiceCall } from './vpsPlatformServices';
import type { TPlatformServiceCallArg } from './vpsPlatformServices';
import type { IVpsProviderStrings } from './vpsProviders';

export interface IVpsPlatformHostOptions {
  readonly config: IVpsResolvedConfig;
  readonly providers: IVpsProviderStrings;
  readonly db: VpsDatabaseRegistry;
  readonly loader: IWorkerLoader;
  readonly authorities: VpsPlatformAuthorities;
  readonly apiGateway: VpsApiGateway;
  readonly platformFetcher: IHttpFetcher;
  readonly identityConsumerEnv: IIdentityConsumerEnv;
  readonly fetchImpl: typeof fetch;
  readonly responseCache?: IResponseCache | null;
  readonly waitUntil?: (work: Promise<unknown>) => void;
}

type TCreateMediaFetchArgs = Parameters<NonNullable<Parameters<typeof servePlatformProject>[1]['createMediaFetch']>>;

/**
 * Coordinates the shared multi-tenant platform host (`*.<PROJECTS_DOMAIN>`) and delegates
 * cabinet/front-door requests (`platform.<PLATFORM_DOMAIN>` / `<PLATFORM_DOMAIN>`) to `VpsCabinetHost`.
 */
export class VpsPlatformHost {
  readonly platformCtx: IHostContext;

  readonly serveCabinet: (request: Request, contentSource?: IRootSourceAdmission) => Promise<Response>;

  private readonly opts: IVpsPlatformHostOptions;

  private readonly platformRunnerPool = new PlatformRunnerPool();

  constructor(options: IVpsPlatformHostOptions) {
    this.opts = options;
    const baseExports = this.buildBaseHostExportOptions();
    this.platformCtx = createVpsHostContext(
      createVpsHostExports({
        ...baseExports,
        callerOutbound: (req, props) => handlePlatformCallerOutbound(req, props, {
          platform: () => this.opts.authorities.platformConfigOf(),
          internalSecret: this.opts.config.internalSecret,
          scheme: this.opts.config.scheme,
          clientIpHeader: VPS_CLIENT_IP_HEADER,
          serveInner: (forwarded, contentSource) => this.servePlatform(forwarded, { contentSource }),
          onError: (error) => IdentityHostAccess.failure(error),
        }),
        codeIo: (req, props) => codeIoFetch(req, (opts) => rootCodeIoRuntime(this.opts.apiGateway.apiCodeIoConfigOf(), props, opts), options.fetchImpl),
        serviceInvocation: (req, props) => serviceInvocationFetch(req, {
          env: this.opts.identityConsumerEnv,
          ctx: this.platformCtx,
          props,
          runtime: this.serviceHostRuntimeOf(),
        }),
        serviceCallback: (req, props) => serviceCallbackFetch(req, {
          env: this.opts.identityConsumerEnv,
          ctx: this.platformCtx,
          props,
          runtime: this.serviceHostRuntimeOf(),
        }),
      }),
      options.waitUntil,
    );
    const cabinetHost = new VpsCabinetHost({
      config: options.config,
      providers: options.providers,
      db: options.db,
      loader: options.loader,
      authorities: options.authorities,
      platformFetcher: options.platformFetcher,
      identityConsumerEnv: options.identityConsumerEnv,
      baseExports,
      responseCache: options.responseCache,
      waitUntil: options.waitUntil,
    });
    this.serveCabinet = cabinetHost.serve;
  }

  readonly handlePlatformRequest = async (request: Request): Promise<Response> => {
    const { db, authorities, fetchImpl } = this.opts;
    await db.resolveCabinetProjectId();
    const pEnv = authorities.platformEnvOf();
    const profile = VpsFailureProfile.forRequest(request.method);
    const response = await servePlatformRequest(request, {
      projectPurge: authorities.projectPurge,
      cabinetProjectId: pEnv.CABINET_PROJECT,
      templateSubdomain: pEnv.ROOT_PROJECT_TEMPLATE?.templateSubdomain ?? 'template',
      internalSecret: platformInternalSecretOf(pEnv),
      allowedIps: platformAddressListOf(pEnv),
      previewKey: platformPreviewKeyOf(pEnv),
      clientIp: caddyClientIp,
      projectAuthorizationSource: authorities.projectAuthorizationSource,
      previewReadConfig: authorities.previewReadConfigOf,
      contentFetch: () => fetchImpl,
      internalHttp: authorities.platformInternalHttp,
      internalDatabase: db.openInternalDatabase,
      internalMigrations: [...SERVICE_IO_INTERNAL_MIGRATIONS, ...SERVICE_TECHNICAL_INTERNAL_MIGRATIONS],
      serveProject: (req, admitPreview) => this.servePlatform(req, { admitPreview }, profile),
      onError: (error) => IdentityHostAccess.failure(error),
    });
    profile?.finish(response);
    return response;
  };

  private buildBaseHostExportOptions(): IVpsHostExportsOptions {
    const { db, authorities, identityConsumerEnv, fetchImpl } = this.opts;
    return {
      storeFetch: () => fetchImpl,
      projectDatabase: db.openAppDatabase,
      secrets: authorities.secretsOf,
      cabinetProjectId: db.currentCabinetProjectIdSync,
      personalMemory: async (req, props) => {
        try {
          const rt = personalPlatformRuntimeOf(authorities.personalConfigOf());
          if (!rt) throw new IdentityError('IDENTITY_UNAVAILABLE');
          return await portablePersonalMemoryFetch(
            req,
            (original) => identityConsumerOf(identityConsumerEnv).interactive(original),
            props,
            rt,
          );
        } catch (error) {
          return IdentityHostAccess.failure(Errors.toError(error));
        }
      },
      platformControl: async (req, props) => {
        try {
          return await platformAuthorityFetch(req, authorities.controlAuthority(), props);
        } catch (error) {
          return IdentityHostAccess.failure(Errors.toError(error));
        }
      },
      resourceReadInvocation: (req, props) => handlePlatformResourceReadInvocation(req, props, {
        resourceReadConfig: authorities.resourceReadConfigOf,
        contentFetch: () => fetchImpl,
        onError: (error) => IdentityHostAccess.failure(error),
      }),
      previewRead: (req, props) => handlePlatformPreviewRead(req, props, {
        previewReadConfig: authorities.previewReadConfigOf,
        contentFetch: () => fetchImpl,
        onError: (error) => IdentityHostAccess.failure(error),
      }),
    };
  }

  private servePlatform(
    request: Request,
    admission: { service?: IPrivateServiceAdmission; contentSource?: IRootSourceAdmission; admitPreview?: (projectId: string) => Promise<boolean> } = {},
    profile?: VpsFailureProfile,
  ): Promise<Response> {
    const { config: cfg, authorities, identityConsumerEnv, fetchImpl } = this.opts;
    return servePlatformProject(request, {
      ctx: this.platformCtx,
      ...admission,
      scheme: cfg.scheme,
      internalSecret: cfg.internalSecret,
      runnerPool: this.platformRunnerPool,
      cache: () => this.opts.responseCache ?? null,
      databaseGrant: vpsDatabaseGrant,
      clientIp: caddyClientIp,
      platformConfig: (opts) => authorities.platformConfigOf(opts),
      identityDiscovery: (req) => hostIdentityDiscoveryFor(req, cfg.authOrigin, cfg.allowInsecure),
      createIdentity: (req, config) => (cfg.authOrigin
        ? (req === request ? profile : undefined)?.identity(req, config.projectId ?? 'site', identityConsumerEnv, { editPages: config.editPages })
          ?? new IdentityHostAccess(req, config.projectId ?? 'site', identityConsumerEnv, { editPages: config.editPages })
        : null),
      sourcePolicies: () => platformSourcePoliciesOf(authorities.platformEnvOf()),
      contentSourcePolicy: authorities.contentSourcePolicyOf,
      personalPlatformRuntime: () => personalPlatformRuntimeOf(authorities.personalConfigOf()),
      controlAuthority: authorities.controlAuthority,
      previewConfig: authorities.previewConfigOf,
      previewReadConfig: authorities.previewReadConfigOf,
      resourceReadConfig: authorities.resourceReadConfigOf,
      contentFetch: () => fetchImpl,
      contentFor: (projectId, platform, source) => portablePlatformContentFor(
        projectId,
        authorities.authorityCtx(platform),
        source,
      ),
      siteIconFor: (projectId, platform, source) => portablePlatformSiteIconFor(
        projectId,
        authorities.authorityCtx(platform),
        source,
      ),
      projectMemoryFor: (projectId, platform, source) => portablePlatformProjectMemoryFor(
        projectId,
        authorities.authorityCtx(platform),
        source,
      ),
      mediaAvailable: authorities.mediaAvailable,
      createMediaFetch: (...args: TCreateMediaFetchArgs) => this.createPlatformMediaFetch(args),
      createServiceCall: (arg: TPlatformServiceCallArg) => buildPlatformServiceCall(this.opts, arg),
    });
  }

  private createPlatformMediaFetch(args: TCreateMediaFetchArgs): (request: Request) => Promise<Response> {
    const [projectId, origin, identity, sessionSecret, source] = args;
    return new HostMediaBridge({
      projectId,
      origin,
      identity,
      binding: {
        fetch: (req) => MediaAuthorityServer.serve(
          req,
          this.opts.authorities.mediaRuntimeOf,
          { projectId, ...(source ? { source } : {}) },
        ),
      },
      previewSecret: sessionSecret,
    }).handler();
  }

  private serviceHostRuntimeOf(): IServiceHostRuntime {
    const { config: cfg, db, authorities } = this.opts;
    return createPlatformServiceHostRuntime({
      platform: authorities.platformConfigOf({ freshRegistry: true }),
      internalSecret: cfg.internalSecret,
      sourcePolicies: platformSourcePoliciesOf(authorities.platformEnvOf()),
      contentSourcePolicy: authorities.contentSourcePolicyOf,
      internalDatabase: db.openInternalDatabase,
      scheme: cfg.scheme,
      clientIpHeader: VPS_CLIENT_IP_HEADER,
      serveService: (req, publisher, admit) => this.servePlatform(req, { service: { publisherProjectId: publisher.id, admit } }),
      serveReentry: (req, contentSource) => this.servePlatform(req, { contentSource }),
    });
  }
}
