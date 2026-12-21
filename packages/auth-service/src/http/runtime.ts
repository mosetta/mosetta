import {
  AccessPassPolicy,
  AccessPassVerifier,
  CurrentIdentity,
  CurrentProjectAccess,
  CurrentProjectAccessCache,
  IdentityAccountManager,
  IdentityActivitySamples,
  IdentityAuthorizationCodes,
  IdentityAuthorizationRequests,
  IdentityAuthorizationService,
  IdentityCodeExchange,
  IdentityDelegation,
  IdentityDeviceAuthorizations,
  IdentityError,
  IdentityHttpHandler,
  IdentityOAuthClients,
  IdentityOAuthHttp,
  IdentityProgramTokens,
  IdentityService,
  IdentitySessionManager,
  OidcProvider,
  ProjectCataloguePolicy,
} from '@mosetta/identity';
import type { AccessKeyRepository, IOidcConfig, IProjectAuthorizationSource } from '@mosetta/identity';
import {
  InvitationAuthority,
  SqlIdentityAccount,
  SqlIdentityActivity,
  SqlIdentityAuthorizationRequests,
  SqlIdentityBootstrap,
  SqlIdentityCodes,
  SqlIdentityDevices,
  SqlIdentityOAuthClients,
  SqlIdentitySessions,
  SqlOidcAttempts,
  SqlProjectInvitations,
  SqlRegistry,
} from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { IProjectAuthorizationBinding } from '@mosetta/host-platform';
import type { IBrowserSessionStore } from '../browser/browserSessionStore';
import { NoopProviderIdentities, VerifiedOidcPeople } from '../oidc/verifiedPeople';
import type { IVerifiedProviderIdentities } from '../oidc/verifiedPeople';
import { WorkosUserIdentities } from '../oidc/workosIdentities';
import { E2ePool } from './e2ePool';
import { resolveE2eSignInConfig, type IIdentitySignInConfig } from './signIn';
import { parseLongSessionSubjects, parseOidcSignInAllowlist } from './signInPolicy';

// Only sampled identifiers/timestamps are shared; callbacks and SQL transports are event-local.
const activitySamples = new IdentityActivitySamples();

export interface IIdentityRuntime {
  readonly account: IdentityAccountManager;
  readonly accountRecords: SqlIdentityAccount;
  readonly service: IdentityService;
  readonly http: IdentityHttpHandler;
  readonly manager: IdentitySessionManager;
  readonly people: SqlRegistry;
  readonly bootstrap: SqlIdentityBootstrap;
  readonly codes: IdentityAuthorizationCodes;
  readonly exchange: IdentityCodeExchange;
  readonly verifier: AccessPassVerifier;
  readonly identity: CurrentIdentity;
  readonly clients: IdentityOAuthClients;
  readonly programs: IdentityProgramTokens;
  readonly oauth: IdentityOAuthHttp;
  readonly devices: IdentityDeviceAuthorizations;
  readonly authorization: IdentityAuthorizationService;
  readonly delegation: IdentityDelegation;
}

export interface IAuthRuntimeConfig {
  readonly db: ISqlDatabase;
  readonly binding: IProjectAuthorizationBinding;
  readonly keys: AccessKeyRepository;
  readonly policy: AccessPassPolicy;
  readonly cache: CurrentProjectAccessCache;
  readonly ttlMs: number;
}

export interface IAuthSignInOptions {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly clientAuthentication?: IOidcConfig['clientAuthentication'];
  /** Optional adapter selector: default 'none' (pure OIDC); 'workos' enables WorkosUserIdentities. */
  readonly identityAdapter?: 'none' | 'workos';
  readonly workosApiKey?: string;
  readonly verifiedIdentities?: IVerifiedProviderIdentities;
  readonly cabinetOrigin?: string;
  readonly sessions: IBrowserSessionStore;
  readonly fetchImpl?: typeof fetch;
  /** Optional comma-separated OIDC subjects or person IDs granted 365-day browser sessions. */
  readonly longSessionSubjects?: string;
  /** Optional comma-separated lowercase email allowlist for OIDC sign-in. */
  readonly oidcSignInAllowlist?: string;
  readonly e2eSignInSecret?: string;
  readonly e2eSignInAllowlist?: string;
}

