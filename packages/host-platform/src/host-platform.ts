export {
  HostPlatformConfigError,
  HostPlatformConflictError,
  HostPlatformError,
  HostPlatformUnavailableError,
  HostPlatformValidationError,
} from './errors';
export type { IHostPlatformErrorOptions } from './errors';
export {
  INTERNAL_PROPS_HEADER,
  INTERNAL_SECRET_HEADER,
  INTERNAL_URL_HEADER,
  IdentityReplies,
  InternalSecretGuard,
  asFetch,
  constantTimeEqual,
  decodeInternalProps,
  encodeInternalProps,
  identityFailureResponse,
  normalizeBaseUrl,
  normalizeInternalSecret,
  stripInternalHeaders,
} from './internal/internalAuth';
export type { IHttpFetcher, TIdentityReply, TInternalFetch } from './internal/internalAuth';
export * from './tokens/tokens';
export {
  ProjectPermissionCatalogues,
  ProjectPermissionsUnavailable,
  projectPermissions,
} from './permissions/projectPermissions';
export type { IPermissionCatalogueSnapshot } from './permissions/projectPermissions';
export { MEMBERS_PATH, handleMembers } from './doors/members';
export type { IMembersHere } from './doors/members';
export { SCOPES_PATH, handleScopes } from './doors/scopes';
export type { IScopesHere } from './doors/scopes';
export { RegistryIdentityConsent, RegistryProjectAuthorization, projectHostOf } from './authorization/projectAuthorization';
export type { IIdentityConsentOrigins, IProjectAuthorizationBinding } from './authorization/projectAuthorization';
export {
  PROJECT_AUTHORIZATION_PREFIX,
  ProjectAuthorizationHttp,
  ProjectAuthorizationHttpClient,
} from './authorization/projectAuthorizationHttp';
export type { IProjectAuthorizationHttpClientConfig } from './authorization/projectAuthorizationHttp';
export type { IPreviewInvocationProps, IResourceReadInvocationProps } from './bridges/internalProps';
export type { IRootSourcePolicySeal, TRootSourceSlot } from './bridges/sourcePolicyPort';
