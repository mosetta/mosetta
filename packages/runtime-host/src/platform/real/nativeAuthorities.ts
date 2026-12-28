import { identityConsumerConfigOf, identityConsumerOf, identityVerifierOf } from '@mosetta/auth-service';
import type { IIdentityConsumerEnv } from '@mosetta/auth-service';
import { IdentityHostAccess } from '@mosetta/auth-service/consumer';
import type { IProjectPurgePorts } from '@mosetta/host-platform';
import {
  personalPlatformRuntimeOf,
  portablePersonalMemoryFetch,
} from '@mosetta/host-platform/authorities';
import type { IRootSourcePolicyPort } from '@mosetta/host-platform/bridges';
import type { IRateLimiter } from '@mosetta/host-platform/host';
import type { IHttpFetcher } from '@mosetta/host-platform/internal';
import { portableStartServices } from '@mosetta/host-platform/orchestrators';
import { projectPermissions } from '@mosetta/host-platform/permissions';
import { providersFor } from '@mosetta/host-platform/platform';
import {
  createPlatformInternalHttp,
  parseStoreTemplate,
  personalPlatformConfigOf,
  portablePlatformConfigOf,
  portablePlatformContentFor,
  portablePlatformControlAuthorityOf,
  portablePlatformPreviewConfigOf,
  portablePlatformPreviewReadConfigOf,
  portablePlatformProjectMemoryFor,
  portablePlatformResourceReadConfig,
  portablePlatformSiteIconFor,
  portableProjectAuthorizationSourceOf,
  projectSecretsOf,
} from '@mosetta/host-platform/wiring';
import type { IPortablePlatformConfig, IPortablePlatformEnv } from '@mosetta/host-platform/wiring';
import {
  MediaAuthorityServer,
  MediaBindingAllocator,
  MediaPublicationGuard,
  PortableMediaRuntime,
} from '@mosetta/media';
import type { IPortableMediaRuntime } from '@mosetta/media';
import { S3MediaStorageBackend } from '@mosetta/s3-media';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { IWorkerLoader } from '@mosetta/server/types';
import {
  SERVICE_IO_INTERNAL_MIGRATIONS,
  SERVICE_TECHNICAL_INTERNAL_MIGRATIONS,
} from '@mosetta/services';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { NATIVE_STORE_ENDPOINT } from '../nativeSchema';
import type { INativeProviderStrings } from './nativeProviders';
import { optStr, strOr } from './nativeTypes';
import type { INativeRealConfig } from './nativeTypes';

export interface INativePlatformAuthoritiesOptions {
  readonly permissions?: typeof projectPermissions;
  readonly config: INativeRealConfig;
  readonly providers: INativeProviderStrings;
  readonly registryDb: ISqlDatabase;
  readonly openInternalDatabase: (projectId: string) => IDatabaseRpc;
  readonly cabinetProjectId: () => string | undefined;
  readonly loader: IWorkerLoader | undefined;
  readonly apiFetcher: IHttpFetcher;
  readonly identityConsumerEnv: IIdentityConsumerEnv;
  readonly fetchImpl: typeof fetch;
}

class MemoryRateLimiter implements IRateLimiter {
  private readonly counters = new Map<string, { count: number; resetAt: number }>();

  limit(options: { readonly key: string }): Promise<{ readonly success: boolean }> {
    const now = Date.now();
    const cur = this.counters.get(options.key);
    if (!cur || cur.resetAt <= now) {
      this.counters.set(options.key, { count: 1, resetAt: now + 60_000 });
      return Promise.resolve({ success: true });
    }
    if (cur.count >= 120) {
      return Promise.resolve({ success: false });
    }
    cur.count += 1;
    return Promise.resolve({ success: true });
  }
}

/**
 * Shared platform authorities (control, preview, media, resource read, internal HTTP)
 * for the production `sys:platform` bundle inside `mosetta-rt`.
 */
export class NativePlatformAuthorities {
  readonly rateLimiter: IRateLimiter = new MemoryRateLimiter();

  readonly projectPurge: IProjectPurgePorts;

  private readonly mediaBackend: S3MediaStorageBackend;

  constructor(private readonly opts: INativePlatformAuthoritiesOptions) {
    this.projectPurge = {
      destroyProjectDatabases: () => Promise.resolve(undefined),
      storeFetch: opts.fetchImpl,
      purgeCode: () => Promise.resolve(undefined),
    };
    this.mediaBackend = new S3MediaStorageBackend({
      profile: opts.providers.mediaProfile,
      internalEndpoint: NATIVE_STORE_ENDPOINT,
      presignEndpoint: opts.config.s3PublicOrigin || undefined,
      region: opts.config.s3Region,
      credentials: opts.config.s3Credentials ?? { accessKeyId: 'mosetta-native', secretAccessKey: 'mosetta-native-secret' },
      allowInsecureEndpoints: opts.config.allowInsecure,
      fetch: opts.fetchImpl,
    });
  }

