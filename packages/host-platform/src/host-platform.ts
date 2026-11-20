export {
  INTERNAL_SECRET_HEADER,
  InternalSecretGuard,
  asFetch,
  constantTimeEqual,
  normalizeBaseUrl,
  normalizeInternalSecret,
} from './internal/internalAuth';
export type { IHttpFetcher, TInternalFetch } from './internal/internalAuth';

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

export {
  RegistryIdentityConsent,
  RegistryProjectAuthorization,
  projectHostOf,
} from './authorization/projectAuthorization';
export type { IIdentityConsentOrigins, IProjectAuthorizationBinding } from './authorization/projectAuthorization';

export {
  PROJECT_AUTHORIZATION_PREFIX,
  ProjectAuthorizationHttp,
  ProjectAuthorizationHttpClient,
} from './authorization/projectAuthorizationHttp';
export type { IProjectAuthorizationHttpClientConfig } from './authorization/projectAuthorizationHttp';
