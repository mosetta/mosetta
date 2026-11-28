import {
  AccessKeyRepository,
  AccessPassPolicy,
  CurrentProjectAccessCache,
  IdentityError,
} from '@mosetta/identity';
import type { IOidcConfig } from '@mosetta/identity';
import { ProjectAuthorizationHttpClient } from '@mosetta/host-platform';
import type { IHttpFetcher, IProjectAuthorizationBinding } from '@mosetta/host-platform';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { IBrowserSessionStore } from '../browser/browserSessionStore';
import { isHttpFetcher } from '../consumer/consumer';
import type { IVerifiedProviderIdentities } from '../oidc/verifiedPeople';
import { createSignInConfig, normalizeIdentityOrigin } from './runtime';
import type { IAuthRuntimeConfig, IIdentityRuntime } from './runtime';
import type { IIdentitySignInConfig } from './signIn';

/** Portable environment contract for the Mosetta identity authority (zero Cloudflare/DO bindings). */
export interface IPortableIdentityEnv {
  readonly ALLOWED_IPS?: string;
  readonly IDENTITY_ISSUER?: string;
  readonly IDENTITY_AUDIENCE?: string;
  readonly IDENTITY_SIGNING_KEYS?: string;
  readonly IDENTITY_ACTIVE_KID?: string;
  readonly IDENTITY_INTERNAL_SECRET?: string;
  readonly AUTHORIZATION_TTL_MS?: string;
  readonly INVITATION_TTL_SECONDS?: string;
  readonly PROJECT_AUTHORIZATION?: IProjectAuthorizationBinding | IHttpFetcher;
  readonly PROJECT_AUTHORIZATION_ORIGIN?: string;
  readonly OIDC_ISSUER?: string;
  readonly OIDC_CLIENT_ID?: string;
  readonly OIDC_CLIENT_SECRET?: string;
  /** Optional OIDC token endpoint auth method: 'client_secret_post' (default) or 'client_secret_basic'. */
  readonly OIDC_CLIENT_AUTH?: IOidcConfig['clientAuthentication'];
  /** Optional identity adapter: 'none' (default, pure OIDC) or 'workos' (opt-in legacy GitHub bridge). */
  readonly OIDC_IDENTITY_ADAPTER?: 'none' | 'workos';
  /** Private WorkOS User Management API key — only used when OIDC_IDENTITY_ADAPTER is 'workos'. */
  readonly WORKOS_API_KEY?: string;
  /** Trusted server adapter for the configured OIDC provider; never selected by HTTP input. */
  readonly VERIFIED_PROVIDER_IDENTITIES?: IVerifiedProviderIdentities;
  readonly CABINET_ORIGIN?: string;
  /** Optional comma-separated OIDC subjects or person IDs granted 365-day browser sessions (e.g. canary accounts). */
  readonly LONG_SESSION_SUBJECTS?: string;
}

export interface IIdentitySignInConfigInput {
  readonly env: IPortableIdentityEnv;
  readonly db: ISqlDatabase | null;
  readonly sessions: IBrowserSessionStore | undefined;
  readonly runtime: IIdentityRuntime;
  readonly identities?: IVerifiedProviderIdentities;
}

export const identityAddressListOf = (env: Pick<IPortableIdentityEnv, 'ALLOWED_IPS'>): string | undefined => env.ALLOWED_IPS;
export const identityInternalSecretOf = (env: Pick<IPortableIdentityEnv, 'IDENTITY_INTERNAL_SECRET'>): string | undefined => env.IDENTITY_INTERNAL_SECRET;

interface ISharedIdentity {
  readonly keys: AccessKeyRepository;
  readonly policy: AccessPassPolicy;
  readonly cache: CurrentProjectAccessCache;
  readonly ttlMs: number;
}

const shared = new WeakMap<object, ISharedIdentity>();

/** Resolves the project authorization binding from either a direct implementation or an internal HTTP fetcher. */
export function projectAuthorizationOf(
  env: Pick<IPortableIdentityEnv, 'PROJECT_AUTHORIZATION' | 'PROJECT_AUTHORIZATION_ORIGIN' | 'IDENTITY_INTERNAL_SECRET'>,
): IProjectAuthorizationBinding {
  const raw = env.PROJECT_AUTHORIZATION;
  if (!raw) throw new IdentityError('INVALID_CONFIG');
  if (isHttpFetcher(raw) && env.IDENTITY_INTERNAL_SECRET) {
    return new ProjectAuthorizationHttpClient({
      baseUrl: env.PROJECT_AUTHORIZATION_ORIGIN ?? 'https://platform.internal',
      secret: env.IDENTITY_INTERNAL_SECRET,
      fetch: raw,
    });
  }
  if (typeof (raw as IProjectAuthorizationBinding).snapshot === 'function') {
    return raw as IProjectAuthorizationBinding;
  }
  throw new IdentityError('INVALID_CONFIG');
}

