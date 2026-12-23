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
import { IdentityError } from '@mosetta/identity';
import {
  MediaAuthorityServer,
  MediaBindingAllocator,
  MediaPublicationGuard,
  PortableMediaRuntime,
} from '@mosetta/media';
import type { IPortableMediaRuntime } from '@mosetta/media';
import type { IWorkerLoader } from '@mosetta/server/types';
import {
  SERVICE_IO_INTERNAL_MIGRATIONS,
  SERVICE_TECHNICAL_INTERNAL_MIGRATIONS,
} from '@mosetta/services';
import type { VpsDatabaseRegistry } from './vpsDatabaseRegistry';
import { optStr, strOr } from './vpsEnvConfig';
import type { IVpsResolvedConfig } from './vpsEnvConfig';
import type { IVpsProviderStrings } from './vpsProviders';
import { VpsSourceRules } from './vpsSourceRules';
import { VpsPermissionIndexes } from './vpsPermissionIndexes';
import { createVpsSitePortabilityFor } from './vpsSitePortability';

export interface IVpsPlatformAuthoritiesOptions {
  readonly projectPurge: IProjectPurgePorts;
  readonly config: IVpsResolvedConfig;
  readonly providers: IVpsProviderStrings;
  readonly db: VpsDatabaseRegistry;
  readonly loader: IWorkerLoader;
  readonly rateLimiter: IRateLimiter;
  readonly onPublicProjectInvalidated?: (subdomain: string) => void;
  readonly apiFetcher: IHttpFetcher;
  readonly identityConsumerEnv: IIdentityConsumerEnv;
  readonly fetchImpl: typeof fetch;
}

/**
 * Shared platform authority, media, secrets, preview, and internal HTTP builders
 * used by both the multi-tenant platform host and the cabinet front-door host.
 */
export class VpsPlatformAuthorities {
  readonly projectPurge: IProjectPurgePorts;

  private readonly readPermissions: typeof projectPermissions;

  constructor(private readonly opts: IVpsPlatformAuthoritiesOptions) {
    this.readPermissions = opts.config.env.S3_MUTABLE_OBJECTS_SQL === '1' && opts.db.withResourceDatabase
      ? new VpsPermissionIndexes(opts.config, opts.db.indexDatabase, opts.fetchImpl)
      : projectPermissions;
    this.projectPurge = opts.projectPurge;
  }

  readonly platformEnvOf = (): IPortablePlatformEnv => {
    const { config: cfg, providers, db, loader, apiFetcher } = this.opts;
    const { env } = cfg;
    return {
      CABINET_PROJECT: db.currentCabinetProjectIdSync(),
      ROOT_PROJECT_TEMPLATE: cfg.templateData,
      LOADER: loader,
      ALLOWED_IPS: env.ALLOWED_IPS,
      PLATFORM_PROVIDERS: providers.platformProvidersRaw,
      PROJECTS_SESSION_SECRET: optStr(env.PREVIEW_SIGNING_KEY) ?? optStr(env.COOKIE_SIGNING_KEY),
      DEFAULT_SERVICES: env.DEFAULT_SERVICES,
      AUTH_ORIGIN: optStr(cfg.authOrigin),
      IDENTITY_ISSUER: optStr(cfg.authOrigin),
      IDENTITY_INTERNAL_SECRET: cfg.internalSecret,
      PROJECTS_DOMAIN: optStr(cfg.projectsDomain),
      PLATFORM_DOMAIN: optStr(cfg.platformDomain),
      CABINET_ORIGIN: optStr(cfg.cabinetOrigin),
      EDIT_PAGES: env.EDIT_PAGES,
      GITHUB_APP_ID: env.GITHUB_APP_ID,
      GITHUB_APP_PRIVATE_KEY: env.GITHUB_APP_PRIVATE_KEY,
      ROOT_SOURCE_MODE: strOr(env.ROOT_SOURCE_MODE, 'origin'),
      API: apiFetcher,
      API_ORIGIN: optStr(cfg.apiOrigin),
      TELEMETRY_INGEST_URL: optStr(env.TELEMETRY_INGEST_URL),
      TELEMETRY_INGEST_SECRET: optStr(env.TELEMETRY_INGEST_SECRET),
    };
  };

