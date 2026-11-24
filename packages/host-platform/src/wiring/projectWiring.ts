import { withBoundedBrowserCaching } from '@mosetta/server/browserCaching';
import type { FactoryGate } from '@mosetta/server/factoryGate';
import { aesGcmSealer, ProjectSecrets, secretsKeyOf, SqlSecrets } from '@mosetta/server/secrets';
import type { ISecretsKeyEnv } from '@mosetta/server/secrets';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { parseStoreConnectors, publicBaseOf } from '@mosetta/stores';
import { limitOf, SqlRegistry } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { hostContentThrough } from '../bridges/hostContent';
import { hostPreviewOf } from '../bridges/hostPreview';
import { hostProjectMemoryThrough } from '../bridges/hostProjectMemory';
import { hostSiteIconThrough } from '../bridges/hostSiteIcon';
import type { IMediaHttpAuthorityBinding } from '../bridges/platformInternalClient';
import type { IRootSourceAdmission } from '../bridges/sourcePolicyPort';
import { HOST_PROJECT, ProjectConfigError } from '../host/hostConfigTypes';
import { hostExecutionOf } from '../host/hostExecution';
import { personalAttachmentOf } from '../host/personalAttachment';
import { platformAttachmentOf } from '../host/platformExecution';
import { identityFailureResponse } from '../internal/internalAuth';
import type { IHttpFetcher } from '../internal/internalAuth';
import { projectPermissions } from '../permissions/projectPermissions';
import { frontDoorOf, serveFrontDoor, serveSiteFront, siteFrontOf } from '../platform/frontDoor';
import { serveProject } from '../platform/project';
import type { IProjectConfig } from '../platform/project';
import { contentStoreOf, platformDistributionsOf, providersFor, removalStoresOf } from '../platform/provisioning';
import type { IPlatformDistribution, IProvisioning } from '../platform/provisioning';
import {
  hostContentAuthorityOf,
  hostContentSourcePolicyOf,
  hostPersonalAuthorityOf,
  hostPlatformAuthorityOf,
  hostPreviewAuthorityOf,
  hostProjectMemoryAuthorityOf,
  hostResourceReadAuthorityOf,
  hostSourcePoliciesOf,
  mediaAuthorityOf,
  portableHostConfigOf,
} from './hostWiring';
import type { IHostPorts, IPortableHostEnv, IStandaloneHostIdentity } from './hostWiring';
import { parseStoreTemplate } from './platformWiring';

/** Portable dedicated-project environment fields (zero Cloudflare/DO dependencies). */
export interface IPortableProjectEnv extends IPortableHostEnv {
  readonly CABINET_ORIGIN?: string;
  readonly FRONT_HOST?: string;
  readonly LANDING_SITE?: string;
  readonly PLATFORM?: IHttpFetcher;
  readonly CABINET_SITE?: string;
  readonly CABINET_PROJECT?: string;
  readonly PLATFORM_PROVIDERS?: string;
  readonly PROJECTS_DOMAIN?: string;
  readonly TEMPLATE_PROJECT?: string;
  readonly NEWCOMER_PROJECT_LIMIT?: string;
}

export interface IProjectPorts extends IHostPorts {
  readonly registryDb: ISqlDatabase | null;
}

const DISTRIBUTIONS_TTL_MS = 60_000;

/** Reads the platform's public catalog of distributions and caches it for one minute. */
export function platformDistributions(base: string): () => Promise<readonly IPlatformDistribution[]> {
  let kept: { at: number; list: readonly IPlatformDistribution[] } | null = null;
  return async () => {
    if (kept && Date.now() - kept.at < DISTRIBUTIONS_TTL_MS) return kept.list;
    const res = await fetch(`${base}modules.json`);
    if (!res.ok) throw new Error(`the platform's catalog: ${res.status}`);
    kept = { at: Date.now(), list: platformDistributionsOf(await res.json(), base) };
    return kept.list;
  };
}

/**
 * Project secrets over a portable SQL registry database + root key (`SECRETS_KEK` or `SECRETS_KEY`).
 * Returns null if either the database or the root key is absent.
 */
export function projectSecretsOf(db: ISqlDatabase | null, env: ISecretsKeyEnv): ProjectSecrets | null {
  const key = secretsKeyOf(env);
  if (!db || !key) return null;
  return new ProjectSecrets(new SqlSecrets(db), aesGcmSealer(key));
}

/** Portable provisioning config assembled from the store template and registry database. */
export function portableProvisioningOf(env: IPortableProjectEnv, db: ISqlDatabase | null): IProvisioning | null {
  const projectsDomain = (env.PROJECTS_DOMAIN ?? '').trim().toLowerCase();
  if (!db || !env.PLATFORM_PROVIDERS || !projectsDomain) return null;
  const template = parseStoreTemplate(env.PLATFORM_PROVIDERS);
  const codeBase = publicBaseOf(parseStoreConnectors(template));
  return {
    ...(codeBase ? { distributions: platformDistributions(codeBase.endsWith('/') ? codeBase : `${codeBase}/`) } : {}),
    registry: new SqlRegistry(db),
    permissions: (project) => projectPermissions.read(providersFor(template, project), project.disabledDistributions),
    contentOf: (project) => contentStoreOf(template, project),
    removalOf: (project) => removalStoresOf(template, project),
    templateSubdomain: (env.TEMPLATE_PROJECT ?? '').trim().toLowerCase() || 'template',
    newcomerLimit: limitOf(Number((env.NEWCOMER_PROJECT_LIMIT ?? '').trim() || 0)),
    projectsDomain,
    platformDomain: (env.PLATFORM_DOMAIN ?? '').toLowerCase() || null,
  };
}

