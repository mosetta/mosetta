// Architectural invariants for portable Root authorities:
// - Lock-free 3-step content write protocol (zero lock tables, zero Durable Objects):
//   1. Upload `PUT blobs/<sha256>.json` with `If-None-Match: *` BEFORE any DB write (`412` = idempotent OK).
//   2. Commit state in a single atomic `db.batch()` guarded by `RESOURCE_CURRENT_GUARD` +
//      `RESOURCE_FAMILY_GUARD` + SQL CAS (no cross-await locks).
//   3. Monotonically sync `manifest.json` by `revision` using `If-Match` (up to 3 retries; never
//      overwrites a newer remote revision, and self-heals whenever `synced_revision < revision`).
// - Zero `cloudflare:*` imports and zero `cf-connecting-ip` reads (injected `clientIp` only).
// - Inter-worker HTTP transport uses `x-mosetta-internal-secret`.
/** Portable Root authorities over ISqlDatabase and IStoreConnector (zero Cloudflare dependencies). */
export * from './authorities/resourceAuthority';
export * from './authorities/resourceRuntime';
export * from './authorities/resourceStore';
export * from './authorities/resourceReadRuntime';
export * from './authorities/previewAuthority';
export * from './authorities/projectIoAuthority';
export * from './authorities/sourcePolicy';
export * from './authorities/codeIo';
export * from './authorities/codeIoProtocol';
export * from './authorities/codeIoRuntime';
export * from './authorities/apiCodeIo';
export * from './authorities/content/contentController';
export * from './authorities/content/contentExecutor';
export * from './authorities/content/reservedRoutes';
export * from './authorities/content/contentStore';
export * from './authorities/content/manifestSync';
export * from './authorities/content/contentRuntime';
export * from './authorities/projectMemory/projectMemoryAuthority';
export * from './authorities/projectMemory/projectMemory';
export * from './authorities/projectMemory/projectMemoryController';
export * from './authorities/projectMemory/projectMemoryRuntime';
export * from './authorities/siteIcon/siteIconExecutor';
export * from './authorities/siteIcon/siteIconController';
export * from './authorities/siteIcon/siteIconRuntime';
export * from './authorities/personal/personalHost';
export * from './authorities/personal/personalPlatform';
export * from './authorities/platform/platformActor';
export * from './authorities/platform/platformTemplate';
export * from './authorities/platform/platformGithub';
export * from './authorities/platform/platformControl';
export * from './authorities/platform/projectRetirement';
export * from './authorities/platform/platformCreation';
export { PlatformInternalHttp } from './authorities/platformInternalHttp';
export type { IPlatformInternalHandlers } from './authorities/platformInternalHttp';
