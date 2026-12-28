//! `mosetta-ingress` — unified HTTP/1.1 + HTTP/2 (`h2` / `h2c`) ingress with built-in ACME
//! On-Demand TLS (`HTTP-01`, `Cloudflare DNS-01` wildcard, `Local CA`), Mosetta-aware cluster
//! load balancing, direct static/S3 serving (zero V8), SQL mutable object routing, perimeter guard,
//! memory-bounded Edge HTML cache, sharded rate limiter, internal `/__mosetta_vps_tls_ask__` &
//! `/__mosetta_vps_health__`, and HMAC-SHA256 replay-protected cluster invalidation bus.
//!
//! Strictly **zero** dependencies on `v8`.

pub mod acme;
pub mod balancer;
pub mod body;
pub mod cluster;
pub mod compression;
pub mod config;
pub mod control;
mod drain;
pub mod edge_cache;
pub mod mutable_keys;
pub mod perimeter;
pub mod rate_limit;
pub mod registry;
pub mod server;
pub mod slow_client;
pub mod tls;
pub mod upstream;

pub use acme::{
    AcmeCertResolver, AcmeConfig, AcmeError, AcmeManager, AcmeMetrics, AcmeMetricsSnapshot,
    AcmeMode, CLOUDFLARE_API_BASE, Http01ChallengeStore, LETS_ENCRYPT_PRODUCTION_DIRECTORY,
    StoredCert, compute_jwk_thumbprint, parse_certified_key,
};
pub use balancer::{
    BalancerConfig, CLUSTER_STATE_PATH, ClusterBalancer, HEADER_ACTION_INTENT, HEADER_NODE_STATE,
    HEADER_PROXY_HOP, LocalNodeTracker, LocalRequestGuard, NodeRole, NodeState,
    PeerBalancerStatus, PeerNodeConfig, ReplicationStateProvider, RequestIntent, RouteDecision,
    classify_request_intent, is_retry_safe_request,
};
pub use body::IngressBody;
pub use cluster::{
    CLUSTER_EVENTS_PATH, ClusterAuthError, ClusterBusConfig, ClusterEvent, ClusterEventBus,
    HEADER_CLUSTER_NODE, HEADER_CLUSTER_NONCE, HEADER_CLUSTER_SIG, HEADER_CLUSTER_TS,
};
pub use compression::{
    CompressionConfig, CompressionStats, ContentEncoding, ResponseCompressor, encoded_etag,
    is_compressible_content_type, merge_vary_accept_encoding, negotiate_encoding,
    negotiate_encoding_str,
};
pub use config::{IngressConfig, normalize_host, parse_upstream_routes};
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
pub use slow_client::{
    LimitRejection, OwnerResourceUsage, ResourceOwner, SlowClientConfig, SlowClientLimiter,
    SlowClientMetrics,
};
pub use tls::{RunningTlsListeners, bind_tls_listeners, build_acme_server_config, handle_port80_request};
