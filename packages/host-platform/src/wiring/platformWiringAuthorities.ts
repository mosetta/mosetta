import { createContentSchemas } from '@mosetta/content';
import { IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier } from '@mosetta/identity';
import type { ProjectSecrets } from '@mosetta/server/secrets';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { ConnectorHandle } from '@mosetta/stores';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { rootContentController } from '../authorities/content/contentRuntime';
import { personalPlatformRuntimeOf } from '../authorities/personal/personalPlatform';
import type { IPersonalPlatformConfig } from '../authorities/personal/personalPlatform';
import type { IRootPreviewConfig, IRootPreviewReadConfig } from '../authorities/previewAuthority';
import { portableProjectMemoryController } from '../authorities/projectMemory/projectMemoryRuntime';
import type { IRootResourceRuntimeConfig } from '../authorities/resourceRuntime';
import { rootSiteIconController } from '../authorities/siteIcon/siteIconRuntime';
import { extendRootSourceDeployment } from '../authorities/sourcePolicy';
import type { IOriginSourceRule } from '../authorities/sourcePolicy';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import { projectPermissions } from '../permissions/projectPermissions';
import { CANONICAL_EDITOR_PROJECT } from '../authorities/platform/platformWorkbenchSeed';
import { providersFor } from '../platform/provisioning';
import { parseStoreTemplate } from './platformWiringConfig';
import type { IPortablePlatformConfig, IPortablePlatformEnv } from './platformWiringConfig';
import { repositoryReachOf } from './platformWiringProject';

const ORIGIN_POLICY_PROBE_PROJECT: IProjectRecord = {
  id: 'origin-policy-probe',
  subdomain: 'platform',
  namespace: 'platform',
  status: 'active',
  mode: 'shared',
  storage: { bucket: null, prefix: 'projects/origin-policy-probe/' },
  palettes: ['@mosetta/platform', '@mosetta/editor'],
  paletteOwners: { '@mosetta/editor': CANONICAL_EDITOR_PROJECT },
  servedPalettes: [],
  disabledDistributions: [],
  publicOrigin: null,
  createdAt: '',
  ready: true,
};

const EDITOR_CONTENT_MODULE_RE = /^@mosetta\/editor@[^/]+\/(?:content|memory)\/server$/;
const EDITOR_MEMORY_MODULE_RE = /^@mosetta\/editor@[^/]+\/memory\/server$/;
const PLATFORM_MODULE_RE = /^@mosetta\/platform@[^/]+\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/server$/;

export function platformOriginRulesOf(
  rootSourceMode: string | undefined,
  platformProviders: string | undefined,
): readonly IOriginSourceRule[] | undefined {
  if (rootSourceMode !== 'origin' || !platformProviders) return undefined;
  const providers = providersFor(parseStoreTemplate(platformProviders), ORIGIN_POLICY_PROBE_PROJECT);
  const rules: IOriginSourceRule[] = [];
  const platformPrivate = providers.find((p) => p.store === 'private-code' && !p.source);
  if (platformPrivate) {
    const storePrefix = new ConnectorHandle(platformPrivate).urlFor('');
    rules.push(
      { slot: 'content', storePrefix, modulePattern: EDITOR_CONTENT_MODULE_RE },
      { slot: 'personal', storePrefix, modulePattern: EDITOR_MEMORY_MODULE_RE },
      { slot: 'platform', storePrefix, modulePattern: PLATFORM_MODULE_RE },
    );
  }
  const editorPrivate = providers.find((p) => p.store === 'private-code' && p.source === CANONICAL_EDITOR_PROJECT);
  if (editorPrivate) {
    const storePrefix = new ConnectorHandle(editorPrivate).urlFor('');
    rules.push(
      { slot: 'content', provider: CANONICAL_EDITOR_PROJECT, storePrefix, modulePattern: EDITOR_CONTENT_MODULE_RE },
      { slot: 'personal', provider: CANONICAL_EDITOR_PROJECT, storePrefix, modulePattern: EDITOR_MEMORY_MODULE_RE },
    );
  }
  return rules.length ? rules : undefined;
}

/** Event-only source policy + primary DB config for personal/platform authorities. */
export function personalPlatformConfigOf(
  env: Pick<IPortablePlatformEnv, 'ROOT_SOURCE_MODE' | 'PLATFORM_PROVIDERS' | 'ROOT_SOURCE_DEPLOYMENT' | 'ROOT_SOURCE_DEPLOYMENT_EXTENSION'>,
  openDatabase: () => ISqlDatabase | null,
): IPersonalPlatformConfig {
  const originRules = platformOriginRulesOf(env.ROOT_SOURCE_MODE, env.PLATFORM_PROVIDERS);
  return {
    compiled: originRules ? undefined : extendRootSourceDeployment(env.ROOT_SOURCE_DEPLOYMENT, env.ROOT_SOURCE_DEPLOYMENT_EXTENSION),
    originRules,
    database: openDatabase,
  };
}

