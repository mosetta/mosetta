// Architectural invariants for @mosetta/tenancy (Control Plane Registry SQL):
// - Physical separation of SQL planes: Control Plane Registry tables live in their own SQLite/libSQL
//   database and MUST NEVER mix with per-site `app-*` SQLite databases.
// - No lock tables (retired): concurrency is enforced strictly via atomic `db.batch()` and SQL CAS
//   predicates on `incarnation`, `access_version`, and `seq`.
// - Schema and queries stay portable across SQLite/libSQL (`sqld`), D1, and `node:sqlite` (zero
//   Durable Object assumptions and zero `cloudflare:*` imports).
export {
  asAllowedRedirectOrigins,
  asDisabledDistributions,
  asPublicOrigin,
  asRetiredPaletteVersions,
  folded,
  holdsRole,
  isPlatformReservedPaletteBrand,
  limitOf,
  OWNER,
  PALETTE_ID_RE,
  paletteBrandIssue,
  paletteIdOf,
  parseRetiredPaletteVersion,
  PLATFORM_PROJECT,
  PROJECT_STATUSES,
  projectPrefix,
  RESERVED_SUBDOMAINS,
  subdomainIssue,
  userIdOf,
} from './model';
export type {
  IIdentity,
  IMember,
  IMembership,
  IPaletteRecord,
  IPerson,
  IPersonName,
  IProjectRecord,
  IProjectRole,
  IProjectStorage,
  IRoleGrant,
  IUserRecord,
  IUserRef,
  TProjectMode,
  TProjectStatus,
} from './model';
export { MemoryExternalTileHostsStore, newExternalTileHost, prepareExternalTileHostAdd, prepareExternalTileHostUpgrade, SqlExternalTileHostsStore } from './externalTileHosts';
export { MemoryPaletteCapabilityStore, paletteCapabilitiesOf, paletteCapabilityKey, SqlPaletteCapabilityStore } from './paletteCapabilities';
export type { IPaletteCapabilityPolicy, IPaletteCapabilitySelection, IPaletteCapabilityStore } from './paletteCapabilities';
export { MemoryPaletteExtensionStore, readDisabledExtensionRows, SqlPaletteExtensionStore } from './paletteExtensions';
export type { IPaletteExtensionStore, IPaletteExtensionToggle, IPaletteExtensionToggleInput } from './paletteExtensions';
export {
  isValidMcpActionKey,
  MCP_OVERRIDES_SQL,
  MemoryProjectMcpOverridesStore,
  readProjectMcpOverrides,
  SqlProjectMcpOverridesStore,
} from './mcpOverrides';
export type {
  IProjectMcpOverride,
  IProjectMcpOverrideInput,
  IProjectMcpOverridesStore,
} from './mcpOverrides';
export type {
  IAddExternalTileHostInput,
  IExternalTileHostRecord,
  IExternalCatalogPin,
  IExternalCatalogVersion,
  IExternalTileHostsStore,
  IUpdateExternalTileHostPatch,
  TAddExternalTileHostResult,
} from './externalTileHosts';
export {
  MemoryProjectDomainsStore,
  ProjectDomainName,
  SqlProjectDomainsStore,
} from './projectDomains';
export type {
  IProjectDomainRecord,
  IProjectDomainsStore,
  TAddProjectDomainResult,
  TProjectDomainStatus,
} from './projectDomains';
export type {
  ICreateProjectInput,
  IHandlerRuntimeContext,
  IProjectRegistry,
  IProjectRuntimeContext,
  IProjectRuntimeContexts,
  IRegistryClock,
  IRuntimeContextTarget,
  TCreateProjectResult,
  TEnsurePaletteResult,
  THandlerRuntimeContextPolicy,
} from './registry';
export { ScopeFields } from './scopes';
export type { IProjectScope, IScopeFields, TScopeDeleteResult, TScopeWriteResult, IProjectScopesRegistry } from './scopes';
export { ProjectScopeRegistry } from './scopeRegistry';
export type { TScopeChange, TScopeMutationResult } from './scopeRegistry';
export { MemoryRegistry } from './memory';
export type { IMemoryRegistryOptions } from './memory';
export { SqlRegistry } from './sql';
export { preparePaletteAttachmentAdd } from './sql/sqlPaletteStore';
export type { ISqlPaletteAttachmentInput } from './sql/sqlPaletteStore';
export { ProjectLookupCoalescer } from './sql/projectLookupCoalescer';
export type { ISqlDatabase, ISqlStatement } from './sql';
export { CachedRegistry } from './cached';
export type { ICacheOptions } from './cached';
export { MemoryGithubInstallations, SqlGithubInstallations } from './github';
export type { IGithubInstallation, IGithubInstallations } from './github';
export { resourceIdOf } from './resources';
export type { IProjectResource, TResourceLink } from './resources';
export { REGISTRY_MIGRATIONS } from './migrations';
export type { IMigration } from './migrations';
export { reconcileRegistrySchema } from './schemaCatchup';
export { SqlUpgradeBatchStore, UpgradeBatchConflictError } from './resources/sqlUpgradeBatches';
export type {
  IUpgradeBatchEntryRecord,
  IUpgradeBatchRecord,
  IUpgradeBatchSummary,
  TUpgradeBatchMode,
} from './resources/sqlUpgradeBatches';
export type { IGcSqlDeletePlan } from './gc/gcMetadataSweeper';
export { GcMetadataSweeper } from './gc/gcMetadataSweeper';
export { GcMetadataReader } from './gc/gcMetadataReader';
export type {
  IGcContentDraftRow,
  IGcDeletedMediaRow,
  IGcExpiredMediaLeaseRow,
  IGcExpiredMediaTicketRow,
  IGcProjectSqlState,
  IGcReadMetadataOptions,
  IGcSqlSnapshot,
} from './gc/gcMetadataReader';

