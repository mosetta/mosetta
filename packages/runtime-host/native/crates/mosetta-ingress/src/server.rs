use crate::acme::AcmeManager;
use crate::balancer::{
    CLUSTER_STATE_PATH, ClusterBalancer, HEADER_NODE_STATE, HEADER_PROXY_HOP, HEADER_ROUTE_DECLINED,
    HEADER_ROUTE_REVISION, LocalNodeTracker,
    NodeRole, NodeState, RequestIntent, classify_request_intent, route_revision,
};
use crate::body::IngressBody;
use crate::cluster::{CLUSTER_EVENTS_PATH, ClusterAuthError, ClusterEvent, ClusterEventBus};
use crate::compression::{
    ContentEncoding, ResponseCompressor, cache_control_is_immutable, encoded_etag,
    headers_have_no_transform, immutable_cache_key, merge_vary_accept_encoding, negotiate_encoding,
};
use crate::config::{IngressConfig, normalize_host};
use crate::control::{CONTROL_API_PREFIX, ControlPlaneContext, handle_control_request};
use crate::drain::{ConnectionTasks, DEFAULT_DRAIN, stop_background};
use crate::edge_cache::{EdgeHtmlCache, compute_weak_etag, weak_etag_matches};
use crate::mutable_keys::is_sql_mutable_object;
use crate::perimeter::{
    CorsProfile, PerimeterDecision, apply_cors_headers, apply_security_headers,
    check_public_perimeter,
};
use crate::rate_limit::{IngressRateLimiter, RateLimitDecision};
use crate::registry::{HostRegistry, HostRoute, ProjectRecord, SystemRole};
use crate::slow_client::{
    BodyBufferLease, IdleTimeoutIo, IncomingAsyncRead, ResourceOwner, ResponseStreamGuard,
    SlowClientLimiter, StreamCancelExecutor, current_stream_abort,
};
use crate::upstream::proxy_to_upstream_guarded;
use bytes::Bytes;
use http::header::{HeaderName, HeaderValue};
use http::{HeaderMap, Method, Request, Response, StatusCode};
use http_body::Body as _;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::server::conn::auto;
use mosetta_host_api::{
    ContextPolicy, ExecutionLimits, GrantSpec, HttpRequest, ModuleGraph, Priority, ResponseBody,
};
use mosetta_orchestrator::{OrchestratedInvocation, Orchestrator, PoolClass, TenantKey};
use mosetta_sql::SqlEngine;
use mosetta_storage::{
    ListObjectsV2Request, ObjectStore, ReadOptions, S3Gateway, S3RequestHead, S3ResponseBody, SqlMutableObjects,
    StorageError, WriteMutableObject,
};
use parking_lot::RwLock;
use percent_encoding::percent_decode_str;
use serde_json::json;
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime};
use tokio::io::AsyncReadExt;
use tokio::time::{Instant, timeout_at};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

/// Resolved runnable module + grant + execution limits for a host route.
#[derive(Clone)]
pub struct ResolvedModule {
    pub tenant: TenantKey,
    pub module: Arc<ModuleGraph>,
    pub grant_spec: GrantSpec,
    pub limits: ExecutionLimits,
}

/// Pluggable module resolver mapping a system role or project record to its runnable [`ModuleGraph`].
pub trait ModuleResolver: Send + Sync + 'static {
    fn resolve_system(&self, role: SystemRole) -> Option<ResolvedModule>;
    fn resolve_project(&self, project: &ProjectRecord) -> Option<ResolvedModule>;

    /// Native deployments advertise a stable revision. Static test resolvers can
    /// opt out when no runtime publication mechanism exists.
    fn routing_revision(&self) -> Option<String> {
        None
    }

    /// A site can enter through a reusable platform worker while its application
    /// always gets a new context. An invocation can further tighten this later.
    fn requires_project_isolation(&self, _owner: &str) -> bool {
        false
    }
}

/// In-memory [`ModuleResolver`] for tests, benchmarks, and static deployments.
#[derive(Default)]
pub struct StaticModuleResolver {
    system: RwLock<HashMap<SystemRole, ResolvedModule>>,
    projects: RwLock<HashMap<String, ResolvedModule>>,
    default_project: RwLock<Option<Arc<ModuleGraph>>>,
}

impl StaticModuleResolver {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn register_system(
        &self,
        role: SystemRole,
        module: Arc<ModuleGraph>,
        limits: ExecutionLimits,
    ) {
        let tenant = TenantKey::system(role.as_str(), module.version);
        let grant_spec = GrantSpec {
            invocation_id: String::new(),
            project_id: tenant.project_id.clone(),
            db_namespace: "registry".to_string(),
            default_bucket: "code".to_string(),
            max_subrequests: limits.max_subrequests,
            allow_outbound_fetch: true,
            allowed_bindings: module.bindings.clone(),
        };
        self.system.write().insert(
            role,
            ResolvedModule {
                tenant,
                module,
                grant_spec,
                limits,
            },
        );
    }

    pub fn register_project(
        &self,
        project_id: impl Into<String>,
        palette: impl Into<String>,
        module: Arc<ModuleGraph>,
        limits: ExecutionLimits,
    ) {
        let project_id = project_id.into();
        let tenant = TenantKey::project(project_id.clone(), palette, module.version);
        let grant_spec = GrantSpec {
            invocation_id: String::new(),
            project_id: project_id.clone(),
            db_namespace: format!("app_{project_id}"),
            default_bucket: "code".to_string(),
            max_subrequests: limits.max_subrequests,
            allow_outbound_fetch: true,
            allowed_bindings: module.bindings.clone(),
        };
        self.projects.write().insert(
            project_id,
            ResolvedModule {
                tenant,
                module,
                grant_spec,
                limits,
            },
        );
    }

    pub fn set_default_project_module(&self, module: Arc<ModuleGraph>) {
        *self.default_project.write() = Some(module);
    }
}

impl ModuleResolver for StaticModuleResolver {
    fn resolve_system(&self, role: SystemRole) -> Option<ResolvedModule> {
        self.system.read().get(&role).cloned()
    }

    fn resolve_project(&self, project: &ProjectRecord) -> Option<ResolvedModule> {
        if let Some(m) = self.projects.read().get(&project.id).cloned() {
            return Some(m);
        }
        let fallback = self.default_project.read().clone()?;
        let limits = ExecutionLimits::default();
        let tenant = TenantKey::project(project.id.clone(), "default", fallback.version);
        let grant_spec = GrantSpec {
            invocation_id: String::new(),
            project_id: project.id.clone(),
            db_namespace: format!("app_{}", project.id),
            default_bucket: "code".to_string(),
            max_subrequests: limits.max_subrequests,
            allow_outbound_fetch: true,
            allowed_bindings: fallback.bindings.clone(),
        };
        Some(ResolvedModule {
            tenant,
            module: fallback,
            grant_spec,
            limits,
        })
    }
}

/// Counters and live state for opt-in ingress memory-pressure controls.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct MemoryPressureIngressStats {
    pub shedding_project_load: bool,
    pub trim_actions: u64,
    pub edge_cache_entries_trimmed: u64,
    pub compression_cache_entries_trimmed: u64,
    pub shed_rejections: u64,
}

#[derive(Default)]
struct MemoryPressureControl {
    shed_project_load: AtomicBool,
    trim_actions: AtomicU64,
    edge_cache_entries_trimmed: AtomicU64,
    compression_cache_entries_trimmed: AtomicU64,
    shed_rejections: AtomicU64,
}

/// Core shared state backing public (`HTTP/1.1+2` / `HTTPS`), redirect (`:80`), and internal listeners.
pub struct IngressState {
    pub config: IngressConfig,
    pub sql: Arc<SqlEngine>,
    pub storage: Arc<ObjectStore>,
    pub mutable_objects: SqlMutableObjects,
    pub s3_gateway: Option<S3Gateway>,
    pub orchestrator: Arc<Orchestrator>,
    pub resolver: Arc<dyn ModuleResolver>,
    pub registry: Arc<HostRegistry>,
    pub edge_cache: EdgeHtmlCache,
    pub compressor: ResponseCompressor,
    pub rate_limiter: IngressRateLimiter,
    pub slow_client: Arc<SlowClientLimiter>,
    pub cluster: ClusterEventBus,
    pub control_plane: Option<Arc<ControlPlaneContext>>,
    pub local_node: Arc<LocalNodeTracker>,
    pub balancer: Option<Arc<ClusterBalancer>>,
    pub acme: RwLock<Option<Arc<AcmeManager>>>,
    memory_pressure: MemoryPressureControl,
}

impl IngressState {
    pub fn new(
        config: IngressConfig,
        sql: Arc<SqlEngine>,
        storage: Arc<ObjectStore>,
        orchestrator: Arc<Orchestrator>,
        resolver: Arc<dyn ModuleResolver>,
    ) -> Arc<Self> {
        Self::new_with_control_plane(config, sql, storage, orchestrator, resolver, None)
    }

    pub fn new_with_control_plane(
        config: IngressConfig,
        sql: Arc<SqlEngine>,
        storage: Arc<ObjectStore>,
        orchestrator: Arc<Orchestrator>,
        resolver: Arc<dyn ModuleResolver>,
        control_plane: Option<Arc<ControlPlaneContext>>,
    ) -> Arc<Self> {
        let mutable_objects = SqlMutableObjects::new(sql.clone(), &config.registry_namespace);
        let s3_gateway = config
            .s3_gateway
            .clone()
            .map(|cfg| S3Gateway::new(storage.clone(), cfg));
        let registry = Arc::new(HostRegistry::new(sql.clone(), config.clone()));
        let edge_cache = EdgeHtmlCache::new(config.edge_cache.clone());
        let compressor = ResponseCompressor::new(config.compression.clone());
        let rate_limiter = IngressRateLimiter::new(config.rate_limit.clone());
        let slow_client = SlowClientLimiter::new(config.slow_client.clone());
        let cluster = ClusterEventBus::new(config.cluster.clone());

        let (local_node, balancer) = if let Some(ref bcfg) = config.balancer {
            let tracker = LocalNodeTracker::new(
                bcfg.local_node_id.clone(),
                bcfg.local_role,
                bcfg.local_raw_cap.or(config.local_node_cap),
                bcfg.primary_headroom,
            );
            let bal = ClusterBalancer::new(bcfg.clone(), tracker.clone());
            (tracker, Some(bal))
        } else {
            let tracker = LocalNodeTracker::new(
                config.cluster.node_id.clone(),
                NodeRole::from_str_lossy(&config.node_role),
                config.local_node_cap,
                config.primary_headroom,
            );
            (tracker, None)
        };

        // A native replica may have an empty local store. It joins the read pool
        // only after the runtime has verified its path to the primary's objects.
        if NodeRole::from_str_lossy(&config.node_role) == NodeRole::Worker
            && (control_plane.is_some() || resolver.routing_revision().is_some())
        {
            local_node.set_storage_ready(false);
        }

        Arc::new(Self {
            config,
            sql,
            storage,
            mutable_objects,
            s3_gateway,
            orchestrator,
            resolver,
            registry,
            edge_cache,
            compressor,
            rate_limiter,
            slow_client,
            cluster,
            control_plane,
            local_node,
            balancer,
            acme: RwLock::new(None),
            memory_pressure: MemoryPressureControl::default(),
        })
    }

    pub fn set_acme_manager(&self, manager: Arc<AcmeManager>) {
        *self.acme.write() = Some(manager);
    }

    /// Clear only pure, optional, reconstructible caches (Edge HTML cache and immutable
    /// compression cache). Leaves SQL, storage, registry, and active requests untouched.
    pub fn trim_optional_caches(&self) -> (usize, usize) {
        let edge = self.edge_cache.clear_all();
        let comp = self.compressor.clear_cache();
        self.memory_pressure.trim_actions.fetch_add(1, Ordering::Relaxed);
        if edge > 0 {
            self.memory_pressure
                .edge_cache_entries_trimmed
                .fetch_add(edge as u64, Ordering::Relaxed);
        }
        if comp > 0 {
            self.memory_pressure
                .compression_cache_entries_trimmed
                .fetch_add(comp as u64, Ordering::Relaxed);
        }
        (edge, comp)
    }

    /// Toggle opt-in 503 shedding for new dynamic project requests under `shed` pressure.
    pub fn set_memory_shed_project_load(&self, active: bool) {
        self.memory_pressure
            .shed_project_load
            .store(active, Ordering::Release);
    }

    /// Lock-free check for active project-load shedding.
    pub fn is_memory_shedding_project_load(&self) -> bool {
        self.memory_pressure.shed_project_load.load(Ordering::Acquire)
    }

    /// Snapshot ingress memory-pressure counters (strictly path- and tenant-free).
    pub fn memory_pressure_stats(&self) -> MemoryPressureIngressStats {
        MemoryPressureIngressStats {
            shedding_project_load: self.is_memory_shedding_project_load(),
            trim_actions: self.memory_pressure.trim_actions.load(Ordering::Relaxed),
            edge_cache_entries_trimmed: self
                .memory_pressure
                .edge_cache_entries_trimmed
                .load(Ordering::Relaxed),
            compression_cache_entries_trimmed: self
                .memory_pressure
                .compression_cache_entries_trimmed
                .load(Ordering::Relaxed),
            shed_rejections: self.memory_pressure.shed_rejections.load(Ordering::Relaxed),
        }
    }

    /// Snapshot this node's live [`NodeState`] (capacity, inflight, EWMA p95, warm tenants, WAL lag).
    pub fn local_node_state(&self) -> NodeState {
        let warm = self.orchestrator.warm_tenant_keys(256);
        let mut snapshot = self.local_node.snapshot(warm);
        snapshot.routing_revision = self.resolver.routing_revision();
        snapshot
    }

    /// Apply a cluster invalidation event locally (and optionally called directly by the origin node).
    pub fn apply_cluster_event(&self, event: &ClusterEvent) {
        match event {
            ClusterEvent::InvalidateProject { project_id } => {
                self.edge_cache.invalidate_project(project_id);
                self.registry.invalidate_project(project_id);
                self.orchestrator.invalidate_project(project_id);
            }
            ClusterEvent::InvalidateHost { host } => {
                self.edge_cache.invalidate_host(host);
                self.registry.invalidate_host(host);
            }
            ClusterEvent::InvalidatePath { host, path } => {
                self.edge_cache.invalidate_path(host, path);
            }
            ClusterEvent::InvalidateRegistry => {
                self.registry.invalidate_all();
            }
            ClusterEvent::EvictModule { module_id, version } => {
                self.orchestrator.invalidate_module(module_id, *version);
            }
            ClusterEvent::ClearAll => {
                self.edge_cache.clear_all();
                self.registry.invalidate_all();
            }
        }
    }

