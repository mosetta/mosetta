import {
  AccessPassPolicy,
  AccessPassVerifier,
  CurrentProjectAccessCache,
  IdentityCallerProfiles,
  IdentityClient,
  IdentityError,
  IdentityProfiles,
  IdentityRequestAccess,
  PublicAccessKeysCache,
} from '@mosetta/identity';
import type { IIdentityBrowserAccess } from '@mosetta/identity';
import type { TInternalFetch } from '@mosetta/host-platform/internal';
import { AuthHttpClient, IdentityReplies, IdentityRpcTransport } from '../transport/transport';
import type { IIdentityServiceBinding } from '../transport/transport';

export interface IIdentityConsumerEnv {
  readonly IDENTITY_ISSUER?: string;
  readonly IDENTITY_AUDIENCE?: string;
  readonly AUTHORIZATION_TTL_MS?: string;
  readonly IDENTITY_INTERNAL_SECRET?: string;
  /** Either an HTTP fetcher (CF Service Binding / custom fetch) or an in-process IIdentityServiceBinding. */
  readonly IDENTITY_AUTHORITY?: IIdentityServiceBinding | TInternalFetch;
}

export interface IAuthConsumerCaches {
  readonly ttlMs: number;
  readonly policy: AccessPassPolicy;
  readonly keys: PublicAccessKeysCache;
  readonly capabilities: CurrentProjectAccessCache;
  readonly profiles: IdentityCallerProfiles;
  readonly identities: IdentityProfiles;
}

export interface IIdentityConsumerConfig extends IAuthConsumerCaches {
  readonly binding: IIdentityServiceBinding;
}

export function createAuthConsumerCaches(issuer: string, audience: string, ttlMs = 10_000): IAuthConsumerCaches {
  return {
    ttlMs,
    policy: new AccessPassPolicy({ issuer, audience }),
    keys: new PublicAccessKeysCache(),
    profiles: new IdentityCallerProfiles(),
    identities: new IdentityProfiles(Date.now, ttlMs),
    capabilities: new CurrentProjectAccessCache(null, Date.now, ttlMs),
  };
}

export function isHttpFetcher(value: unknown): value is { fetch(request: Request): Promise<Response> } {
  return !!value && typeof value === 'object' && typeof (value as { fetch?: unknown }).fetch === 'function';
}

function isIdentityBinding(value: unknown): value is IIdentityServiceBinding {
  return !!value && typeof value === 'object' && typeof (value as { publicKeys?: unknown }).publicKeys === 'function';
}

export function resolveAuthorityBinding(
  authority: IIdentityServiceBinding | TInternalFetch | undefined,
  issuer: string | undefined,
  internalSecret: string | undefined,
): IIdentityServiceBinding {
  if (!authority) throw new IdentityError('INVALID_CONFIG');
  if (typeof authority === 'function') {
    if (!issuer || !internalSecret) throw new IdentityError('INVALID_CONFIG');
    return new AuthHttpClient({ baseUrl: issuer, secret: internalSecret, fetch: authority });
  }
  if (isHttpFetcher(authority)) {
    if (internalSecret) {
      if (!issuer) throw new IdentityError('INVALID_CONFIG');
      return new AuthHttpClient({ baseUrl: issuer, secret: internalSecret, fetch: authority });
    }
    if (isIdentityBinding(authority)) return authority;
    throw new IdentityError('INVALID_CONFIG');
  }
  return authority;
}

const consumers = new WeakMap<object, IAuthConsumerCaches>();

/** Public verifier caches contain data only; obtain the authority transport from the current event. */
export function identityConsumerConfigOf(env: IIdentityConsumerEnv): IIdentityConsumerConfig {
  if (!env.IDENTITY_AUTHORITY || !env.IDENTITY_ISSUER || !env.IDENTITY_AUDIENCE) throw new IdentityError('INVALID_CONFIG');
  const binding = resolveAuthorityBinding(env.IDENTITY_AUTHORITY, env.IDENTITY_ISSUER, env.IDENTITY_INTERNAL_SECRET);
  let data = consumers.get(env);
  if (!data) {
    if (env.AUTHORIZATION_TTL_MS !== undefined && !/^\d+$/.test(env.AUTHORIZATION_TTL_MS)) throw new IdentityError('INVALID_CONFIG');
    const ttlMs = env.AUTHORIZATION_TTL_MS === undefined ? 10_000 : Number(env.AUTHORIZATION_TTL_MS);
    data = createAuthConsumerCaches(env.IDENTITY_ISSUER, env.IDENTITY_AUDIENCE, ttlMs);
    consumers.set(env, data);
  }
  return { ...data, binding };
}

export function createIdentityConsumer(
  caches: IAuthConsumerCaches,
  binding: IIdentityServiceBinding,
  browser?: IIdentityBrowserAccess,
): IdentityRequestAccess {
  const keys = caches.keys.using(async () => IdentityReplies.value(await binding.publicKeys()));
  const client = new IdentityClient(new AccessPassVerifier(caches.policy, keys), new IdentityRpcTransport(binding), caches.capabilities, caches.identities);
  return new IdentityRequestAccess(
    client,
    browser,
    { delegate: async (token, selection) => IdentityReplies.value(await binding.delegate(token, selection)) },
    caches.profiles,
  );
}

export function identityConsumerOf(env: IIdentityConsumerEnv, browser?: IIdentityBrowserAccess): IdentityRequestAccess {
  const data = identityConsumerConfigOf(env);
  return createIdentityConsumer(data, data.binding, browser);
}

export function createAccessPassVerifier(caches: IAuthConsumerCaches, binding: IIdentityServiceBinding): AccessPassVerifier {
  return new AccessPassVerifier(caches.policy, caches.keys.using(async () => IdentityReplies.value(await binding.publicKeys())));
}

export function identityVerifierOf(env: IIdentityConsumerEnv): AccessPassVerifier {
  const data = identityConsumerConfigOf(env);
  return createAccessPassVerifier(data, data.binding);
}
