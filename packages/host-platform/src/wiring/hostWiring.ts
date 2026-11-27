import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import type { ITranslator } from '@mosetta/content/i18n';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityDelegatedAccess, IIdentityDelegationRequest, IIdentityRequestCaller } from '@mosetta/identity';
import { withBoundedBrowserCaching } from '@mosetta/server/browserCaching';
import { FactoryGate } from '@mosetta/server/factoryGate';
import { aesGcmSealer, ProjectSecrets, secretsKeyOf, StoreSecrets } from '@mosetta/server/secrets';
import type { ISecretsKeyEnv } from '@mosetta/server/secrets';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IWorkerLoader } from '@mosetta/server/types';
import { parseStoreConnectors, publicBaseOf, StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { hostContentThrough } from '../bridges/hostContent';
import type { IContentAuthorityBinding } from '../bridges/hostContent';
import { hostPreviewOf } from '../bridges/hostPreview';
import type { IPreviewAuthorityBinding } from '../bridges/hostPreview';
import { hostProjectMemoryThrough } from '../bridges/hostProjectMemory';
import type { IProjectMemoryAuthorityBinding } from '../bridges/hostProjectMemory';
import type { IResourceReadAuthorityBinding } from '../bridges/hostResourceStore';
import { hostSiteIconThrough } from '../bridges/hostSiteIcon';
import type { IPersonalAuthorityEnv } from '../bridges/personalAuthorityPort';
import type { IPlatformAuthorityEnv, IRootPlatformAuthorityBinding } from '../bridges/platformAuthorityPort';
import { PlatformInternalClient } from '../bridges/platformInternalClient';
import type { IMediaHttpAuthorityBinding } from '../bridges/platformInternalClient';
import type { IRootSourcePolicies } from '../bridges/sourceBindings';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import { callerOutboundRequest } from '../host/callerOutbound';
import type { ICallerOutboundProps } from '../host/callerOutbound';
import { edgeCache, serveHost } from '../host/host';
import { hostTelemetryOf } from '../host/hostTelemetry';
import type { ITelemetryEnv } from '../host/hostTelemetry';
import { DEFAULT_EDIT_PAGES, HOST_PROJECT, hostMediaPath, ProjectConfigError } from '../host/hostConfigTypes';
import type { IHostConfig } from '../host/hostConfigTypes';
import { hostExecutionOf } from '../host/hostExecution';
import type { IHostIdentity } from '../host/hostIdentity';
import { personalAttachmentOf } from '../host/personalAttachment';
import type { IPersonalInvocationIdentity } from '../host/personalExecution';
import { platformAttachmentOf } from '../host/platformExecution';
import { INTERNAL_SECRET_HEADER, identityFailureResponse } from '../internal/internalAuth';
import type { IHttpFetcher } from '../internal/internalAuth';

/** Portable standalone-host environment fields (zero Cloudflare/DO dependencies). */
export interface IPortableHostEnv extends ISecretsKeyEnv, IPersonalAuthorityEnv, IPlatformAuthorityEnv, ITelemetryEnv {
  /** Plain HTTP fetcher / service binding to mosetta-platform for secret-guarded /internal/platform/* calls. */
  readonly PLATFORM?: IHttpFetcher;
  /** Optional internal base URL for PLATFORM calls (default: `https://platform.internal`). */
  readonly PLATFORM_ORIGIN?: string;
  readonly IDENTITY_ISSUER?: string;
  readonly IDENTITY_INTERNAL_SECRET?: string;
  readonly PREVIEW_AUTHORITY?: IPreviewAuthorityBinding;
  readonly RESOURCE_READ_AUTHORITY?: IResourceReadAuthorityBinding;
  readonly MEDIA_AUTHORITY?: IMediaHttpAuthorityBinding;
  readonly PROJECT_MEMORY_AUTHORITY?: IProjectMemoryAuthorityBinding;
  readonly CONTENT_AUTHORITY?: IContentAuthorityBinding;
  readonly ROOT_SOURCE_POLICIES?: IRootSourcePolicies;
  readonly LOADER?: IWorkerLoader;
  readonly ALLOWED_IPS?: string;
  readonly PROVIDERS?: string;
  readonly PUBLIC_ORIGIN?: string;
  readonly SESSION_SECRET?: string;
  readonly PROJECT_ID?: string;
  readonly AUTH_ORIGIN?: string;
  readonly EDITORS?: string;
  readonly EDIT_PAGES?: string;
  readonly PLATFORM_DOMAIN?: string;
}

export interface IHostPorts {
  readonly translator?: ITranslator | null;
  readonly databaseGrant?: IHostConfig['databaseGrant'];
  readonly clientIp?: IHostConfig['clientIp'];
  readonly telemetryFlushIntervalMs?: number;
}

/** Client IP allow-list secret, read before config parsing. */
export const projectAddressListOf = (env: Pick<IPortableHostEnv, 'ALLOWED_IPS'>): string | undefined => env.ALLOWED_IPS;

/**
 * Secrets of a single-project host: sealed under the host's root key (`SECRETS_KEK` or `SECRETS_KEY`),
 * stored in the project's own content store — no database needed.
 */
export function hostSecretsOf(env: ISecretsKeyEnv & { readonly PROVIDERS?: string }): ProjectSecrets | null {
  const key = secretsKeyOf(env);
  if (!key || !env.PROVIDERS) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(env.PROVIDERS);
  } catch {
    return null;
  }
  const store = new StoreConnectors(parseStoreConnectors(raw)).pick('content', 'get', 'put');
  if (!store) return null;
  return new ProjectSecrets(new StoreSecrets(store), aesGcmSealer(key));
}