  readonly secretsOf = (): ReturnType<typeof projectSecretsOf> => projectSecretsOf(
    this.opts.db.strongRegistryDb,
    { SECRETS_KEY: this.opts.config.env.SECRETS_KEY },
  );

  readonly platformConfigOf = (options?: { readonly freshRegistry?: boolean }): IPortablePlatformConfig => (
    portablePlatformConfigOf(
      this.platformEnvOf(),
      {
        registryDb: options?.freshRegistry ? this.opts.db.strongRegistryDb : this.opts.db.registryDb,
        publicActions: this.opts.rateLimiter,
        secrets: this.secretsOf(),
        cacheBinding: this.opts.db.registryDb,
        cacheScopeKey: 'vps',
        onPublicProjectInvalidated: this.opts.onPublicProjectInvalidated,
        scheme: this.opts.config.scheme,
        telemetryFlushIntervalMs: 1500,
        sitePortabilityFor: createVpsSitePortabilityFor({
          config: this.opts.config,
          fetchImpl: this.opts.fetchImpl,
          internalDatabase: this.opts.db.openInternalDatabase,
          onPublicProjectInvalidated: this.opts.onPublicProjectInvalidated,
        }),
      },
      options,
    )
  );

  private readonly sourceRules = new VpsSourceRules();

  readonly personalConfigOf = (): ReturnType<VpsSourceRules['config']> => this.sourceRules.config(this.platformEnvOf(), () => this.opts.db.strongRegistryDb);

  readonly contentSourcePolicyOf = (): IRootSourcePolicyPort | undefined => (
    personalPlatformRuntimeOf(this.personalConfigOf())?.policies()
  );

  private accessCtx(platform: IPortablePlatformConfig): Parameters<typeof portablePlatformResourceReadConfig>[0] {
    const { db, identityConsumerEnv } = this.opts;
    if (!db.strongRegistryDb) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return {
      database: db.strongRegistryDb,
      platform,
      verifier: identityVerifierOf(identityConsumerEnv),
      ttlMs: identityConsumerConfigOf(identityConsumerEnv).ttlMs,
    };
  }

  authorityCtx(platform: IPortablePlatformConfig): Parameters<typeof portablePlatformProjectMemoryFor>[1] {
    const { db, fetchImpl } = this.opts;
    return {
      ...this.accessCtx(platform),
      sourcePolicy: this.contentSourcePolicyOf(),
      contentFetch: fetchImpl,
      internalDatabase: db.openInternalDatabase,
      assertPublishedMedia: (database, projectId, document) => new MediaPublicationGuard(database).assertPublished(projectId, document),
    };
  }

  readonly mediaRuntimeOf = (): IPortableMediaRuntime => {
    const { config: cfg, providers, db, identityConsumerEnv } = this.opts;
    if (!db.strongRegistryDb || !db.s3MediaBackend || !providers.platformProvidersRaw) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const template = parseStoreTemplate(providers.platformProvidersRaw);
    return {
      database: db.strongRegistryDb,
      backend: db.s3MediaBackend,
      permissions: projectPermissions,
      verifier: () => ({
        verifier: identityVerifierOf(identityConsumerEnv),
        ttlMs: identityConsumerConfigOf(identityConsumerEnv).ttlMs,
      }),
      providers: (project) => providersFor(template, project),
      previewKey: cfg.env.PREVIEW_SIGNING_KEY?.trim() || '',
      sourcePolicy: this.contentSourcePolicyOf() ?? null,
    };
  };

