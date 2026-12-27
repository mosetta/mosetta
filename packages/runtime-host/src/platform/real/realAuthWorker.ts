import {
  AuthServiceHttp,
  SqlBrowserSessionStore,
  createIdentityRuntime,
  createInvitationRuntime,
  createSignInConfig,
  identityAddressListOf,
  identityConfigOf,
  identityInternalSecretOf,
  identityInvitationTtlOf,
} from '@mosetta/auth-service';
import type { IPortableIdentityEnv } from '@mosetta/auth-service';
import { Errors } from '@mosetta/core';
import { closedTo } from '@mosetta/host-platform/host';
import { IdentityError } from '@mosetta/identity';
import { createNativeInvokeFetcher, createNativeSqlDatabase } from '../sqlAdapter';
import {
  loadNativeRealConfig,
  nativeClientIp,
  optStr,
  strOr,
} from './nativeTypes';
import type { INativeRealConfig, INativeRealEnv } from './nativeTypes';

function buildAuthEnv(
  cfg: INativeRealConfig,
  env: INativeRealEnv,
): IPortableIdentityEnv {
  const { raw } = cfg;
  const platformHost = cfg.projectsDomain || cfg.platformDomain || 'platform.internal';
  return {
    ALLOWED_IPS: raw.ALLOWED_IPS,
    IDENTITY_ISSUER: optStr(cfg.authOrigin),
    IDENTITY_AUDIENCE: strOr(raw.IDENTITY_AUDIENCE, 'mosetta'),
    IDENTITY_SIGNING_KEYS: raw.IDENTITY_SIGNING_KEYS,
    IDENTITY_ACTIVE_KID: raw.IDENTITY_ACTIVE_KID,
    IDENTITY_INTERNAL_SECRET: cfg.internalSecret,
    AUTHORIZATION_TTL_MS: raw.AUTHORIZATION_TTL_MS,
    INVITATION_TTL_SECONDS: raw.INVITATION_TTL_SECONDS,
    PROJECT_AUTHORIZATION: createNativeInvokeFetcher(env.INVOKE, 'sys:platform'),
    PROJECT_AUTHORIZATION_ORIGIN: `${cfg.scheme}://${platformHost}`,
    OIDC_ISSUER: optStr(raw.OIDC_ISSUER),
    OIDC_CLIENT_ID: optStr(raw.OIDC_CLIENT_ID),
    OIDC_CLIENT_SECRET: optStr(raw.OIDC_CLIENT_SECRET),
    OIDC_CLIENT_AUTH: raw.OIDC_CLIENT_AUTH as IPortableIdentityEnv['OIDC_CLIENT_AUTH'],
    OIDC_IDENTITY_ADAPTER: (raw.OIDC_IDENTITY_ADAPTER ?? 'none') as IPortableIdentityEnv['OIDC_IDENTITY_ADAPTER'],
    OIDC_SIGN_IN_ALLOWLIST: raw.OIDC_SIGN_IN_ALLOWLIST,
    WORKOS_API_KEY: raw.WORKOS_API_KEY,
    CABINET_ORIGIN: optStr(cfg.cabinetOrigin),
    LONG_SESSION_SUBJECTS: raw.LONG_SESSION_SUBJECTS,
    E2E_SIGN_IN_SECRET: raw.E2E_SIGN_IN_SECRET,
    E2E_SIGN_IN_ALLOWLIST: raw.E2E_SIGN_IN_ALLOWLIST,
  };
}

let cachedCfg: INativeRealConfig | null = null;
let cachedSessionStore: SqlBrowserSessionStore | null = null;

/**
 * Production `sys:auth` worker bundle for standalone `mosetta-rt serve`.
 * Runs real `@mosetta/auth-service` (`AuthServiceHttp`) directly over native `registry.sqlite`.
 */
export async function handleRealAuthRequest(request: Request, env: INativeRealEnv): Promise<Response> {
  const cfg = cachedCfg ?? (cachedCfg = await loadNativeRealConfig(env.SECRETS));
  const authEnv = buildAuthEnv(cfg, env);
  const pathname = new URL(request.url).pathname;

  if (!pathname.startsWith('/internal/')) {
    const closed = closedTo(request, identityAddressListOf(authEnv), nativeClientIp);
    if (closed) return closed;
  }

  try {
    const registryDb = createNativeSqlDatabase(env.DATABASE.open('registry'));
    const config = identityConfigOf(authEnv, registryDb);
    const identityRuntime = createIdentityRuntime(config);
    cachedSessionStore ??= new SqlBrowserSessionStore(
      registryDb,
      () => createIdentityRuntime(identityConfigOf(authEnv, registryDb)),
      () => identityRuntime.devices.originOf(),
    );
    const sessions = cachedSessionStore;

    const server = new AuthServiceHttp({
      origin: identityRuntime.devices.originOf(),
      internalSecret: identityInternalSecretOf(authEnv),
      runtime: () => identityRuntime,
      sessions: () => sessions,
      invitations: (token) => createInvitationRuntime(config, token, identityInvitationTtlOf(authEnv)),
      signInConfig: (current) => {
        if (!authEnv.OIDC_ISSUER || !authEnv.OIDC_CLIENT_ID || !authEnv.OIDC_CLIENT_SECRET) {
          throw new IdentityError('INVALID_CONFIG');
        }
        return createSignInConfig(config, current, {
          issuer: authEnv.OIDC_ISSUER,
          clientId: authEnv.OIDC_CLIENT_ID,
          clientSecret: authEnv.OIDC_CLIENT_SECRET,
          clientAuthentication: authEnv.OIDC_CLIENT_AUTH,
          identityAdapter: authEnv.OIDC_IDENTITY_ADAPTER,
          workosApiKey: authEnv.WORKOS_API_KEY,
          cabinetOrigin: authEnv.CABINET_ORIGIN,
          sessions,
          fetchImpl: globalThis.fetch.bind(globalThis),
          longSessionSubjects: authEnv.LONG_SESSION_SUBJECTS,
          oidcSignInAllowlist: authEnv.OIDC_SIGN_IN_ALLOWLIST,
          e2eSignInSecret: authEnv.E2E_SIGN_IN_SECRET,
          e2eSignInAllowlist: authEnv.E2E_SIGN_IN_ALLOWLIST,
        });
      },
      clientIp: nativeClientIp,
    });
    return await server.handle(request);
  } catch (error) {
    const cause = Errors.toError(error);
    const failure = cause instanceof IdentityError ? cause : new IdentityError('IDENTITY_UNAVAILABLE');
    return Response.json(
      { error: { code: failure.code, message: failure.message } },
      { status: failure.status, headers: { 'cache-control': 'no-store' } },
    );
  }
}

export default {
  fetch(request: Request, env: INativeRealEnv): Promise<Response> {
    return handleRealAuthRequest(request, env);
  },
};