export function normalizeIdentityOrigin(value: unknown): string {
  if (!AccessPassPolicy.text(value, 2048)) throw new IdentityError('INVALID_CONFIG');
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
    || url.username || url.password || url.search || url.hash || url.pathname !== '/'
  ) {
    throw new IdentityError('INVALID_CONFIG');
  }
  return url.origin;
}

export function createIdentityRuntime(config: IAuthRuntimeConfig): IIdentityRuntime {
  const { db, binding } = config;
  const people = new SqlRegistry(db);
  const bootstrap = new SqlIdentityBootstrap(db);
  const sessions = new SqlIdentitySessions(db);
  const activity = new SqlIdentityActivity(db);
  const observed = (proof: Parameters<SqlIdentityActivity['record']>[0], checkedAtMs: number): Promise<void> => activitySamples.observe(proof, checkedAtMs, () => activity.record(proof, checkedAtMs));
  const projects: IProjectAuthorizationSource = {
    read: async (personId, projectId, fresh) => {
      try {
        return await binding.snapshot(personId, projectId, fresh);
      } catch {
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
    },
  };
  const authority = new CurrentProjectAccess(sessions, sessions, projects, Date.now, config.ttlMs, observed);
  const verifier = new AccessPassVerifier(config.policy, config.keys);
  const manager = new IdentitySessionManager(config.policy, config.keys, sessions);
  const codes = new IdentityAuthorizationCodes(new SqlIdentityCodes(db));
  const capabilities = { read: (...args: Parameters<CurrentProjectAccess['read']>) => config.cache.readUsing(args[0], args[1], authority, args[2]) };
  const identity = new CurrentIdentity(sessions, sessions);
  const service = new IdentityService(
    config.keys, verifier, identity, capabilities, manager,
    { person: (id) => people.user({ id }) }, config.ttlMs, Date.now, observed,
  );
  const exchange = new IdentityCodeExchange(codes, sessions, manager);
  const clients = new IdentityOAuthClients(new SqlIdentityOAuthClients(db));
  const programs = new IdentityProgramTokens(clients, exchange, sessions, manager);
  const authorization = new IdentityAuthorizationService(
    verifier, identity,
    new IdentityAuthorizationRequests(new SqlIdentityAuthorizationRequests(db)), clients, codes, capabilities,
    {
      templates: async (personId, resource) => {
        try {
          return await binding.consentTemplates(personId, resource);
        } catch {
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
      },
      browser: async (origin, projectId) => {
        try {
          return await binding.browserOrigin(origin, projectId);
        } catch {
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
      },
    },
  );
  const devices = new IdentityDeviceAuthorizations(config.policy.issuer, new SqlIdentityDevices(db), clients, authorization, programs, codes);
  const accountRecords = new SqlIdentityAccount(db);
  return {
    account: new IdentityAccountManager(verifier, identity, accountRecords, { person: (id) => people.user({ id }) }, observed),
    accountRecords,
    service,
    http: new IdentityHttpHandler(service),
    manager,
    people,
    bootstrap,
    codes,
    exchange,
    verifier,
    identity,
    clients,
    programs,
    oauth: new IdentityOAuthHttp(config.policy.issuer, clients, programs, undefined, devices),
    authorization,
    devices,
    delegation: new IdentityDelegation(config.policy, config.keys, verifier, identity, capabilities, projects, sessions),
  };
}

export function createInvitationRuntime(config: IAuthRuntimeConfig, token: string, invitationTtlMs: number): SqlProjectInvitations {
  const verifier = new AccessPassVerifier(config.policy, config.keys);
  const sessions = new SqlIdentitySessions(config.db);
  const identity = new CurrentIdentity(sessions, sessions);
  const current = new CurrentProjectAccess(sessions, sessions, {
    read: async (personId, projectId) => {
      if (!config.binding.mutationSnapshot) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return config.binding.mutationSnapshot(personId, projectId);
    },
  }, Date.now, config.ttlMs);
  const authority = new InvitationAuthority(async (challenge) => {
    const proof = await verifier.verify(token);
    const origin = await identity.read(proof);
    const result = await current.readForMutation(proof, challenge.projectId);
    const row = await config.db.prepare('SELECT operations_json FROM project_resource_catalogues WHERE project_id = ? AND source_key = ? '
      + 'AND source_generation = ? AND revision = ? AND operations_hash = ?')
      .bind(challenge.projectId, result.catalogue.sourceKey, result.catalogue.sourceGeneration, result.catalogue.revision, result.catalogue.hash)
      .first<{ operations_json: string }>();
    if (!row) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return {
      origin,
      ceiling: result.current.may,
      operations: ProjectCataloguePolicy.operations(JSON.parse(row.operations_json)),
      check: {
        proof,
        catalogue: result.catalogue,
        accessRevision: result.current.accessRevision,
        checkedAtMs: result.current.checkedAtMs,
        decisionDeadlineMs: result.current.expiresAtMs,
        sourceDeadlineMs: result.sourceExpiresAtMs,
        cacheable: result.current.cacheable,
        ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(result.current.may)),
      },
    };
  });
  return new SqlProjectInvitations(config.db, authority, invitationTtlMs);
}

function resolveVerifiedIdentities(options: IAuthSignInOptions): IVerifiedProviderIdentities {
  let verified: IVerifiedProviderIdentities;
  if (options.verifiedIdentities) {
    verified = options.verifiedIdentities;
  } else if (options.identityAdapter === 'workos') {
    verified = new WorkosUserIdentities(options.issuer, options.workosApiKey, options.fetchImpl);
  } else if (options.identityAdapter === undefined || options.identityAdapter === 'none') {
    verified = new NoopProviderIdentities();
  } else {
    throw new IdentityError('INVALID_CONFIG');
  }
  if (typeof verified.read !== 'function') throw new IdentityError('INVALID_CONFIG');
  return verified;
}

function createUpstreamRevoker(
  db: ISqlDatabase,
  issuer: string,
  verified: IVerifiedProviderIdentities,
): ((personId: string) => Promise<void>) | undefined {
  if (!(verified instanceof WorkosUserIdentities)) return undefined;
  return async (personId: string): Promise<void> => {
    const rows = await db
      .prepare('SELECT DISTINCT subject FROM identities WHERE user_id = ? AND issuer = ? AND subject IS NOT NULL LIMIT 16')
      .bind(personId, issuer)
      .all<{ subject: string }>();
    for (const row of rows.results) {
      if (typeof row.subject === 'string') await verified.revokeSessions(row.subject);
    }
  };
}

/** Resolves the configured OIDC sign-in port; standard OIDC is default, WorkOS bridge is strictly opt-in. */
export function createSignInConfig(
  config: IAuthRuntimeConfig,
  runtime: IIdentityRuntime,
  options: IAuthSignInOptions,
): IIdentitySignInConfig {
  try {
    if (!options.sessions || !options.issuer || !options.clientId || !options.clientSecret) {
      throw new IdentityError('INVALID_CONFIG');
    }
    const origin = normalizeIdentityOrigin(config.policy.issuer);
    const clientAuthentication: NonNullable<IOidcConfig['clientAuthentication']> = options.clientAuthentication ?? 'client_secret_post';
    if (!['client_secret_post', 'client_secret_basic'].includes(clientAuthentication)) {
      throw new IdentityError('INVALID_CONFIG');
    }
    const provider = new OidcProvider({
      issuer: options.issuer,
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      clientAuthentication,
      redirectUris: [origin + '/callback/oidc'],
    }, new SqlOidcAttempts(config.db), options.fetchImpl);
    const verified = resolveVerifiedIdentities(options);
    const revokeUpstream = createUpstreamRevoker(config.db, options.issuer, verified);
    const longSessionSubjects = parseLongSessionSubjects(options.longSessionSubjects);
    const oidcSignInAllowlist = parseOidcSignInAllowlist(options.oidcSignInAllowlist);
    const e2eSignIn = resolveE2eSignInConfig({ secret: options.e2eSignInSecret, allowlist: options.e2eSignInAllowlist, audience: config.policy.audience, issuer: options.issuer });
    return {
      origin,
      home: normalizeIdentityOrigin(options.cabinetOrigin ?? config.policy.issuer) + '/',
      provider,
      sessions: options.sessions,
      runtime,
      people: new VerifiedOidcPeople(verified, runtime.bootstrap, runtime.people),
      ...(revokeUpstream ? { revokeUpstream } : {}),
      ...(longSessionSubjects ? { longSessionSubjects } : {}),
      ...(oidcSignInAllowlist ? { oidcSignInAllowlist } : {}),
      ...(e2eSignIn ? { e2eSignIn: { ...e2eSignIn, pool: new E2ePool(config.db) } } : {}),
    };
  } catch (error) {
    if (error instanceof IdentityError) throw error;
    throw new IdentityError('INVALID_CONFIG');
  }
}