  readonly platformEnvOf = (): IPortablePlatformEnv => {
    const { config: cfg, providers, loader, apiFetcher, cabinetProjectId } = this.opts;
    const { raw } = cfg;
    return {
      CABINET_PROJECT: cabinetProjectId(),
      ROOT_PROJECT_TEMPLATE: providers.templateData,
      LOADER: loader,
      ALLOWED_IPS: raw.ALLOWED_IPS,
      PLATFORM_PROVIDERS: providers.platformProvidersRaw,
      PROJECTS_SESSION_SECRET: optStr(raw.PREVIEW_SIGNING_KEY) ?? optStr(raw.COOKIE_SIGNING_KEY),
      DEFAULT_SERVICES: raw.DEFAULT_SERVICES,
      AUTH_ORIGIN: optStr(cfg.authOrigin),
      IDENTITY_ISSUER: optStr(cfg.authOrigin),
      IDENTITY_INTERNAL_SECRET: cfg.internalSecret,
      PROJECTS_DOMAIN: optStr(cfg.projectsDomain),
      PLATFORM_DOMAIN: optStr(cfg.platformDomain),
      CABINET_ORIGIN: optStr(cfg.cabinetOrigin),
      EDIT_PAGES: raw.EDIT_PAGES,
      GITHUB_APP_ID: raw.GITHUB_APP_ID,
      GITHUB_APP_PRIVATE_KEY: raw.GITHUB_APP_PRIVATE_KEY,
      ROOT_SOURCE_MODE: strOr(raw.ROOT_SOURCE_MODE, 'origin'),
      API: apiFetcher,
      API_ORIGIN: optStr(cfg.apiOrigin),
      TELEMETRY_INGEST_URL: optStr(raw.TELEMETRY_INGEST_URL),
      TELEMETRY_INGEST_SECRET: optStr(raw.TELEMETRY_INGEST_SECRET),
    };
  };

  readonly secretsOf = (): ReturnType<typeof projectSecretsOf> => projectSecretsOf(
    this.opts.registryDb,
    { SECRETS_KEY: this.opts.config.secretsKey },
  );

  readonly platformConfigOf = (options?: { readonly freshRegistry?: boolean }): IPortablePlatformConfig => (
    portablePlatformConfigOf(
      this.platformEnvOf(),
      {
        registryDb: this.opts.registryDb,
        publicActions: this.rateLimiter,
        secrets: this.secretsOf(),
        cacheBinding: this.opts.registryDb,
        cacheScopeKey: 'mosetta-rt',
        scheme: this.opts.config.scheme,
        telemetryFlushIntervalMs: 1500,
      },
      options,
    )
  );

  readonly personalConfigOf = (): ReturnType<typeof personalPlatformConfigOf> => (
    personalPlatformConfigOf(this.platformEnvOf(), () => this.opts.registryDb)
  );

  readonly contentSourcePolicyOf = (): IRootSourcePolicyPort | undefined => (
    personalPlatformRuntimeOf(this.personalConfigOf())?.policies()
  );

  private accessCtx(platform: IPortablePlatformConfig): Parameters<typeof portablePlatformResourceReadConfig>[0] {
    const { registryDb, identityConsumerEnv } = this.opts;
    return {
      database: registryDb,
      platform,
      verifier: identityVerifierOf(identityConsumerEnv),
      ttlMs: identityConsumerConfigOf(identityConsumerEnv).ttlMs,
    };
  }

  authorityCtx(platform: IPortablePlatformConfig): Parameters<typeof portablePlatformProjectMemoryFor>[1] {
    return {
      ...this.accessCtx(platform),
      sourcePolicy: this.contentSourcePolicyOf(),
      contentFetch: this.opts.fetchImpl,
      internalDatabase: this.opts.openInternalDatabase,
      assertPublishedMedia: (database, projectId, document) => new MediaPublicationGuard(database).assertPublished(projectId, document),
    };
  }

  readonly mediaRuntimeOf = (): IPortableMediaRuntime => {
    const { config: cfg, providers, registryDb, identityConsumerEnv } = this.opts;
    const template = parseStoreTemplate(providers.platformProvidersRaw);
    return {
      database: registryDb,
      backend: this.mediaBackend,
      permissions: this.opts.permissions ?? projectPermissions,
      verifier: () => ({
        verifier: identityVerifierOf(identityConsumerEnv),
        ttlMs: identityConsumerConfigOf(identityConsumerEnv).ttlMs,
      }),
      providers: (project) => providersFor(template, project),
      previewKey: optStr(cfg.raw.PREVIEW_SIGNING_KEY) ?? '',
      sourcePolicy: this.contentSourcePolicyOf() ?? null,
    };
  };