/** Assembles a portable dedicated-project config from env + Layer 1 ports. */
export function portableProjectConfigOf(env: IPortableProjectEnv, ports: IProjectPorts): IProjectConfig {
  const host = portableHostConfigOf(env, ports);
  const provisioning = portableProvisioningOf(env, ports.registryDb);
  const cabinet = Boolean(env.CABINET_SITE?.trim() || provisioning);
  const cabinetProject = (env.CABINET_PROJECT ?? '').trim();
  if (cabinet && !cabinetProject) throw new ProjectConfigError('CABINET_PROJECT is required for the cabinet host');
  return {
    ...host,
    projectId: cabinet ? cabinetProject : host.projectId,
    cabinetOrigin: (env.CABINET_ORIGIN ?? '').trim().replace(/\/+$/, '') || null,
    frontDoor: frontDoorOf(env.FRONT_HOST ?? '', host.publicOrigin, env.LANDING_SITE ?? '', env.PLATFORM ?? null),
    siteFront: siteFrontOf(env.CABINET_SITE ?? '', env.PLATFORM ?? null),
    provisioning,
  };
}

export interface IDedicatedProjectRequestOptions {
  readonly env: IPortableProjectEnv;
  readonly ctx?: IHostContext;
  readonly contentSource?: IRootSourceAdmission;
  readonly config: () => IProjectConfig;
  readonly runner: (config: IProjectConfig) => FactoryGate;
  readonly identityDiscovery?: (request: Request) => Response | null;
  readonly createIdentity?: (request: Request, config: IProjectConfig) => (IStandaloneHostIdentity & {
    forward(target: Request, send: (forwarded: Request) => Promise<Response>): Promise<Response>;
  }) | null;
  readonly createMediaFetch?: (
    projectId: string,
    origin: string,
    identity: IStandaloneHostIdentity | null,
    authority: IMediaHttpAuthorityBinding,
    sessionSecret: string | null,
    contentSource?: IRootSourceAdmission,
  ) => ((request: Request) => Promise<Response>) | undefined;
  readonly onError?: (error: unknown) => Response;
}

/** Portable dedicated-project Worker handler (front door, site front, BFF, authorities, FactoryGate). */
export async function serveDedicatedProject(request: Request, options: IDedicatedProjectRequestOptions): Promise<Response> {
  const discovery = options.identityDiscovery?.(request);
  if (discovery) return discovery;
  const fail = options.onError ?? identityFailureResponse;
  try {
    const base = options.config();
    const door = base.frontDoor;
    if (door && new URL(request.url).hostname.toLowerCase() === door.host) return serveFrontDoor(request, door);
    const identity = options.createIdentity?.(request, base) ?? null;
    const browser = await identity?.handleBrowser();
    if (browser) return browser;
    const projectId = base.projectId ?? HOST_PROJECT;
    const origin = new URL(request.url).origin;
    const preview = hostPreviewOf(request, projectId, identity, hostPreviewAuthorityOf(options.env, options.ctx), base.sessionSecret);
    const eventBase: IProjectConfig = {
      ...base,
      preview,
      resourceReadAuthority: hostResourceReadAuthorityOf(options.env, options.ctx),
      sourcePolicies: hostSourcePoliciesOf(options.env),
      contentSourcePolicy: hostContentSourcePolicyOf(options.env),
    };
    const contentAuthority = hostContentAuthorityOf(options.env);
    const siteIcon = identity ? hostSiteIconThrough(projectId, origin, identity, contentAuthority, options.contentSource) : null;
    const contentCommands = identity ? hostContentThrough(projectId, origin, identity, contentAuthority, options.contentSource) : null;
    const projectMemoryCommands = identity ? hostProjectMemoryThrough(projectId, identity, hostProjectMemoryAuthorityOf(options.env), options.contentSource) : null;
    const mediaAuthority = mediaAuthorityOf(options.env);
    const mediaFetch = mediaAuthority && options.createMediaFetch
      ? options.createMediaFetch(projectId, origin, identity, mediaAuthority, base.sessionSecret, options.contentSource)
      : undefined;
    const clientIp = base.clientIp;
    const config: IProjectConfig = {
      ...eventBase,
      siteIcon,
      contentCommands,
      projectMemoryCommands,
      mediaFetch,
      ...(identity ? {
        identity,
        execution: hostExecutionOf(identity, eventBase, options.ctx),
        personalExecution: personalAttachmentOf(identity, projectId, hostPersonalAuthorityOf(options.env), options.ctx, clientIp),
        platformExecution: platformAttachmentOf(identity, projectId, hostPlatformAuthorityOf(options.env), options.ctx, clientIp),
      } : {}),
    };
    const runner = options.runner(base);
    return withBoundedBrowserCaching(base.siteFront
      ? await serveSiteFront(
        request,
        base.siteFront,
        (own) => serveProject(own, config, runner, options.ctx),
        identity ? (target, send) => identity.forward(target, send) : undefined,
      )
      : await serveProject(request, config, runner, options.ctx));
  } catch (error) {
    if (error instanceof ProjectConfigError) return new Response(`mosetta: ${error.message}`, { status: 500 });
    return fail(error);
  }
}