    /// Broadcast an invalidation event to configured peers and apply it locally.
    pub async fn broadcast_and_apply(&self, event: &ClusterEvent) -> Result<usize, String> {
        self.apply_cluster_event(event);
        self.cluster.broadcast(event).await
    }
}

/// Running unified HTTP/1.1+2 public server + separate loopback internal listener.
pub struct RunningIngress {
    pub public_addr: SocketAddr,
    pub internal_addr: SocketAddr,
    pub state: Arc<IngressState>,
    shutdown: CancellationToken,
    public_stop: CancellationToken,
    public_connections: ConnectionTasks,
    internal_connections: ConnectionTasks,
    public_task: tokio::task::JoinHandle<()>,
    internal_task: tokio::task::JoinHandle<()>,
    heartbeat_task: Option<tokio::task::JoinHandle<()>>,
}

impl RunningIngress {
    pub async fn shutdown(self) {
        self.shutdown_with_tls(None, DEFAULT_DRAIN).await;
    }

    /// Remove this node from service before stopping accepts. While existing
    /// requests and waitUntil work finish, peers can still query live readiness.
    /// All listeners share one grace period, including TLS and long-lived SSE.
    /// Returns false when any work had to be cancelled at the deadline.
    pub async fn shutdown_with_tls(
        self,
        tls: Option<crate::RunningTlsListeners>,
        grace: Duration,
    ) -> bool {
        let deadline = Instant::now() + grace;
        self.state.local_node.begin_drain();
        self.public_stop.cancel();
        let (http_done, tls_done) = tokio::join!(
            async {
                let stopped = self.public_task.await.is_ok();
                self.public_connections.drain_until(deadline).await && stopped
            },
            async {
                match tls {
                    Some(listeners) => listeners.shutdown_until(deadline).await,
                    None => true,
                }
            },
        );
        // Response completion can precede a background grant's release.
        let background_done = timeout_at(deadline, self.state.orchestrator.wait_for_completions())
            .await
            .is_ok();
        self.shutdown.cancel();
        let internal_stopped = self.internal_task.await.is_ok();
        let internal_done = self.internal_connections.drain_until(deadline).await;
        let heartbeat_done = match self.heartbeat_task {
            Some(task) => stop_background(task, deadline).await,
            None => true,
        };
        http_done && tls_done && background_done && internal_stopped && internal_done && heartbeat_done
    }

    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown.clone()
    }
}

/// Unified HTTP/1.1 + HTTP/2 (`h2` / `h2c`) ingress server.
pub struct IngressServer;

impl IngressServer {
    /// Bind and launch both the single unified public listener (`HTTP/1.1 + HTTP/2`) and the
    /// dedicated loopback/private internal listener (`health`, `tls_ask`, `cluster/events`, `cluster/state`).
    pub async fn bind(
        public_bind: SocketAddr,
        internal_bind: SocketAddr,
        state: Arc<IngressState>,
    ) -> std::io::Result<RunningIngress> {
        let public_listener = TcpListener::bind(public_bind).await?;
        let internal_listener = TcpListener::bind(internal_bind).await?;
        let public_addr = public_listener.local_addr()?;
        let internal_addr = internal_listener.local_addr()?;
        if let Some(ref ctrl) = state.control_plane {
            ctrl.set_bound_addrs(public_addr, internal_addr);
        }
        let shutdown = CancellationToken::new();

        // An edge has no local execution fallback. Complete its first bounded
        // health check before accepting requests, including long-lived streams.
        if let Some(balancer) = &state.balancer
            && balancer.config().local_role == NodeRole::Edge
        {
            balancer.poll_heartbeats_once().await;
        }

        let pub_state = state.clone();
        let public_stop = shutdown.child_token();
        let pub_shutdown = public_stop.clone();
        let public_connections = ConnectionTasks::default();
        let public_group = public_connections.clone();
        let public_task = tokio::spawn(async move {
            accept_loop(public_listener, pub_state, pub_shutdown, public_group, false).await;
        });

        let int_state = state.clone();
        let int_shutdown = shutdown.clone();
        let internal_connections = ConnectionTasks::default();
        let internal_group = internal_connections.clone();
        let internal_task = tokio::spawn(async move {
            accept_loop(internal_listener, int_state, int_shutdown, internal_group, true).await;
        });

        let heartbeat_task = state
            .balancer
            .as_ref()
            .filter(|b| !b.config().peers.is_empty())
            .map(|b| b.spawn_heartbeat_loop(shutdown.clone()));

        Ok(RunningIngress {
            public_addr,
            internal_addr,
            state,
            shutdown,
            public_stop,
            public_connections,
            internal_connections,
            public_task,
            internal_task,
            heartbeat_task,
        })
    }
}

const ACCEPT_BACKOFF_INITIAL: Duration = Duration::from_millis(5);
const ACCEPT_BACKOFF_MAX: Duration = Duration::from_millis(100);

pub(crate) struct AcceptBackoff {
    next: Duration,
    initial: Duration,
    max: Duration,
}

impl Default for AcceptBackoff {
    fn default() -> Self {
        Self::new(ACCEPT_BACKOFF_INITIAL, ACCEPT_BACKOFF_MAX)
    }
}

impl AcceptBackoff {
    fn new(initial: Duration, max: Duration) -> Self {
        let initial = initial.max(Duration::from_millis(1));
        let max = max.max(initial);
        Self {
            next: initial,
            initial,
            max,
        }
    }

    fn reset(&mut self) {
        self.next = self.initial;
    }

    fn delay_for_error(&mut self, err: &std::io::Error) -> Option<Duration> {
        if is_per_connection_accept_error(err) {
            return None;
        }
        let delay = self.next;
        self.next = delay.saturating_mul(2).min(self.max);
        Some(delay)
    }
}

fn is_per_connection_accept_error(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::ConnectionRefused
            | std::io::ErrorKind::Interrupted
    )
}

async fn sleep_cancelable(delay: Duration, shutdown: &CancellationToken) -> bool {
    tokio::select! {
        biased;
        _ = shutdown.cancelled() => false,
        _ = tokio::time::sleep(delay) => true,
    }
}

pub(crate) async fn accept_with_backoff(
    listener: &TcpListener,
    shutdown: &CancellationToken,
    backoff: &mut AcceptBackoff,
    label: &'static str,
) -> Option<(tokio::net::TcpStream, SocketAddr)> {
    loop {
        let accept_res = tokio::select! {
            biased;
            _ = shutdown.cancelled() => return None,
            res = listener.accept() => res,
        };
        match accept_res {
            Ok(pair) => {
                backoff.reset();
                return Some(pair);
            }
            Err(e) => {
                let Some(delay) = backoff.delay_for_error(&e) else {
                    tracing::debug!(error = %e, listener = label, "transient TCP accept error");
                    if shutdown.is_cancelled() {
                        return None;
                    }
                    continue;
                };
                tracing::warn!(
                    error = %e,
                    listener = label,
                    backoff_ms = delay.as_millis() as u64,
                    "systemic TCP accept error; backing off"
                );
                if !sleep_cancelable(delay, shutdown).await {
                    return None;
                }
            }
        }
    }
}