export { ProjectRoleChanges } from './roleChanges';
export type { IProjectRoleState, IRoleActor, IRoleMembership, IRoleInvitation, TRoleChange, TRoleChangeResult, TRoleUse } from './roleChanges';
export { ProjectRoleRegistry } from './roleRegistry';
export type { IProjectRoleStore, IProjectRolesRegistry, TRoleMutationResult } from './roleRegistry';
export { SqlProjectRoleStore } from './sqlRoles';
export { SqlOidcAttempts } from './identity/sqlOidcAttempts';
export { SqlIdentitySessions } from './identity/sqlSessions';
export { SqlIdentityCodes } from './identity/sqlCodes';
export { SqlIdentityAuthorizationRequests } from './identity/sqlAuthorizationRequests';
export { SqlIdentityOAuthClients } from './identity/sqlClients';
export { SqlIdentityBootstrap } from './identity/sqlBootstrap';
export type { IIdentityBootstrapReference, IIdentityBootstrapMapping } from './identity/sqlBootstrap';

export { ResourceReservationAuthority } from './resources/authority';
export { SqlResourceOwnership } from './resources/sqlOwnership';
export type {
  IResourceOwnership,
  IResourceSeed,
  IResourceMutationIntent,
  IResourceAuthorityChallenge,
  IResourceAuthorityCheck,
  IResourceSourcePolicy,
  TReadFreshResourceAuthority,
  TResourceOperation,
} from './resources/model';

export { SqlProjectResourceCatalogues } from './resources/sqlCatalogue';
export type { IResourceCatalogueSource, IMaterializedResourceCatalogue, TResourceCatalogueLookup } from './resources/sqlCatalogue';

export { SqlIdentityDevices } from './identity/sqlDevices';

export { SqlResourceReconciler, DEFAULT_ABANDONED_CREATION_MS } from './resources/sqlReconciler';
export { SqlProjectDeletion, PROJECT_DELETION_SCHEMA_SQL } from './sqlProjectDeletion';
export type { IProjectDeletion } from './sqlProjectDeletion';

export { SqlRootSourcePolicies, rootSourcePinId, ROOT_SOURCE_POLICY_GUARD, rootSourceGuardValues } from './identity/sqlSourcePolicies';
export type { IRootSourcePin, IRootSourcePolicySeal, ISealedRootSourcePin, TRootSourceSlot } from './identity/sqlSourcePolicies';
export { SqlPersonalMemory } from './identity/sqlPersonalMemory';
export type { IPersonalSqlActor, IPersonalSqlOperation } from './identity/sqlPersonalMemory';

export { SqlPersonalTaskSeeds } from './identity/sqlPersonalTasks';
export type { IPersonalTaskSeedActor } from './identity/sqlPersonalTasks';

export { SqlIdentityAccount } from './identity/sqlAccount';
export { SqlIdentityActivity } from './identity/sqlActivity';

export { InvitationAuthority } from './invitations/authority';
export { SqlProjectInvitations } from './invitations/sqlInvitations';
export type { IInvitationAccept, IInvitationAuthorityCheck, IInvitationChallenge, IInvitationList, IInvitationShown, IInvitationView, TInvitationCommand } from './invitations/model';

export * from './resources/sqlProjectMemory';

export { SqlProjectCreations } from './projects/sqlProjectCreations';
export { SqlProjectTemplateSources } from './projects/sqlTemplateSources';
export type { IProjectTemplateEntry, IProjectCreationResource, IProjectTemplateSource, IProjectCreationIntent, IProjectCreationReceipt, TProjectCreationAllocation } from './projects/model';

export { SqlPlatformIdentity } from './identity/sqlPlatformIdentity';
export { SqlPlatformGithub } from './identity/sqlPlatformGithub';
export { ACCOUNT_PROJECT_ID, ACCOUNT_SITE_CREATE_PERMISSION } from './identity/sqlPlatformGuard';

