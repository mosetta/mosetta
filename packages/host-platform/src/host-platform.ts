// Architectural invariants for @mosetta/host-platform (Layer 3 portable platform core):
// - Zero Durable Objects, zero `cloudflare:*` imports, and zero direct `cf-connecting-ip` reads
//   (client IP is strictly injected via host-provided `clientIp`).
// - Multi-statement SQL mutations must serialize in a single `db.batch()` call (never N+1 loops).
// - Inter-worker internal HTTP calls authenticate via `x-mosetta-internal-secret` (`INTERNAL_SECRET_HEADER`).
// - Subpath weight split: `./host` excludes tenancy and AI SDK; `./platform` excludes AI SDK;
//   `./orchestrators` is the only subpath allowed to pull in AI SDK dependencies.
// - Content writes follow the lock-free 3-step protocol (immutable blob PUT -> SQL batch CAS ->
//   monotonic `manifest.json` sync; see `./authorities`).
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
export {
  DEFAULT_GC_DRAFT_TTL_MS,
  DEFAULT_GC_GRACE_WINDOW_MS,
  DEFAULT_GC_KEEP_REVISIONS,
} from './gc/gcTypes';
export type {
  IGcBindingInventory,
  IGcCategoryCounts,
  IGcCodeDraftRecord,
  IGcDraftPoolLike,
  IGcObjectInfo,
  IGcPaletteIndexEntry,
  IGcPlannedObjectDelete,
  IGcProjectPlan,
  IGcProjectSnapshot,
  IGcReleaseManifestLike,
  IGcRunResult,
  IGcRunSummary,
  TGcStorePlane,
  TGcSweepCategory,
} from './gc/gcTypes';
export {
  collectPaletteVersionsFromDoc,
  emptyCategoryCounts,
  isSystemPaletteName,
  isSystemSubdomain,
  planProjectGc,
  summarizeGcPlans,
} from './gc/gcPlanner';
export { GcStoreClient, parseGcListing } from './gc/gcStoreClient';
export { purgeRetiredCode, purgeRetiredProject, purgeCodeViaApi } from './gc/projectPurge';
export type { IProjectPurgePorts } from './gc/projectPurge';
export { runOperatorGc, runOperatorGcRequest } from './gc/gcRunner';
export type { IRunOperatorGcOptions } from './gc/gcRunner';
