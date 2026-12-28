/** Platform provisioning, onboarding data/tasks, and repository discovery (zero AI SDK). */
export {
  StoreTemplateError,
  accountOf,
  contentDocuments,
  contentStoreOf,
  distributionsIssue,
  hostOf,
  markSiteChanged,
  mayOn,
  mayThere,
  palettesKeyOf,
  platformDistributionsOf,
  providersFor,
  provision,
  removalStoresOf,
  removeProject,
  setDistributions,
} from './platform/provisioning';
export type {
  IAccountSummary,
  IContentStore,
  IPlatformDistribution,
  IProjectSummary,
  IProvisioning,
  IRemovableStore,
  TDistributionsResult,
  TProvisionResult,
  TRemoveResult,
} from './platform/provisioning';
export {
  onboardingNotes,
  onboardingOf,
  onboardingResources,
  onboardingTask,
  waitingTaskOf,
} from './platform/onboarding';
export type { IOnboarding, IOnboardingAnswer, IWaitingTask } from './platform/onboarding';
export {
  NOW_PAGES_MAX,
  SECTION_KINDS,
  planLines,
  planOf,
} from './platform/onboardingPlanSchema';
export type {
  IOnboardingPlan,
  IPlanPage,
  IPlanSection,
  TSectionKind,
} from './platform/onboardingPlanSchema';
export { REPOSITORIES_PATH, handleRepositories } from './platform/resources';
export type { IRepositoryReach } from './platform/resources';
export { apiCallerJson, apiIdentityFailure } from './platform/apiAccess';
export type { IApiIdentity } from './platform/apiAccess';
export { SITE_WORD_RE, frontDoorOf, serveFrontDoor, serveSiteFront, siteFrontOf } from './platform/frontDoor';
export type { IFrontDoor, ISiteFront, TSiteForward } from './platform/frontDoor';
export {
  WELL_KNOWN_CATALOG_PATH,
  catalogDiscoveryForProject,
  handleCatalogDiscovery,
} from './platform/catalogDiscovery';
export type { ICatalogDiscoveryDocument } from './platform/catalogDiscovery';
export { DISTRIBUTIONS_PATH, handlePalettesSwitch } from './platform/palettesSwitch';
export type { IPalettesHere } from './platform/palettesSwitch';
export { EXTERNAL_TILE_HOSTS_PATH, handleExternalTileHosts } from './platform/externalTileHostsHttp';
export type { IExternalTileHostsHere } from './platform/externalTileHostsHttp';
export { PALETTE_EXTENSIONS_PATH, handlePaletteExtensions } from './platform/paletteExtensionsHttp';
export type { IPaletteExtensionsHere } from './platform/paletteExtensionsHttp';
export { PALETTE_SERVER_VERSIONS_PATH, handlePaletteServerVersions, restorePaletteVersion, retirePaletteVersion } from './platform/paletteServerVersionsHttp';
export type { IPaletteServerVersionsHere } from './platform/paletteServerVersionsHttp';
export {
  MCP_CATALOG_PATH,
  MCP_OVERRIDES_PATH,
  handleProjectMcpCatalog,
  handleProjectMcpOverrides,
} from './platform/projectMcpHttp';
export type {
  IMcpCatalogSnapshot,
  IMcpPaletteCatalogEntry,
  IMcpToolCatalogEntry,
  IProjectMcpHere,
  TMcpCapabilityStatus,
} from './platform/projectMcpHttp';
export {
  DOMAINS_PATH,
  DnsOwnershipVerifier,
  handleProjectDomains,
} from './platform/projectDomainsHttp';
export type {
  IProjectDomainsHere,
  TDnsVerifyResult,
} from './platform/projectDomainsHttp';
export {
  REDIRECT_ORIGINS_PATH,
  handleProjectRedirectOrigins,
} from './platform/projectRedirectOriginsHttp';
export type { IProjectRedirectOriginsHere } from './platform/projectRedirectOriginsHttp';
export {
  SITE_EXPORT_PATH,
  SITE_IMPORT_MAX_BYTES,
  SITE_IMPORT_PATH,
  handleSiteExport,
  handleSiteImport,
} from './platform/sitePortabilityHttp';
export type {
  TSiteExportPayload,
  ISiteImportSummary,
  ISitePortabilityHere,
} from './platform/sitePortabilityHttp';
export {
  PROJECT_PATH,
  VISITOR_BODY_MAX,
  declaredCapabilities,
  edgeCache,
  needsEditors,
  platformRoutes,
  serveProject,
  withDisabledDistributions,
  withDraftAccess,
  withPublicOrigin,
  withRetiredVersions,
} from './platform/project';
export type { IPlatformRouteExtension, IProjectConfig } from './platform/project';
export {
  ApiConfigError,
  ApiModules,
  PALETTE_ID_HEADER,
  PALETTES_KEY,
  PROJECT_HEADER,
  apiPaletteProject,
  codePublishPhase,
  paletteTarget,
  paletteTargetName,
  parsePaletteTemplate,
  parsePublishTargets,
  serveApi,
} from './platform/apiHost';
export type { IApiHost, IPublishTarget, TEnsurePaletteOutcome } from './platform/apiHost';
export { logTelemetry, safeErrorOf } from './platform/telemetry';
export type { ISafeErrorDetails } from './platform/telemetry';
export {
  BUILDER_VERSION_HEADER,
  HttpBuildCoordinator,
  runBuildRequest,
} from './platform/buildCoordinator';
export type {
  IBuildCoordinator,
  IBuilderJob,
  IHttpBuildCoordinatorOptions,
} from './platform/buildCoordinator';
export {
  RegistrySchemaNotReady,
  applyRegistrySchema,
  isolateSchemaCacheFor,
  sqlDatabaseRpc,
  withSchemaReady,
} from './platform/registryDatabase';
export type { IIsolateSchemaCache } from './platform/registryDatabase';
export {
  asNativeObjectStore,
  objectStoreFetch,
  privateBucketTargetOf,
} from './platform/objectStoreFetch';
export type {
  IObjectStore,
  IObjectStoreListResult,
  IObjectStoreObject,
} from './platform/objectStoreFetch';
export {
  CAPABILITIES_API_PREFIX,
  LEGACY_SERVICE_DOOR_CAPABILITIES,
  READ_ONLY_SITE_CAPABILITIES,
  SITE_RESOURCE_CAPABILITIES,
  capabilityDeniedResponse,
  expandLegacyGrantEntries,
  isSiteResourceCapability,
  parseRequestedCapabilitiesHeader,
  rbacCapabilitiesFor,
  readOnlyDelegationPermissions,
  resolveEffectiveCapabilities,
} from './capabilities/capabilitiesModel';
export type { IEffectiveCapabilitiesInput, TSiteResourceCapability } from './capabilities/capabilitiesModel';
export { isReadOnlySql, isStatementBatchReadOnly, lazyPaletteDatabaseGrant, paletteDatabaseScope, wrapReadOnlyDatabaseRpc } from './capabilities/sqlReadOnlyGuard';
export { handleCapabilitiesDatabase } from './capabilities/capabilitiesDatabaseHttp';
export type { ICapabilitiesDatabaseActor, ICapabilitiesDatabasePort } from './capabilities/capabilitiesDatabaseHttp';
export { createCapabilitiesPort, handleCapabilitiesHttp } from './capabilities/capabilitiesHttp';
export type {
  ICapabilitiesActor,
  ICapabilitiesDeclaredSecret,
  ICapabilitiesPaletteEntry,
  ICapabilitiesPort,
  ICapabilitiesServedService,
  ICapabilitiesSiteSnapshot,
} from './capabilities/capabilitiesHttp';
export { isCapabilitiesApiPath, serveProjectCapabilities } from './capabilities/projectCapabilitiesRoute';