export function platformContentSourcePolicyOf(
  env: Pick<IPortablePlatformEnv, 'ROOT_SOURCE_MODE' | 'PLATFORM_PROVIDERS' | 'ROOT_SOURCE_DEPLOYMENT' | 'ROOT_SOURCE_DEPLOYMENT_EXTENSION'>,
  openDatabase: () => ISqlDatabase | null,
): IRootSourcePolicyPort | undefined {
  return personalPlatformRuntimeOf(personalPlatformConfigOf(env, openDatabase))?.policies();
}

export interface IPortablePlatformAuthorityContext {
  readonly database: ISqlDatabase;
  readonly platform: IPortablePlatformConfig;
  readonly verifier: AccessPassVerifier;
  readonly ttlMs: number;
  readonly sourcePolicy?: IRootSourcePolicyPort;
  readonly contentFetch: typeof fetch;
  readonly internalDatabase: (projectId: string) => IDatabaseRpc | null;
  readonly assertPublishedMedia?: (database: ISqlDatabase, projectId: string, document: unknown) => Promise<void>;
}

export function portablePlatformContentFor(
  projectId: string,
  ctx: Pick<IPortablePlatformAuthorityContext, 'database' | 'platform' | 'verifier' | 'ttlMs' | 'sourcePolicy' | 'contentFetch' | 'assertPublishedMedia'>,
  source?: IRootSourceAdmission,
): ReturnType<typeof rootContentController> {
  return rootContentController(projectId, {
    database: ctx.database,
    ttlMs: ctx.ttlMs,
    verifier: ctx.verifier,
    providers: (project) => providersFor(ctx.platform.storeTemplate, project),
    permissions: ctx.platform.permissionCatalogues ?? projectPermissions,
    schemas: createContentSchemas(serverSchemaBuilder),
    sourcePolicy: ctx.sourcePolicy,
    fetch: ctx.contentFetch,
    ...(ctx.assertPublishedMedia ? { assertPublishedMedia: ctx.assertPublishedMedia } : {}),
  }, source);
}

export function portablePlatformProjectMemoryFor(
  projectId: string,
  ctx: IPortablePlatformAuthorityContext,
  source: IRootSourceAdmission,
): ReturnType<typeof portableProjectMemoryController> {
  if (!ctx.sourcePolicy) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return portableProjectMemoryController(projectId, {
    database: ctx.database,
    verifier: ctx.verifier,
    providers: (project) => providersFor(ctx.platform.storeTemplate, project),
    permissions: ctx.platform.permissionCatalogues ?? projectPermissions,
    internalDatabase: ctx.internalDatabase,
    sourcePolicy: ctx.sourcePolicy,
    ttlMs: ctx.ttlMs,
    repositories: repositoryReachOf(ctx.platform),
  }, source);
}

export function portablePlatformResourceReadConfig(
  ctx: Pick<IPortablePlatformAuthorityContext, 'database' | 'platform' | 'verifier' | 'ttlMs'>,
): IRootResourceRuntimeConfig {
  return {
    telemetry: ctx.platform.telemetry,
    database: ctx.database,
    verifier: ctx.verifier,
    ttlMs: ctx.ttlMs,
    providers: (project) => providersFor(ctx.platform.storeTemplate, project),
    permissions: ctx.platform.permissionCatalogues ?? projectPermissions,
  };
}

export function portablePlatformSiteIconFor(
  projectId: string,
  ctx: Pick<IPortablePlatformAuthorityContext, 'database' | 'platform' | 'verifier' | 'ttlMs' | 'sourcePolicy' | 'contentFetch'>,
  source?: IRootSourceAdmission,
): ReturnType<typeof rootSiteIconController> {
  return rootSiteIconController(projectId, {
    database: ctx.database,
    ttlMs: ctx.ttlMs,
    verifier: ctx.verifier,
    providers: (project) => providersFor(ctx.platform.storeTemplate, project),
    permissions: ctx.platform.permissionCatalogues ?? projectPermissions,
    sourcePolicy: ctx.sourcePolicy,
    fetch: ctx.contentFetch,
  }, source);
}

export function portablePlatformPreviewReadConfigOf(
  database: ISqlDatabase,
  platform: Pick<IPortablePlatformConfig, 'storeTemplate'> & { readonly secrets?: ProjectSecrets | null },
  ticketKey: string,
): IRootPreviewReadConfig {
  return {
    database,
    ticketKey,
    providers: (project) => providersFor(platform.storeTemplate, project),
    ...(platform.secrets !== undefined ? { secrets: platform.secrets } : {}),
  };
}

export function portablePlatformPreviewConfigOf(
  ctx: Pick<IPortablePlatformAuthorityContext, 'database' | 'platform' | 'verifier' | 'ttlMs'>,
  ticketKey: string,
): IRootPreviewConfig {
  return { ...portablePlatformResourceReadConfig(ctx), ticketKey };
}