async fn accept_loop(
    listener: TcpListener,
    state: Arc<IngressState>,
    shutdown: CancellationToken,
    tasks: ConnectionTasks,
    is_internal: bool,
) {
    let label = if is_internal { "internal" } else { "public" };
    let mut backoff = AcceptBackoff::default();
    while let Some((stream, peer_addr)) =
        accept_with_backoff(&listener, &shutdown, &mut backoff, label).await
    {
        let _ = stream.set_nodelay(true);
        let conn_state = state.clone();
        let conn_shutdown = shutdown.clone();
        let executor = tasks.clone();

        if is_internal {
            tasks.spawn(async move {
                let io = TokioIo::new(stream);
                let mut builder = auto::Builder::new(executor);
                builder.http1().keep_alive(true);
                builder.http2().enable_connect_protocol();

                let service = service_fn(move |req: Request<Incoming>| {
                    let st = conn_state.clone();
                    async move {
                        let resp = handle_internal(st, req).await;
                        Ok::<Response<IngressBody>, Infallible>(resp)
                    }
                });

                let conn = builder.serve_connection(io, service);
                tokio::pin!(conn);
                tokio::select! {
                    res = conn.as_mut() => {
                        if let Err(e) = res {
                            tracing::debug!(error = %e, peer = %peer_addr, "HTTP connection closed");
                        }
                    }
                    _ = conn_shutdown.cancelled() => {
                        conn.as_mut().graceful_shutdown();
                        let _ = conn.await;
                    }
                }
            });
            continue;
        }

        let Some(conn_guard) = state.slow_client.try_acquire_connection() else {
            tracing::warn!(peer = %peer_addr, "HTTP connection rejected: max_connections reached");
            drop(stream);
            continue;
        };

        tasks.spawn(async move {
            let _conn_guard = conn_guard;
            let slow_cfg = conn_state.slow_client.config().clone();
            let guarded_io = IdleTimeoutIo::new(
                stream,
                slow_cfg.response_write_idle_timeout,
                conn_state.slow_client.clone(),
            );
            let io = TokioIo::new(guarded_io);
            let mut builder = auto::Builder::new(StreamCancelExecutor::new(executor));
            builder.http1().keep_alive(true).timer(TokioTimer::new());
            if !slow_cfg.header_read_timeout.is_zero() {
                builder
                    .http1()
                    .header_read_timeout(slow_cfg.header_read_timeout);
            }
            builder
                .http2()
                .timer(TokioTimer::new())
                .enable_connect_protocol()
                .max_concurrent_streams(slow_cfg.max_h2_concurrent_streams)
                .initial_stream_window_size(slow_cfg.h2_initial_stream_window_size)
                .initial_connection_window_size(slow_cfg.h2_initial_connection_window_size);
            if let Some(interval) = slow_cfg.http2_keep_alive_interval {
                builder
                    .http2()
                    .keep_alive_interval(interval)
                    .keep_alive_timeout(slow_cfg.http2_keep_alive_timeout);
            }

            let conn_abort = CancellationToken::new();
            let svc_abort = conn_abort.clone();
            let service = service_fn(move |req: Request<Incoming>| {
                let st = conn_state.clone();
                let fallback_abort = svc_abort.clone();
                async move {
                    let abort = current_stream_abort().unwrap_or(fallback_abort);
                    let resp = handle_public(st, req, peer_addr, false, Some(abort)).await;
                    Ok::<Response<IngressBody>, Infallible>(resp)
                }
            });

            let conn = builder.serve_connection(io, service);
            tokio::pin!(conn);
            tokio::select! {
                res = conn.as_mut() => {
                    if let Err(e) = res {
                        tracing::debug!(error = %e, peer = %peer_addr, "HTTP connection closed");
                    }
                }
                _ = conn_abort.cancelled() => {
                    tracing::debug!(peer = %peer_addr, "HTTP connection aborted due to slow client timeout");
                }
                _ = conn_shutdown.cancelled() => {
                    conn.as_mut().graceful_shutdown();
                    let _ = conn.await;
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// Public HTTP/1.1 + HTTP/2 handler
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub(crate) async fn handle_public_request(
    state: Arc<IngressState>,
    req: Request<Incoming>,
    peer_addr: SocketAddr,
    is_tls: bool,
) -> Response<IngressBody> {
    handle_public(state, req, peer_addr, is_tls, None).await
}

pub(crate) async fn handle_public_request_with_abort(
    state: Arc<IngressState>,
    req: Request<Incoming>,
    peer_addr: SocketAddr,
    is_tls: bool,
    abort_token: Option<CancellationToken>,
) -> Response<IngressBody> {
    handle_public(state, req, peer_addr, is_tls, abort_token).await
}

async fn handle_public(
    state: Arc<IngressState>,
    mut req: Request<Incoming>,
    peer_addr: SocketAddr,
    is_tls: bool,
    abort_token: Option<CancellationToken>,
) -> Response<IngressBody> {
    if state.local_node.is_draining() {
        let mut response = plain_response(StatusCode::SERVICE_UNAVAILABLE, "Node draining", true);
        insert_header(response.headers_mut(), "retry-after", "1");
        if req.headers().contains_key(HEADER_PROXY_HOP) {
            // The peer may safely reselect a node for a read. No handler ran.
            insert_header(response.headers_mut(), HEADER_ROUTE_DECLINED, "1");
        }
        return response;
    }
    let path = req.uri().path().to_string();

    // 1. Public perimeter path guards (previously in Caddyfile + Node perimeter)
    if let PerimeterDecision::Reject { status, body } = check_public_perimeter(&path) {
        return plain_response(status, body, true);
    }

    // 2. Extract canonical Host (supports both HTTP/1.1 Host header and HTTP/2 :authority)
    let raw_host = extract_host(&req);
    let host = normalize_host(&raw_host);
    if host.is_empty() {
        return plain_response(StatusCode::BAD_REQUEST, "Missing Host header", true);
    }

    let route = match state.registry.resolve_host(&host).await {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, host = %host, "Registry lookup failed");
            return plain_response(StatusCode::SERVICE_UNAVAILABLE, "Registry unavailable", true);
        }
    };

    // 3. Built-in memory-bounded rate limiter (per route bucket + client IP)
    let trust_proxy = state.config.trust_proxy_headers
        && state
            .config
            .trusted_proxy_ips
            .contains(&peer_addr.ip().to_canonical());
    let Some(client_ip) = extract_client_ip(req.headers(), peer_addr, trust_proxy) else {
        return plain_response(StatusCode::BAD_REQUEST, "Invalid forwarded address", true);
    };
    let rate_bucket = match &route {
        HostRoute::CodeStatic | HostRoute::CdnStatic => "static",
        HostRoute::S3Api => "s3",
        HostRoute::Upstream { .. } => "upstream",
        HostRoute::System(role) => role.as_str(),
        HostRoute::Project(_) => "site",
        HostRoute::Unknown => "unknown",
    };
    if let RateLimitDecision::Limited { retry_after_secs } =
        state.rate_limiter.check(rate_bucket, &client_ip)
    {
        let mut resp = plain_response(StatusCode::TOO_MANY_REQUESTS, "Too Many Requests", true);
        if let Ok(v) = HeaderValue::from_str(&retry_after_secs.to_string()) {
            resp.headers_mut().insert(http::header::RETRY_AFTER, v);
        }
        return resp;
    }

    // 4. Route dispatch: static/S3 completely bypass V8 (`v8_invocations == 0`)
    let owner = match &route {
        HostRoute::CodeStatic | HostRoute::CdnStatic => Some(ResourceOwner::Static),
        HostRoute::S3Api => Some(ResourceOwner::S3),
        HostRoute::Upstream { target } => Some(ResourceOwner::Upstream(target.clone())),
        HostRoute::System(role) => Some(ResourceOwner::System(*role)),
        HostRoute::Project(project) => Some(ResourceOwner::Project(project.id.clone())),
        HostRoute::Unknown => None,
    };

    // Opt-in memory-pressure shed gate for new dynamic project load only.
    // Runs before reading request bodies, acquiring slow-client slots, or entering V8.
    // System roles, static files, S3/service endpoints, and in-flight requests remain unaffected.
    if matches!(&route, HostRoute::Project(_)) && state.is_memory_shedding_project_load() {
        state
            .memory_pressure
            .shed_rejections
            .fetch_add(1, Ordering::Relaxed);
        let mut resp = plain_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "Service Unavailable: memory pressure",
            true,
        );
        resp.headers_mut()
            .insert(http::header::RETRY_AFTER, HeaderValue::from_static("1"));
        resp.headers_mut()
            .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return resp;
    }

    // Pre-reserve a streaming slot for non-safe methods BEFORE executing any handler so
    // a committed mutation can never be masked as 429/503 if its response turns out to stream.
    let is_unsafe_method = !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS);
    let pre_reserved_stream = if is_unsafe_method
        && matches!(
            &route,
            HostRoute::S3Api | HostRoute::Upstream { .. } | HostRoute::System(_) | HostRoute::Project(_)
        )
        && let Some(ref own) = owner
    {
        match state.slow_client.try_acquire_stream(own.clone()) {
            Ok(g) => Some(g),
            Err(rej) => return plain_response(rej.http_status(), rej.message(), true),
        }
    } else {
        None
    };

    // Keep signed object requests intact. Rate limiting, proxying and guest code
    // must all see the same identity, regardless of client-supplied aliases.
    if matches!(
        &route,
        HostRoute::System(_) | HostRoute::Project(_) | HostRoute::Upstream { .. }
    ) {
        if join_cookie_fields(req.headers_mut()).is_err() {
            return plain_response(StatusCode::BAD_REQUEST, "Invalid Cookie", true);
        }
        canonicalize_client_headers(req.headers_mut(), &client_ip, trust_proxy);
    }

    let resp = match route {
        HostRoute::CodeStatic => {
            handle_static_host(&state, req, &state.config.code_bucket, CorsProfile::Code).await
        }
        HostRoute::CdnStatic => {
            handle_static_host(&state, req, &state.config.cdn_bucket, CorsProfile::Cdn).await
        }
        HostRoute::S3Api => handle_s3_host(&state, req, &raw_host).await,
        HostRoute::Upstream { target } => {
            let upstream_owner = ResourceOwner::Upstream(target.clone());
            let accept_encoding = negotiate_encoding(req.headers());
            let method = req.method().clone();
            let has_range = req.headers().contains_key(http::header::RANGE);
            let resp = proxy_to_upstream_guarded(
                &target,
                req,
                &raw_host,
                &client_ip,
                is_tls,
                trust_proxy,
                state.config.max_request_body_bytes,
                state.slow_client.clone(),
                upstream_owner.clone(),
            )
            .await;
            maybe_compress_upstream_response(
                &state.compressor,
                &state.slow_client,
                &upstream_owner,
                resp,
                &method,
                accept_encoding,
                has_range,
            )
            .await
        }
        HostRoute::System(role) => {
            let (resolved, revision) =
                match resolve_consistent_route(state.resolver.as_ref(), |r| r.resolve_system(role))
                {
                    Ok(pair) => pair,
                    Err(RouteResolveError::NotFound) => {
                        return plain_response(
                            StatusCode::NOT_FOUND,
                            "System role not configured",
                            true,
                        );
                    }
                    Err(RouteResolveError::DeploymentChanged) => {
                        return deployment_changed_response(
                            req.headers().contains_key(HEADER_PROXY_HOP),
                        );
                    }
                };
            handle_dynamic_host(
                &state,
                req,
                &host,
                &client_ip,
                None,
                &ResourceOwner::System(role),
                resolved,
                revision,
            )
            .await
        }
        HostRoute::Project(project) => {
            let (resolved, revision) =
                match resolve_consistent_route(state.resolver.as_ref(), |r| {
                    r.resolve_project(&project)
                }) {
                    Ok(pair) => pair,
                    Err(RouteResolveError::NotFound) => {
                        return plain_response(
                            StatusCode::NOT_FOUND,
                            "Project bundle not found",
                            true,
                        );
                    }
                    Err(RouteResolveError::DeploymentChanged) => {
                        return deployment_changed_response(
                            req.headers().contains_key(HEADER_PROXY_HOP),
                        );
                    }
                };
            let proj_owner = ResourceOwner::Project(project.id.clone());
            handle_dynamic_host(
                &state,
                req,
                &host,
                &client_ip,
                Some(project.id.clone()),
                &proj_owner,
                resolved,
                revision,
            )
            .await
        }
        HostRoute::Unknown => plain_response(StatusCode::NOT_FOUND, "Unknown host", true),
    };

    match owner {
        Some(owner) => apply_delivery_protection(&state, owner, resp, abort_token, pre_reserved_stream),
        None => resp,
    }
}

fn apply_delivery_protection(
    state: &IngressState,
    owner: ResourceOwner,
    resp: Response<IngressBody>,
    abort_token: Option<CancellationToken>,
    pre_reserved_stream: Option<ResponseStreamGuard>,
) -> Response<IngressBody> {
    let write_idle_timeout = state.slow_client.config().response_write_idle_timeout;
    let is_streaming = resp.body().is_streaming();
    let needs_watchdog = resp.body().watchdog_mode().is_some();

    if !is_streaming && !needs_watchdog {
        drop(pre_reserved_stream);
        return resp;
    }

    let stream_guard: Option<Box<dyn Send + Sync>> = if is_streaming {
        match pre_reserved_stream {
            Some(g) => Some(Box::new(g)),
            None => match state.slow_client.try_acquire_stream(owner) {
                Ok(g) => Some(Box::new(g)),
                Err(rej) => {
                    resp.into_body().cancel_now();
                    return plain_response(rej.http_status(), rej.message(), true);
                }
            },
        }
    } else {
        drop(pre_reserved_stream);
        None
    };

    let (parts, body) = resp.into_parts();
    let guarded = body.with_delivery_protection(
        write_idle_timeout,
        state.slow_client.clone(),
        abort_token,
        stream_guard,
    );
    Response::from_parts(parts, guarded)
}

/// Direct `code.*` / `cdn.*` handler with ZERO V8 invocations:
/// - `OPTIONS` -> instant `204` + CORS
/// - SQL mutable pointers (`index.json`, `deps/index.json`, `drafts/pool.json`, `manifest.json`, `releases/bindings/*`) -> `SqlMutableObjects` with `ETag`/`304`
/// - All other artifacts -> streaming `ObjectStore` with `Range`/`206`/`416`, `ETag`/`304`, `immutable` Cache-Control
async fn handle_static_host(
    state: &IngressState,
    req: Request<Incoming>,
    bucket: &str,
    cors_profile: CorsProfile,
) -> Response<IngressBody> {
    if req.method() == Method::OPTIONS {
        let mut resp = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .body(IngressBody::empty())
            .unwrap();
        apply_cors_headers(resp.headers_mut(), cors_profile, true);
        apply_security_headers(resp.headers_mut());
        return resp;
    }

    if req.method() != Method::GET && req.method() != Method::HEAD {
        let mut resp = plain_response(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed", true);
        apply_cors_headers(resp.headers_mut(), cors_profile, false);
        return resp;
    }

    let head_only = req.method() == Method::HEAD;
    let raw_key = req.uri().path().trim_start_matches('/');
    let key = match percent_decode_str(raw_key).decode_utf8() {
        Ok(k) if !k.is_empty() => k.into_owned(),
        _ => {
            let mut resp = plain_response(StatusCode::NOT_FOUND, "Not Found", true);
            apply_cors_headers(resp.headers_mut(), cors_profile, false);
            return resp;
        }
    };

    let if_none_match = header_str(req.headers(), http::header::IF_NONE_MATCH);
    let if_match = header_str(req.headers(), http::header::IF_MATCH);
    let range = header_str(req.headers(), http::header::RANGE);
    let accept_encoding = negotiate_encoding(req.headers());
    let has_range = range.is_some();

    // Mutable JSON pointers & release bindings live in primary SQL (`vps_mutable_objects`)
    if is_sql_mutable_object(bucket, &key, &state.config) {
        return serve_sql_mutable(
            state,
            bucket,
            &key,
            head_only,
            if_none_match.as_deref(),
            accept_encoding,
            has_range,
            cors_profile,
        )
        .await;
    }

    // Range requests ALWAYS bypass compression to preserve exact byte offsets (`206` / `416`).
    if has_range {
        return serve_static_range_or_stream(
            state,
            bucket,
            &key,
            ReadOptions {
                if_match,
                if_none_match,
                range,
                head_only,
            },
            cors_profile,
            false,
        )
        .await;
    }

    // Fast metadata-only lookup before opening the file on disk: enables zero-disk-I/O `304`
    // and zero-CPU/zero-disk hits from the immutable compressed LRU cache.
    let meta = match state
        .storage
        .head(
            bucket,
            &key,
            ReadOptions {
                if_match: if_match.clone(),
                if_none_match: None,
                range: None,
                head_only: true,
            },
        )
        .await
    {
        Ok(m) => m,
        Err(err) => return static_storage_error_response(err, cors_profile),
    };

    let existing_ce = meta
        .metadata
        .get("content-encoding")
        .map(String::as_str)
        .filter(|s| !s.is_empty());
    let cache_control = static_cache_control(&meta.cache_control, cors_profile, &key);
    let last_modified = httpdate::fmt_http_date(meta.last_modified);

    let eligible = state.compressor.is_eligible(
        StatusCode::OK,
        Some(&meta.content_type),
        Some(cache_control),
        existing_ce.is_some(),
        false,
        meta.size,
    );

    if eligible && accept_encoding != ContentEncoding::Identity {
        let variant_etag = encoded_etag(&meta.etag, accept_encoding);
        if if_none_match
            .as_deref()
            .is_some_and(|inm| weak_etag_matches(inm, &variant_etag))
        {
            return static_not_modified_response(
                &variant_etag,
                cache_control,
                Some(&last_modified),
                true,
                cors_profile,
            );
        }

        let is_immutable = cache_control_is_immutable(cache_control);
        let cache_key = immutable_cache_key(bucket, &key, &meta.etag);

        // Zero-CPU / zero-disk hit for immutable static assets (`code.*` / `cdn.*`)
        if is_immutable
            && let Some(compressed) = state.compressor.get_cached(&cache_key, accept_encoding)
        {
            state
                .compressor
                .record_compressed(accept_encoding, meta.size, compressed.len() as u64);
            return build_static_compressed_response(
                &meta.content_type,
                &variant_etag,
                cache_control,
                &last_modified,
                accept_encoding,
                compressed,
                head_only,
                cors_profile,
            );
        }

        // Cache miss (or non-immutable static file): read raw bytes once and compress
        let raw_bytes = match read_storage_object_bytes(state, bucket, &key).await {
            Ok(b) => b,
            Err(err) => return static_storage_error_response(err, cors_profile),
        };
        let raw_len = raw_bytes.len();
        if let Ok(compressed) = state
            .compressor
            .compress_async(raw_bytes.clone(), accept_encoding)
            .await
            && compressed.len() < raw_len
        {
            if is_immutable {
                state
                    .compressor
                    .put_cached(cache_key, accept_encoding, compressed.clone());
            }
            state
                .compressor
                .record_compressed(accept_encoding, raw_len as u64, compressed.len() as u64);
            return build_static_compressed_response(
                &meta.content_type,
                &variant_etag,
                cache_control,
                &last_modified,
                accept_encoding,
                compressed,
                head_only,
                cors_profile,
            );
        }

        // Incompressible fallback: serve identity with `Vary: Accept-Encoding`
        if if_none_match
            .as_deref()
            .is_some_and(|inm| weak_etag_matches(inm, &meta.etag))
        {
            return static_not_modified_response(
                &meta.etag,
                cache_control,
                Some(&last_modified),
                true,
                cors_profile,
            );
        }
        let mut builder = Response::builder().status(StatusCode::OK);
        let headers = builder.headers_mut().unwrap();
        insert_header(headers, "etag", &meta.etag);
        insert_header(headers, "content-type", &meta.content_type);
        insert_header(headers, "content-length", &raw_len.to_string());
        insert_header(headers, "accept-ranges", "bytes");
        insert_header(headers, "last-modified", &last_modified);
        insert_header(headers, "cache-control", cache_control);
        merge_vary_accept_encoding(headers);
        apply_cors_headers(headers, cors_profile, false);
        apply_security_headers(headers);
        let body = if head_only {
            IngressBody::empty()
        } else {
            IngressBody::from_bytes(raw_bytes)
        };
        return builder.body(body).unwrap();
    }

    // Uncompressed path (client requested identity, non-compressible MIME, < 512 B,
    // pre-compressed `Content-Encoding`, or `no-transform`).
    if if_none_match
        .as_deref()
        .is_some_and(|inm| weak_etag_matches(inm, &meta.etag))
    {
        return static_not_modified_response(
            &meta.etag,
            cache_control,
            Some(&last_modified),
            eligible,
            cors_profile,
        );
    }

    if head_only {
        let mut builder = Response::builder().status(StatusCode::OK);
        let headers = builder.headers_mut().unwrap();
        insert_header(headers, "etag", &meta.etag);
        insert_header(headers, "content-type", &meta.content_type);
        insert_header(headers, "content-length", &meta.size.to_string());
        insert_header(headers, "accept-ranges", "bytes");
        insert_header(headers, "last-modified", &last_modified);
        insert_header(headers, "cache-control", cache_control);
        if let Some(ce) = existing_ce {
            insert_header(headers, "content-encoding", ce);
        }
        if eligible {
            merge_vary_accept_encoding(headers);
        }
        apply_cors_headers(headers, cors_profile, false);
        apply_security_headers(headers);
        return builder.body(IngressBody::empty()).unwrap();
    }

    serve_static_range_or_stream(
        state,
        bucket,
        &key,
        ReadOptions {
            if_match: None,
            if_none_match: None,
            range: None,
            head_only: false,
        },
        cors_profile,
        eligible,
    )
    .await
}

fn static_cache_control<'a>(
    meta_cache_control: &'a str,
    cors_profile: CorsProfile,
    key: &str,
) -> &'a str {
    if !meta_cache_control.is_empty() {
        meta_cache_control
    } else if cors_profile == CorsProfile::Code && key.ends_with(".json") {
        "no-cache"
    } else {
        "public, max-age=31536000, immutable"
    }
}

fn static_not_modified_response(
    etag: &str,
    cache_control: &str,
    last_modified: Option<&str>,
    add_vary_accept_encoding: bool,
    cors_profile: CorsProfile,
) -> Response<IngressBody> {
    let mut resp = Response::builder()
        .status(StatusCode::NOT_MODIFIED)
        .body(IngressBody::empty())
        .unwrap();
    insert_header(resp.headers_mut(), "etag", etag);
    insert_header(resp.headers_mut(), "cache-control", cache_control);
    if let Some(lm) = last_modified {
        insert_header(resp.headers_mut(), "last-modified", lm);
    }
    if add_vary_accept_encoding {
        merge_vary_accept_encoding(resp.headers_mut());
    }
    apply_cors_headers(resp.headers_mut(), cors_profile, false);
    apply_security_headers(resp.headers_mut());
    resp
}

#[allow(clippy::too_many_arguments)]
fn build_static_compressed_response(
    content_type: &str,
    variant_etag: &str,
    cache_control: &str,
    last_modified: &str,
    encoding: ContentEncoding,
    compressed: Bytes,
    head_only: bool,
    cors_profile: CorsProfile,
) -> Response<IngressBody> {
    let mut builder = Response::builder().status(StatusCode::OK);
    let headers = builder.headers_mut().unwrap();
    insert_header(headers, "etag", variant_etag);
    insert_header(headers, "content-type", content_type);
    if let Some(ce) = encoding.header_value() {
        insert_header(headers, "content-encoding", ce);
    }
    insert_header(headers, "content-length", &compressed.len().to_string());
    insert_header(headers, "last-modified", last_modified);
    insert_header(headers, "cache-control", cache_control);
    merge_vary_accept_encoding(headers);
    apply_cors_headers(headers, cors_profile, false);
    apply_security_headers(headers);
    let body = if head_only {
        IngressBody::empty()
    } else {
        IngressBody::from_bytes(compressed)
    };
    builder.body(body).unwrap()
}

async fn read_storage_object_bytes(
    state: &IngressState,
    bucket: &str,
    key: &str,
) -> Result<Bytes, StorageError> {
    let stream = state
        .storage
        .get_stream(bucket, key, ReadOptions::default())
        .await?;
    let expected = stream.content_length as usize;
    let Some(mut reader) = stream.into_reader() else {
        return Ok(Bytes::new());
    };
    let mut buf = Vec::with_capacity(expected);
    reader.read_to_end(&mut buf).await?;
    Ok(Bytes::from(buf))
}

async fn serve_static_range_or_stream(
    state: &IngressState,
    bucket: &str,
    key: &str,
    options: ReadOptions,
    cors_profile: CorsProfile,
    add_vary_accept_encoding: bool,
) -> Response<IngressBody> {
    let head_only = options.head_only;
    match state.storage.get_stream(bucket, key, options).await {
        Ok(stream) => {
            let status = StatusCode::from_u16(stream.status).unwrap_or(StatusCode::OK);
            let mut builder = Response::builder().status(status);
            let headers = builder.headers_mut().unwrap();

            insert_header(headers, "etag", &stream.meta.etag);
            insert_header(headers, "content-type", &stream.meta.content_type);
            insert_header(headers, "content-length", &stream.content_length.to_string());
            insert_header(headers, "accept-ranges", "bytes");
            insert_header(
                headers,
                "last-modified",
                &httpdate::fmt_http_date(stream.meta.last_modified),
            );
            if let Some(ce) = stream
                .meta
                .metadata
                .get("content-encoding")
                .map(String::as_str)
                .filter(|s| !s.is_empty())
            {
                insert_header(headers, "content-encoding", ce);
            }
            if let Some(r) = stream.range {
                insert_header(
                    headers,
                    "content-range",
                    &format!("bytes {}-{}/{}", r.start, r.end, stream.meta.size),
                );
            }

            let cache_control = static_cache_control(&stream.meta.cache_control, cors_profile, key);
            insert_header(headers, "cache-control", cache_control);
            if add_vary_accept_encoding {
                merge_vary_accept_encoding(headers);
            }
            apply_cors_headers(headers, cors_profile, false);
            apply_security_headers(headers);

            let body = if head_only {
                IngressBody::empty()
            } else {
                IngressBody::from_storage_stream(Box::new(stream))
            };
            builder.body(body).unwrap()
        }
        Err(err) => static_storage_error_response(err, cors_profile),
    }
}

fn static_storage_error_response(
    err: StorageError,
    cors_profile: CorsProfile,
) -> Response<IngressBody> {
    match err {
        StorageError::NotModified { etag } => {
            let mut resp = Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .body(IngressBody::empty())
                .unwrap();
            insert_header(resp.headers_mut(), "etag", &etag);
            apply_cors_headers(resp.headers_mut(), cors_profile, false);
            apply_security_headers(resp.headers_mut());
            resp
        }
        StorageError::RangeNotSatisfiable { size } => {
            let mut resp = Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .body(IngressBody::empty())
                .unwrap();
            insert_header(resp.headers_mut(), "content-range", &format!("bytes */{size}"));
            apply_cors_headers(resp.headers_mut(), cors_profile, false);
            apply_security_headers(resp.headers_mut());
            resp
        }
        other => {
            let status =
                StatusCode::from_u16(other.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            let mut resp = plain_response(status, status.canonical_reason().unwrap_or("Error"), true);
            apply_cors_headers(resp.headers_mut(), cors_profile, false);
            resp
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn serve_sql_mutable(
    state: &IngressState,
    bucket: &str,
    key: &str,
    head_only: bool,
    if_none_match: Option<&str>,
    accept_encoding: ContentEncoding,
    has_range: bool,
    cors_profile: CorsProfile,
) -> Response<IngressBody> {
    let record = match state.mutable_objects.read(bucket, key).await {
        Ok(Some(rec)) => rec,
        Ok(None) => {
            let mut resp = plain_response(StatusCode::NOT_FOUND, "Not Found", true);
            apply_cors_headers(resp.headers_mut(), cors_profile, false);
            return resp;
        }
        Err(err) => {
            let status = StatusCode::from_u16(err.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            let mut resp = plain_response(status, "Mutable storage error", true);
            apply_cors_headers(resp.headers_mut(), cors_profile, false);
            return resp;
        }
    };

    let Some(body_bytes) = record.body else {
        let mut resp = plain_response(StatusCode::NOT_FOUND, "Not Found", true);
        apply_cors_headers(resp.headers_mut(), cors_profile, false);
        return resp;
    };

    let content_type = record
        .content_type
        .as_deref()
        .unwrap_or("application/json; charset=utf-8");
    let cache_control = record.cache_control.as_deref().unwrap_or("no-cache");
    let allow_compress = cors_profile != CorsProfile::S3;
    let eligible = allow_compress
        && state.compressor.is_eligible(
            StatusCode::OK,
            Some(content_type),
            Some(cache_control),
            false,
            has_range,
            body_bytes.len() as u64,
        );

    if eligible && accept_encoding != ContentEncoding::Identity {
        let variant_etag = record
            .etag
            .as_deref()
            .map(|e| encoded_etag(e, accept_encoding));
        if let (Some(inm), Some(vetag)) = (if_none_match, variant_etag.as_deref())
            && weak_etag_matches(inm, vetag)
        {
            return static_not_modified_response(vetag, cache_control, None, true, cors_profile);
        }

        let raw_len = body_bytes.len();
        let raw = Bytes::from(body_bytes.clone());
        if let Ok(compressed) = state.compressor.compress_async(raw, accept_encoding).await
            && compressed.len() < raw_len
        {
            state
                .compressor
                .record_compressed(accept_encoding, raw_len as u64, compressed.len() as u64);
            let mut resp = Response::builder()
                .status(StatusCode::OK)
                .body(if head_only {
                    IngressBody::empty()
                } else {
                    IngressBody::from_bytes(compressed.clone())
                })
                .unwrap();
            if let Some(ref vetag) = variant_etag {
                insert_header(resp.headers_mut(), "etag", vetag);
            }
            insert_header(resp.headers_mut(), "content-type", content_type);
            if let Some(ce) = accept_encoding.header_value() {
                insert_header(resp.headers_mut(), "content-encoding", ce);
            }
            insert_header(resp.headers_mut(), "cache-control", cache_control);
            insert_header(
                resp.headers_mut(),
                "content-length",
                &compressed.len().to_string(),
            );
            merge_vary_accept_encoding(resp.headers_mut());
            apply_cors_headers(resp.headers_mut(), cors_profile, false);
            apply_security_headers(resp.headers_mut());
            return resp;
        }
    }

    if let (Some(inm), Some(etag)) = (if_none_match, record.etag.as_deref())
        && weak_etag_matches(inm, etag)
    {
        return static_not_modified_response(etag, cache_control, None, eligible, cors_profile);
    }

    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .body(if head_only {
            IngressBody::empty()
        } else {
            IngressBody::from_bytes(body_bytes.clone())
        })
        .unwrap();
    if let Some(ref etag) = record.etag {
        insert_header(resp.headers_mut(), "etag", etag);
    }
    insert_header(resp.headers_mut(), "content-type", content_type);
    insert_header(resp.headers_mut(), "cache-control", cache_control);
    insert_header(
        resp.headers_mut(),
        "content-length",
        &body_bytes.len().to_string(),
    );
    if eligible {
        merge_vary_accept_encoding(resp.headers_mut());
    }
    apply_cors_headers(resp.headers_mut(), cors_profile, false);
    apply_security_headers(resp.headers_mut());
    resp
}

/// Direct `s3.<platformDomain>/*` handler with ZERO V8 invocations:
/// - `OPTIONS` -> instant `204` + CORS
/// - Routes mutable pointers (`vps_mutable_objects`) coherently through `SqlMutableObjects` after SigV4 auth
/// - Streams all other S3 operations through `S3Gateway` (`mosetta-storage`)
async fn handle_s3_host(
    state: &IngressState,
    req: Request<Incoming>,
    raw_host: &str,
) -> Response<IngressBody> {
    if req.method() == Method::OPTIONS {
        let mut resp = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .body(IngressBody::empty())
            .unwrap();
        apply_cors_headers(resp.headers_mut(), CorsProfile::S3, true);
        apply_security_headers(resp.headers_mut());
        return resp;
    }

    let Some(ref gateway) = state.s3_gateway else {
        return plain_response(StatusCode::SERVICE_UNAVAILABLE, "S3 gateway disabled", true);
    };

    let method = req.method().as_str().to_string();
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");
    let full_url = format!("http://{raw_host}{path_and_query}");
    let headers_vec = headers_to_pairs(req.headers());
    let s3_head = S3RequestHead {
        method: method.clone(),
        url: full_url,
        headers: headers_vec,
        external_presigned_only: false,
    };
    let now = SystemTime::now();

    // Check if the target `(bucket, key)` is a SQL-backed mutable pointer so reads/writes stay
    // strictly coherent with `vps_mutable_objects` without shadow stale files on disk.
    let auth_check = gateway.authorize_request(&s3_head, now);
    if let Ok((bucket, key)) = &auth_check
        && !key.is_empty()
        && is_sql_mutable_object(bucket, key, &state.config)
    {
        return handle_s3_mutable(state, req, bucket, key).await;
    }

    // Stream incoming request body directly into S3Gateway without spawning background pump tasks
    // or fabricating clean EOF on client disconnect / idle timeout.
    let has_upload = matches!(*req.method(), Method::PUT | Method::POST) && !req.body().is_end_stream();
    let _upload_guard = if has_upload {
        match state.slow_client.try_acquire_upload(ResourceOwner::S3) {
            Ok(g) => Some(g),
            Err(rej) => {
                let mut resp = plain_response(rej.http_status(), rej.message(), true);
                apply_cors_headers(resp.headers_mut(), CorsProfile::S3, false);
                return resp;
            }
        }
    } else {
        None
    };

    let timed_out = Arc::new(AtomicBool::new(false));
    let reader = IncomingAsyncRead::new(
        req.into_body(),
        state.slow_client.config().body_read_idle_timeout,
        state.slow_client.clone(),
        timed_out.clone(),
    );

    let s3_resp = gateway.handle(s3_head, reader, now).await;
    if timed_out.load(Ordering::Acquire) {
        let mut resp = plain_response(StatusCode::REQUEST_TIMEOUT, "Request Timeout", true);
        apply_cors_headers(resp.headers_mut(), CorsProfile::S3, false);
        return resp;
    }

    let status = StatusCode::from_u16(s3_resp.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut builder = Response::builder().status(status);
    let headers = builder.headers_mut().unwrap();
    for (k, v) in s3_resp.headers {
        insert_header(headers, &k, &v);
    }
    apply_cors_headers(headers, CorsProfile::S3, false);
    apply_security_headers(headers);

    let body = match s3_resp.body {
        S3ResponseBody::Empty => IngressBody::empty(),
        S3ResponseBody::Bytes(b) => IngressBody::from_bytes(b),
        S3ResponseBody::Stream(s) => IngressBody::from_storage_stream(s),
    };
    builder.body(body).unwrap()
}

async fn handle_s3_mutable(
    state: &IngressState,
    req: Request<Incoming>,
    bucket: &str,
    key: &str,
) -> Response<IngressBody> {
    let method = req.method().clone();
    let if_match = header_str(req.headers(), http::header::IF_MATCH);
    let if_none_match = header_str(req.headers(), http::header::IF_NONE_MATCH);
    let content_type = header_str(req.headers(), http::header::CONTENT_TYPE);
    let cache_control = header_str(req.headers(), http::header::CACHE_CONTROL);

    match method {
        Method::GET | Method::HEAD => {
            serve_sql_mutable(
                state,
                bucket,
                key,
                method == Method::HEAD,
                if_none_match.as_deref(),
                ContentEncoding::Identity,
                false,
                CorsProfile::S3,
            )
            .await
        }
        Method::PUT => {
            let (body, _body_lease) = match read_guarded_request_body(
                state,
                &ResourceOwner::S3,
                req,
                state.config.max_request_body_bytes,
            )
            .await
            {
                Ok(pair) => pair,
                Err(status) => {
                    let mut resp = plain_response(status, status_reason_text(status), true);
                    apply_cors_headers(resp.headers_mut(), CorsProfile::S3, false);
                    return resp;
                }
            };
            match state
                .mutable_objects
                .write(
                    bucket,
                    key,
                    WriteMutableObject {
                        body: Some(body.to_vec()),
                        if_match,
                        if_none_match,
                        content_type,
                        cache_control,
                    },
                )
                .await
            {
                Ok(Some(written)) => {
                    // Best-effort purge of any shadow file on disk so only SQL is authoritative
                    let _ = state.storage.delete(bucket, key).await;
                    let mut resp = Response::builder()
                        .status(StatusCode::OK)
                        .body(IngressBody::empty())
                        .unwrap();
                    if let Some(etag) = written.etag {
                        insert_header(resp.headers_mut(), "etag", &etag);
                    }
                    apply_cors_headers(resp.headers_mut(), CorsProfile::S3, false);
                    apply_security_headers(resp.headers_mut());
                    resp
                }
                Ok(None) => {
                    let mut resp = plain_response(StatusCode::PRECONDITION_FAILED, "Precondition Failed", true);
                    apply_cors_headers(resp.headers_mut(), CorsProfile::S3, false);
                    resp
                }
                Err(err) => {
                    let status = StatusCode::from_u16(err.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                    let mut resp = plain_response(status, "Mutable write failed", true);
                    apply_cors_headers(resp.headers_mut(), CorsProfile::S3, false);
                    resp
                }
            }
        }
        Method::DELETE => {
            let _ = state
                .mutable_objects
                .write(
                    bucket,
                    key,
                    WriteMutableObject {
                        body: None,
                        if_match,
                        if_none_match,
                        ..WriteMutableObject::default()
                    },
                )
                .await;
            let _ = state.storage.delete(bucket, key).await;
            let mut resp = Response::builder()
                .status(StatusCode::NO_CONTENT)
                .body(IngressBody::empty())
                .unwrap();
            apply_cors_headers(resp.headers_mut(), CorsProfile::S3, false);
            apply_security_headers(resp.headers_mut());
            resp
        }
        _ => {
            let mut resp = plain_response(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed", true);
            apply_cors_headers(resp.headers_mut(), CorsProfile::S3, false);
            resp
        }
    }
}

const MAX_ROUTING_RESOLVE_ATTEMPTS: usize = 4;

#[derive(Debug, PartialEq, Eq)]
enum RouteResolveError {
    NotFound,
    DeploymentChanged,
}

/// Resolve a dynamic module paired with a consistent `routing_revision` snapshot
/// strictly before reading the request body or running any side effects.
///
/// Retries in-memory up to [`MAX_ROUTING_RESOLVE_ATTEMPTS`] times when a concurrent
/// control-plane publication updates `routing_revision` mid-resolve, and fails closed
/// with [`RouteResolveError::DeploymentChanged`] under continuous revision churn.
fn resolve_consistent_route(
    resolver: &dyn ModuleResolver,
    mut resolve: impl FnMut(&dyn ModuleResolver) -> Option<ResolvedModule>,
) -> Result<(ResolvedModule, Option<String>), RouteResolveError> {
    for _ in 0..MAX_ROUTING_RESOLVE_ATTEMPTS {
        let rev_before = resolver.routing_revision();
        let resolved = resolve(resolver);
        let rev_after = resolver.routing_revision();
        if rev_before == rev_after {
            return match resolved {
                Some(module) => Ok((module, rev_after)),
                None => Err(RouteResolveError::NotFound),
            };
        }
    }
    Err(RouteResolveError::DeploymentChanged)
}

fn deployment_changed_response(is_proxied_hop: bool) -> Response<IngressBody> {
    let mut resp = plain_response(StatusCode::SERVICE_UNAVAILABLE, "Deployment changed", true);
    if is_proxied_hop {
        insert_header(resp.headers_mut(), HEADER_ROUTE_DECLINED, "1");
    }
    resp
}

/// Dynamic site / system host handler: Edge HTML cache -> Cluster Balancer -> Orchestrator -> zero-buffer streaming.
#[allow(clippy::too_many_arguments)]
async fn handle_dynamic_host(
    state: &IngressState,
    req: Request<Incoming>,
    host: &str,
    client_ip: &str,
    project_id: Option<String>,
    owner: &ResourceOwner,
    resolved: ResolvedModule,
    revision: Option<String>,
) -> Response<IngressBody> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(str::to_string);
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let is_proxied_hop = req.headers().contains_key(HEADER_PROXY_HOP);
    if is_proxied_hop {
        // A rolling publication or a disconnected replica can invalidate the
        // last heartbeat. Reject before looking up HTML or invoking JS.
        let expected = revision.as_deref().map(|r| {
            route_revision(r, &resolved.tenant.canonical_key(), project_id.as_deref())
        });
        let incoming = req.headers().get(HEADER_ROUTE_REVISION).and_then(|v| v.to_str().ok());
        let local = state.local_node_state();
        let max_lag = state.config.balancer.as_ref().map_or(2_000, |cfg| cfg.max_wal_lag_ms);
        if revision != local.routing_revision
            || incoming != expected.as_deref()
            || local.role == NodeRole::Edge
            || (local.role == NodeRole::Worker && (!local.storage_ready
                || !local.replication_synced
                || local.wal_lag_ms > max_lag
                || classify_request_intent(&method, &path, req.headers()) == RequestIntent::Write))
        {
            let mut unavailable = plain_response(StatusCode::SERVICE_UNAVAILABLE, "Route no longer available", true);
            insert_header(unavailable.headers_mut(), HEADER_ROUTE_DECLINED, "1");
            return unavailable;
        }
    }
    let accept_encoding = negotiate_encoding(req.headers());
    let has_range = req.headers().contains_key(http::header::RANGE);
    let if_none_match = header_str(req.headers(), http::header::IF_NONE_MATCH);

    let request_cacheable =
        resolved.tenant.pool == PoolClass::Project && state.edge_cache.is_request_cacheable(&method, req.headers());
    let cache_key = if request_cacheable {
        let key = EdgeHtmlCache::cache_key(host, &path, query.as_deref());
        // Late responses from an evicted deployment may populate only its own key.
        Some(match &revision {
            Some(r) => format!("{r}:{}:{key}", resolved.tenant.canonical_key()),
            None => key,
        })
    } else {
        None
    };

    // 1. Edge HTML cache lookup (HIT serves directly without invoking Orchestrator / V8 / cluster proxy)
    if let Some(ref key) = cache_key
        && let Some(hit) = state.edge_cache.lookup(key, None)
    {
        let base_status = StatusCode::from_u16(hit.entry.status).unwrap_or(StatusCode::OK);
        let mut headers = HeaderMap::new();
        for (k, v) in &hit.entry.headers {
            if !k.eq_ignore_ascii_case("content-length")
                && !k.eq_ignore_ascii_case("age")
                && !k.eq_ignore_ascii_case("x-mosetta-edge-cache")
            {
                append_header(&mut headers, k, v);
            }
        }
        let ct = header_str(&headers, http::header::CONTENT_TYPE);
        let cc = header_str(&headers, http::header::CACHE_CONTROL);
        let eligible = state.compressor.is_eligible(
            base_status,
            ct.as_deref(),
            cc.as_deref(),
            headers.contains_key(http::header::CONTENT_ENCODING),
            has_range,
            hit.entry.body.len() as u64,
        );
        if eligible {
            merge_vary_accept_encoding(&mut headers);
        }

        if eligible && accept_encoding != ContentEncoding::Identity {
            let variant_etag = hit
                .entry
                .etag
                .as_deref()
                .map(|e| encoded_etag(e, accept_encoding));
            if let (Some(inm), Some(vetag)) = (if_none_match.as_deref(), variant_etag.as_deref())
                && weak_etag_matches(inm, vetag)
            {
                let mut resp = Response::builder()
                    .status(StatusCode::NOT_MODIFIED)
                    .body(IngressBody::empty())
                    .unwrap();
                *resp.headers_mut() = headers;
                insert_header(resp.headers_mut(), "etag", vetag);
                insert_header(resp.headers_mut(), "age", &hit.age_secs.to_string());
                insert_header(resp.headers_mut(), "x-mosetta-edge-cache", "HIT");
                apply_security_headers(resp.headers_mut());
                return resp;
            }

            let raw_len = hit.entry.body.len();
            if let Ok(compressed) = state
                .compressor
                .compress_async(hit.entry.body.clone(), accept_encoding)
                .await
                && compressed.len() < raw_len
            {
                state.compressor.record_compressed(
                    accept_encoding,
                    raw_len as u64,
                    compressed.len() as u64,
                );
                let mut resp = Response::builder()
                    .status(base_status)
                    .body(if method == Method::HEAD {
                        IngressBody::empty()
                    } else {
                        IngressBody::from_bytes(compressed.clone())
                    })
                    .unwrap();
                *resp.headers_mut() = headers;
                if let Some(ref vetag) = variant_etag {
                    insert_header(resp.headers_mut(), "etag", vetag);
                }
                if let Some(ce) = accept_encoding.header_value() {
                    insert_header(resp.headers_mut(), "content-encoding", ce);
                }
                insert_header(
                    resp.headers_mut(),
                    "content-length",
                    &compressed.len().to_string(),
                );
                insert_header(resp.headers_mut(), "age", &hit.age_secs.to_string());
                insert_header(resp.headers_mut(), "x-mosetta-edge-cache", "HIT");
                apply_security_headers(resp.headers_mut());
                return resp;
            }
        }

        let not_modified = match (if_none_match.as_deref(), hit.entry.etag.as_deref()) {
            (Some(inm), Some(etag)) => weak_etag_matches(inm, etag),
            _ => false,
        };
        let status = if not_modified {
            StatusCode::NOT_MODIFIED
        } else {
            base_status
        };
        let mut resp = Response::builder()
            .status(status)
            .body(if not_modified || method == Method::HEAD {
                IngressBody::empty()
            } else {
                IngressBody::from_bytes(hit.entry.body.clone())
            })
            .unwrap();
        *resp.headers_mut() = headers;
        if let Some(ref etag) = hit.entry.etag {
            insert_header(resp.headers_mut(), "etag", etag);
        }
        if !not_modified {
            insert_header(
                resp.headers_mut(),
                "content-length",
                &hit.entry.body.len().to_string(),
            );
        }
        insert_header(resp.headers_mut(), "age", &hit.age_secs.to_string());
        insert_header(resp.headers_mut(), "x-mosetta-edge-cache", "HIT");
        apply_security_headers(resp.headers_mut());
        return resp;
    }

    // 2. Prepare headers, trace ID, and request body
    let req_headers_map = req.headers().clone();
    let mut headers_vec = headers_to_pairs(&req_headers_map);
    let trace_id = req_headers_map
        .get("x-mosetta-trace-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("tr-{}", uuid::Uuid::new_v4()));
    if !headers_vec
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("x-mosetta-trace-id"))
    {
        headers_vec.push(("x-mosetta-trace-id".to_string(), trace_id.clone()));
    }
    let (req_body, body_lease) = if method == Method::GET || method == Method::HEAD {
        (Bytes::new(), None)
    } else {
        match read_guarded_request_body(state, owner, req, state.config.max_request_body_bytes).await {
            Ok((b, lease)) => (b, Some(lease)),
            Err(status) => return plain_response(status, status_reason_text(status), true),
        }
    };

    // 3. Mosetta-aware cluster balancer (only on entry node, never bounces an already-proxied hop)
    if !is_proxied_hop
        && let Some(ref balancer) = state.balancer
    {
        let intent = classify_request_intent(&method, &path, &req_headers_map);
        let local_state = state.local_node_state();
        if local_state.routing_revision != revision {
            return plain_response(StatusCode::SERVICE_UNAVAILABLE, "Deployment changed", true);
        }
        let tenant_key = resolved.tenant.canonical_key();
        let policy = if project_id.as_deref().is_some_and(|id| state.resolver.requires_project_isolation(id)) {
            ContextPolicy::Isolated
        } else {
            resolved.limits.context_policy
        };
        if let Some(proxied_resp) = balancer
            .try_route_to_peer(
                intent,
                policy,
                &tenant_key,
                project_id.as_deref(),
                &local_state,
                &method,
                host,
                &path_and_query,
                &req_headers_map,
                client_ip,
                &trace_id,
                req_body.clone(),
            )
            .await
        {
            drop(body_lease);
            return proxied_resp;
        }
    }

    // 4. Execute locally through Orchestrator with local load tracking + P0/P1/P2 priority.
    //    Separate the incoming guest site's quota from the executing code role: when a guest site
    //    (e.g. `docs.mosetta.link` -> `project_id = Some(...)`) runs on `sys:platform` fallback,
    //    charge fair admission against `PoolClass::Project` so guest traffic never saturates
    //    `PoolClass::System` slots needed by nested `INVOKE(sys:auth)` calls!
    let local_req_guard = state.local_node.begin_request();
    let guest_via_system = project_id.is_some() && resolved.tenant.pool == PoolClass::System;
    // Priority is assigned strictly by trusted host routing, never from client HTTP headers.
    let priority = if guest_via_system {
        Priority::Normal
    } else {
        match resolved.tenant.pool {
            PoolClass::System => Priority::Critical,
            PoolClass::Project => Priority::Normal,
        }
    };

    let http_req = HttpRequest {
        method: method.as_str().to_string(),
        url: format!("https://{host}{path_and_query}"),
        headers: headers_vec,
        body: req_body.to_vec(),
    };
    drop(req_body);

    let mut invocation = OrchestratedInvocation::new(resolved.tenant, resolved.module, http_req)
        .with_grant_spec(resolved.grant_spec)
        .with_limits(resolved.limits)
        .with_priority(priority);
    if let (true, Some(pid)) = (guest_via_system, project_id.as_ref()) {
        invocation = invocation.with_admission_tenant(TenantKey::project(
            pid.clone(),
            "site-ingress",
            1,
        ));
    }

    let orchestrated = match state.orchestrator.invoke(invocation).await {
        Ok(r) => {
            drop(body_lease);
            r
        }
        Err(err) => {
            drop(body_lease);
            let status = StatusCode::from_u16(err.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            let mut resp = plain_response(status, &err.to_string(), true);
            if let Some(retry) = err.retry_after_secs() {
                insert_header(resp.headers_mut(), "retry-after", &retry.to_string());
            }
            if is_proxied_hop
                && let Some(encoded) = state.local_node_state().encode_header()
            {
                insert_header(resp.headers_mut(), HEADER_NODE_STATE, &encoded);
            }
            return resp;
        }
    };

    let status = StatusCode::from_u16(orchestrated.head.status).unwrap_or(StatusCode::OK);
    let mut resp_headers = orchestrated.head.headers;
    resp_headers.retain(|(name, _)| !is_routing_header(name));

    let mut resp = match orchestrated.body {
        // Zero-buffer streaming response (SSE / ReadableStream)
        ResponseBody::Stream(stream) => {
            state.edge_cache.record_bypass();
            let mut builder = Response::builder().status(status);
            let headers = builder.headers_mut().unwrap();
            for (k, v) in &resp_headers {
                if !k.eq_ignore_ascii_case("transfer-encoding") {
                    append_header(headers, k, v);
                }
            }
            insert_header(headers, "x-mosetta-edge-cache", "BYPASS");
            if !headers.contains_key("x-mosetta-trace-id") {
                insert_header(headers, "x-mosetta-trace-id", &trace_id);
            }
            apply_security_headers(headers);
            let body = IngressBody::from_engine_stream(stream).with_guard(Box::new(local_req_guard));
            builder.body(body).unwrap()
        }
        ResponseBody::Bytes(bytes) => {
            let mut stored_in_edge_cache = false;
            let cache_status = if let Some(key) = cache_key {
                if let Some(ttl) =
                    state
                        .edge_cache
                        .response_cache_ttl(status.as_u16(), &resp_headers, bytes.len())
                {
                    state.edge_cache.record_miss();
                    state.edge_cache.store(
                        key,
                        project_id,
                        host.to_string(),
                        path.clone(),
                        status.as_u16(),
                        resp_headers.clone(),
                        Bytes::from(bytes.clone()),
                        ttl,
                    );
                    stored_in_edge_cache = true;
                    "MISS"
                } else {
                    state.edge_cache.record_bypass();
                    "BYPASS"
                }
            } else {
                state.edge_cache.record_bypass();
                "BYPASS"
            };

            let mut headers = HeaderMap::new();
            for (k, v) in &resp_headers {
                if !k.eq_ignore_ascii_case("content-length")
                    && !k.eq_ignore_ascii_case("transfer-encoding")
                {
                    append_header(&mut headers, k, v);
                }
            }
            if stored_in_edge_cache && !headers.contains_key(http::header::ETAG) {
                insert_header(&mut headers, "etag", &compute_weak_etag(&bytes));
            }
            insert_header(&mut headers, "x-mosetta-edge-cache", cache_status);
            if !headers.contains_key("x-mosetta-trace-id") {
                insert_header(&mut headers, "x-mosetta-trace-id", &trace_id);
            }
            apply_security_headers(&mut headers);

            let ct = header_str(&headers, http::header::CONTENT_TYPE);
            let cc = header_str(&headers, http::header::CACHE_CONTROL);
            let eligible = state.compressor.is_eligible(
                status,
                ct.as_deref(),
                cc.as_deref(),
                headers.contains_key(http::header::CONTENT_ENCODING),
                has_range,
                bytes.len() as u64,
            );
            if eligible {
                merge_vary_accept_encoding(&mut headers);
            }

            if eligible && accept_encoding != ContentEncoding::Identity {
                let existing_etag = header_str(&headers, http::header::ETAG);
                let variant_etag = existing_etag
                    .as_deref()
                    .map(|e| encoded_etag(e, accept_encoding));
                if (method == Method::GET || method == Method::HEAD)
                    && status == StatusCode::OK
                    && let (Some(inm), Some(vetag)) =
                        (if_none_match.as_deref(), variant_etag.as_deref())
                    && weak_etag_matches(inm, vetag)
                {
                    let mut resp = Response::builder()
                        .status(StatusCode::NOT_MODIFIED)
                        .body(IngressBody::empty())
                        .unwrap();
                    *resp.headers_mut() = headers;
                    insert_header(resp.headers_mut(), "etag", vetag);
                    resp
                } else {
                    let raw_len = bytes.len();
                    let is_immutable = cc.as_deref().is_some_and(cache_control_is_immutable);
                    let dyn_cache_key = if is_immutable {
                        existing_etag
                            .as_deref()
                            .map(|e| immutable_cache_key("dyn", &format!("{host}{path}"), e))
                    } else {
                        None
                    };

                    let compressed_opt = if let Some(ref ckey) = dyn_cache_key
                        && let Some(hit) = state.compressor.get_cached(ckey, accept_encoding)
                    {
                        Some(hit)
                    } else {
                        let raw = Bytes::from(bytes.clone());
                        match state.compressor.compress_async(raw, accept_encoding).await {
                            Ok(c) if c.len() < raw_len => {
                                if let Some(ckey) = dyn_cache_key {
                                    state
                                        .compressor
                                        .put_cached(ckey, accept_encoding, c.clone());
                                }
                                Some(c)
                            }
                            _ => None,
                        }
                    };

                    if let Some(compressed) = compressed_opt {
                        state.compressor.record_compressed(
                            accept_encoding,
                            raw_len as u64,
                            compressed.len() as u64,
                        );
                        if let Some(ref vetag) = variant_etag {
                            insert_header(&mut headers, "etag", vetag);
                        }
                        if let Some(ce) = accept_encoding.header_value() {
                            insert_header(&mut headers, "content-encoding", ce);
                        }
                        insert_header(
                            &mut headers,
                            "content-length",
                            &compressed.len().to_string(),
                        );
                        let mut resp = Response::builder()
                            .status(status)
                            .body(if method == Method::HEAD {
                                IngressBody::empty()
                            } else {
                                IngressBody::from_bytes(compressed)
                            })
                            .unwrap();
                        *resp.headers_mut() = headers;
                        resp
                    } else {
                        insert_header(&mut headers, "content-length", &raw_len.to_string());
                        let mut resp = Response::builder()
                            .status(status)
                            .body(if method == Method::HEAD {
                                IngressBody::empty()
                            } else {
                                IngressBody::from_bytes(bytes)
                            })
                            .unwrap();
                        *resp.headers_mut() = headers;
                        resp
                    }
                }
            } else {
                insert_header(&mut headers, "content-length", &bytes.len().to_string());
                let mut resp = Response::builder()
                    .status(status)
                    .body(if method == Method::HEAD {
                        IngressBody::empty()
                    } else {
                        IngressBody::from_bytes(bytes)
                    })
                    .unwrap();
                *resp.headers_mut() = headers;
                resp
            }
        }
        ResponseBody::Empty => {
            state.edge_cache.record_bypass();
            let mut builder = Response::builder().status(status);
            let headers = builder.headers_mut().unwrap();
            for (k, v) in &resp_headers {
                if !k.eq_ignore_ascii_case("transfer-encoding") {
                    append_header(headers, k, v);
                }
            }
            insert_header(headers, "x-mosetta-edge-cache", "BYPASS");
            if !headers.contains_key("x-mosetta-trace-id") {
                insert_header(headers, "x-mosetta-trace-id", &trace_id);
            }
            apply_security_headers(headers);
            builder.body(IngressBody::empty()).unwrap()
        }
    };

    // Piggyback passive NodeState telemetry onto proxied cluster responses
    if is_proxied_hop
        && let Some(encoded) = state.local_node_state().encode_header()
    {
        insert_header(resp.headers_mut(), HEADER_NODE_STATE, &encoded);
    }
    resp
}

// ---------------------------------------------------------------------------
// Internal loopback/private listener (health, tls_ask, cluster/events)
// ---------------------------------------------------------------------------

const REPLICA_OBJECT_HOST: &str = "rt-objects.internal";

/// This reserved virtual host is handled before health, control and cluster
/// routes. It accepts only signed reads on the primary's existing private port.
async fn handle_replica_objects(
    state: &IngressState,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    let forbidden = || internal_text(StatusCode::FORBIDDEN, "Forbidden");
    if state.config.node_role != "primary"
        || !matches!(*req.method(), Method::GET | Method::HEAD)
        || extract_host(&req) != REPLICA_OBJECT_HOST
        || req.uri().authority().is_some_and(|a| a.as_str() != REPLICA_OBJECT_HOST)
        || req.headers().get_all(http::header::HOST).iter().count() > 1
        || req.headers().get_all(http::header::AUTHORIZATION).iter().count() != 1
    {
        return forbidden();
    }
    let Some(gateway) = &state.s3_gateway else {
        return forbidden();
    };
    // An object path must have no query. For a list, reject duplicate
    // parameters, presigned URLs, unknown options and unbounded limits.
    let list = if let Some(query) = req.uri().query() {
        let mut prefix = None;
        let mut limit = None;
        let mut list_type = false;
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            match key.as_ref() {
                "list-type" if !list_type && value == "2" => list_type = true,
                "prefix" if prefix.is_none() && value.len() <= 1024 => prefix = Some(value.into_owned()),
                "max-keys" if limit.is_none() => {
                    let Ok(n @ 1..=1000) = value.parse::<usize>() else { return forbidden() };
                    limit = Some(n);
                }
                _ => return forbidden(),
            }
        }
        match (req.method(), list_type, prefix, limit) {
            (&Method::GET, true, Some(prefix), Some(max_keys)) => Some(ListObjectsV2Request {
                prefix,
                max_keys,
                ..Default::default()
            }),
            _ => return forbidden(),
        }
    } else {
        None
    };
    let Some(path) = req.uri().path_and_query() else { return forbidden() };
    let head = S3RequestHead {
        method: req.method().as_str().to_string(),
        url: format!("http://{REPLICA_OBJECT_HOST}{path}"),
        headers: headers_to_pairs(req.headers()),
        external_presigned_only: false,
    };
    let Ok((bucket, key)) = gateway.authorize_request(&head, SystemTime::now()) else {
        return forbidden();
    };
    let cfg = &state.config;
    if ![&cfg.code_bucket, &cfg.code_private_bucket, &cfg.projects_bucket, &cfg.cdn_bucket]
        .iter().any(|allowed| allowed.as_str() == bucket)
        || key.is_empty() != list.is_some()
    {
        return forbidden();
    }
    let Some(list) = list else {
        // Preserve mutable SQL pointers, their tombstones, and streaming bodies.
        return handle_s3_host(state, req, REPLICA_OBJECT_HOST).await;
    };
    let store = state.storage.clone();
    let Ok(Ok(page)) = tokio::task::spawn_blocking(move || store.list_v2(&bucket, list)).await else {
        return internal_text(StatusCode::SERVICE_UNAVAILABLE, "Object index unavailable");
    };
    let items: Vec<_> = page.contents.into_iter().map(|m| json!({
        "key": m.key,
        "size": m.size,
        "contentType": m.content_type,
        "etag": m.etag,
    })).collect();
    let bytes = json!({
        "items": items,
        "isTruncated": page.is_truncated,
        "nextContinuationToken": page.next_continuation_token,
    }).to_string();
    if bytes.len() > 16 * 1024 * 1024 {
        return internal_text(StatusCode::PAYLOAD_TOO_LARGE, "Object list too large");
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(http::header::CACHE_CONTROL, "no-store")
        .body(IngressBody::from_bytes(bytes))
        .unwrap()
}

async fn handle_internal(
    state: Arc<IngressState>,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    if normalize_host(&extract_host(&req)) == REPLICA_OBJECT_HOST
        || req.uri().authority().is_some_and(|a| normalize_host(a.as_str()) == REPLICA_OBJECT_HOST)
    {
        return handle_replica_objects(&state, req).await;
    }
    let path = req.uri().path();
    if state.local_node.is_draining()
        && !matches!(path, "/__mosetta_vps_health__" | CLUSTER_STATE_PATH)
    {
        return internal_text(StatusCode::SERVICE_UNAVAILABLE, "Node draining");
    }
    if path.starts_with(CONTROL_API_PREFIX) {
        return handle_control_request(state, req).await;
    }
    match (req.method(), path) {
        (&Method::GET, "/__mosetta_vps_health__") => {
            let sql_metrics = state.sql.metrics_snapshot();
            let orch_metrics = state.orchestrator.metrics();
            let engine_stats = state.orchestrator.engine_stats();
            let cache_stats = state.edge_cache.stats();
            let compression_stats = state.compressor.stats();

            // The health listener is also used without a control token. Remove
            // identifiers only from its copies, never from routing heartbeats.
            let redact = |state: &mut NodeState| {
                state.warm_tenants.clear();
                state.db_lsns.clear();
                state.db_generations = None;
            };
            let mut node_state = state.local_node_state();
            redact(&mut node_state);
            let balancer_peers = state.balancer.as_ref().map(|b| {
                let mut peers = b.peer_statuses();
                for peer in &mut peers {
                    redact(&mut peer.state);
                }
                peers
            });
            let acme_metrics = state.acme.read().as_ref().map(|a| a.metrics());

            let role = state.config.node_role.as_str();
            let payload = json!({
                "ok": true,
                "ready": !node_state.draining && (node_state.role != NodeRole::Worker
                    || (node_state.storage_ready && node_state.replication_synced
                        && node_state.wal_lag_ms <= state.config.balancer.as_ref().map_or(2_000, |cfg| cfg.max_wal_lag_ms))),
                "runtime": "mosetta-rt",
                "version": env!("CARGO_PKG_VERSION"),
                "nodeId": state.cluster.node_id(),
                "role": role,
                "codeStoreRevision": if state.config.mutable_objects_sql { 2 } else { 1 },
                "embeddedSql": {
                    "role": role,
                    "local": true,
                    "primary": role == "primary",
                },
                "sql": {
                    "open_dbs": sql_metrics.open_dbs,
                    "total_writes": sql_metrics.total_writes,
                    "total_groups": sql_metrics.total_groups,
                    "max_group_size": sql_metrics.max_group_size,
                    "total_reads": sql_metrics.total_reads,
                    "scoped_queue_wait_us": sql_metrics.scoped_queue_wait_us,
                    "scoped_statements_us": sql_metrics.scoped_statements_us,
                    "scoped_rejections": sql_metrics.scoped_rejections,
                    "scoped_cancellations": sql_metrics.scoped_cancellations,
                    "scoped_requests": sql_metrics.scoped_requests,
                    "scoped_active_requests": sql_metrics.scoped_active_requests,
                    "scoped_active_bytes": sql_metrics.scoped_active_bytes,
                },
                "storage": {
                    "ready": node_state.storage_ready,
                },
                "orchestrator": orch_metrics,
                "engine": engine_stats,
                "js_sources": mosetta_host_api::module::shared_js_source_stats(),
                "edge_cache": cache_stats,
                "compression": compression_stats,
                "memory_pressure": state.memory_pressure_stats(),
                "nodeState": node_state,
                "balancer": balancer_peers,
                "acme": acme_metrics,
                "cluster": {
                    "node_id": state.cluster.node_id(),
                    "configured": state.cluster.is_configured(),
                    "peers": state.cluster.peers().len(),
                    "directConnected": state.cluster.is_configured(),
                    "natsConfigured": false,
                },
            });
            let bytes = serde_json::to_vec(&payload).unwrap_or_default();
            let mut resp = Response::builder()
                .status(StatusCode::OK)
                .body(IngressBody::from_bytes(bytes))
                .unwrap();
            insert_header(resp.headers_mut(), "content-type", "application/json");
            insert_header(resp.headers_mut(), "cache-control", "no-store");
            resp
        }
        (&Method::GET, "/__mosetta_vps_tls_ask__") => {
            // Defense in depth: never approve forwarded external requests
            if req.headers().contains_key("x-forwarded-for")
                || req.headers().contains_key("x-real-ip")
            {
                return internal_text(StatusCode::FORBIDDEN, "Forbidden");
            }
            let domain = req
                .uri()
                .query()
                .and_then(|q| {
                    url::form_urlencoded::parse(q.as_bytes())
                        .find(|(k, _)| k == "domain")
                        .map(|(_, v)| v.into_owned())
                })
                .unwrap_or_default();
            if domain.trim().is_empty() {
                return internal_text(StatusCode::BAD_REQUEST, "Missing domain");
            }
            match state.registry.check_tls_ask(&domain).await {
                Ok(true) => internal_text(StatusCode::OK, "OK"),
                Ok(false) => internal_text(StatusCode::FORBIDDEN, "Forbidden"),
                Err(_) => internal_text(StatusCode::SERVICE_UNAVAILABLE, "Registry unavailable"),
            }
        }
        (&Method::GET, CLUSTER_STATE_PATH) => {
            let node_state = state.local_node_state();
            let bytes = serde_json::to_vec(&node_state).unwrap_or_default();
            let mut resp = Response::builder()
                .status(StatusCode::OK)
                .body(IngressBody::from_bytes(bytes))
                .unwrap();
            insert_header(resp.headers_mut(), "content-type", "application/json");
            insert_header(resp.headers_mut(), "cache-control", "no-store");
            resp
        }
        (&Method::POST, CLUSTER_EVENTS_PATH) => {
            let headers = req.headers().clone();
            let body = match read_limited_body_with_timeout(
                req.into_body(),
                256 * 1024,
                state.slow_client.config().body_read_idle_timeout,
                Some(&state.slow_client),
            )
            .await
            {
                Ok(b) => b,
                Err(status) => return internal_text(status, status_reason_text(status)),
            };
            match state
                .cluster
                .verify_incoming(&headers, &body, SystemTime::now())
            {
                Ok(event) => {
                    state.apply_cluster_event(&event);
                    let mut resp = Response::builder()
                        .status(StatusCode::NO_CONTENT)
                        .body(IngressBody::empty())
                        .unwrap();
                    insert_header(resp.headers_mut(), "cache-control", "no-store");
                    resp
                }
                Err(ClusterAuthError::InvalidPayload(msg)) => {
                    internal_text(StatusCode::BAD_REQUEST, &msg)
                }
                Err(_) => internal_text(StatusCode::FORBIDDEN, "Forbidden"),
            }
        }
        _ => internal_text(StatusCode::NOT_FOUND, "Not Found"),
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn extract_host(req: &Request<Incoming>) -> String {
    if let Some(hv) = req.headers().get(http::header::HOST)
        && let Ok(s) = hv.to_str()
        && !s.trim().is_empty()
    {
        return s.trim().to_string();
    }
    if let Some(auth) = req.uri().authority() {
        return auth.as_str().to_string();
    }
    String::new()
}

fn extract_client_ip(
    headers: &HeaderMap,
    peer_addr: SocketAddr,
    trust_proxy: bool,
) -> Option<String> {
    let peer = peer_addr.ip().to_canonical();
    if !trust_proxy {
        return Some(peer.to_string());
    }
    // Never treat a malformed forwarded identity as the proxy's own address.
    let mut client = None;
    for name in ["x-real-ip", "x-forwarded-for"] {
        let mut values = headers.get_all(name).iter();
        let Some(value) = values.next() else { continue };
        let ip = value
            .to_str()
            .ok()?
            .trim()
            .parse::<std::net::IpAddr>()
            .ok()?
            .to_canonical();
        if values.next().is_some()
            || ip.is_unspecified()
            || ip.is_multicast()
            || client.is_some_and(|previous| previous != ip)
        {
            return None;
        }
        client = Some(ip);
    }
    if client.is_none() && headers.contains_key(HEADER_PROXY_HOP) {
        return None;
    }
    Some(client.unwrap_or(peer).to_string())
}

// RFC 9113 §8.2.3: HTTP/2 can split Cookie for compression. Recombine before
// proxying or entering Fetch, whose generic header append uses a comma.
fn join_cookie_fields(headers: &mut HeaderMap) -> Result<(), ()> {
    let mut parts = headers.get_all(http::header::COOKIE).iter();
    let (Some(first), Some(second)) = (parts.next(), parts.next()) else {
        return Ok(());
    };
    let mut combined = first.to_str().map_err(|_| ())?.to_owned();
    for part in std::iter::once(second).chain(parts) {
        combined.push_str("; ");
        combined.push_str(part.to_str().map_err(|_| ())?);
    }
    let mut value = HeaderValue::from_str(&combined).map_err(|_| ())?;
    value.set_sensitive(true);
    headers.insert(http::header::COOKIE, value);
    Ok(())
}

fn canonicalize_client_headers(headers: &mut HeaderMap, client_ip: &str, trust_proxy: bool) {
    for key in [
        "forwarded",
        "cf-connecting-ip",
        "true-client-ip",
        "x-client-ip",
        "x-forwarded-host",
    ] {
        headers.remove(key);
    }
    if !trust_proxy {
        headers.remove("x-forwarded-proto");
        headers.remove("x-forwarded-port");
    }
    let ip = HeaderValue::from_str(client_ip).expect("canonical IP address");
    headers.insert("x-real-ip", ip.clone());
    headers.insert("x-forwarded-for", ip);
}

fn is_routing_header(name: &str) -> bool {
    name.eq_ignore_ascii_case(HEADER_PROXY_HOP)
        || name.eq_ignore_ascii_case(HEADER_ROUTE_DECLINED)
        || name.eq_ignore_ascii_case(HEADER_ROUTE_REVISION)
        || name.eq_ignore_ascii_case(HEADER_NODE_STATE)
}

fn headers_to_pairs(headers: &HeaderMap) -> Vec<(String, String)> {
    let mut out = Vec::with_capacity(headers.len());
    for (k, v) in headers {
        if !is_routing_header(k.as_str()) && let Ok(val) = v.to_str() {
            out.push((k.as_str().to_string(), val.to_string()));
        }
    }
    out
}

fn header_str(headers: &HeaderMap, name: http::header::HeaderName) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

fn status_reason_text(status: StatusCode) -> &'static str {
    match status {
        StatusCode::REQUEST_TIMEOUT => "Request Timeout",
        StatusCode::PAYLOAD_TOO_LARGE => "Payload Too Large",
        StatusCode::TOO_MANY_REQUESTS => "Too Many Requests",
        StatusCode::SERVICE_UNAVAILABLE => "Service Unavailable",
        StatusCode::BAD_REQUEST => "Bad Request",
        _ => status.canonical_reason().unwrap_or("Error"),
    }
}

async fn read_guarded_request_body(
    state: &IngressState,
    owner: &ResourceOwner,
    req: Request<Incoming>,
    max_bytes: usize,
) -> Result<(Bytes, BodyBufferLease), StatusCode> {
    if let Some(cl) = req
        .headers()
        .get(http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
        && cl > max_bytes
    {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }

    let mut body = req.into_body();
    let mut lease = state.slow_client.begin_body_buffer(owner.clone());
    if body.is_end_stream() {
        return Ok((Bytes::new(), lease));
    }

    let _upload_guard = state
        .slow_client
        .try_acquire_upload(owner.clone())
        .map_err(|rej| rej.http_status())?;

    let idle_timeout = state.slow_client.config().body_read_idle_timeout;
    let mut out = Vec::new();
    loop {
        let next = if idle_timeout.is_zero() {
            Ok(body.frame().await)
        } else {
            tokio::time::timeout(idle_timeout, body.frame()).await
        };
        let frame_opt = match next {
            Ok(opt) => opt,
            Err(_) => {
                state.slow_client.record_body_read_timeout();
                return Err(StatusCode::REQUEST_TIMEOUT);
            }
        };
        let Some(frame_res) = frame_opt else {
            break;
        };
        let frame = frame_res.map_err(|_| StatusCode::BAD_REQUEST)?;
        if let Ok(data) = frame.into_data() {
            if out.len().saturating_add(data.len()) > max_bytes {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            lease
                .reserve(data.len())
                .map_err(|rej| rej.http_status())?;
            out.extend_from_slice(&data);
        }
    }
    Ok((Bytes::from(out), lease))
}

async fn read_limited_body_with_timeout(
    mut body: Incoming,
    max_bytes: usize,
    idle_timeout: Duration,
    limiter: Option<&SlowClientLimiter>,
) -> Result<Vec<u8>, StatusCode> {
    let mut out = Vec::new();
    loop {
        let next = if idle_timeout.is_zero() {
            Ok(body.frame().await)
        } else {
            tokio::time::timeout(idle_timeout, body.frame()).await
        };
        let frame_opt = match next {
            Ok(opt) => opt,
            Err(_) => {
                if let Some(lim) = limiter {
                    lim.record_body_read_timeout();
                }
                return Err(StatusCode::REQUEST_TIMEOUT);
            }
        };
        let Some(frame_res) = frame_opt else {
            break;
        };
        let frame = frame_res.map_err(|_| StatusCode::BAD_REQUEST)?;
        if let Ok(data) = frame.into_data() {
            if out.len().saturating_add(data.len()) > max_bytes {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            out.extend_from_slice(&data);
        }
    }
    Ok(out)
}

async fn maybe_compress_upstream_response(
    compressor: &ResponseCompressor,
    limiter: &Arc<SlowClientLimiter>,
    owner: &ResourceOwner,
    mut resp: Response<IngressBody>,
    method: &Method,
    accept_encoding: ContentEncoding,
    has_range: bool,
) -> Response<IngressBody> {
    if !compressor.is_enabled() || has_range {
        return resp;
    }
    let status = resp.status();
    if status.is_redirection() || resp.headers().contains_key(http::header::CONTENT_ENCODING) {
        return resp;
    }
    if headers_have_no_transform(resp.headers()) {
        return resp;
    }
    // Only compress upstream responses with a known bounded `Content-Length`; unknown-length
    // chunked streams (including SSE and live streaming APIs) pass through zero-buffer.
    let Some(content_len) = resp
        .headers()
        .get(http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    else {
        return resp;
    };
    let ct = header_str(resp.headers(), http::header::CONTENT_TYPE);
    let cc = header_str(resp.headers(), http::header::CACHE_CONTROL);
    if !compressor.is_eligible(status, ct.as_deref(), cc.as_deref(), false, false, content_len) {
        return resp;
    }

    merge_vary_accept_encoding(resp.headers_mut());

    if accept_encoding == ContentEncoding::Identity || *method == Method::HEAD {
        return resp;
    }

    // Skip buffered compression if the declared payload exceeds the owner's buffer budget;
    // stream the uncompressed response through without buffering.
    let mut lease = limiter.begin_body_buffer(owner.clone());
    if lease.reserve(content_len as usize).is_err() {
        return resp;
    }

    let (mut parts, mut body) = resp.into_parts();
    let max_bytes = compressor.config().max_compress_bytes;
    let idle_timeout = limiter.config().body_read_idle_timeout;
    let mut raw = Vec::with_capacity((content_len as usize).min(max_bytes));
    let mut reserved_cap = content_len as usize;
    loop {
        let next = if idle_timeout.is_zero() {
            Ok(body.frame().await)
        } else {
            tokio::time::timeout(idle_timeout, body.frame()).await
        };
        let frame_opt = match next {
            Ok(opt) => opt,
            Err(_) => {
                return plain_response(StatusCode::GATEWAY_TIMEOUT, "Gateway Timeout", true);
            }
        };
        let Some(frame_res) = frame_opt else {
            break;
        };
        match frame_res {
            Ok(frame) => {
                if let Ok(data) = frame.into_data() {
                    let next_len = raw.len().saturating_add(data.len());
                    if next_len > max_bytes {
                        return plain_response(StatusCode::BAD_GATEWAY, "Bad Gateway", true);
                    }
                    if next_len > reserved_cap {
                        let extra = next_len - reserved_cap;
                        if lease.reserve(extra).is_err() {
                            return plain_response(StatusCode::BAD_GATEWAY, "Bad Gateway", true);
                        }
                        reserved_cap = next_len;
                    }
                    raw.extend_from_slice(&data);
                }
            }
            Err(_) => {
                return plain_response(StatusCode::BAD_GATEWAY, "Bad Gateway", true);
            }
        }
    }

    let raw_len = raw.len();
    if raw_len != content_len as usize {
        return plain_response(StatusCode::BAD_GATEWAY, "Bad Gateway", true);
    }
    let raw_bytes = Bytes::from(raw);
    if raw_len >= compressor.config().min_bytes
        && let Ok(compressed) = compressor
            .compress_async(raw_bytes.clone(), accept_encoding)
            .await
        && compressed.len() < raw_len
    {
        compressor.record_compressed(accept_encoding, raw_len as u64, compressed.len() as u64);
        if let Some(ce) = accept_encoding.header_value() {
            insert_header(&mut parts.headers, "content-encoding", ce);
        }
        insert_header(
            &mut parts.headers,
            "content-length",
            &compressed.len().to_string(),
        );
        if let Some(existing_etag) = header_str(&parts.headers, http::header::ETAG) {
            let vetag = encoded_etag(&existing_etag, accept_encoding);
            insert_header(&mut parts.headers, "etag", &vetag);
        }
        return Response::from_parts(parts, IngressBody::from_bytes(compressed));
    }

    insert_header(&mut parts.headers, "content-length", &raw_len.to_string());
    Response::from_parts(parts, IngressBody::from_bytes(raw_bytes))
}

fn plain_response(status: StatusCode, body: &str, with_security: bool) -> Response<IngressBody> {
    let mut resp = Response::builder()
        .status(status)
        .body(IngressBody::from_bytes(body.as_bytes().to_vec()))
        .unwrap();
    insert_header(resp.headers_mut(), "content-type", "text/plain; charset=utf-8");
    insert_header(
        resp.headers_mut(),
        "content-length",
        &body.len().to_string(),
    );
    if with_security {
        apply_security_headers(resp.headers_mut());
    }
    resp
}

fn internal_text(status: StatusCode, body: &str) -> Response<IngressBody> {
    let mut resp = Response::builder()
        .status(status)
        .body(IngressBody::from_bytes(body.as_bytes().to_vec()))
        .unwrap();
    insert_header(resp.headers_mut(), "content-type", "text/plain; charset=utf-8");
    insert_header(resp.headers_mut(), "cache-control", "no-store");
    resp
}

fn insert_header(headers: &mut HeaderMap, name: &str, value: &str) {
    if let (Ok(hn), Ok(hv)) = (
        HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(value),
    ) {
        headers.insert(hn, hv);
    }
}

fn append_header(headers: &mut HeaderMap, name: &str, value: &str) {
    if let (Ok(hn), Ok(hv)) = (
        HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(value),
    ) {
        headers.append(hn, hv);
    }
}

#[cfg(test)]
mod cookie_tests {
    use super::*;

    #[test]
    fn split_login_cookies_keep_order_and_duplicates() {
        let mut headers = HeaderMap::new();
        join_cookie_fields(&mut headers).unwrap();
        assert!(!headers.contains_key("cookie"));
        headers.append("cookie", HeaderValue::from_static("theme=dark; session=old"));
        headers.append("cookie", HeaderValue::from_static("__Host-login-test=a=b"));
        headers.append("cookie", HeaderValue::from_static("session=new"));
        headers.append("set-cookie", HeaderValue::from_static("x=1"));
        headers.append("set-cookie", HeaderValue::from_static("y=2"));
        join_cookie_fields(&mut headers).unwrap();
        join_cookie_fields(&mut headers).unwrap();
        assert_eq!(headers.get_all("cookie").iter().count(), 1);
        assert_eq!(
            headers["cookie"],
            "theme=dark; session=old; __Host-login-test=a=b; session=new"
        );
        assert!(headers["cookie"].is_sensitive());
        assert_eq!(headers.get_all("set-cookie").iter().count(), 2);
    }

    #[test]
    fn invalid_split_cookie_does_not_select_partial_credentials() {
        let mut headers = HeaderMap::new();
        headers.append("cookie", HeaderValue::from_static("session=old"));
        headers.append("cookie", HeaderValue::from_bytes(b"session=\xff").unwrap());
        assert!(join_cookie_fields(&mut headers).is_err());
        assert_eq!(headers.get_all("cookie").iter().count(), 2);
    }
}

#[cfg(test)]
mod accept_backoff_tests {
    use super::*;

    #[test]
    fn per_connection_errors_do_not_delay_or_advance_backoff() {
        let mut backoff = AcceptBackoff::default();
        for kind in [
            std::io::ErrorKind::ConnectionAborted,
            std::io::ErrorKind::ConnectionReset,
            std::io::ErrorKind::ConnectionRefused,
            std::io::ErrorKind::Interrupted,
        ] {
            let err = std::io::Error::new(kind, "transient");
            assert_eq!(backoff.delay_for_error(&err), None);
        }
        let systemic = std::io::Error::other("too many open files");
        assert_eq!(
            backoff.delay_for_error(&systemic),
            Some(ACCEPT_BACKOFF_INITIAL)
        );
    }

    #[test]
    fn systemic_errors_backoff_exponentially_cap_and_reset() {
        let mut backoff = AcceptBackoff::default();
        let systemic_errors = [
            std::io::Error::other("EMFILE"),
            std::io::Error::new(std::io::ErrorKind::OutOfMemory, "ENOMEM"),
            std::io::Error::new(std::io::ErrorKind::PermissionDenied, "EPERM"),
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            std::io::Error::from_raw_os_error(24), // EMFILE
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            std::io::Error::from_raw_os_error(23), // ENFILE
        ];
        let expected = [5, 10, 20, 40, 80, 100, 100];
        for (idx, ms) in expected.into_iter().enumerate() {
            let err = &systemic_errors[idx % systemic_errors.len()];
            assert_eq!(
                backoff.delay_for_error(err),
                Some(Duration::from_millis(ms))
            );
        }
        backoff.reset();
        assert_eq!(
            backoff.delay_for_error(&systemic_errors[0]),
            Some(ACCEPT_BACKOFF_INITIAL)
        );
    }

    #[tokio::test]
    async fn backoff_sleep_cancels_immediately_on_shutdown() {
        let shutdown = CancellationToken::new();
        let cancel_handle = shutdown.clone();
        let start = std::time::Instant::now();
        let sleeper =
            tokio::spawn(
                async move { sleep_cancelable(Duration::from_secs(30), &cancel_handle).await },
            );
        tokio::task::yield_now().await;
        shutdown.cancel();
        let keep_running = sleeper.await.unwrap();
        assert!(!keep_running);
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn accept_with_backoff_normal_path_resets_backoff_and_shuts_down_promptly() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shutdown = CancellationToken::new();
        let mut backoff = AcceptBackoff::default();

        // Simulate prior systemic error escalation before a healthy accept arrives.
        let systemic = std::io::Error::other("EMFILE");
        assert_eq!(
            backoff.delay_for_error(&systemic),
            Some(Duration::from_millis(5))
        );
        assert_eq!(
            backoff.delay_for_error(&systemic),
            Some(Duration::from_millis(10))
        );

        let client_task =
            tokio::spawn(async move { tokio::net::TcpStream::connect(addr).await.unwrap() });
        let accepted = accept_with_backoff(&listener, &shutdown, &mut backoff, "test").await;
        assert!(accepted.is_some());
        let _client = client_task.await.unwrap();

        // Successful accept resets backoff back to initial delay.
        assert_eq!(
            backoff.delay_for_error(&systemic),
            Some(ACCEPT_BACKOFF_INITIAL)
        );

        // Shutdown interrupts idle accept immediately.
        let cancel_handle = shutdown.clone();
        let start = std::time::Instant::now();
        let waiter = tokio::spawn(async move {
            accept_with_backoff(&listener, &cancel_handle, &mut backoff, "test")
                .await
                .is_some()
        });
        tokio::task::yield_now().await;
        shutdown.cancel();
        assert!(!waiter.await.unwrap());
        assert!(start.elapsed() < Duration::from_secs(1));
    }
}

#[cfg(test)]
mod routing_revision_resolve_tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    struct ScriptedRevisionResolver {
        changes: usize,
        resolve_calls: AtomicUsize,
        always_missing: bool,
        missing_while_changing: bool,
    }

    impl ScriptedRevisionResolver {
        fn new(changes: usize) -> Self {
            Self {
                changes,
                resolve_calls: AtomicUsize::new(0),
                always_missing: false,
                missing_while_changing: false,
            }
        }

        fn calls(&self) -> usize {
            self.resolve_calls.load(Ordering::Acquire)
        }

        fn step_and_build(
            &self,
            build: impl FnOnce(u64) -> ResolvedModule,
        ) -> Option<ResolvedModule> {
            let call = self.resolve_calls.fetch_add(1, Ordering::AcqRel);
            let rev_seen = 1 + call.min(self.changes) as u64;
            if self.always_missing || (self.missing_while_changing && call < self.changes) {
                return None;
            }
            Some(build(rev_seen))
        }
    }

    impl ModuleResolver for ScriptedRevisionResolver {
        fn routing_revision(&self) -> Option<String> {
            Some(format!("rev-{}", 1 + self.calls().min(self.changes)))
        }

        fn resolve_system(&self, role: SystemRole) -> Option<ResolvedModule> {
            self.step_and_build(|version| {
                let module = Arc::new(ModuleGraph::single_esm(
                    format!("sys:{}", role.as_str()),
                    version,
                    "index.mjs",
                    "export default {};",
                ));
                let limits = ExecutionLimits::default();
                let grant_spec = GrantSpec {
                    invocation_id: String::new(),
                    project_id: format!("sys:{}", role.as_str()),
                    db_namespace: "registry".to_string(),
                    default_bucket: "code".to_string(),
                    max_subrequests: limits.max_subrequests,
                    allow_outbound_fetch: true,
                    allowed_bindings: module.bindings.clone(),
                };
                ResolvedModule {
                    tenant: TenantKey::system(role.as_str(), version),
                    module,
                    grant_spec,
                    limits,
                }
            })
        }

        fn resolve_project(&self, project: &ProjectRecord) -> Option<ResolvedModule> {
            self.step_and_build(|version| {
                let module = Arc::new(ModuleGraph::single_esm(
                    format!("prj:{}:main", project.id),
                    version,
                    "index.mjs",
                    "export default {};",
                ));
                let limits = ExecutionLimits::default();
                let grant_spec = GrantSpec {
                    invocation_id: String::new(),
                    project_id: project.id.clone(),
                    db_namespace: format!("app_{}", project.id),
                    default_bucket: "code".to_string(),
                    max_subrequests: limits.max_subrequests,
                    allow_outbound_fetch: true,
                    allowed_bindings: module.bindings.clone(),
                };
                ResolvedModule {
                    tenant: TenantKey::project(project.id.clone(), "main", version),
                    module,
                    grant_spec,
                    limits,
                }
            })
        }
    }

    fn sample_project() -> ProjectRecord {
        ProjectRecord {
            id: "shop".to_string(),
            subdomain: "shop".to_string(),
            status: "active".to_string(),
            mode: "shared".to_string(),
            ready: true,
        }
    }

    #[test]
    fn re_resolves_deterministically_when_revision_changes_during_resolve() {
        let project = sample_project();
        let proj_resolver = ScriptedRevisionResolver::new(2);
        let (resolved, rev) =
            resolve_consistent_route(&proj_resolver, |r| r.resolve_project(&project))
                .expect("bounded re-resolution must converge once rollout settles");
        assert_eq!(rev.as_deref(), Some("rev-3"));
        assert_eq!(resolved.module.version, 3);
        assert_eq!(proj_resolver.calls(), 3);

        let sys_resolver = ScriptedRevisionResolver::new(1);
        let (sys_resolved, sys_rev) =
            resolve_consistent_route(&sys_resolver, |r| r.resolve_system(SystemRole::Api))
                .expect("system route must also re-resolve cleanly");
        assert_eq!(sys_rev.as_deref(), Some("rev-2"));
        assert_eq!(sys_resolved.module.version, 2);
        assert_eq!(sys_resolver.calls(), 2);
    }

    #[test]
    fn endless_revision_churn_fails_closed_after_bounded_attempts() {
        let project = sample_project();
        let resolver = ScriptedRevisionResolver::new(usize::MAX);
        let err = resolve_consistent_route(&resolver, |r| r.resolve_project(&project))
            .err()
            .expect("endless revision churn must fail closed");
        assert_eq!(err, RouteResolveError::DeploymentChanged);
        assert_eq!(resolver.calls(), MAX_ROUTING_RESOLVE_ATTEMPTS);

        let direct_resp = deployment_changed_response(false);
        assert_eq!(direct_resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(!direct_resp.headers().contains_key(HEADER_ROUTE_DECLINED));

        let proxied_resp = deployment_changed_response(true);
        assert_eq!(proxied_resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            proxied_resp
                .headers()
                .get(HEADER_ROUTE_DECLINED)
                .and_then(|v| v.to_str().ok()),
            Some("1")
        );
    }

    #[test]
    fn missing_bundle_returns_not_found_when_stable_and_retries_transient_gap() {
        let project = sample_project();
        let mut stable_missing = ScriptedRevisionResolver::new(0);
        stable_missing.always_missing = true;
        let err = resolve_consistent_route(&stable_missing, |r| r.resolve_project(&project))
            .err()
            .expect("missing bundle in stable revision must return NotFound");
        assert_eq!(err, RouteResolveError::NotFound);
        assert_eq!(stable_missing.calls(), 1);

        let mut transient_missing = ScriptedRevisionResolver::new(1);
        transient_missing.missing_while_changing = true;
        let (resolved, rev) =
            resolve_consistent_route(&transient_missing, |r| r.resolve_project(&project))
                .expect("transient None during revision switch must re-resolve");
        assert_eq!(rev.as_deref(), Some("rev-2"));
        assert_eq!(resolved.module.version, 2);
        assert_eq!(transient_missing.calls(), 2);
    }
}

#[cfg(test)]
mod client_identity_tests {
    use super::*;

    #[test]
    fn proxy_requires_a_single_address_and_canonicalizes_ipv6() {
        let peer = "[::ffff:192.0.2.10]:42000".parse().unwrap();
        let mut headers = HeaderMap::new();
        assert_eq!(
            extract_client_ip(&headers, peer, true).as_deref(),
            Some("192.0.2.10")
        );
        headers.insert(HEADER_PROXY_HOP, HeaderValue::from_static("primary"));
        assert_eq!(extract_client_ip(&headers, peer, true), None);
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("2001:0db8:0::1"),
        );
        assert_eq!(
            extract_client_ip(&headers, peer, true).as_deref(),
            Some("2001:db8::1")
        );
        assert_eq!(
            extract_client_ip(&headers, peer, false).as_deref(),
            Some("192.0.2.10")
        );
        headers.append("x-forwarded-for", HeaderValue::from_static("192.0.2.8"));
        assert_eq!(extract_client_ip(&headers, peer, true), None);
        for value in [
            "192.0.2.8, 192.0.2.9",
            "bad value",
            "0.0.0.0",
            "ff02::1",
            "",
        ] {
            headers.insert("x-forwarded-for", HeaderValue::from_static(value));
            assert_eq!(extract_client_ip(&headers, peer, true), None);
        }
        headers.insert("x-forwarded-for", HeaderValue::from_static("192.0.2.8"));
        headers.insert("x-real-ip", HeaderValue::from_static("::ffff:192.0.2.9"));
        assert_eq!(extract_client_ip(&headers, peer, true), None);
        headers.insert("x-real-ip", HeaderValue::from_static("::ffff:192.0.2.8"));
        assert_eq!(
            extract_client_ip(&headers, peer, true).as_deref(),
            Some("192.0.2.8")
        );
        headers.append("x-real-ip", HeaderValue::from_static("192.0.2.8"));
        assert_eq!(extract_client_ip(&headers, peer, true), None);
    }
}
