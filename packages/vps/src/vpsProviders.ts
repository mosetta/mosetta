import type { IManagedMediaProfile } from '@mosetta/tenancy';
import type { IVpsResolvedConfig } from './vpsEnvConfig';

export interface IVpsProviderStrings {
  readonly platformProvidersRaw: string | undefined;
  readonly apiProvidersRaw: string | undefined;
  readonly publishTargetsRaw: string | undefined;
  readonly mediaProfile: IManagedMediaProfile | null;
}

function buildDefaultPlatformProviders(cfg: IVpsResolvedConfig): string | undefined {
  if (!cfg.s3InternalEndpoint || !cfg.s3Credentials) return undefined;
  const endpoint = `${cfg.s3ProviderEndpoint}/`;
  const credentials = cfg.s3Credentials;
  return JSON.stringify([
    {
      name: 'platform-public',
      store: 'public-code',
      intent: 'read',
      connector: { transport: 'web', url: `${cfg.codeOrigin}/projects/platform/` },
    },
    {
      name: 'platform-private',
      store: 'private-code',
      intent: 'read',
      connector: { transport: 's3', endpoint, bucket: cfg.codePrivateBucket, prefix: 'projects/platform/', credentials },
    },
    {
      name: 'project-content',
      store: 'content',
      intent: 'read-write',
      connector: { transport: 's3', endpoint, bucket: cfg.projectsBucket, prefix: '{contentPrefix}', credentials },
    },
    {
      name: 'project-media',
      store: 'media',
      intent: 'read-write',
      connector: { transport: 's3', endpoint, bucket: cfg.cdnBucket, prefix: 'projects/{projectId}/', credentials },
    },
    {
      name: 'project-media-public',
      store: 'media',
      intent: 'read',
      connector: { transport: 'web', url: `${cfg.cdnOrigin}/projects/{projectId}/` },
    },
    {
      name: 'palette-public',
      store: 'public-code',
      intent: 'read',
      connector: { transport: 'web', url: `${cfg.codeOrigin}/projects/{subdomain}/` },
    },
    {
      name: 'palette-private',
      store: 'private-code',
      intent: 'read',
      connector: { transport: 's3', endpoint, bucket: cfg.codePrivateBucket, prefix: 'projects/{subdomain}/', credentials },
    },
  ]);
}

function buildDefaultApiProviders(cfg: IVpsResolvedConfig): string | undefined {
  if (!cfg.s3InternalEndpoint || !cfg.s3Credentials) return undefined;
  return JSON.stringify([
    {
      name: 'api-public',
      store: 'public-code',
      intent: 'read',
      connector: { transport: 'web', url: `${cfg.codeOrigin}/projects/api/` },
    },
    {
      name: 'api-private',
      store: 'private-code',
      intent: 'read',
      connector: {
        transport: 's3',
        endpoint: `${cfg.s3ProviderEndpoint}/`,
        bucket: cfg.codePrivateBucket,
        prefix: 'projects/api/',
        credentials: cfg.s3Credentials,
      },
    },
  ]);
}

function buildDefaultPublishTargets(cfg: IVpsResolvedConfig): string | undefined {
  if (!cfg.s3InternalEndpoint || !cfg.s3Credentials) return undefined;
  const endpoint = `${cfg.s3ProviderEndpoint}/`;
  const credentials = cfg.s3Credentials;
  const pair = (prefix: string): readonly Record<string, unknown>[] => [
    {
      name: 'public',
      store: 'public-code',
      intent: 'read-write',
      connector: { transport: 's3', endpoint, bucket: cfg.codeBucket, prefix, credentials },
    },
    {
      name: 'private',
      store: 'private-code',
      intent: 'read-write',
      connector: { transport: 's3', endpoint, bucket: cfg.codePrivateBucket, prefix, credentials },
    },
    {
      name: 'public-web',
      store: 'public-code',
      intent: 'read',
      connector: { transport: 'web', url: `${cfg.codeOrigin}/${prefix}` },
    },
  ];

  return JSON.stringify({
    platform: { providers: pair('projects/platform/') },
    api: { providers: pair('projects/api/') },
    palettes: { providers: pair('projects/{subdomain}/') },
  });
}

function buildMediaProfile(cfg: IVpsResolvedConfig): IManagedMediaProfile | null {
  if (!cfg.s3ProviderEndpoint) return null;
  return {
    id: 'vps-s3',
    endpoint: `${cfg.s3ProviderEndpoint}/`,
    privateBucket: cfg.projectsBucket,
    publicBucket: cfg.cdnBucket,
    publicBase: `${cfg.mediaCdnOrigin}/`,
  };
}

/** Builds effective store provider JSON strings and managed media profile from resolved VPS config. */
export function resolveVpsProviders(cfg: IVpsResolvedConfig): IVpsProviderStrings {
  return {
    platformProvidersRaw: cfg.env.PLATFORM_PROVIDERS?.trim() || buildDefaultPlatformProviders(cfg),
    apiProvidersRaw: cfg.env.API_PROVIDERS?.trim() || buildDefaultApiProviders(cfg),
    publishTargetsRaw: cfg.env.PUBLISH_TARGETS?.trim() || buildDefaultPublishTargets(cfg),
    mediaProfile: buildMediaProfile(cfg),
  };
}
