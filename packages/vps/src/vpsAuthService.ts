import {
  AuthServiceHttp,
  SqlBrowserSessionStore,
  createIdentityRuntime,
  createInvitationRuntime,
  createSignInConfig,
  createLocalSignInConfig,
  identityAddressListOf,
  identityConfigOf,
  identityInternalSecretOf,
  identityInvitationTtlOf,
} from '@mosetta/auth-service';
import type { IPortableIdentityEnv } from '@mosetta/auth-service';
import { Errors } from '@mosetta/core';
import { closedTo } from '@mosetta/host-platform/host';
import type { IHttpFetcher } from '@mosetta/host-platform/internal';
import { IdentityError } from '@mosetta/identity';
import { ServerTiming, withServerTiming } from '@mosetta/server/serverTiming';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { caddyClientIp } from './clientIp';
import type { IDevIdp } from './devIdp';
import {
  buildAuthUnavailableLog,
  emitAuthUnavailableLog,
  isIdentityUnavailableResponse,
  observeAuthDatabase,
} from './vpsAuthDiagnostics';
import type { IVpsAuthUnavailableLog } from './vpsAuthDiagnostics';
import { VpsBootstrapOwner } from './vpsBootstrapOwner';
import { optStr, strOr } from './vpsEnvConfig';
import type { IVpsResolvedConfig } from './vpsEnvConfig';

export type { IVpsAuthUnavailableLog } from './vpsAuthDiagnostics';

export interface IVpsAuthRouterOptions {
  readonly config: IVpsResolvedConfig;
  readonly devIdp: IDevIdp | null;
  readonly registryDb: ISqlDatabase | null;
  readonly platformFetcher: IHttpFetcher;
  readonly fetchImpl: typeof fetch;
  readonly now?: () => number;
  readonly onUnavailable?: (entry: IVpsAuthUnavailableLog) => void;
}

function buildAuthEnv(
  cfg: IVpsResolvedConfig,
  devIdp: IDevIdp | null,
  platformFetcher: IHttpFetcher,
): IPortableIdentityEnv {
  const { env } = cfg;
  const platformHost = cfg.projectsDomain || cfg.platformDomain || 'platform.internal';
  return {
    ALLOWED_IPS: env.ALLOWED_IPS,
    IDENTITY_ISSUER: optStr(cfg.authOrigin),
    IDENTITY_AUDIENCE: strOr(env.IDENTITY_AUDIENCE, 'mosetta'),
    IDENTITY_SIGNING_KEYS: env.IDENTITY_SIGNING_KEYS,
    IDENTITY_ACTIVE_KID: env.IDENTITY_ACTIVE_KID,
    IDENTITY_INTERNAL_SECRET: cfg.internalSecret,
    AUTHORIZATION_TTL_MS: env.AUTHORIZATION_TTL_MS,
    INVITATION_TTL_SECONDS: env.INVITATION_TTL_SECONDS,
    PROJECT_AUTHORIZATION: platformFetcher,
    PROJECT_AUTHORIZATION_ORIGIN: `${cfg.scheme}://${platformHost}`,
    OIDC_ISSUER: optStr(env.OIDC_ISSUER) ?? devIdp?.issuer,
    OIDC_CLIENT_ID: optStr(env.OIDC_CLIENT_ID) ?? (devIdp ? 'mosetta-local' : undefined),
    OIDC_CLIENT_SECRET: optStr(env.OIDC_CLIENT_SECRET) ?? (devIdp ? 'mosetta-local-secret' : undefined),
    OIDC_CLIENT_AUTH: env.OIDC_CLIENT_AUTH,
    OIDC_IDENTITY_ADAPTER: env.OIDC_IDENTITY_ADAPTER ?? 'none',
    OIDC_SIGN_IN_ALLOWLIST: env.OIDC_SIGN_IN_ALLOWLIST,
    WORKOS_API_KEY: env.WORKOS_API_KEY,
    CABINET_ORIGIN: optStr(cfg.cabinetOrigin),
    LONG_SESSION_SUBJECTS: env.LONG_SESSION_SUBJECTS,
    E2E_SIGN_IN_SECRET: env.E2E_SIGN_IN_SECRET,
    E2E_SIGN_IN_ALLOWLIST: env.E2E_SIGN_IN_ALLOWLIST,
  };
}

/** Handles `auth.<PLATFORM_DOMAIN>` requests via `@mosetta/auth-service` (`AuthServiceHttp`). */
export class VpsAuthRouter {
  private readonly supervisorToken?: string;

  private readonly nodeId?: string;

  private readonly authEnv: IPortableIdentityEnv;

  private readonly registryDb: ISqlDatabase | null;

  private readonly fetchImpl: typeof fetch;

  private readonly now?: () => number;

  private readonly onUnavailable: (entry: IVpsAuthUnavailableLog) => void;

  private browserSessionStore: SqlBrowserSessionStore | null = null;

  constructor(options: IVpsAuthRouterOptions) {
    this.supervisorToken = options.config.env.VPS_SUPERVISOR_TOKEN;
    const rawNodeId = options.config.env.VPS_NODE_ID?.trim();
    this.nodeId = rawNodeId && /^[A-Za-z0-9._-]{1,64}$/.test(rawNodeId) ? rawNodeId : undefined;
    this.authEnv = buildAuthEnv(options.config, options.devIdp, options.platformFetcher);
    this.registryDb = options.registryDb;
    this.fetchImpl = options.fetchImpl;
    this.now = options.now;
    this.onUnavailable = options.onUnavailable ?? emitAuthUnavailableLog;
  }

