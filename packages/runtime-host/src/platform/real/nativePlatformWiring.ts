import type { IIdentityConsumerEnv } from '@mosetta/auth-service';
import { IdentityHostAccess } from '@mosetta/auth-service/consumer';
import { personalPlatformRuntimeOf } from '@mosetta/host-platform/authorities';
import type { IRootSourceAdmission } from '@mosetta/host-platform/bridges';
import {
  handlePlatformCallerOutbound,
  platformSourcePoliciesOf,
  portablePlatformContentFor,
  portablePlatformProjectMemoryFor,
  portablePlatformSiteIconFor,
  servePlatformProject,
} from '@mosetta/host-platform/wiring';
import type { IPrivateServiceAdmission, PlatformRunnerPool } from '@mosetta/host-platform/wiring';
import { HostMediaBridge, MediaAuthorityServer } from '@mosetta/media';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { IHostContext } from '@mosetta/server/storeCapability';
import {
  createPlatformServiceHostRuntime,
  serviceCallbackFetch,
  serviceInvocationFetch,
} from '@mosetta/services';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { NativePlatformAuthorities } from './nativeAuthorities';
import { buildNativeServiceCall, nativeDatabaseGrant } from './nativeCabinetAndServices';
import type { INativeHostExportsOptions } from './nativeHostContext';
import { nativeClientIp, nativeIdentityDiscoveryFor } from './nativeTypes';
import type { INativeRealConfig } from './nativeTypes';

export const NATIVE_CLIENT_IP_HEADER = 'x-real-ip';

export type TServePlatformFn = (
  req: Request,
  admission?: {
    readonly service?: IPrivateServiceAdmission;
    readonly contentSource?: IRootSourceAdmission;
    readonly admitPreview?: (id: string) => Promise<boolean>;
  },
) => Promise<Response>;

type TCreateMediaFetchArgs = Parameters<NonNullable<Parameters<typeof servePlatformProject>[1]['createMediaFetch']>>;

/** Extends base exports with platform caller-outbound and service invocation bridges. */
export function buildNativePlatformExports(opts: {
  readonly baseExports: INativeHostExportsOptions;
  readonly cfg: INativeRealConfig;
  readonly authorities: NativePlatformAuthorities;
  readonly openInternalDb: (id: string) => IDatabaseRpc;
  readonly identityConsumerEnv: IIdentityConsumerEnv;
  readonly getPlatformCtx: () => IHostContext;
  readonly getServePlatform: () => TServePlatformFn;
}): INativeHostExportsOptions {
  const { baseExports, cfg, authorities, openInternalDb, identityConsumerEnv, getPlatformCtx, getServePlatform } = opts;
  const serviceHostRuntimeOf = () => createPlatformServiceHostRuntime({
    platform: authorities.platformConfigOf({ freshRegistry: true }),
    internalSecret: cfg.internalSecret,
    sourcePolicies: platformSourcePoliciesOf(authorities.platformEnvOf()),
    contentSourcePolicy: authorities.contentSourcePolicyOf,
    internalDatabase: openInternalDb,
    scheme: cfg.scheme,
    clientIpHeader: NATIVE_CLIENT_IP_HEADER,
    serveService: (req, publisher, admit) => getServePlatform()(req, { service: { publisherProjectId: publisher.id, admit } }),
    serveReentry: (req, contentSource) => getServePlatform()(req, { contentSource }),
  });

  return {
    ...baseExports,
    callerOutbound: (req, props) => handlePlatformCallerOutbound(req, props, {
      platform: () => authorities.platformConfigOf(),
      internalSecret: cfg.internalSecret,
      scheme: cfg.scheme,
      clientIpHeader: NATIVE_CLIENT_IP_HEADER,
      serveInner: (forwarded, contentSource) => getServePlatform()(forwarded, { contentSource }),
      onError: (error) => IdentityHostAccess.failure(error),
    }),
    serviceInvocation: (req, props) => serviceInvocationFetch(req, {
      env: identityConsumerEnv,
      ctx: getPlatformCtx(),
      props,
      runtime: serviceHostRuntimeOf(),
    }),
    serviceCallback: (req, props) => serviceCallbackFetch(req, {
      env: identityConsumerEnv,
      ctx: getPlatformCtx(),
      props,
      runtime: serviceHostRuntimeOf(),
    }),
  };
}

/** Creates the multi-tenant `servePlatformProject` dispatcher backed by native `mosetta-rt` ports. */
export function createNativeServePlatform(opts: {
  readonly cfg: INativeRealConfig;
  readonly registryDb: ISqlDatabase;
  readonly openInternalDb: (id: string) => IDatabaseRpc;
  readonly runnerPool: PlatformRunnerPool;
  readonly platformCtx: IHostContext;
  readonly authorities: NativePlatformAuthorities;
  readonly identityConsumerEnv: IIdentityConsumerEnv;
  readonly loopbackFetch: typeof fetch;
}): TServePlatformFn {
  const { cfg, registryDb, openInternalDb, runnerPool, platformCtx, authorities, identityConsumerEnv, loopbackFetch } = opts;
  const createMediaFetch = (...args: TCreateMediaFetchArgs): ((request: Request) => Promise<Response>) => {
    const [projectId, origin, identity, sessionSecret, source] = args;
    return new HostMediaBridge({
      projectId,
      origin,
      identity,
      binding: {
        fetch: (mediaReq) => MediaAuthorityServer.serve(mediaReq, authorities.mediaRuntimeOf, { projectId, ...(source ? { source } : {}) }),
      },
      previewSecret: sessionSecret,
    }).handler();
  };

  return (req, admission = {}) => servePlatformProject(req, {
    ctx: platformCtx,
    ...admission,
    scheme: cfg.scheme,
    internalSecret: cfg.internalSecret,
    runnerPool,
    cache: () => null,
    databaseGrant: nativeDatabaseGrant,
    clientIp: nativeClientIp,
    platformConfig: (o) => authorities.platformConfigOf(o),
    identityDiscovery: (r) => nativeIdentityDiscoveryFor(r, cfg.authOrigin, cfg.allowInsecure),
    createIdentity: (r, config) => (cfg.authOrigin
      ? new IdentityHostAccess(r, config.projectId ?? 'site', identityConsumerEnv, { editPages: config.editPages })
      : null),
    sourcePolicies: () => platformSourcePoliciesOf(authorities.platformEnvOf()),
    contentSourcePolicy: authorities.contentSourcePolicyOf,
    personalPlatformRuntime: () => personalPlatformRuntimeOf(authorities.personalConfigOf()),
    controlAuthority: authorities.controlAuthority,
    previewConfig: authorities.previewConfigOf,
    previewReadConfig: authorities.previewReadConfigOf,
    resourceReadConfig: authorities.resourceReadConfigOf,
    contentFetch: () => loopbackFetch,
    contentFor: (projectId, platform, source) => portablePlatformContentFor(projectId, authorities.authorityCtx(platform), source),
    siteIconFor: (projectId, platform, source) => portablePlatformSiteIconFor(projectId, authorities.authorityCtx(platform), source),
    projectMemoryFor: (projectId, platform, source) => portablePlatformProjectMemoryFor(projectId, authorities.authorityCtx(platform), source),
    mediaAvailable: authorities.mediaAvailable,
    createMediaFetch,
    createServiceCall: (arg) => buildNativeServiceCall({ cfg, registryDb, openInternalDb, authorities, identityConsumerEnv }, arg),
  });
}
