import { identityConsumerConfigOf, identityConsumerOf, identityVerifierOf } from '@mosetta/auth-service';
import type { IIdentityConsumerEnv } from '@mosetta/auth-service';
import { IdentityHostAccess } from '@mosetta/auth-service/consumer';
import { Errors } from '@mosetta/core';
import { personalPlatformRuntimeOf, portablePersonalMemoryFetch } from '@mosetta/host-platform/authorities';
import type { IRootSourceAdmission } from '@mosetta/host-platform/bridges';
import { closedTo, platformAuthorityFetch } from '@mosetta/host-platform/host';
import type { IHttpFetcher } from '@mosetta/host-platform/internal';
import {
  HostRunnerCache,
  handlePlatformPreviewRead,
  handlePlatformResourceReadInvocation,
  platformSourcePoliciesOf,
  portableProjectConfigOf,
  serveDedicatedProject,
} from '@mosetta/host-platform/wiring';
import type { IPortableProjectEnv, servePlatformProject } from '@mosetta/host-platform/wiring';
import { IdentityError } from '@mosetta/identity';
import { HostMediaBridge } from '@mosetta/media';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { TDatabaseGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IWorkerLoader } from '@mosetta/server/types';
import {
  SealedServiceConnections,
  portableServiceInstallationsOf,
  portableServiceManagementOf,
  portableServiceTechnicalOf,
  serviceCallFor,
} from '@mosetta/services';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { NativePlatformAuthorities } from './nativeAuthorities';
import type { INativeHostExportsOptions } from './nativeHostContext';
import type { INativeProviderStrings } from './nativeProviders';
import {
  nativeClientIp,
  nativeIdentityDiscoveryFor,
  normalizeHostname,
  optStr,
} from './nativeTypes';
import type { INativeRealConfig } from './nativeTypes';

export type TNativeServiceCallArg = Parameters<
  NonNullable<Parameters<typeof servePlatformProject>[1]['createServiceCall']>
>[0];

export function nativeDatabaseGrant(projectId: string, ctx?: IHostContext): TDatabaseGrant | undefined {
  const entrypoint = ctx?.exports?.DatabaseCapability as
    ((options: { readonly props: { readonly project: string } }) => unknown) | undefined;
  if (typeof entrypoint !== 'function' || !projectId) return undefined;
  return () => entrypoint({ props: { project: projectId } });
}

export interface INativeCabinetRequestOptions {
  readonly request: Request;
  readonly contentSource?: IRootSourceAdmission;
  readonly cfg: INativeRealConfig;
  readonly providers: INativeProviderStrings;
  readonly cabinetId: string | undefined;
  readonly registryDb: ISqlDatabase;
  readonly cabinetCache: HostRunnerCache;
  readonly cabinetCtx: IHostContext;
  readonly platformFetcher: IHttpFetcher;
  readonly identityConsumerEnv: IIdentityConsumerEnv;
  readonly authorities: NativePlatformAuthorities;
  readonly loader: IWorkerLoader | undefined;
}

/** Serves apex `<PLATFORM_DOMAIN>` (landing front-door) and `platform.<PLATFORM_DOMAIN>` (cabinet). */
export function serveNativeCabinet(opts: INativeCabinetRequestOptions): Promise<Response> {
  const { request, contentSource, cfg, providers, cabinetId, registryDb, cabinetCache, cabinetCtx } = opts;
  const cabinetSite = normalizeHostname(cfg.raw.CABINET_SITE, `platform.${cfg.projectsDomain}`);
  const landingSite = normalizeHostname(cfg.raw.LANDING_SITE, `landing.${cfg.projectsDomain}`);
  const platformHost = cfg.projectsDomain || cfg.platformDomain || 'platform.internal';
  const cabinetEnv: IPortableProjectEnv = {
    ALLOWED_IPS: cfg.raw.ALLOWED_IPS,
    PROJECT_ID: cabinetId,
    CABINET_PROJECT: cabinetId,
    CABINET_ORIGIN: optStr(cfg.cabinetOrigin),
    CABINET_SITE: optStr(cabinetSite),
    FRONT_HOST: optStr(cfg.platformDomain),
    LANDING_SITE: optStr(landingSite),
    TEMPLATE_PROJECT: providers.templateData.templateSubdomain,
    NEWCOMER_PROJECT_LIMIT: String(providers.templateData.newcomerLimit),
    PLATFORM: opts.platformFetcher,
    PLATFORM_ORIGIN: `${cfg.scheme}://${platformHost}`,
    PLATFORM_PROVIDERS: providers.platformProvidersRaw,
    PROJECTS_DOMAIN: optStr(cfg.projectsDomain),
    PLATFORM_DOMAIN: optStr(cfg.platformDomain),
    PUBLIC_ORIGIN: optStr(cfg.cabinetOrigin),
    AUTH_ORIGIN: optStr(cfg.authOrigin),
    IDENTITY_ISSUER: optStr(cfg.authOrigin),
    IDENTITY_INTERNAL_SECRET: cfg.internalSecret,
    ROOT_SOURCE_POLICIES: platformSourcePoliciesOf(opts.authorities.platformEnvOf()),
    SESSION_SECRET: optStr(cfg.raw.PREVIEW_SIGNING_KEY) ?? optStr(cfg.raw.COOKIE_SIGNING_KEY),
    SECRETS_KEY: cfg.secretsKey,
    EDIT_PAGES: cfg.raw.EDIT_PAGES,
    LOADER: opts.loader,
  };
  const closed = closedTo(request, cabinetEnv.ALLOWED_IPS, nativeClientIp);
  if (closed) return Promise.resolve(closed);
  return serveDedicatedProject(request, {
    env: cabinetEnv,
    ctx: cabinetCtx,
    contentSource,
    config: () => portableProjectConfigOf(cabinetEnv, {
      registryDb,
      databaseGrant: nativeDatabaseGrant,
      clientIp: nativeClientIp,
    }),
    runner: (config) => cabinetCache.get(config, null),
    identityDiscovery: (r) => nativeIdentityDiscoveryFor(r, cfg.authOrigin, cfg.allowInsecure),
    createIdentity: (r, config) => (cfg.authOrigin
      ? new IdentityHostAccess(r, config.projectId ?? 'site', opts.identityConsumerEnv, { editPages: config.editPages })
      : null),
    createMediaFetch: (...args) => {
      const [projectId, origin, identity, binding, previewSecret, source] = args;
      return new HostMediaBridge({ projectId, origin, identity, binding, previewSecret, source }).handler();
    },
    onError: (error) => IdentityHostAccess.failure(error),
  });
}

