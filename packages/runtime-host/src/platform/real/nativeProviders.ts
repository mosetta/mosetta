import type { IRootProjectTemplateData } from '@mosetta/host-platform/wiring';
import type { IS3Credentials } from '@mosetta/stores';
import type { IManagedMediaProfile } from '@mosetta/tenancy';
import { NATIVE_STORE_ENDPOINT } from '../nativeSchema';
import type { INativeRealConfig } from './nativeTypes';

export interface INativeProviderStrings {
  readonly platformProvidersRaw: string;
  readonly apiProvidersRaw: string;
  readonly publishTargetsRaw: string;
  readonly mediaProfile: IManagedMediaProfile;
  readonly templateData: IRootProjectTemplateData;
}

const DEFAULT_NATIVE_CREDENTIALS: IS3Credentials = {
  accessKeyId: 'mosetta-native',
  secretAccessKey: 'mosetta-native-secret',
};

function resolveTemplateData(cfg: INativeRealConfig): IRootProjectTemplateData {
  const raw = cfg.raw.ROOT_PROJECT_TEMPLATE;
  if (raw) {
    try {
      return JSON.parse(raw) as IRootProjectTemplateData;
    } catch {
      // fallback: invalid template JSON falls back to default template
    }
  }
  const parsedLimit = cfg.raw.NEWCOMER_PROJECT_LIMIT ? Number(cfg.raw.NEWCOMER_PROJECT_LIMIT) : Number.NaN;
  const newcomerLimit = Number.isSafeInteger(parsedLimit) && parsedLimit >= 0 ? parsedLimit : 1;
  return {
    templateSubdomain: 'template',
    templateEntities: [
      { kind: 'prefabs', name: 'theme' },
      { kind: 'pages', name: 'home' },
      { kind: 'pages', name: 'mcp' },
      { kind: 'pages', name: 'workbench', locked: true },
      { kind: 'pages', name: 'workbenchEditor', locked: true },
      { kind: 'pages', name: 'workbenchList', locked: true },
    ],
    configurationId: 'mosetta-template-v1',
    storageBucket: null,
    newcomerLimit,
  };
}

function buildDefaultPlatformProviders(cfg: INativeRealConfig, credentials: IS3Credentials): string {
  const endpoint = NATIVE_STORE_ENDPOINT;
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

function buildDefaultApiProviders(cfg: INativeRealConfig, credentials: IS3Credentials): string {
  const endpoint = NATIVE_STORE_ENDPOINT;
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
      connector: { transport: 's3', endpoint, bucket: cfg.codePrivateBucket, prefix: 'projects/api/', credentials },
    },
  ]);
}

function buildDefaultPublishTargets(cfg: INativeRealConfig, credentials: IS3Credentials): string {
  const endpoint = NATIVE_STORE_ENDPOINT;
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

/** Resolves effective store providers, media profile, and root template for native `mosetta-rt`. */
export function resolveNativeProviders(cfg: INativeRealConfig): INativeProviderStrings {
  const credentials = cfg.s3Credentials ?? DEFAULT_NATIVE_CREDENTIALS;
  return {
    platformProvidersRaw: cfg.raw.PLATFORM_PROVIDERS || buildDefaultPlatformProviders(cfg, credentials),
    apiProvidersRaw: cfg.raw.API_PROVIDERS || buildDefaultApiProviders(cfg, credentials),
    publishTargetsRaw: cfg.raw.PUBLISH_TARGETS || buildDefaultPublishTargets(cfg, credentials),
    mediaProfile: {
      id: 'mosetta-native-s3',
      endpoint: NATIVE_STORE_ENDPOINT,
      privateBucket: cfg.projectsBucket,
      publicBucket: cfg.cdnBucket,
      publicBase: `${cfg.cdnOrigin}/`,
    },
    templateData: resolveTemplateData(cfg),
  };
}
