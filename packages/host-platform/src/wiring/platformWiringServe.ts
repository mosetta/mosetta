import { FactoryGate } from '@mosetta/server/factoryGate';
import { ServerTiming, withServerTiming } from '@mosetta/server/serverTiming';
import { useCapabilityFetch } from '@mosetta/server/storeCapability';
import type { IHostContext, IPreviewResourceGrant } from '@mosetta/server/storeCapability';
import type { IProjectRecord } from '@mosetta/tenancy';
import type { personalPlatformRuntimeOf } from '../authorities/personal/personalPlatform';
import type { IRootPreviewConfig, IRootPreviewReadConfig } from '../authorities/previewAuthority';
import type { IRootResourceRuntimeConfig } from '../authorities/resourceRuntime';
import type { IRootPlatformAuthorityBinding } from '../bridges/platformAuthorityPort';
import type { IRootSourcePolicies } from '../bridges/sourceBindings';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import { edgeCache } from '../host/host';
import type { IHostConfig } from '../host/hostConfigTypes';
import type { TPeople } from '../host/people';
import { serveProject } from '../platform/project';
import type { IProjectConfig } from '../platform/project';
import { palettesKeyOf } from '../platform/provisioning';
import { apiOriginOf, subdomainOf, withApiInternalSecret } from './hostWiring';
import type { IStandaloneHostIdentity } from './hostWiring';
import { PlatformConfigError } from './platformWiringConfig';
import type { IPortablePlatformConfig } from './platformWiringConfig';
import { assemblePlatformEventConfig } from './platformWiringEvent';
import type { PlatformRunnerPool } from './platformWiringInternal';
import { movedAddress, projectConfigFor } from './platformWiringProject';

export interface IPrivateServiceAdmission {
  readonly publisherProjectId: string;
  readonly admit: NonNullable<IHostConfig['serviceCall']>;
}

const NOBODY: TPeople = new Map();
const PLATFORM_EPOCH_TTL_MS = 10_000;

const plainText = (status: number, body: string): Response => new Response(body, {
  status,
  headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
});

export async function isPlatformSite(
  config: Pick<IPortablePlatformConfig, 'registry'>,
  hostname: string,
  projectsDomain: string,
): Promise<boolean> {
  const sub = subdomainOf(hostname, projectsDomain);
  if (sub !== null) return await config.registry.bySubdomain(sub).catch(() => null) !== null;
  return await config.registry.byCustomDomain(hostname).catch(() => null) !== null;
}

export interface IPlatformServeOptions {
  readonly admitPreview?: (projectId: string) => Promise<boolean>;
  readonly ctx?: IHostContext;
  readonly service?: IPrivateServiceAdmission;
  readonly contentSource?: IRootSourceAdmission;
  readonly scheme?: 'http' | 'https';
  readonly internalSecret: string | undefined;
  readonly runnerPool: PlatformRunnerPool;
  readonly cache?: () => ReturnType<typeof edgeCache>;
  readonly databaseGrant?: IHostConfig['databaseGrant'];
  readonly clientIp?: IHostConfig['clientIp'];
  readonly platformConfig: (options?: { readonly freshRegistry?: boolean }) => IPortablePlatformConfig;
  readonly identityDiscovery?: (request: Request) => Response | null;
  readonly createIdentity?: (request: Request, config: IProjectConfig) => IStandaloneHostIdentity | null;
  readonly sourcePolicies: () => IRootSourcePolicies | undefined;
  readonly contentSourcePolicy: () => IRootSourcePolicyPort | undefined;
  readonly personalPlatformRuntime: () => ReturnType<typeof personalPlatformRuntimeOf>;
  readonly controlAuthority: () => IRootPlatformAuthorityBinding | undefined;
  readonly previewConfig: () => IRootPreviewConfig;
  readonly previewReadConfig: () => IRootPreviewReadConfig;
  readonly resourceReadConfig: () => IRootResourceRuntimeConfig;
  readonly contentFetch: () => typeof fetch;
  readonly contentFor: (projectId: string, platform: IPortablePlatformConfig, source?: IRootSourceAdmission) => { handle(request: Request): Promise<Response> };
  readonly siteIconFor: (projectId: string, platform: IPortablePlatformConfig, source?: IRootSourceAdmission) => { handle(request: Request): Promise<Response> };
  readonly projectMemoryFor: (projectId: string, platform: IPortablePlatformConfig, source: IRootSourceAdmission) => { fetch(request: Request): Promise<Response> };
  readonly mediaAvailable: (projectId: string) => Promise<boolean>;
  readonly createMediaFetch: (
    ...args: [
      projectId: string,
      origin: string,
      identity: IStandaloneHostIdentity | null,
      sessionSecret: string | null,
      contentSource?: IRootSourceAdmission,
    ]
  ) => (request: Request) => Promise<Response>;
  readonly createServiceCall: (input: {
    readonly project: IProjectRecord;
    readonly origin: string;
    readonly config: IProjectConfig;
    readonly siteFetch: typeof fetch;
    readonly platform: IPortablePlatformConfig;
    readonly identity: IStandaloneHostIdentity | null;
    readonly ctx?: IHostContext;
  }) => NonNullable<IHostConfig['serviceCall']>;
  readonly bindResourceRead?: (ctx: IHostContext | undefined, projectId: string, originalPass: string) => Promise<{ fetch(request: Request): Promise<Response> }>;
  readonly bindPreview?: (
    ...args: [ctx: IHostContext | undefined, projectId: string, selected: string, grant: IPreviewResourceGrant]
  ) => Promise<{ readonly reader: { fetch(request: Request): Promise<Response> }; readonly isolationKey: string }>;
}