export { SqlMediaUploads } from './resources/sqlMediaUploads';
export type { IMediaTicketRecord, TMediaIssueDirectResult } from './resources/sqlMediaUploads';
export { SqlMediaResources } from './resources/sqlMediaResources';
export { SqlMediaLibrary, MEDIA_REF_INDEX_VERSION } from './resources/sqlMediaLibrary';
export type { IMediaDocument, IMediaBlobIndex, IMediaMetadataMutation, IMediaUrlResolutionInput, IMediaResolvedLookup } from './resources/sqlMediaLibrary';
export { scanDocumentMediaCandidates, resolveDocumentMediaRefs, resolveBatchDocumentMediaRefs } from './resources/mediaRefScanner';
export type { IMediaDocumentCandidates } from './resources/mediaRefScanner';
export { SqlMediaListing } from './resources/sqlMediaListing';
export type {
  IMediaListedAsset,
  IMediaListedRow,
  IMediaListQueryOptions,
} from './resources/sqlMediaListing';
export { SqlMediaPage, DEFAULT_MEDIA_PAGE_LIMIT, MAX_MEDIA_PAGE_LIMIT } from './resources/sqlMediaPage';
export type {
  IMediaDimensions,
  IMediaPageCursor,
  IMediaPageQueryOptions,
  IMediaPageResult,
} from './resources/sqlMediaPage';
export type {
  IMediaCompleteDirectInput,
  IMediaPublicationRecord32,
  IMediaPublishDirectInput,
  IMediaSavedRecord,
  TMediaCompleteDirectResult,
  TMediaPublishDirectResult,
} from './resources/mediaResourceModel';

export { SqlResourceReadGuard } from './resources/sqlReadGuard';

export { SqlProjectIo } from './projectIo/sqlProjectIo';
export type { IProjectIoCheck, IProjectIoTarget, IProjectIoOperation, IProjectIoLease, IProjectIoStep, TProjectIoPermission, TReadProjectIo } from './projectIo/model';

export { SqlProjectCataloguePublish } from './projectIo/sqlCataloguePublish';
export { SqlCatalogueRecovery } from './projectIo/sqlCatalogueRecovery';

export { PaletteEnsureConflictError, TenancyError, TenancyStorageError } from './errors';
export type {
  ITenancyErrorMetadata,
  ITenancyErrorOptions,
  TPaletteEnsureConflictCode,
  TTenancyAppErrorType,
  TTenancyErrorCode,
} from './errors';
export { SqlProjectPaletteEnsurer } from './projectIo/sqlEnsurePalette';
export type { IEnsuredProjectPalette, IEnsureProjectPaletteInput } from './projectIo/sqlEnsurePalette';

export { RESOURCE_SQL_NOW as PROJECT_IO_SQL_NOW } from './resources/reserveSql';

export { PROJECT_IO_PENDING_GUARD } from './projectIo/guardSql';

export { SqlProjectRetirements, PROJECT_RETIREMENT_IDLE_GUARD } from './projects/sqlProjectRetirements';
export type { IProjectRetirementBusyReasons } from './projects/sqlProjectRetirements';

export type { IProjectRetirementReceipt, IProjectRetirementRecord, IProjectRetirementIntent, TProjectRetirementResult } from './projects/retirementModel';

export { SqlServiceTechnical, SERVICE_TECHNICAL_PENDING_GUARD } from './projectIo/sqlServiceTechnical';
export type { IServiceTechnicalAttempt, IServiceTechnicalProject } from './projectIo/sqlServiceTechnical';
export { SqlPreviewReads } from './resources/sqlPreviewReads';
export type { IPrimaryPreviewTarget } from './resources/sqlPreviewReads';

export { SqlMediaStorageBindings, mediaStorageFingerprint, MEDIA_BINDING_COLUMNS, mediaBindingValues } from './resources/sqlMediaStorageBindings';
export type { IManagedMediaProfile, IProjectMediaStorageBinding } from './resources/sqlMediaStorageBindings';

export { SqlContentManifest } from './resources/sqlContentManifest';
export type {
  IContentBumpGenerationInput,
  IContentCreateInput,
  IContentDeleteEntityInput,
  IContentDiscardDraftInput,
  IContentDraftRecord,
  IContentEntityRecord,
  IContentForkDraftInput,
  IContentHeadRecord,
  IContentListItem,
  IContentPaletteOrigin,
  IContentManifestPublishInput,
  IContentMoveEntityInput,
  IContentPreviewLeaseAsset,
  IContentRemoveIconInput,
  IContentSaveDraftInput,
  IContentSeedDraft,
  IContentSeedEntity,
  IContentSeedInitialInput,
  IContentSeedVersion,
  IContentSetIconInput,
  IContentUpdateConfigInput,
  IContentVersionRecord,
  ICreatePreviewLeaseDirectInput,
  TContentCreateResult,
  TContentDeleteEntityResult,
  TContentDiscardDraftResult,
  TContentForkDraftResult,
  TContentHeadMutationResult,
  TContentManifestFailure,
  TContentMoveEntityResult,
  TContentPublishResult,
  TContentSaveDraftResult,
  TCreatePreviewLeaseDirectResult,
} from './resources/sqlContentManifest';

export { SqlMediaApproval } from './resources/sqlMediaApproval';
