// Architectural invariants for @mosetta/auth-service:
// - Single OIDC seam: standard OIDC (`VerifiedOidcPeople`) is the default identity path; WorkOS
//   (`WorkosUserIdentities`) is strictly an optional adapter behind `IVerifiedProviderIdentities`.
// - Stateless browser session storage: `IBrowserSessionStore` (`SqlBrowserSessionStore` /
//   `BrowserSessionController`) serializes mutations via SQL CAS by `slot_id` and MUST NEVER hold
//   locks or open DB transactions across network awaits (zero Durable Object / `cloudflare:*` deps).
export {
  AuthConfigError,
  AuthErrorBoundary,
  AuthProviderError,
  AuthRequestError,
  AuthServiceError,
  AuthSessionError,
} from './errors';
export type {
  IAuthBoundaryFailure,
  IAuthServiceErrorMetadata,
  IAuthServiceErrorOptions,
  IAuthSessionErrorOptions,
  TAuthServiceAppErrorType,
} from './errors';

export { AuthCookies } from './cookies/cookies';
export type { ICookieHeaderOptions } from './cookies/cookies';

export {
  AUTH_INTERNAL_PREFIX,
  AuthHttpClient,
  IdentityReplies,
  IdentityRpcTransport,
} from './transport/transport';
export type {
  IAuthHttpClientConfig,
  IBrowserLoginComplete,
  IBrowserLoginInput,
  IBrowserLoginPrepared,
  IIdentityBrowserCallback,
  IIdentityBrowserStart,
  IIdentityServiceBinding,
  TIdentityReply,
} from './transport/transport';

export { NoopProviderIdentities, VerifiedOidcPeople } from './oidc/verifiedPeople';
export type { IVerifiedProviderIdentities } from './oidc/verifiedPeople';
export { WorkosUserIdentities } from './oidc/workosIdentities';

export {
  ACCOUNT_PROGRAM_ATTEMPTS_SCHEMA,
  IdentityAccountProgramAttempts,
  MemoryAccountAttemptStorage,
  SqlAccountAttemptStorage,
  SyncSqlAccountAttemptStorage,
} from './browser/accountProgram';
export type {
  IAccountAttemptInsert,
  IAccountAttemptRow,
  IAccountAttemptStorage,
  ISyncSqlAccountAttemptStorage,
  TAccountAttemptStorageInput,
  TAccountProgramResult,
} from './browser/accountProgram';
export {
  BROWSER_LOGIN_SCHEMA,
  BROWSER_SESSION_SCHEMA,
  BrowserSessionController,
  BrowserSessionLocator,
  MemoryBrowserSessionSlotStorage,
  MemoryBrowserSessionStore,
  SqlBrowserSessionStore,
} from './browser/browserSessionStore';
export type {
  IBrowserLoginRow,
  IBrowserSessionBinding,
  IBrowserSessionControllerOptions,
  IBrowserSessionRevokeResult,
  IBrowserSessionRow,
  IBrowserSessionSlotStorage,
  IBrowserSessionStore,
} from './browser/browserSessionStore';
export { BROWSER_IDENTITY_PATH, IdentityBrowserHttp } from './browser/browserHttp';
export type { IIdentityBrowserHost } from './browser/browserHttp';

export { consentChoices, consentPickerScript } from './ui/consentPicker';
export { IDENTITY_FAVICON_SVG, escapeIdentityHtml, identityPage, identityScopeLabel, signInFailedPage, signedOutPage } from './ui/identityPage';
export { identityStyles } from './ui/identityStyles';

export {
  createIdentityRuntime,
  createInvitationRuntime,
  createSignInConfig,
  normalizeIdentityOrigin,
} from './http/runtime';
export type { IAuthRuntimeConfig, IAuthSignInOptions, IIdentityRuntime } from './http/runtime';
export { IdentitySignIn } from './http/signIn';
export type { IIdentitySignInConfig, TIdentitySignInConfig } from './http/signIn';
export { IDENTITY_ACCOUNT_PATH, IdentityAccountHttp } from './http/accountHttp';
export { IdentityAuthorizeHttp } from './http/authorizeHttp';
export { IdentityDeviceHttp } from './http/deviceHttp';
export { InvitationCommands } from './http/invitationCommands';
export type { IInvitationCommandOptions } from './http/invitationCommands';
export { IdentityInvitationHttp } from './http/invitationHttp';
export { AuthInternalHttp } from './http/authInternalHttp';
export type { IAuthInternalDependencies } from './http/authInternalHttp';
export {
  IdentityConfigBuilder,
  identityAddressListOf,
  identityBrowserConfigOf,
  identityConfigOf,
  identityInternalSecretOf,
  identityInvitationTtlOf,
  projectAuthorizationOf,
} from './http/identityConfig';
export type { IIdentitySignInConfigInput, IPortableIdentityEnv } from './http/identityConfig';
export { AuthServiceHttp } from './http/authServiceHttp';
export type { IAuthServiceHttpDependencies } from './http/authServiceHttp';

export {
  createAccessPassVerifier,
  createAuthConsumerCaches,
  createIdentityConsumer,
  identityConsumerConfigOf,
  identityConsumerOf,
  identityVerifierOf,
  isHttpFetcher,
  resolveAuthorityBinding,
} from './consumer/consumer';
export type { IAuthConsumerCaches, IIdentityConsumerConfig, IIdentityConsumerEnv } from './consumer/consumer';
export { HOST_RESOURCE_METADATA_PATH, hostResourceMetadata, isHostResourceMetadata } from './consumer/hostDiscovery';
export { hostSessionOf } from './consumer/hostIdentity';
export type { IHostIdentity, IHostSession } from './consumer/hostIdentity';
export { IdentityApiAccess, apiCallerJson, apiIdentityDiscovery, apiIdentityFailure } from './consumer/apiAccess';
export type { IApiIdentity } from './consumer/apiAccess';

export { LocalCredentials } from './local/localCredentials';
export type { TLocalPasswordDeriver } from './local/localCredentials';
export { createLocalSignInConfig } from './local/localSignInConfig';