function needsFreshRegistry(request: Request, url: URL, hasService: boolean): boolean {
  const method = request.method.toUpperCase();
  const { pathname } = url;
  return hasService
    || method !== 'GET' && method !== 'HEAD'
    || request.headers.has('cookie')
    || request.headers.has('authorization')
    || pathname.startsWith('/__mosetta__/')
    || pathname.startsWith('/api/')
    || pathname === '/workbench'
    || pathname.startsWith('/workbench/');
}

async function resolveMovedOrMissing(
  url: URL,
  platform: IPortablePlatformConfig,
  scheme: 'http' | 'https',
): Promise<Response> {
  const moved = movedAddress(url, platform.projectsDomain, platform.platformDomain, scheme);
  const known = moved ? await platform.registry.bySubdomain(moved.subdomain) : null;
  if (moved && known?.status === 'active' && known.ready === true) return Response.redirect(moved.location, 301);
  return plainText(404, 'mosetta platform: not a project address');
}

async function resolvePlatformTarget(
  url: URL,
  platform: IPortablePlatformConfig,
  options: { readonly scheme: 'http' | 'https'; readonly service?: IPrivateServiceAdmission; readonly timing: ServerTiming },
): Promise<{ readonly project: IProjectRecord; readonly host: string } | Response> {
  const host = url.hostname.toLowerCase();
  if (host === platform.projectsDomain) {
    return Response.redirect(platform.cabinetOrigin ? `${platform.cabinetOrigin}/` : 'https://example.com/', 302);
  }
  const subdomain = subdomainOf(host, platform.projectsDomain);
  let project: IProjectRecord | null;
  if (subdomain) {
    project = await options.timing.measure('project', () => platform.registry.bySubdomain(subdomain));
  } else {
    const custom = options.service ? null : await options.timing.measure('project', () => platform.registry.byCustomDomain(host));
    if (!custom) return resolveMovedOrMissing(url, platform, options.scheme);
    project = custom;
  }
  if (!project || project.status !== 'active' || project.ready !== true) return plainText(404, `There is no site at ${host}.`);
  if (project.mode !== 'shared') {
    return options.service
      ? plainText(501, 'Private service invocation currently requires a shared project host.')
      : plainText(404, `There is no site at ${host}.`);
  }
  const expectedOrigin = `${options.scheme}://${project.subdomain}.${platform.projectsDomain}`;
  if (options.service && (project.id !== options.service.publisherProjectId || url.origin !== expectedOrigin)) {
    return plainText(403, 'The service invocation does not name this publisher.');
  }
  return { project, host };
}

function loadPlatformConfigOrResponse(
  options: IPlatformServeOptions,
  fresh: boolean,
): IPortablePlatformConfig | Response {
  try {
    return options.platformConfig(fresh ? { freshRegistry: true } : undefined);
  } catch (caught) {
    if (caught instanceof PlatformConfigError) return plainText(500, `mosetta platform: ${caught.message}`);
    throw caught;
  }
}

/** Portable shared-platform project handler (used by Cloudflare platformWorker and VPS). */
export async function servePlatformProject(request: Request, options: IPlatformServeOptions): Promise<Response> {
  const discovery = options.service ? null : options.identityDiscovery?.(request);
  if (discovery) return discovery;
  const url = new URL(request.url);
  const platform = loadPlatformConfigOrResponse(options, needsFreshRegistry(request, url, Boolean(options.service)));
  if (platform instanceof Response) return platform;

  const scheme = options.scheme ?? 'https';
  const timing = new ServerTiming();
  const target = await resolvePlatformTarget(url, platform, { scheme, service: options.service, timing });
  if (target instanceof Response) return target;

  const { project, host } = target;
  if (options.admitPreview && !await options.admitPreview(project.id)) return plainText(403, 'This preview is unavailable.');
  const reenter = (inner: Request): Promise<Response> => servePlatformProject(inner, { ...options, service: undefined, contentSource: undefined });
  const siteFetch: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const asked = new Request(input, init);
    const api = apiOriginOf(platform, scheme);
    if (api && platform.api && new URL(asked.url).origin === api) {
      return platform.api.fetch(withApiInternalSecret(asked, options.internalSecret));
    }
    return await isPlatformSite(platform, new URL(asked.url).hostname, platform.projectsDomain) ? reenter(asked) : fetch(asked);
  };
  const config: IProjectConfig = {
    ...projectConfigFor(platform, project, host, NOBODY, { databaseGrant: options.databaseGrant, clientIp: options.clientIp, scheme }),
    scopeIds: [],
    siteFetch,
  };
  const identity = options.service ? null : (options.createIdentity?.(request, config) ?? null);
  const browser = await identity?.handleBrowser();
  if (browser) return browser;

  const eventConfig = await assemblePlatformEventConfig(request, options, { url, project, platform, config, siteFetch, identity });
  const contentFetch = options.contentFetch();
  useCapabilityFetch(contentFetch);
  const runnerCache = options.cache ?? edgeCache;
  const runner = options.runnerPool.get(
    `${project.id}|${palettesKeyOf(project)}`,
    () => new FactoryGate(config.loader, config.providerOrigin, contentFetch, config.providers, runnerCache(), project.id, PLATFORM_EPOCH_TTL_MS),
  );
  return withServerTiming(await serveProject(request, eventConfig, runner, options.ctx), timing);
}
