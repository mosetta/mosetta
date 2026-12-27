//! `mosetta-ingress` — unified HTTP/1.1 + HTTP/2 (`h2c`) ingress behind a minimal Caddy TLS
//! terminator, direct static/S3 serving (zero V8), SQL mutable object routing, perimeter guard,
//! memory-bounded Edge HTML cache, sharded rate limiter, internal `/__mosetta_vps_tls_ask__` &
//! `/__mosetta_vps_health__`, and HMAC-SHA256 replay-protected cluster invalidation bus.
//!
//! Strictly **zero** dependencies on `v8`.

pub mod body;
pub mod cluster;
pub mod config;
pub mod control;
pub mod edge_cache;
pub mod mutable_keys;
pub mod perimeter;
pub mod rate_limit;
pub mod registry;
pub mod server;

pub use body::IngressBody;
pub use cluster::{
    CLUSTER_EVENTS_PATH, ClusterAuthError, ClusterBusConfig, ClusterEvent, ClusterEventBus,
    HEADER_CLUSTER_NODE, HEADER_CLUSTER_NONCE, HEADER_CLUSTER_SIG, HEADER_CLUSTER_TS,
};
pub use config::{IngressConfig, normalize_host};
pub use control::{
    BackupMetricsFn, CONTROL_API_PREFIX, ControlEventLog, ControlLogEvent, ControlPlaneContext,
    DeployLimitsInput, DeployModuleEntryInput, DeployModuleRequest, DeployedModuleSummary,
    DynamicModuleResolver, SecretSetterFn, parse_system_role,
};
pub use edge_cache::{CachedHtmlEntry, EdgeCacheConfig, EdgeCacheHit, EdgeCacheStats, EdgeHtmlCache};
pub use mutable_keys::{
    is_code_pointer, is_content_pointer, is_private_code_pointer, is_release_binding,
    is_sql_mutable_object,
};
pub use perimeter::{
    CorsProfile, PerimeterDecision, apply_cors_headers, apply_security_headers,
    check_public_perimeter,
};
pub use rate_limit::{IngressRateLimiter, RateLimitConfig, RateLimitDecision, RouteRateLimit};
pub use registry::{HostRegistry, HostRoute, ProjectRecord, RegisteredRouteInfo, SystemRole};
pub use server::{
    IngressServer, IngressState, ModuleResolver, ResolvedModule, RunningIngress,
    StaticModuleResolver,
};
