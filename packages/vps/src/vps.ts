// Layer 1 VPS adapter barrel invariants:
// - Zero Durable Objects: every subsystem runs behind stateless portable host ports.
// - `DevIdpService` (devIdp.ts) is strictly `deploy/local` only and must never be enabled in prod.
// - Optional NATS + `SQLD_SHARDS` cluster wiring binds internal traffic strictly to `CLUSTER_BIND_IP`.
export { VPS_CLIENT_IP_HEADER, caddyClientIp } from './clientIp';
export { InMemoryRateLimiter } from './rateLimiter';
export type { IInMemoryRateLimiterOptions } from './rateLimiter';
export { DEFAULT_HTML_CACHE_DIR, DEFAULT_HTML_CACHE_MAX_MB, FsResponseCache } from './fsResponseCache';
export type { IFsResponseCacheFs, IFsResponseCacheOptions, IFsResponseCacheStats } from './fsResponseCache';
export {
  VpsConfigError,
  VpsError,
  VpsIdpError,
  VpsStorageError,
} from './errors';
export type { IVpsErrorMetadata, IVpsErrorOptions, TVpsAppErrorType } from './errors';
export { DEV_IDP_PERSONAS, DevIdpService, createDevIdp } from './devIdp';
export type { IDevIdp, IDevIdpConfig, IDevIdpPersona } from './devIdp';
export { VpsBootstrapOwner } from './vpsBootstrapOwner';
export { isBlockedInternalUrl } from './internalUrlGuard';
export {
  createVpsHostContext,
  createVpsHostExports,
  unavailableCapabilityResponse,
} from './exportsBridge';
export type { IVpsHostExports, IVpsHostExportsOptions } from './exportsBridge';
export type { IVpsEmbeddedSql } from './vpsEmbeddedSql';
export { VpsClusterCoordinator } from './vpsClusterCoordinator';
export type { IVpsClusterCoordinatorOptions } from './vpsClusterCoordinator';
export { VPS_HEALTH_PATH, createVpsMainHandler } from './vpsMainWorker';
export type {
  IVpsEnv,
  IVpsNamespaceDatabasePool,
  IVpsRuntime,
  IVpsWorkerLoader,
  TVpsMainHandler,
} from './vpsMainWorker';
