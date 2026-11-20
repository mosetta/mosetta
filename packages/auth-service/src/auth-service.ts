export { cookieHeader, cookieValue, cookieValues } from './cookies/cookies';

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

export { IdentityAccountProgramAttempts } from './browser/accountProgram';
export type { IAccountAttemptStorage, TAccountProgramResult } from './browser/accountProgram';
export {
  BrowserSessionController,
  MemoryBrowserSessionNamespace,
  MemoryBrowserSessionSlotStorage,
  SqlBrowserSessionSlotStorage,
  browserSession,
} from './browser/browserSessionStore';
export type {
  IBrowserLoginRow,
  IBrowserSessionBinding,
  IBrowserSessionNamespace,
  IBrowserSessionRow,
  IBrowserSessionSlotStorage,
} from './browser/browserSessionStore';
export { BROWSER_IDENTITY_PATH, IdentityBrowserHttp } from './browser/browserHttp';
export type { IIdentityBrowserHost } from './browser/browserHttp';

export { consentChoices, consentPickerScript } from './ui/consentPicker';
export { escapeIdentityHtml, identityPage, identityScopeLabel, signInFailedPage, signedOutPage } from './ui/identityPage';
export { identityStyles } from './ui/identityStyles';

export {
  createIdentityRuntime,
  createInvitationRuntime,
  createSignInConfig,
  normalizeIdentityOrigin,
} from './http/runtime';
export type { IAuthRuntimeConfig, IAuthSignInOptions, IIdentityRuntime } from './http/runtime';
export { IdentitySignIn } from './http/signIn';
export type { IIdentitySignInConfig } from './http/signIn';
export { IDENTITY_ACCOUNT_PATH, IdentityAccountHttp } from './http/accountHttp';
export { IdentityAuthorizeHttp } from './http/authorizeHttp';
export { IdentityDeviceHttp } from './http/deviceHttp';
export { invitationCommand } from './http/invitationCommands';
export { IdentityInvitationHttp } from './http/invitationHttp';
export { AuthInternalHttp } from './http/authInternalHttp';
export type { IAuthInternalDependencies } from './http/authInternalHttp';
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
export type { IAuthConsumerCaches, IIdentityConsumerEnv } from './consumer/consumer';
export { HOST_RESOURCE_METADATA_PATH, hostResourceMetadata, isHostResourceMetadata } from './consumer/hostDiscovery';
export { hostSessionOf } from './consumer/hostIdentity';
export type { IHostIdentity, IHostSession } from './consumer/hostIdentity';
export { IdentityApiAccess, apiCallerJson, apiIdentityDiscovery, apiIdentityFailure } from './consumer/apiAccess';
export type { IApiIdentity } from './consumer/apiAccess';
