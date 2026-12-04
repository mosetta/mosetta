import { Errors } from '@mosetta/core';
import { withBoundedBrowserCaching } from '@mosetta/server/browserCaching';
import { FactoryGate } from '@mosetta/server/factoryGate';
import { aesGcmSealer, ProjectSecrets, secretsKeyOf, StoreSecrets } from '@mosetta/server/secrets';
import type { ISecretsKeyEnv } from '@mosetta/server/secrets';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { parseStoreConnectors, publicBaseOf, StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IRootSourceAdmission } from '../bridges/sourcePolicyPort';
import { callerOutboundRequest } from '../host/callerOutbound';
import type { ICallerOutboundProps } from '../host/callerOutbound';
import { edgeCache, serveHost } from '../host/host';
import { DEFAULT_EDIT_PAGES, HOST_PROJECT, ProjectConfigError } from '../host/hostConfigTypes';
import type { IHostConfig } from '../host/hostConfigTypes';
import { hostTelemetryOf } from '../host/hostTelemetry';
import { INTERNAL_SECRET_HEADER, identityFailureResponse } from '../internal/internalAuth';
import type { IHttpFetcher } from '../internal/internalAuth';
import {
  assembleHostEventConfig,
  assertContentSourceForCallback,
  hostContentAuthorityOf,
  hostContentSourcePolicyOf,
  hostPersonalAuthorityOf,
  hostPlatformAuthorityOf,
  hostPlatformInternalClientOf,
  hostPreviewAuthorityOf,
  hostProjectMemoryAuthorityOf,
  hostResourceReadAuthorityOf,
  hostSourcePoliciesOf,
  mediaAuthorityOf,
} from './hostWiringAuthorities';
import type { IHostPorts, IPortableHostEnv, IStandaloneHostIdentity, TMediaFetchCreator } from './hostWiringAuthorities';

export {
  hostContentAuthorityOf,
  hostContentSourcePolicyOf,
  hostPersonalAuthorityOf,
  hostPlatformAuthorityOf,
  hostPlatformInternalClientOf,
  hostPreviewAuthorityOf,
  hostProjectMemoryAuthorityOf,
  hostResourceReadAuthorityOf,
  hostSourcePoliciesOf,
  mediaAuthorityOf,
};
export type { IHostPorts, IPortableHostEnv, IStandaloneHostIdentity };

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
    // fallback: malformed PROVIDERS JSON disables single-host store secrets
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
    // fallback: invalid IDENTITY_ISSUER omits public account link
    return null;
  }
}

function parseHostProviders(rawProviders: string | undefined): { readonly providers: IStoreConnector[]; readonly providerOrigin: string } {
  let providers: IStoreConnector[] = [];
  if (rawProviders) {
    let raw: unknown;
    try {
      raw = JSON.parse(rawProviders);
    } catch (caught) {
      throw new ProjectConfigError(`PROVIDERS is not JSON: ${Errors.toError(caught).message}`, Errors.toError(caught));
    }
    providers = parseStoreConnectors(raw);
    if (!providers.length) throw new ProjectConfigError('PROVIDERS holds no valid provider entry');
  }
  const providerOrigin = publicBaseOf(providers);
  if (providers.length && !providerOrigin) throw new ProjectConfigError('PROVIDERS names no public-code store');
  return { providers, providerOrigin };
}

/** Parses a portable single-project host config from env + Layer 1 ports. */
export function portableHostConfigOf(env: IPortableHostEnv, ports: IHostPorts = {}): IHostConfig {
  const { providers, providerOrigin } = parseHostProviders(env.PROVIDERS);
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

/** Reusable single-project FactoryGate cache keyed by loader + provider descriptor. */
export class HostRunnerCache {
  private warm: { readonly loader: IHostConfig['loader']; readonly key: string; readonly runner: FactoryGate } | null = null;

  constructor(private readonly storeFetch?: typeof fetch) {}

  get(config: Pick<IHostConfig, 'loader' | 'providerOrigin' | 'providers'>, cache: ReturnType<typeof edgeCache> = edgeCache()): FactoryGate {
    const key = JSON.stringify([config.providerOrigin, config.providers]);
    if (!this.warm || this.warm.loader !== config.loader || this.warm.key !== key) {
      this.warm = {
        loader: config.loader,
        key,
        runner: new FactoryGate(config.loader, config.providerOrigin, this.storeFetch, config.providers, cache),
      };
    }
    return this.warm.runner;
  }
}

export interface IStandaloneHostRequestOptions {
  readonly env: IPortableHostEnv;
  readonly ctx?: IHostContext;
  readonly contentSource?: IRootSourceAdmission;
  readonly config: () => IHostConfig;
  readonly runner: (config: IHostConfig) => FactoryGate;
  readonly identityDiscovery?: (request: Request) => Response | null;
  readonly createIdentity?: (request: Request, config: IHostConfig) => IStandaloneHostIdentity | null;
  readonly createMediaFetch?: TMediaFetchCreator<Promise<((request: Request) => Promise<Response>) | undefined>>;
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
    const assembled = await assembleHostEventConfig(request, base, {
      env: options.env,
      ctx: options.ctx,
      identity,
      contentSource: options.contentSource,
      createMediaFetch: options.createMediaFetch,
    });
    return withBoundedBrowserCaching(await serveHost(request, assembled, options.runner(base), options.ctx));
  } catch (error) {
    // safe: top-level host boundary translates config and identity errors into HTTP responses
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
  ...args: [
    request: Request,
    props: ICallerOutboundProps,
    serveInner: (forwarded: Request, contentSource?: IRootSourceAdmission) => Promise<Response>,
    options?: { readonly clientIpHeader?: string; readonly onError?: (error: unknown) => Response },
  ]
): Promise<Response> {
  const [request, props, serveInner, options] = args;
  const fail = options?.onError ?? identityFailureResponse;
  try {
    const forwarded = callerOutboundRequest(request, props, Date.now(), options?.clientIpHeader);
    if (forwarded instanceof Response) return forwarded;
    assertContentSourceForCallback(new URL(forwarded.url).pathname, props.content);
    return await serveInner(forwarded, props.content);
  } catch (error) {
    // safe: outbound entrypoint boundary converts errors into sanitized HTTP failure responses
    return fail(error);
  }
}