  readonly controlAuthority = (): ReturnType<typeof portablePlatformControlAuthorityOf> => {
    const { config: cfg, providers, db, identityConsumerEnv, fetchImpl } = this.opts;
    return portablePlatformControlAuthorityOf({
      projectPurge: this.projectPurge,
      database: db.strongRegistryDb,
      cabinetProjectId: db.currentCabinetProjectIdSync(),
      hasSourcePolicyConfig: Boolean((cfg.env.ROOT_SOURCE_MODE?.trim() || 'origin') === 'origin'),
      policies: () => personalPlatformRuntimeOf(this.personalConfigOf())?.policies(),
      platform: () => this.platformConfigOf({ freshRegistry: true }),
      verifier: () => identityVerifierOf(identityConsumerEnv),
      ttlMs: () => identityConsumerConfigOf(identityConsumerEnv).ttlMs,
      contentFetch: () => fetchImpl,
      internalDatabase: db.openInternalDatabase,
      hasInternalDatabase: Boolean(db.internalDbPool),
      templateData: cfg.templateData,
      createMediaBinding: (project, projectProviders) => MediaBindingAllocator.create({
        profileInput: providers.mediaProfile,
        project,
        providers: projectProviders,
        options: {
          allowInsecureEndpoint: cfg.allowInsecure,
          publicEndpoint: cfg.s3PublicEndpoint || undefined,
        },
      }),
      assertPublishedMedia: (database, projectId, document) => new MediaPublicationGuard(database).assertPublished(projectId, document),
      internalMigrations: [...SERVICE_IO_INTERNAL_MIGRATIONS, ...SERVICE_TECHNICAL_INTERNAL_MIGRATIONS],
      startServices: portableStartServices,
    });
  };

  readonly resourceReadConfigOf = (): ReturnType<typeof portablePlatformResourceReadConfig> => ({
    ...portablePlatformResourceReadConfig(this.accessCtx(this.platformConfigOf())),
    withReadDatabase: this.opts.db.withResourceDatabase,
    permissions: this.readPermissions,
    primaryReadLease: this.opts.db.withResourceDatabase !== undefined,
  });

  readonly previewConfigOf = (): ReturnType<typeof portablePlatformPreviewConfigOf> => (
    portablePlatformPreviewConfigOf(
      this.authorityCtx(this.platformConfigOf()),
      this.opts.config.env.PREVIEW_SIGNING_KEY?.trim() || '',
    )
  );

  readonly previewReadConfigOf = (): ReturnType<typeof portablePlatformPreviewReadConfigOf> => {
    const { config: cfg, db } = this.opts;
    if (!db.strongRegistryDb) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return portablePlatformPreviewReadConfigOf(
      db.strongRegistryDb,
      this.platformConfigOf(),
      cfg.env.PREVIEW_SIGNING_KEY?.trim() || '',
    );
  };

  readonly platformInternalHttp = (): ReturnType<typeof createPlatformInternalHttp> => {
    const { config: cfg, identityConsumerEnv, fetchImpl } = this.opts;
    return createPlatformInternalHttp({
      internalSecret: cfg.internalSecret,
      contentSourcePolicy: this.contentSourcePolicyOf,
      contentFor: (projectId, source) => portablePlatformContentFor(
        projectId,
        this.authorityCtx(this.platformConfigOf()),
        source,
      ),
      siteIconFor: (projectId, source) => portablePlatformSiteIconFor(
        projectId,
        this.authorityCtx(this.platformConfigOf()),
        source,
      ),
      projectMemoryFor: (projectId, source) => portablePlatformProjectMemoryFor(
        projectId,
        this.authorityCtx(this.platformConfigOf()),
        source,
      ),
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
    indexCheck: VpsPermissionIndexes.forAuthorization(this.opts.config, this.opts.db),
    database: () => this.opts.db.strongRegistryDb,
    platform: () => this.platformConfigOf({ freshRegistry: true }),
  });

  readonly mediaAvailable = async (projectId: string): Promise<boolean> => {
    const { providers, db } = this.opts;
    if (!db.strongRegistryDb || !db.s3MediaBackend || !providers.platformProvidersRaw) return false;
    try {
      const template = parseStoreTemplate(providers.platformProvidersRaw);
      return await PortableMediaRuntime.isAvailable(projectId, {
        database: db.strongRegistryDb,
        backend: db.s3MediaBackend,
        providers: (project) => providersFor(template, project),
      });
    } catch {
      // fallback: unavailable media store reports media as unavailable
      return false;
    }
  };
}
