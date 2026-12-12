import { IdentityError } from '@mosetta/identity';
import { FactoryGate } from '@mosetta/server/factoryGate';
import type { IMembership, IUserRef } from '@mosetta/tenancy';
import type { IBrowserBinding, IPagePhotographer } from '@mosetta/web-scout';
import type { IApiCodeIoConfig } from '../authorities/apiCodeIo';
import { TELEMETRY_CALLBACK_DOORS } from '../host/hostExecution';
import type { IApiIdentity } from '../platform/apiAccess';
import { ApiModules } from '../platform/apiHost';
import type { IPublishTarget } from '../platform/apiHost';
import type { IProjectConfig } from '../platform/project';
import type { IPortableApiBuilder, IPortableApiConfig, IPortableSitesConfig } from './apiWiringConfig';

export interface IPortableApiReady {
  readonly config: IProjectConfig;
  readonly codeIo: () => IApiCodeIoConfig;
  readonly runner: FactoryGate;
  readonly targets: ReadonlyMap<string, IPublishTarget>;
  readonly projectRegistry: IPortableApiConfig['projectRegistry'];
  readonly cabinetProjectId: string | null;
  readonly operatorPermission: string | null;
  readonly palettes: IPortableApiConfig['palettes'];
  readonly modules: ApiModules;
  readonly sites: IPortableSitesConfig | null;
  readonly editorContent: (() => Promise<string | null>) | null;
  readonly builder: IPortableApiBuilder | null;
  readonly registry: string;
}

export interface IPortableSiteReach {
  readonly projectsDomain: string;
  sitesOf(user: IUserRef): Promise<readonly IMembership[]>;
  fetch(request: Request): Promise<Response>;
  contentModule(): Promise<string | null>;
  readonly browser?: IPagePhotographer | IBrowserBinding | null;
}

export interface IPortableCodeReach {
  readonly projectsDomain: string;
  sitesOf(user: IUserRef): Promise<readonly IMembership[]>;
  api(request: Request): Promise<Response>;
  site(request: Request): Promise<Response>;
  readonly registry: string;
  readonly fetch?: typeof fetch;
}

export interface IApiReachNetworkOptions {
  readonly clientIp?: (request: Request) => string | undefined;
  readonly clientIpHeader?: string;
  readonly scheme?: 'http' | 'https';
}

const API_EPOCH_TTL_MS = 10_000;

type TTargetedSiteIdentity = IApiIdentity & {
  hasSiteAccess?: (registry: IPortableSitesConfig['registry'], user: { readonly id: string }, subdomain: string) => Promise<boolean>;
};

/** Creates the ready API runtime handle (FactoryGate + lazy CodeIo + ApiModules). */
export function createApiReady(
  configured: IPortableApiConfig,
  codeIoFactory: () => IApiCodeIoConfig,
  editorContentFactory?: (platformCode: string) => () => Promise<string | null>,
): IPortableApiReady {
  const runner = new FactoryGate(
    configured.project.loader, configured.project.providerOrigin, configured.storeFetch,
    configured.project.providers, null, '', API_EPOCH_TTL_MS, [],
  );
  let codeIo: IApiCodeIoConfig | null = null;
  return {
    config: configured.project,
    codeIo: () => codeIo ??= codeIoFactory(),
    runner,
    targets: configured.targets,
    projectRegistry: configured.projectRegistry,
    cabinetProjectId: configured.cabinetProjectId,
    operatorPermission: configured.operatorPermission,
    palettes: configured.palettes,
    modules: new ApiModules(configured.project.providers, configured.namespace, configured.storeFetch),
    sites: configured.sites,
    editorContent: configured.sites && editorContentFactory ? editorContentFactory(configured.sites.platformCode) : null,
    builder: configured.builder,
    registry: configured.registry,
  };
}

function warnSiteReachRejected(phase: string, started: number, error: unknown): void {
  const stack = error instanceof Error ? (error.stack ?? '').slice(0, 8192) : '';
  const cause = stack.includes('IdentityCallerProfiles') ? 'PROFILE_WINDOW'
    : stack.includes('PublicAccessKeysCache') ? 'PUBLIC_KEYS' : 'UNKNOWN';
  console.warn('[mosetta] Site reach rejected', {
    phase, cause, code: error instanceof IdentityError ? error.code : 'UNEXPECTED', elapsedMs: Date.now() - started,
  });
}