  readonly controlAuthority = (): ReturnType<typeof portablePlatformControlAuthorityOf> => {
    const { config: cfg, providers, registryDb, identityConsumerEnv, fetchImpl, cabinetProjectId, openInternalDatabase } = this.opts;
    return portablePlatformControlAuthorityOf({
      projectPurge: this.projectPurge,
      database: registryDb,
      cabinetProjectId: cabinetProjectId(),
      hasSourcePolicyConfig: strOr(cfg.raw.ROOT_SOURCE_MODE, 'origin') === 'origin',
      policies: () => personalPlatformRuntimeOf(this.personalConfigOf())?.policies(),
      platform: () => this.platformConfigOf({ freshRegistry: true }),
      verifier: () => identityVerifierOf(identityConsumerEnv),
      ttlMs: () => identityConsumerConfigOf(identityConsumerEnv).ttlMs,
      contentFetch: () => fetchImpl,
      internalDatabase: openInternalDatabase,
      hasInternalDatabase: true,
      templateData: providers.templateData,
      createMediaBinding: (project, projectProviders) => MediaBindingAllocator.create({
        profileInput: providers.mediaProfile,
        project,
        providers: projectProviders,
        options: {
          allowInsecureEndpoint: cfg.allowInsecure,
          publicEndpoint: cfg.s3PublicOrigin || undefined,
        },
      }),
      assertPublishedMedia: (database, projectId, document) => new MediaPublicationGuard(database).assertPublished(projectId, document),
      internalMigrations: [...SERVICE_IO_INTERNAL_MIGRATIONS, ...SERVICE_TECHNICAL_INTERNAL_MIGRATIONS],
      startServices: portableStartServices,
    });
  };

  readonly resourceReadConfigOf = (): ReturnType<typeof portablePlatformResourceReadConfig> => (
    portablePlatformResourceReadConfig(this.accessCtx(this.platformConfigOf()))
  );

  readonly previewConfigOf = (): ReturnType<typeof portablePlatformPreviewConfigOf> => portablePlatformPreviewConfigOf(
    this.authorityCtx(this.platformConfigOf()),
    optStr(this.opts.config.raw.PREVIEW_SIGNING_KEY) ?? '',
  );

  readonly previewReadConfigOf = (): ReturnType<typeof portablePlatformPreviewReadConfigOf> => portablePlatformPreviewReadConfigOf(
    this.opts.registryDb,
    this.platformConfigOf(),
    optStr(this.opts.config.raw.PREVIEW_SIGNING_KEY) ?? '',
  );

  readonly platformInternalHttp = (): ReturnType<typeof createPlatformInternalHttp> => {
    const { config: cfg, identityConsumerEnv, fetchImpl } = this.opts;
    return createPlatformInternalHttp({
      internalSecret: cfg.internalSecret,
      contentSourcePolicy: this.contentSourcePolicyOf,
      contentFor: (projectId, source) => portablePlatformContentFor(projectId, this.authorityCtx(this.platformConfigOf()), source),
      siteIconFor: (projectId, source) => portablePlatformSiteIconFor(projectId, this.authorityCtx(this.platformConfigOf()), source),
      projectMemoryFor: (projectId, source) => portablePlatformProjectMemoryFor(projectId, this.authorityCtx(this.platformConfigOf()), source),
      personalPlatformRuntime: () => personalPlatformRuntimeOf(this.personalConfigOf()),
      personalMemoryFetch: (req, props, rt) => portablePersonalMemoryFetch(
        req,
        (original) => identityConsumerOf(identityConsumerEnv).interactive(original),
        props,
        rt,
      ),
      controlAuthority: this.controlAuthority,
      resourceReadConfig: this.resourceReadConfigOf,
      previewConfig: this.previewConfigOf,
      previewReadConfig: this.previewReadConfigOf,
      contentFetch: () => fetchImpl,
      bindMedia: (projectId, source) => MediaAuthorityServer.bind(this.contentSourcePolicyOf(), projectId, source),
      serveMedia: (req, props) => MediaAuthorityServer.serve(req, this.mediaRuntimeOf, props),
      onError: (error) => IdentityHostAccess.failure(error),
    });
  };

  readonly projectAuthorizationSource = (): ReturnType<typeof portableProjectAuthorizationSourceOf> => portableProjectAuthorizationSourceOf({
    permissions: this.opts.permissions ?? projectPermissions,
    database: () => this.opts.registryDb,
    platform: () => this.platformConfigOf({ freshRegistry: true }),
  });

  readonly mediaAvailable = async (projectId: string): Promise<boolean> => {
    try {
      const template = parseStoreTemplate(this.opts.providers.platformProvidersRaw);
      return await PortableMediaRuntime.isAvailable(projectId, {
        database: this.opts.registryDb,
        backend: this.mediaBackend,
        providers: (project) => providersFor(template, project),
      });
    } catch {
      // fallback: unavailable media backend reports media as unavailable
      return false;
    }
  };
}