export interface INativeServiceCallDeps {
  readonly cfg: INativeRealConfig;
  readonly registryDb: ISqlDatabase;
  readonly openInternalDb: (projectId: string) => IDatabaseRpc;
  readonly authorities: NativePlatformAuthorities;
  readonly identityConsumerEnv: IIdentityConsumerEnv;
}

/** Wires project-scoped service calls for the native `sys:platform` bundle. */
export function buildNativeServiceCall(
  deps: INativeServiceCallDeps,
  arg: TNativeServiceCallArg,
): ReturnType<typeof serviceCallFor> {
  const { project, origin, config, siteFetch, platform, identity, ctx } = arg;
  const { cfg, registryDb, openInternalDb, authorities, identityConsumerEnv } = deps;
  const svcIdentity = identity ?? {
    callbackCaller: () => Promise.resolve(null),
    delegate: () => Promise.reject(new IdentityError('INVALID_PASS')),
  };
  const baseServices = {
    secret: config.sessionSecret,
    technical: portableServiceTechnicalOf({
      projectId: project.id,
      origin,
      scheme: cfg.scheme,
      platform: () => authorities.platformConfigOf({ freshRegistry: true }),
      primary: () => registryDb,
      internal: openInternalDb,
    }),
    connections: platform.secrets ? new SealedServiceConnections({ values: platform.secrets, projectId: project.id, cacheMs: 5 * 60_000 }) : null,
    installations: portableServiceInstallationsOf(openInternalDb, project.id),
    fetch: siteFetch,
    runAction: null,
    composition: config.composition,
    defaults: config.defaultServices,
  };
  const managed = identity
    ? {
      ...baseServices,
      management: portableServiceManagementOf({
        identity,
        projectId: project.id,
        host: baseServices,
        scheme: cfg.scheme,
        platform: () => authorities.platformConfigOf({ freshRegistry: true }),
        database: () => registryDb,
        internal: openInternalDb,
        verifier: () => identityVerifierOf(identityConsumerEnv),
        ttlMs: () => identityConsumerConfigOf(identityConsumerEnv).ttlMs,
      }),
    }
    : baseServices;
  return serviceCallFor(svcIdentity, ctx, { projectId: project.id, origin, services: managed, clientIp: nativeClientIp });
}

/** Builds shared host exports (`storeFetch`, `projectDatabase`, `secrets`, personal/control/resource/preview). */
export function buildNativeBaseExports(deps: {
  readonly loopbackFetch: typeof fetch;
  readonly openAppDb: (projectId: string) => IDatabaseRpc;
  readonly authorities: NativePlatformAuthorities;
  readonly cabinetProjectId: () => string | undefined;
  readonly identityConsumerEnv: IIdentityConsumerEnv;
}): INativeHostExportsOptions {
  const { loopbackFetch, openAppDb, authorities, cabinetProjectId, identityConsumerEnv } = deps;
  return {
    storeFetch: loopbackFetch,
    projectDatabase: openAppDb,
    secrets: authorities.secretsOf,
    cabinetProjectId,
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
      contentFetch: () => loopbackFetch,
      onError: (error) => IdentityHostAccess.failure(error),
    }),
    previewRead: (req, props) => handlePlatformPreviewRead(req, props, {
      previewReadConfig: authorities.previewReadConfigOf,
      contentFetch: () => loopbackFetch,
      onError: (error) => IdentityHostAccess.failure(error),
    }),
  };
}