export async function assertOkForwardResponse(response: Response): Promise<Response> {
  if ([401, 403, 503].includes(response.status)) {
    await response.body?.cancel();
    throw new IdentityError(response.status === 401 ? 'INVALID_PASS' : response.status === 403 ? 'FORBIDDEN' : 'IDENTITY_UNAVAILABLE');
  }
  return response;
}

/** A known disabled site capability is a tool outcome independent of the identity service. */
async function siteResponse(request: Request, response: Response): Promise<Response> {
  if (response.status === 503 && response.headers.get('content-type')?.startsWith('application/json')) {
    const { pathname } = new URL(request.url);
    if (TELEMETRY_CALLBACK_DOORS.some(({ path, methods }) => path === pathname && methods.includes(request.method))) {
      const payload = await response.clone().json().catch(() => null) as { error?: { code?: unknown } } | null;
      if (payload?.error?.code === 'TELEMETRY_UNAVAILABLE') return response;
    }
  }
  return assertOkForwardResponse(response);
}

async function checkSiteAccess(input: {
  readonly identity: IApiIdentity;
  readonly registry: IPortableSitesConfig['registry'];
  readonly person: { readonly id: string };
  readonly subdomain: string;
  readonly projectsDomain: string;
  readonly hostname: string;
}): Promise<boolean> {
  const targeted = input.identity as TTargetedSiteIdentity;
  if (typeof targeted.hasSiteAccess === 'function') {
    return targeted.hasSiteAccess(input.registry, input.person, input.subdomain);
  }
  const allowed = await input.identity.sites(input.registry, input.person);
  return allowed.some(({ project }) => input.hostname === `${project.subdomain}.${input.projectsDomain}`);
}

function resolveProjectSubdomain(url: URL, expectedProtocol: string, suffix: string): string {
  const sub = url.protocol === expectedProtocol && !url.port && url.hostname.endsWith(suffix)
    ? url.hostname.slice(0, -suffix.length)
    : '';
  if (!sub || sub.includes('.')) throw new IdentityError('FORBIDDEN');
  return sub;
}

/** Portable siteReach factory forwarding client address and enforcing per-request site authorization. */
export function createApiSiteReach(
  ...args: [
    sites: IPortableSitesConfig,
    editorContent: () => Promise<string | null>,
    request: Request,
    identity: IApiIdentity,
    options?: IApiReachNetworkOptions,
  ]
): IPortableSiteReach {
  const [sites, editorContent, request, identity, options] = args;
  const clientIpHeader = options?.clientIpHeader ?? 'cf-connecting-ip';
  const address = options?.clientIp ? options.clientIp(request) : (request.headers.get('cf-connecting-ip') ?? undefined);
  const expectedProtocol = `${options?.scheme ?? 'https'}:`;
  const suffix = `.${sites.projectsDomain}`;
  const allowedSubdomains = new Map<string, Promise<boolean>>();
  const checkCachedAccess = (person: { readonly id: string }, subdomain: string, hostname: string): Promise<boolean> => {
    const cacheKey = `${person.id}:${subdomain}`;
    let check = allowedSubdomains.get(cacheKey);
    if (!check) {
      check = checkSiteAccess({ identity, registry: sites.registry, person, subdomain, projectsDomain: sites.projectsDomain, hostname });
      allowedSubdomains.set(cacheKey, check);
      check.catch(() => {
        if (allowedSubdomains.get(cacheKey) === check) allowedSubdomains.delete(cacheKey);
      });
    }
    return check;
  };
  return {
    projectsDomain: sites.projectsDomain,
    sitesOf: async (user) => {
      const started = Date.now();
      try {
        return await identity.sites(sites.registry, user);
      } catch (error) {
        warnSiteReachRejected('SITE_LIST', started, error);
        throw error;
      }
    },
    contentModule: editorContent,
    browser: sites.browser,
    fetch: async (outward) => {
      const url = new URL(outward.url);
      const started = Date.now();
      let phase = 'SITE_PERSON';
      try {
        const person = await identity.person();
        phase = 'SITE_MEMBERSHIPS';
        const subdomain = resolveProjectSubdomain(url, expectedProtocol, suffix);
        if (!await checkCachedAccess(person, subdomain, url.hostname)) throw new IdentityError('FORBIDDEN');
        if (address) outward.headers.set(clientIpHeader, address);
        phase = 'SITE_FORWARD';
        const response = await identity.forward(outward, (forwarded) => sites.platform ? sites.platform.fetch(forwarded) : fetch(forwarded));
        return await siteResponse(outward, response);
      } catch (error) {
        warnSiteReachRejected(phase, started, error);
        throw error;
      }
    },
  };
}