  private stampNode(response: Response): Response {
    if (!this.nodeId) return response;
    const timing = new ServerTiming();
    timing.add('node', 0, this.nodeId);
    return withServerTiming(response, timing);
  }

  private logUnavailable(request: Request, error: Error | null, fallbackErrorName?: string): void {
    this.onUnavailable(buildAuthUnavailableLog({
      request,
      nodeId: this.nodeId,
      error,
      fallbackErrorName,
    }));
  }

  readonly handle = async (request: Request): Promise<Response> => {
    const pathname = new URL(request.url).pathname;
    if (!pathname.startsWith('/internal/')) {
      const closed = closedTo(request, identityAddressListOf(this.authEnv), caddyClientIp);
      if (closed) return this.stampNode(closed);
    }
    if (pathname === VpsBootstrapOwner.PATH) {
      const bootstrapResponse = await VpsBootstrapOwner.handle(request, {
        db: this.registryDb,
        defaultIssuer: this.authEnv.OIDC_ISSUER,
      });
      if (bootstrapResponse) return this.stampNode(bootstrapResponse);
    }
    let observedDbError: Error | null = null;
    try {
      const observedDb = this.registryDb
        ? observeAuthDatabase(this.registryDb, (dbError) => {
          observedDbError = dbError;
        })
        : null;
      const config = identityConfigOf(this.authEnv, observedDb);
      const identityRuntime = createIdentityRuntime(config);
      this.browserSessionStore ??= new SqlBrowserSessionStore(
        this.registryDb ?? config.db,
        () => createIdentityRuntime(identityConfigOf(this.authEnv, this.registryDb)),
        () => identityRuntime.devices.originOf(),
        { nowMs: this.now },
      );
      const sessions = this.browserSessionStore;
      const server = new AuthServiceHttp({
        origin: identityRuntime.devices.originOf(),
        internalSecret: identityInternalSecretOf(this.authEnv),
        runtime: () => identityRuntime,
        sessions: () => sessions,
        invitations: (token) => createInvitationRuntime(config, token, identityInvitationTtlOf(this.authEnv)),
        signInConfig: (current) => this.buildSignInConfig(config, current, sessions),
        clientIp: caddyClientIp,
      });
      const response = await server.handle(request);
      if (await isIdentityUnavailableResponse(response)) {
        this.logUnavailable(request, observedDbError, 'AuthServiceHttp503');
      }
      return this.stampNode(response);
    } catch (error) {
      const cause = Errors.toError(error);
      const failure = cause instanceof IdentityError ? cause : new IdentityError('IDENTITY_UNAVAILABLE');
      if (failure.status === 503 && failure.code === 'IDENTITY_UNAVAILABLE') {
        this.logUnavailable(request, observedDbError ?? cause);
      }
      return this.stampNode(Response.json(
        { error: { code: failure.code, message: failure.message } },
        { status: failure.status, headers: { 'cache-control': 'no-store' } },
      ));
    }
  };

  private buildSignInConfig(
    config: ReturnType<typeof identityConfigOf>,
    current: Parameters<typeof createSignInConfig>[1],
    sessions: SqlBrowserSessionStore,
  ): ReturnType<typeof createLocalSignInConfig> {
    const token = this.supervisorToken;
    if (!this.authEnv.OIDC_ISSUER && token) {
      return createLocalSignInConfig(config, current, {
        sessions,
        cabinetOrigin: this.authEnv.CABINET_ORIGIN,
        derive: async (password, salt) => {
          const res = await this.fetchImpl('http://127.0.0.1:9002/derive', {
            method: 'POST', headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ password, salt }), redirect: 'error',
          });
          if (!res.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
          return res.text();
        },
      });
    }
    if (!this.authEnv.OIDC_ISSUER || !this.authEnv.OIDC_CLIENT_ID || !this.authEnv.OIDC_CLIENT_SECRET) {
      throw new IdentityError('INVALID_CONFIG');
    }
    return createSignInConfig(config, current, {
      issuer: this.authEnv.OIDC_ISSUER,
      clientId: this.authEnv.OIDC_CLIENT_ID,
      clientSecret: this.authEnv.OIDC_CLIENT_SECRET,
      clientAuthentication: this.authEnv.OIDC_CLIENT_AUTH,
      identityAdapter: this.authEnv.OIDC_IDENTITY_ADAPTER,
      workosApiKey: this.authEnv.WORKOS_API_KEY,
      cabinetOrigin: this.authEnv.CABINET_ORIGIN,
      sessions,
      fetchImpl: this.fetchImpl,
      longSessionSubjects: this.authEnv.LONG_SESSION_SUBJECTS,
      oidcSignInAllowlist: this.authEnv.OIDC_SIGN_IN_ALLOWLIST,
      e2eSignInSecret: this.authEnv.E2E_SIGN_IN_SECRET,
      e2eSignInAllowlist: this.authEnv.E2E_SIGN_IN_ALLOWLIST,
    });
  }
}
