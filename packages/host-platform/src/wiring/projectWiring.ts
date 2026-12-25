import { STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { withBoundedBrowserCaching } from '@mosetta/server/browserCaching';
import type { FactoryGate } from '@mosetta/server/factoryGate';
import { aesGcmSealer, ProjectSecrets, secretsKeyOf, SqlSecrets } from '@mosetta/server/secrets';
import type { ISecretsKeyEnv } from '@mosetta/server/secrets';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { parseStoreConnectors, publicBaseOf } from '@mosetta/stores';
import { limitOf, SqlRegistry } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { IRootSourceAdmission } from '../bridges/sourcePolicyPort';
import { HostPlatformUnavailableError } from '../errors';
import { ProjectConfigError } from '../host/hostConfigTypes';
import { identityFailureResponse } from '../internal/internalAuth';
import type { IHttpFetcher } from '../internal/internalAuth';
import { projectPermissions } from '../permissions/projectPermissions';
import { frontDoorOf, serveFrontDoor, serveSiteFront, siteFrontOf } from '../platform/frontDoor';
import { serveProject } from '../platform/project';
import type { IProjectConfig } from '../platform/project';
import { SYSTEM_PALETTE_OWNERS } from '../palettes/systemPaletteOwners';
import { contentStoreOf, platformDistributionsOf, providersFor, removalStoresOf } from '../platform/provisioning';
import type { IPlatformDistribution, IProvisioning } from '../platform/provisioning';
import { logTelemetry, safeErrorOf } from '../platform/telemetry';
import { portableHostConfigOf } from './hostWiring';
import type { IHostPorts, IPortableHostEnv, IStandaloneHostIdentity } from './hostWiring';
import { assembleHostEventConfig } from './hostWiringAuthorities';
import type { TMediaFetchCreator } from './hostWiringAuthorities';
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
  readonly githubRoutes?: IProjectConfig['githubRoutes'];
}

const DISTRIBUTIONS_TTL_MS = 60_000;
const DECENTRALIZED_SWITCHABLE_OWNERS = [...new Set(
  Object.values(SYSTEM_PALETTE_OWNERS).filter((owner) => owner !== 'platform' && owner !== 'docs' && owner !== 'landing'),
)];

interface IOwnerCatalogOutcome {
  readonly owner: string;
  readonly index: unknown;
  readonly failed: boolean;
}

async function fetchOwnerCatalog(
  fetchImpl: typeof fetch,
  projectsPrefix: string,
  owner: string,
): Promise<IOwnerCatalogOutcome> {
  try {
    const res = await fetchImpl(`${projectsPrefix}${owner}/${STORE_INDEX_KEY}`);
    if (res.status === 404) {
      await res.body?.cancel();
      return { owner, index: null, failed: false };
    }
    if (!res.ok) {
      await res.body?.cancel();
      logTelemetry('warn', 'platform.distributions.owner_error', { owner, status: res.status });
      return { owner, index: null, failed: true };
    }
    return { owner, index: await res.json() as unknown, failed: false };
  } catch (caught) {
    // safe: transient owner failure marks the merge partial so incomplete lists are not cached
    logTelemetry('warn', 'platform.distributions.owner_error', { owner, error: safeErrorOf(caught) });
    return { owner, index: null, failed: true };
  }
}

async function mergeDecentralizedDistributions(
  byNamespace: Map<string, IPlatformDistribution>,
  options: {
    readonly projectsPrefix: string;
    readonly context: 'setup' | 'installed';
    readonly fetchImpl: typeof fetch;
  },
): Promise<boolean> {
  const { projectsPrefix, context, fetchImpl } = options;
  const outcomes = await Promise.all(
    DECENTRALIZED_SWITCHABLE_OWNERS.map((owner) => fetchOwnerCatalog(fetchImpl, projectsPrefix, owner)),
  );
  let partialFailure = false;
  for (const outcome of outcomes) {
    if (outcome.failed) {
      partialFailure = true;
      continue;
    }
    if (!outcome.index) continue;
    const ownerBase = `${projectsPrefix}${outcome.owner}/`;
    for (const item of platformDistributionsOf(outcome.index, ownerBase, context)) {
      if (!byNamespace.has(item.namespace) || SYSTEM_PALETTE_OWNERS[item.namespace] === outcome.owner) {
        byNamespace.set(item.namespace, item);
      }
    }
  }
  return partialFailure;
}

/** Reads the platform's public catalog of distributions (merging decentralized owner catalogs) and caches it for one minute. */
export function platformDistributions(
  base: string,
  context: 'setup' | 'installed' = 'setup',
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): () => Promise<readonly IPlatformDistribution[]> {
  let kept: { at: number; list: readonly IPlatformDistribution[] } | null = null;
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  const projectsPrefix = normalizedBase.endsWith('/projects/platform/')
    ? normalizedBase.slice(0, -'platform/'.length)
    : null;
  return async () => {
    if (kept && Date.now() - kept.at < DISTRIBUTIONS_TTL_MS) return kept.list;
    const res = await fetchImpl(`${normalizedBase}${STORE_INDEX_KEY}`);
    if (!res.ok) {
      await res.body?.cancel();
      throw new HostPlatformUnavailableError(`the platform's catalog: ${res.status}`);
    }
    const platformJson = await res.json() as unknown;
    const byNamespace = new Map<string, IPlatformDistribution>();
    for (const item of platformDistributionsOf(platformJson, normalizedBase, context)) {
      byNamespace.set(item.namespace, item);
    }
    const partialFailure = projectsPrefix
      ? await mergeDecentralizedDistributions(byNamespace, { projectsPrefix, context, fetchImpl })
      : false;
    const list = [...byNamespace.values()];
    if (partialFailure) return kept ? kept.list : list;
    kept = { at: Date.now(), list };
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
    githubRoutes: ports.githubRoutes ?? null,
  };
}

export interface IDedicatedProjectRequestOptions {
  readonly env: IPortableProjectEnv;
  readonly ctx?: IHostContext;
  readonly contentSource?: IRootSourceAdmission;
  readonly config: () => IProjectConfig;
  readonly runner: (config: IProjectConfig) => FactoryGate;
  readonly identityDiscovery?: (request: Request) => Response | null;
  readonly createIdentity?: (request: Request, config: IProjectConfig) => IStandaloneHostIdentity | null;
  readonly createMediaFetch?: TMediaFetchCreator<((request: Request) => Promise<Response>) | undefined>;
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
    const config = await assembleHostEventConfig(request, base, {
      env: options.env,
      ctx: options.ctx,
      identity,
      contentSource: options.contentSource,
      createMediaFetch: options.createMediaFetch,
    });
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
    // safe: dedicated project boundary translates config and identity errors into HTTP responses
    if (error instanceof ProjectConfigError) return new Response(`mosetta: ${error.message}`, { status: 500 });
    return fail(error);
  }
}