/** Portable environment parsing; request transports and SQL handles are never retained in the shared cache. */
export function identityConfigOf(env: IPortableIdentityEnv, db: ISqlDatabase | null): IAuthRuntimeConfig {
  try {
    if (!db) throw new IdentityError('INVALID_CONFIG');
    const binding = projectAuthorizationOf(env);
    let held = shared.get(env);
    if (!held) {
      if (
        !env.IDENTITY_SIGNING_KEYS
        || !env.IDENTITY_ACTIVE_KID
        || !env.IDENTITY_ISSUER
        || !env.IDENTITY_AUDIENCE
        || (env.AUTHORIZATION_TTL_MS !== undefined && !/^\d+$/.test(env.AUTHORIZATION_TTL_MS))
      ) {
        throw new IdentityError('INVALID_CONFIG');
      }
      const ttlMs = env.AUTHORIZATION_TTL_MS === undefined ? 10_000 : Number(env.AUTHORIZATION_TTL_MS);
      held = {
        keys: new AccessKeyRepository(JSON.parse(env.IDENTITY_SIGNING_KEYS) as unknown, env.IDENTITY_ACTIVE_KID),
        policy: new AccessPassPolicy({ issuer: env.IDENTITY_ISSUER, audience: env.IDENTITY_AUDIENCE }),
        ttlMs,
        cache: new CurrentProjectAccessCache(null, Date.now, ttlMs),
      };
      shared.set(env, held);
    }
    return { ...held, db, binding };
  } catch {
    throw new IdentityError('INVALID_CONFIG');
  }
}

/** Resolves normalized identity origin paired with a portable browser session store. */
export function identityBrowserConfigOf(
  env: IPortableIdentityEnv,
  db: ISqlDatabase | null,
  sessions: IBrowserSessionStore | undefined,
): { readonly origin: string; readonly sessions: IBrowserSessionStore } {
  const origin = normalizeIdentityOrigin(identityConfigOf(env, db).policy.issuer);
  if (!sessions) throw new IdentityError('INVALID_CONFIG');
  return { origin, sessions };
}

/** Portable identity config builders for authority runtimes and OIDC sign-in. */
export class IdentityConfigBuilder {
  static signIn(input: IIdentitySignInConfigInput): IIdentitySignInConfig {
    const { env, db, sessions, runtime, identities } = input;
    const config = identityConfigOf(env, db);
    if (!sessions || !env.OIDC_ISSUER || !env.OIDC_CLIENT_ID || !env.OIDC_CLIENT_SECRET) {
      throw new IdentityError('INVALID_CONFIG');
    }
    return createSignInConfig(config, runtime, {
      issuer: env.OIDC_ISSUER,
      clientId: env.OIDC_CLIENT_ID,
      clientSecret: env.OIDC_CLIENT_SECRET,
      clientAuthentication: env.OIDC_CLIENT_AUTH,
      identityAdapter: env.OIDC_IDENTITY_ADAPTER,
      workosApiKey: env.WORKOS_API_KEY,
      verifiedIdentities: identities ?? env.VERIFIED_PROVIDER_IDENTITIES,
      cabinetOrigin: env.CABINET_ORIGIN,
      sessions,
      longSessionSubjects: env.LONG_SESSION_SUBJECTS,
    });
  }
}

/**
 * Builds per-request OIDC sign-in configuration over a portable browser session store.
 * @deprecated Use `IdentityConfigBuilder.signIn(...)` instead.
 */
export function identitySignInConfigOf(
  ...args: [
    env: IPortableIdentityEnv,
    db: ISqlDatabase | null,
    sessions: IBrowserSessionStore | undefined,
    runtime: IIdentityRuntime,
    identities?: IVerifiedProviderIdentities,
  ]
): IIdentitySignInConfig {
  const [env, db, sessions, runtime, identities] = args;
  return IdentityConfigBuilder.signIn({ env, db, sessions, runtime, identities });
}

/** Separately issued invitation intents have an operator-configured lifetime. */
export function identityInvitationTtlOf(env: Pick<IPortableIdentityEnv, 'INVITATION_TTL_SECONDS'>): number {
  const seconds = env.INVITATION_TTL_SECONDS === undefined ? 604800 : Number(env.INVITATION_TTL_SECONDS);
  if (
    (env.INVITATION_TTL_SECONDS !== undefined && !/^\d+$/.test(env.INVITATION_TTL_SECONDS))
    || !Number.isSafeInteger(seconds * 1000)
    || seconds <= 0
  ) {
    throw new IdentityError('INVALID_CONFIG');
  }
  return seconds * 1000;
}