/** Parses public identity account URL without obtaining an identity transport. */
export function identityAccountUrlOf(env: { readonly IDENTITY_ISSUER?: string }): string | null {
  try {
    const url = new URL((env.IDENTITY_ISSUER ?? '').trim());
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (url.protocol === 'https:' || url.protocol === 'http:' && local) && url.pathname === '/'
      && !url.username && !url.password && !url.search && !url.hash ? url.origin + '/account' : null;
  } catch {
    return null;
  }
}

/** Parses a portable single-project host config from env + Layer 1 ports. */
export function portableHostConfigOf(env: IPortableHostEnv, ports: IHostPorts = {}): IHostConfig {
  let providers: IStoreConnector[] = [];
  if (env.PROVIDERS) {
    let raw: unknown;
    try {
      raw = JSON.parse(env.PROVIDERS);
    } catch (e) {
      throw new ProjectConfigError(`PROVIDERS is not JSON: ${String((e as Error).message)}`);
    }
    providers = parseStoreConnectors(raw);
    if (!providers.length) throw new ProjectConfigError('PROVIDERS holds no valid provider entry');
  }
  const providerOrigin = publicBaseOf(providers);
  if (providers.length && !providerOrigin) throw new ProjectConfigError('PROVIDERS names no public-code store');
  const editPages = (env.EDIT_PAGES ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  return {
    providers,
    providerOrigin,
    publicOrigin: (env.PUBLIC_ORIGIN ?? '').replace(/\/+$/, ''),
    sessionSecret: env.SESSION_SECRET || null,
    authOrigin: (env.AUTH_ORIGIN ?? '').replace(/\/+$/, '') || null,
    accountUrl: identityAccountUrlOf(env),
    people: new Map(),
    scopeIds: ['common'],
    projectId: (env.PROJECT_ID ?? '').trim() || HOST_PROJECT,
    secrets: hostSecretsOf(env),
    editPages: editPages.length ? editPages : DEFAULT_EDIT_PAGES,
    loader: env.LOADER ?? null,
    translator: ports.translator ?? null,
    platformDomain: (env.PLATFORM_DOMAIN ?? '').toLowerCase() || null,
    databaseGrant: ports.databaseGrant,
    clientIp: ports.clientIp,
    telemetry: hostTelemetryOf(env, { flushIntervalMs: ports.telemetryFlushIntervalMs }),
  };
}

/** Constructs the secret-authenticated internal HTTP client to mosetta-platform when configured. */
export function hostPlatformInternalClientOf(
  env: Pick<IPortableHostEnv, 'PLATFORM' | 'PLATFORM_ORIGIN' | 'IDENTITY_INTERNAL_SECRET'>,
): PlatformInternalClient | null {
  if (!env.PLATFORM || !env.IDENTITY_INTERNAL_SECRET) return null;
  return new PlatformInternalClient({
    baseUrl: env.PLATFORM_ORIGIN?.trim() || 'https://platform.internal',
    secret: env.IDENTITY_INTERNAL_SECRET,
    fetch: env.PLATFORM,
  });
}

export const hostContentAuthorityOf = (env: IPortableHostEnv): IContentAuthorityBinding | undefined => env.CONTENT_AUTHORITY ?? hostPlatformInternalClientOf(env)?.contentAuthority();

export const hostSourcePoliciesOf = (env: Pick<IPortableHostEnv, 'ROOT_SOURCE_POLICIES'>): IRootSourcePolicies | undefined => env.ROOT_SOURCE_POLICIES;

export function hostContentSourcePolicyOf(env: IPortableHostEnv): Pick<IRootSourcePolicyPort, 'bind'> | undefined {
  const binding = hostContentAuthorityOf(env);
  if (!binding && env.PROJECT_MEMORY_AUTHORITY) {
    const memory = env.PROJECT_MEMORY_AUTHORITY;
    return { bind: (target, slot) => slot === 'content' ? memory.bindProjectMemory(target) : Promise.resolve(null) };
  }
  return binding ? { bind: (target, slot) => slot === 'content' ? binding.bindContent(target) : Promise.resolve(null) } : undefined;
}

export const hostPersonalAuthorityOf = (env: IPortableHostEnv) => env.PERSONAL_MEMORY_AUTHORITY ?? hostPlatformInternalClientOf(env)?.personalAuthority();

export const hostProjectMemoryAuthorityOf = (env: IPortableHostEnv): IProjectMemoryAuthorityBinding | undefined => env.PROJECT_MEMORY_AUTHORITY ?? hostPlatformInternalClientOf(env)?.projectMemoryAuthority();

export function mediaAuthorityOf(env: IPortableHostEnv): IMediaHttpAuthorityBinding | undefined {
  if (env.MEDIA_AUTHORITY && !env.PROJECT_ID?.trim()) throw new ProjectConfigError('MEDIA_AUTHORITY requires the actual PROJECT_ID');
  return env.MEDIA_AUTHORITY ?? (env.PROJECT_ID?.trim() ? hostPlatformInternalClientOf(env)?.mediaAuthority() : undefined);
}

export const hostResourceReadAuthorityOf = (env: IPortableHostEnv, ctx?: IHostContext) => env.RESOURCE_READ_AUTHORITY ?? hostPlatformInternalClientOf(env)?.resourceReadAuthority(ctx);

export const hostPlatformAuthorityOf = (env: IPortableHostEnv): IRootPlatformAuthorityBinding | undefined => env.PLATFORM_CONTROL_AUTHORITY ?? hostPlatformInternalClientOf(env)?.platformAuthority();

export const hostPreviewAuthorityOf = (env: IPortableHostEnv, ctx?: IHostContext) => env.PREVIEW_AUTHORITY ?? hostPlatformInternalClientOf(env)?.previewAuthority(ctx);

/** Reusable single-project FactoryGate cache keyed by loader + provider descriptor. */
export class HostRunnerCache {
  private warm: { readonly loader: IHostConfig['loader']; readonly key: string; readonly runner: FactoryGate } | null = null;

  get(config: Pick<IHostConfig, 'loader' | 'providerOrigin' | 'providers'>, cache: ReturnType<typeof edgeCache> = edgeCache()): FactoryGate {
    const key = JSON.stringify([config.providerOrigin, config.providers]);
    if (!this.warm || this.warm.loader !== config.loader || this.warm.key !== key) {
      this.warm = {
        loader: config.loader,
        key,
        runner: new FactoryGate(config.loader, config.providerOrigin, undefined, config.providers, cache),
      };
    }
    return this.warm.runner;
  }
}

/** Combined host-request identity contract implemented by IdentityHostAccess. */
export interface IStandaloneHostIdentity extends IHostIdentity, IPersonalInvocationIdentity {
  handleBrowser(): Promise<Response | null>;
  callbackCaller(): Promise<IIdentityRequestCaller | null>;
  delegate(selection: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess>;
  forward(target: Request, send: (request: Request) => Promise<Response>): Promise<Response>;
}

export interface IStandaloneHostRequestOptions {
  readonly env: IPortableHostEnv;
  readonly ctx?: IHostContext;
  readonly contentSource?: IRootSourceAdmission;
  readonly config: () => IHostConfig;
  readonly runner: (config: IHostConfig) => FactoryGate;
  readonly identityDiscovery?: (request: Request) => Response | null;
  readonly createIdentity?: (request: Request, config: IHostConfig) => IStandaloneHostIdentity | null;
  readonly createMediaFetch?: (
    projectId: string,
    origin: string,
    identity: IStandaloneHostIdentity | null,
    authority: IMediaHttpAuthorityBinding,
    sessionSecret: string | null,
    contentSource?: IRootSourceAdmission,
  ) => Promise<((request: Request) => Promise<Response>) | undefined>;
  readonly onError?: (error: unknown) => Response;
}

/** Portable standalone single-project host handler (used by Cloudflare hostWorker and VPS). */
export async function serveStandaloneHost(request: Request, options: IStandaloneHostRequestOptions): Promise<Response> {
  const discovery = options.identityDiscovery?.(request);
  if (discovery) return discovery;
  const fail = options.onError ?? identityFailureResponse;
  try {
    const base = options.config();
    const identity = options.createIdentity?.(request, base) ?? null;
    const browser = await identity?.handleBrowser();
    if (browser) return browser;
    const projectId = base.projectId ?? HOST_PROJECT;
    const origin = new URL(request.url).origin;
    const preview = hostPreviewOf(request, projectId, identity, hostPreviewAuthorityOf(options.env, options.ctx), base.sessionSecret);
    const eventConfig: IHostConfig = {
      ...base,
      preview,
      resourceReadAuthority: hostResourceReadAuthorityOf(options.env, options.ctx),
      sourcePolicies: hostSourcePoliciesOf(options.env),
      contentSourcePolicy: hostContentSourcePolicyOf(options.env),
    };
    const contentAuthority = hostContentAuthorityOf(options.env);
    const contentCommands = identity ? hostContentThrough(projectId, origin, identity, contentAuthority, options.contentSource) : null;
    const siteIcon = identity ? hostSiteIconThrough(projectId, origin, identity, contentAuthority, options.contentSource) : null;
    const projectMemoryCommands = identity ? hostProjectMemoryThrough(projectId, identity, hostProjectMemoryAuthorityOf(options.env), options.contentSource) : null;
    const mediaAuthority = mediaAuthorityOf(options.env);
    const mediaFetch = mediaAuthority && options.createMediaFetch
      ? await options.createMediaFetch(projectId, origin, identity, mediaAuthority, base.sessionSecret, options.contentSource)
      : undefined;
    const clientIp = base.clientIp;
    const assembled: IHostConfig = {
      ...eventConfig,
      contentCommands,
      siteIcon,
      projectMemoryCommands,
      mediaFetch,
      ...(identity ? {
        identity,
        execution: hostExecutionOf(identity, eventConfig, options.ctx),
        personalExecution: personalAttachmentOf(identity, projectId, hostPersonalAuthorityOf(options.env), options.ctx, clientIp),
        platformExecution: platformAttachmentOf(identity, projectId, hostPlatformAuthorityOf(options.env), options.ctx, clientIp),
      } : {}),
    };
    return withBoundedBrowserCaching(await serveHost(request, assembled, options.runner(base), options.ctx));
  } catch (error) {
    if (error instanceof ProjectConfigError) return new Response(`mosetta: ${error.message}`, { status: 500 });
    return fail(error);
  }
}

/** Public origin of the platform's API (`${scheme}://api.<platformDomain>` or explicit `apiOrigin`). */
export function apiOriginOf(
  platform: { readonly platformDomain: string | null; readonly api: IHttpFetcher | null; readonly apiOrigin?: string | null },
  scheme: 'http' | 'https' = 'https',
): string | null {
  if (!platform.api) return null;
  if (platform.apiOrigin) return platform.apiOrigin;
  return platform.platformDomain ? `${scheme}://api.${platform.platformDomain}` : null;
}

/** `<site>` of `<site>.<projectsDomain>`, or null for any other host (including deeper subdomains). */
export function subdomainOf(host: string, projectsDomain: string): string | null {
  const h = host.toLowerCase();
  if (!h.endsWith(`.${projectsDomain}`)) return null;
  const sub = h.slice(0, -(projectsDomain.length + 1));
  return sub && !sub.includes('.') ? sub : null;
}

/** Clones `request` with the platform's internal shared-secret header when configured. */
export function withApiInternalSecret(request: Request, secret: string | undefined): Request {
  if (!secret) return request;
  const headers = new Headers(request.headers);
  headers.set(INTERNAL_SECRET_HEADER, secret);
  return new Request(request, { headers });
}

/** Validates a CallerOutbound callback request, enforces content source admission, and delegates to `serveInner`. */
export async function handleHostCallerOutbound(
  request: Request,
  props: ICallerOutboundProps,
  serveInner: (forwarded: Request, contentSource?: IRootSourceAdmission) => Promise<Response>,
  options?: { readonly clientIpHeader?: string; readonly onError?: (error: unknown) => Response },
): Promise<Response> {
  const fail = options?.onError ?? identityFailureResponse;
  try {
    const forwarded = callerOutboundRequest(request, props, Date.now(), options?.clientIpHeader);
    if (forwarded instanceof Response) return forwarded;
    const pathname = new URL(forwarded.url).pathname;
    if (([CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH, SITE_ICON_COMMAND_PATH].includes(pathname) || hostMediaPath(pathname)) && !props.content) {
      throw new IdentityError('FORBIDDEN');
    }
    return await serveInner(forwarded, props.content);
  } catch (error) {
    return fail(error);
  }
}
