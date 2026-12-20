// Layer 1 VPS adapter barrel invariants:
// - Zero Durable Objects: every subsystem runs behind stateless portable host ports.
// - `EdgeRuntimeWorkerLoader` (edgeRuntimeLoader.ts) manages an LRU warm isolate pool, per-request
//   capability tokens kept open for the full SSE stream lifetime (`AbortSignal`), and a per-site
//   546 supervisor-kill circuit breaker (`IsolateCircuitBreaker`).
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
  VpsRuntimeError,
  VpsStorageError,
} from './errors';
export type { IVpsErrorMetadata, IVpsErrorOptions, TVpsAppErrorType } from './errors';
export { DEV_IDP_PERSONAS, DevIdpService, createDevIdp } from './devIdp';
export type { IDevIdp, IDevIdpConfig, IDevIdpPersona } from './devIdp';
export { VpsBootstrapOwner } from './vpsBootstrapOwner';
export {
  EdgeRuntimeWorkerLoader,
  VPS_CAPABILITY_PATH,
  VPS_CAP_BINDING_HEADER,
  VPS_CAP_BODY_TYPE_HEADER,
  VPS_CAP_ERROR_HEADER,
  VPS_CAP_ETAG_HEADER,
  VPS_CAP_FETCH_HEADERS_HEADER,
  VPS_CAP_FETCH_METHOD_HEADER,
  VPS_CAP_FETCH_URL_HEADER,
  VPS_CAP_KEY_HEADER,
  VPS_CAP_META_HEADER,
  VPS_CAP_OP_HEADER,
  VPS_CAP_PUT_META_HEADER,
  VPS_CAP_TOKEN_HEADER,
  denoEdgeRuntimeHost,
  isBlockedInternalUrl,
} from './edgeRuntimeLoader';
export type {
  IEdgeRuntimeCreateOptions,
  IEdgeRuntimeHost,
  IEdgeRuntimeLoaderOptions,
  IEdgeRuntimeWorker,
} from './edgeRuntimeLoader';
export {
  createVpsHostContext,
  createVpsHostExports,
  unavailableCapabilityResponse,
} from './exportsBridge';
export type { IVpsHostExports, IVpsHostExportsOptions } from './exportsBridge';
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
