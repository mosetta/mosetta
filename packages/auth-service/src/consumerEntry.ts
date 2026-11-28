/** Lightweight host/consumer-side exports with zero @mosetta/tenancy dependency. */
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
export { AuthCookies, cookieHeader, cookieValue, cookieValues } from './cookies/cookies';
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
export { BROWSER_IDENTITY_PATH, IdentityBrowserHttp } from './browser/browserHttp';
export type { IIdentityBrowserHost } from './browser/browserHttp';
export {
  escapeIdentityHtml,
  identityPage,
  identityScopeLabel,
  signInFailedPage,
  signedOutPage,
} from './ui/identityPage';
export { identityStyles } from './ui/identityStyles';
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
export { hostSessionOf } from './consumer/hostIdentity';
export type { IHostIdentity, IHostSession } from './consumer/hostIdentity';
export { IdentityHostAccess } from './consumer/hostAccess';
export type { IIdentityHostOptions } from './consumer/hostAccess';
export { HOST_RESOURCE_METADATA_PATH, hostResourceMetadata, isHostResourceMetadata } from './consumer/hostDiscovery';
export { IdentityApiAccess, apiCallerJson, apiIdentityDiscovery, apiIdentityFailure } from './consumer/apiAccess';
export type { IApiIdentity } from './consumer/apiAccess';
