import {
  AuthServiceHttp,
  SqlBrowserSessionStore,
  createIdentityRuntime,
  createInvitationRuntime,
  createSignInConfig,
  identityConfigOf,
  identityInternalSecretOf,
  identityInvitationTtlOf,
} from '@mosetta/auth-service';
import type { IPortableIdentityEnv } from '@mosetta/auth-service';
import { Errors } from '@mosetta/core';
import { IdentityError } from '@mosetta/identity';
import { createNativeInvokeFetcher, createNativeSqlDatabase } from '../sqlAdapter';
import type { INativeWorkerEnv } from '../sqlAdapter';

async function loadAuthEnv(env: INativeWorkerEnv, fallbackOrigin: string): Promise<IPortableIdentityEnv> {
  const [
    issuer,
    audience,
    signingKeys,
    activeKid,
    internalSecret,
    oidcIssuer,
    oidcClientId,
    oidcClientSecret,
    cabinetOrigin,
    e2eSecret,
    e2eAllowlist,
    platformOrigin,
  ] = await Promise.all([
    env.SECRETS.get('IDENTITY_ISSUER'),
    env.SECRETS.get('IDENTITY_AUDIENCE'),
    env.SECRETS.get('IDENTITY_SIGNING_KEYS'),
    env.SECRETS.get('IDENTITY_ACTIVE_KID'),
    env.SECRETS.get('IDENTITY_INTERNAL_SECRET'),
    env.SECRETS.get('OIDC_ISSUER'),
    env.SECRETS.get('OIDC_CLIENT_ID'),
    env.SECRETS.get('OIDC_CLIENT_SECRET'),
    env.SECRETS.get('CABINET_ORIGIN'),
    env.SECRETS.get('E2E_SIGN_IN_SECRET'),
    env.SECRETS.get('E2E_SIGN_IN_ALLOWLIST'),
    env.SECRETS.get('PLATFORM_ORIGIN'),
  ]);

  return {
    IDENTITY_ISSUER: issuer ?? fallbackOrigin,
    IDENTITY_AUDIENCE: audience ?? 'mosetta',
    IDENTITY_SIGNING_KEYS: signingKeys ?? undefined,
    IDENTITY_ACTIVE_KID: activeKid ?? undefined,
    IDENTITY_INTERNAL_SECRET: internalSecret ?? undefined,
    PROJECT_AUTHORIZATION: createNativeInvokeFetcher(env.INVOKE, 'sys:platform'),
    PROJECT_AUTHORIZATION_ORIGIN: platformOrigin ?? fallbackOrigin,
    OIDC_ISSUER: oidcIssuer ?? undefined,
    OIDC_CLIENT_ID: oidcClientId ?? 'mosetta-local',
    OIDC_CLIENT_SECRET: oidcClientSecret ?? 'mosetta-local-secret',
    OIDC_IDENTITY_ADAPTER: 'none',
    CABINET_ORIGIN: cabinetOrigin ?? undefined,
    E2E_SIGN_IN_SECRET: e2eSecret ?? undefined,
    E2E_SIGN_IN_ALLOWLIST: e2eAllowlist ?? undefined,
  };
}

function clientIpOf(request: Request): string {
  return request.headers.get('x-real-ip')
    ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    ?? '127.0.0.1';
}

/**
 * System role `sys:auth` — runs unmodified `@mosetta/auth-service` (`AuthServiceHttp`) inside a
 * trusted `PoolClass::System` V8 isolate over zero-hop `mosetta-sql` (`registry.sqlite`).
 */
export async function handleAuthRequest(request: Request, env: INativeWorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/__mosetta_auth_health__') {
    return Response.json({ ok: true, role: 'sys:auth', issuer: url.origin });
  }
  try {
    const db = createNativeSqlDatabase(env.DATABASE);
    const authEnv = await loadAuthEnv(env, url.origin);
    const config = identityConfigOf(authEnv, db);
    const identityRuntime = createIdentityRuntime(config);
    const sessions = new SqlBrowserSessionStore(
      db,
      () => createIdentityRuntime(identityConfigOf(authEnv, db)),
      () => identityRuntime.devices.originOf(),
    );
    const idpFetcher = createNativeInvokeFetcher(env.INVOKE, 'sys:idp');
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
          identityAdapter: 'none',
          cabinetOrigin: authEnv.CABINET_ORIGIN,
          sessions,
          fetchImpl: (input, init) => idpFetcher.fetch(new Request(input, init)),
          e2eSignInSecret: authEnv.E2E_SIGN_IN_SECRET,
          e2eSignInAllowlist: authEnv.E2E_SIGN_IN_ALLOWLIST,
        });
      },
      clientIp: clientIpOf,
    });
    return await server.handle(request);
  } catch (caught) {
    const err = Errors.toError(caught);
    const failure = err instanceof IdentityError ? err : new IdentityError('IDENTITY_UNAVAILABLE');
    return Response.json(
      { error: { code: failure.code, message: failure.message } },
      { status: failure.status, headers: { 'cache-control': 'no-store' } },
    );
  }
}

export default {
  fetch: handleAuthRequest,
};
