use crate::body::IngressBody;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use http::header::{HeaderName, HeaderValue};
use http::{HeaderMap, Method, Request, Response, StatusCode, Version};
use http_body_util::Full;
use hyper::client::conn::http2;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use mosetta_host_api::ContextPolicy;
use parking_lot::{Mutex, RwLock};
use rustls::pki_types::ServerName;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_util::sync::CancellationToken;

/// Internal endpoint exposing this node's live [`NodeState`] JSON for cluster heartbeats.
pub const CLUSTER_STATE_PATH: &str = "/__mosetta_vps_cluster__/state";
/// Internal response header carrying passive base64url-encoded [`NodeState`] on proxied calls.
pub const HEADER_NODE_STATE: &str = "x-mosetta-node-state";
/// Internal loop-prevention header set by the entry balancer when forwarding to a peer.
pub const HEADER_PROXY_HOP: &str = "x-mosetta-proxy-hop";
/// Internal compatibility check for a peer that may have changed since its heartbeat.
pub(crate) const HEADER_ROUTE_REVISION: &str = "x-mosetta-route-revision";
/// Issued only before guest execution, stripped from guest headers in both directions.
pub(crate) const HEADER_ROUTE_DECLINED: &str = "x-mosetta-route-declined";
/// Callers may opt in to primary routing. A hint never downgrades a write to a read.
pub const HEADER_ACTION_INTENT: &str = "x-mosetta-action-intent";

/// Detect two hosts that map the same public domain to different projects
/// despite sharing a deployment. This check provides consistency, not authentication.
pub(crate) fn route_revision(revision: &str, tenant: &str, project: Option<&str>) -> String {
    let metadata = serde_json::to_vec(&(revision, tenant, project)).expect("serializable route");
    format!("{:x}", Sha256::digest(metadata))
}

/// Cluster role of a `mosetta-rt` node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum NodeRole {
    #[default]
    Primary,
    Worker,
    Edge,
}

impl NodeRole {
    pub fn from_str_lossy(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "worker" | "replica" => Self::Worker,
            "edge" => Self::Edge,
            _ => Self::Primary,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Worker => "worker",
            Self::Edge => "edge",
        }
    }
}

/// Passive telemetry state exchanged between cluster nodes via heartbeat and `X-Mosetta-Node-State`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeState {
    pub node_id: String,
    pub role: NodeRole,
    pub effective_cap: u32,
    pub inflight: u32,
    pub free_ratio: f64,
    pub queue_wait_ms: f64,
    pub ewma_p95_ms: f64,
    pub warm_tenants: Vec<String>,
    pub wal_lag_ms: u64,
    #[serde(default)]
    pub replication_synced: bool,
    /// A worker with current WAL positions still needs a working object reader.
    #[serde(default)]
    pub storage_ready: bool,
    /// Closing nodes continue reporting health but must receive no new traffic.
    #[serde(default)]
    pub draining: bool,
    /// Fingerprint of the native resolver's deployments, grants and context policies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routing_revision: Option<String>,
    #[serde(default)]
    pub db_lsns: BTreeMap<String, u64>,
    /// A numeric LSN is comparable only within the same writer generation.
    /// None denotes a legacy report. An omitted key in a versioned report
    /// denotes a known database without an open writer, never a match.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub db_generations: Option<BTreeMap<String, u64>>,
    pub backup_active: bool,
    pub timestamp_ms: u64,
}

impl NodeState {
    pub fn load_ratio(&self) -> f64 {
        (self.inflight as f64) / (self.effective_cap.max(1) as f64)
    }

    pub fn has_warm_tenant(&self, tenant_key: &str, project_id: Option<&str>) -> bool {
        // Canonical keys include the palette and version. Do not match every
        // previous version just because it belonged to the same project.
        self.warm_tenants.iter().any(|k| k == tenant_key || Some(k.as_str()) == project_id)
    }

    fn generation(&self, name: &str) -> Option<u64> {
        self.db_generations
            .as_ref()
            .map(|versions| versions.get(name).copied().unwrap_or(0))
    }

    pub fn encode_header(&self) -> Option<String> {
        // Large clusters still send full state in heartbeat bodies. Keep an
        // optional passive update from exceeding the response header budget.
        const MAX_RAW_BYTES: usize = 6 * 1024;
        if self.db_lsns.len() + self.db_generations.as_ref().map_or(0, BTreeMap::len)
            > MAX_RAW_BYTES / 4
        {
            return None;
        }
        let bytes = serde_json::to_vec(self).ok()?;
        (bytes.len() <= MAX_RAW_BYTES).then(|| URL_SAFE_NO_PAD.encode(bytes))
    }

    pub fn decode_header(raw: &str) -> Option<Self> {
        let bytes = URL_SAFE_NO_PAD.decode(raw.trim()).ok()?;
        serde_json::from_slice(&bytes).ok()
    }
}

/// Rolling EWMA p95 estimator (bounded memory, zero allocations on steady-state reads).
struct LatencyWindow {
    samples_ms: VecDeque<f64>,
    ewma_p95_ms: f64,
    capacity: usize,
}

impl LatencyWindow {
    fn new(capacity: usize) -> Self {
        Self {
            samples_ms: VecDeque::with_capacity(capacity),
            ewma_p95_ms: 1.0,
            capacity: capacity.max(8),
        }
    }

    fn record(&mut self, duration_ms: f64) {
        if self.samples_ms.len() >= self.capacity {
            self.samples_ms.pop_front();
        }
        self.samples_ms.push_back(duration_ms.max(0.05));
        let mut sorted: Vec<f64> = self.samples_ms.iter().copied().collect();
        sorted.sort_by(|a, b| a.total_cmp(b));
        let idx = ((sorted.len() as f64 * 0.95).ceil() as usize)
            .saturating_sub(1)
            .min(sorted.len().saturating_sub(1));
        let p95 = sorted[idx];
        // Responsive EWMA (alpha = 0.35) so write waves / slowdowns shift traffic quickly
        self.ewma_p95_ms = self.ewma_p95_ms * 0.65 + p95 * 0.35;
    }

    fn ewma_p95_ms(&self) -> f64 {
        self.ewma_p95_ms
    }
}

/// Live replication state provider returning `(replication_synced, wal_lag_ms, db_lsns)`.
pub type ReplicationStateProvider =
    Arc<dyn Fn() -> (bool, u64, BTreeMap<String, u64>) + Send + Sync>;

/// A single consistent observation of sync, lag, LSNs and writer generations.
pub type ReplicationPositionsProvider = Arc<
    dyn Fn() -> (
            bool,
            u64,
            BTreeMap<String, u64>,
            Option<BTreeMap<String, u64>>,
        ) + Send
        + Sync,
>;

/// Live local telemetry tracker embedded in `IngressState`.
pub struct LocalNodeTracker {
    node_id: String,
    role: NodeRole,
    effective_cap: u32,
    inflight: AtomicU32,
    latency: Mutex<LatencyWindow>,
    queue_wait_ms: Mutex<f64>,
    wal_lag_ms: AtomicU64,
    replication_synced: AtomicBool,
    storage_ready: AtomicBool,
    draining: AtomicBool,
    db_lsns: RwLock<BTreeMap<String, u64>>,
    replication_provider: RwLock<Option<ReplicationPositionsProvider>>,
    backup_active: AtomicBool,
}

/// RAII guard tracking one local dynamic request in flight and updating EWMA `p95_ms` on drop.
pub struct LocalRequestGuard {
    tracker: Arc<LocalNodeTracker>,
    started: Instant,
}

impl Drop for LocalRequestGuard {
    fn drop(&mut self) {
        self.tracker.inflight.fetch_sub(1, Ordering::AcqRel);
        let ms = self.started.elapsed().as_secs_f64() * 1000.0;
        self.tracker.latency.lock().record(ms);
    }
}

impl LocalNodeTracker {
    pub fn new(
        node_id: impl Into<String>,
        role: NodeRole,
        raw_cap: Option<u32>,
        primary_headroom: f64,
    ) -> Arc<Self> {
        let base_cap = raw_cap.unwrap_or_else(auto_node_capacity).max(1);
        let effective_cap = if role == NodeRole::Primary {
            ((base_cap as f64) * primary_headroom.clamp(0.25, 1.0)).round().max(1.0) as u32
        } else {
            base_cap
        };
        Arc::new(Self {
            node_id: node_id.into(),
            role,
            effective_cap,
            inflight: AtomicU32::new(0),
            latency: Mutex::new(LatencyWindow::new(64)),
            queue_wait_ms: Mutex::new(0.0),
            wal_lag_ms: AtomicU64::new(0),
            replication_synced: AtomicBool::new(true),
            storage_ready: AtomicBool::new(true),
            draining: AtomicBool::new(false),
            db_lsns: RwLock::new(BTreeMap::new()),
            replication_provider: RwLock::new(None),
            backup_active: AtomicBool::new(false),
        })
    }

    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    pub fn role(&self) -> NodeRole {
        self.role
    }

    pub fn effective_cap(&self) -> u32 {
        self.effective_cap
    }

    pub fn begin_request(self: &Arc<Self>) -> LocalRequestGuard {
        self.inflight.fetch_add(1, Ordering::AcqRel);
        LocalRequestGuard {
            tracker: self.clone(),
            started: Instant::now(),
        }
    }

    pub fn record_latency_ms(&self, ms: f64) {
        self.latency.lock().record(ms);
    }

    pub fn set_queue_wait_ms(&self, ms: f64) {
        *self.queue_wait_ms.lock() = ms.max(0.0);
    }

    pub fn set_wal_lag_ms(&self, lag_ms: u64) {
        self.wal_lag_ms.store(lag_ms, Ordering::Relaxed);
    }

    pub fn begin_drain(&self) {
        self.draining.store(true, Ordering::Release);
    }

    pub fn is_draining(&self) -> bool {
        self.draining.load(Ordering::Acquire)
    }

    pub fn set_storage_ready(&self, ready: bool) {
        self.storage_ready.store(ready, Ordering::Release);
    }

    pub fn set_replication_synced(&self, synced: bool) {
        self.replication_synced.store(synced, Ordering::Relaxed);
    }

    pub fn set_db_lsns(&self, lsns: BTreeMap<String, u64>) {
        *self.db_lsns.write() = lsns;
    }

    /// Install a live provider returning `(replication_synced, wal_lag_ms, db_lsns)` on every
    /// `snapshot()` call so heartbeats and `X-Mosetta-Node-State` always carry real journal lag.
    pub fn set_replication_provider(&self, provider: ReplicationStateProvider) {
        self.set_replication_positions_provider(Arc::new(move || {
            let (synced, lag, lsns) = provider();
            (synced, lag, lsns, None)
        }));
    }

    pub fn set_replication_positions_provider(&self, provider: ReplicationPositionsProvider) {
        *self.replication_provider.write() = Some(provider);
    }

    pub fn set_backup_active(&self, active: bool) {
        self.backup_active.store(active, Ordering::Relaxed);
    }

    pub fn snapshot(&self, warm_tenants: Vec<String>) -> NodeState {
        let inflight = self.inflight.load(Ordering::Acquire);
        let cap = self.effective_cap.max(1);
        let free_ratio = ((cap.saturating_sub(inflight)) as f64) / (cap as f64);
        let (replication_synced, wal_lag_ms, db_lsns, db_generations) =
            if let Some(provider) = self.replication_provider.read().clone() {
                provider()
            } else {
                (
                    self.replication_synced.load(Ordering::Relaxed),
                    self.wal_lag_ms.load(Ordering::Relaxed),
                    self.db_lsns.read().clone(),
                    None,
                )
            };
        NodeState {
            node_id: self.node_id.clone(),
            role: self.role,
            effective_cap: cap,
            inflight,
            free_ratio,
            queue_wait_ms: *self.queue_wait_ms.lock(),
            ewma_p95_ms: self.latency.lock().ewma_p95_ms(),
            warm_tenants,
            wal_lag_ms,
            replication_synced,
            storage_ready: self.storage_ready.load(Ordering::Acquire),
            draining: self.is_draining(),
            routing_revision: None,
            db_lsns,
            db_generations,
            backup_active: self.backup_active.load(Ordering::Relaxed),
            timestamp_ms: epoch_millis(),
        }
    }
}

fn auto_node_capacity() -> u32 {
    let cpus = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(2);
    cpus.saturating_mul(8).clamp(8, 256)
}

/// Static peer definition for [`ClusterBalancer`].
#[derive(Debug, Clone)]
pub struct PeerNodeConfig {
    pub node_id: String,
    pub role: NodeRole,
    /// HTTP/2 (`http://...` h2c or `https://...` mTLS) proxy endpoint of the peer.
    pub proxy_url: String,
    /// Internal listener base URL for passive state heartbeats (`/__mosetta_vps_cluster__/state`).
    pub internal_url: String,
    /// Initial effective capacity hint until first heartbeat/header feedback arrives.
    pub effective_cap_hint: u32,
}

/// Configuration for [`ClusterBalancer`].
#[derive(Debug, Clone)]
pub struct BalancerConfig {
    pub local_node_id: String,
    pub local_role: NodeRole,
    pub local_raw_cap: Option<u32>,
    /// Soft headroom factor applied to `Primary` capacity to leave room for SQL writes/WAL.
    pub primary_headroom: f64,
    pub peers: Vec<PeerNodeConfig>,
    pub heartbeat_interval: Duration,
    pub heartbeat_timeout: Duration,
    pub proxy_timeout: Duration,
    /// Warm-isolate sticky affinity applies while candidate load is below this ratio (default `0.75`).
    pub warm_affinity_max_load: f64,
    /// Warm affinity yields to adaptive spill when queue wait exceeds this threshold (default `25ms`).
    pub warm_affinity_max_queue_wait_ms: f64,
    /// Warm affinity yields when candidate `ewma_p95_ms` exceeds `ratio * best_p95 + 5ms`.
    pub warm_affinity_max_p95_ratio: f64,
    /// Maximum acceptable replica WAL lag for read/SSR routing (default `2000ms`).
    pub max_wal_lag_ms: u64,
    /// Consecutive transport failures before opening a peer's circuit breaker.
    pub cb_failure_threshold: u32,
    /// Time a tripped circuit breaker remains open before probing (`HalfOpen`).
    pub cb_open_duration: Duration,
    /// Linear slow-start ramp duration after a failed peer recovers.
    pub slow_start_duration: Duration,
    /// Optional mTLS client config for `https://` peer proxying (when `None`, uses `h2c`).
    pub mtls_client_config: Option<Arc<rustls::ClientConfig>>,
}

impl Default for BalancerConfig {
    fn default() -> Self {
        Self {
            local_node_id: "primary".to_string(),
            local_role: NodeRole::Primary,
            local_raw_cap: None,
            primary_headroom: 0.8,
            peers: Vec::new(),
            heartbeat_interval: Duration::from_millis(300),
            heartbeat_timeout: Duration::from_millis(800),
            proxy_timeout: Duration::from_secs(30),
            warm_affinity_max_load: 0.75,
            warm_affinity_max_queue_wait_ms: 25.0,
            warm_affinity_max_p95_ratio: 2.5,
            max_wal_lag_ms: 2_000,
            cb_failure_threshold: 1,
            cb_open_duration: Duration::from_secs(3),
            slow_start_duration: Duration::from_secs(10),
            mtls_client_config: None,
        }
    }
}

/// Request routing intent derived from HTTP method, path, and headers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestIntent {
    /// SQL writes / mutating actions (`POST /v1/...`, `PUT`/`PATCH`/`DELETE`, mutating `POST`).
    Write,
    /// Reads, SSR, and read-only `ServerAction`s.
    Read,
}

/// Classify whether a dynamic request should prefer `Primary` (write) or can load-balance (read).
pub fn classify_request_intent(method: &Method, _path: &str, headers: &HeaderMap) -> RequestIntent {
    let force_primary = headers
        .get(HEADER_ACTION_INTENT)
        .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"write"));
    if !force_primary && matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
        RequestIntent::Read
    } else {
        RequestIntent::Write
    }
}

/// Classify whether a failed/indeterminate proxied request may be safely retried on another
/// connection or peer.
///
/// Only RFC 9110 safe methods (`GET`, `HEAD`, `OPTIONS`) or requests carrying a non-empty
/// idempotency key (`Idempotency-Key` / `X-Idempotency-Key`) may be retried after an
/// indeterminate outcome.
pub fn is_retry_safe_request(method: &Method, headers: &HeaderMap) -> bool {
    if matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return true;
    }
    for key_hdr in ["idempotency-key", "x-idempotency-key"] {
        if let Some(val) = headers.get(key_hdr).and_then(|v| v.to_str().ok())
            && !val.trim().is_empty()
        {
            return true;
        }
    }
    false
}

/// Outcome of attempting to send an HTTP/2 request to a peer.
enum SendH2Error {
    /// Failed before transmitting the request (connect/handshake/already-closed connection).
    /// Safe to retry or fail over regardless of HTTP method.
    BeforeSend(String),
    /// Request was transmitted onto the wire and failed/timed out before response headers arrived.
    /// Retrying is ONLY permitted for safe methods or requests carrying an idempotency key.
    Indeterminate { timed_out: bool, message: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CircuitState {
    Closed,
    Open(Instant),
    HalfOpen,
}

struct PeerHealth {
    circuit: CircuitState,
    consecutive_failures: u32,
    recovered_at: Option<Instant>,
}

#[derive(Debug, PartialEq, Eq)]
enum StateUpdate {
    Applied,
    Stale,
    Invalid,
}

enum PeerFailure {
    Heartbeat,
    Proxy,
}

struct PeerEntry {
    config: PeerNodeConfig,
    state: RwLock<(NodeState, Option<Instant>)>,
    predicted_inflight: AtomicU32,
    health: Mutex<PeerHealth>,
    h2_conn: tokio::sync::Mutex<Option<http2::SendRequest<Full<Bytes>>>>,
    routed_requests: AtomicU64,
    heartbeat_failures: AtomicU64,
    proxy_failures: AtomicU64,
}

impl PeerEntry {
    fn new(config: PeerNodeConfig) -> Self {
        let cap = config.effective_cap_hint.max(1);
        let initial = NodeState {
            node_id: config.node_id.clone(),
            role: config.role,
            effective_cap: cap,
            inflight: 0,
            free_ratio: 1.0,
            queue_wait_ms: 0.0,
            ewma_p95_ms: 1.0,
            warm_tenants: Vec::new(),
            wal_lag_ms: if config.role == NodeRole::Primary {
                0
            } else {
                u64::MAX
            },
            replication_synced: config.role == NodeRole::Primary,
            storage_ready: false,
            draining: false,
            routing_revision: None,
            db_lsns: BTreeMap::new(),
            db_generations: None,
            backup_active: false,
            timestamp_ms: epoch_millis(),
        };
        Self {
            config,
            state: RwLock::new((initial, None)),
            predicted_inflight: AtomicU32::new(0),
            health: Mutex::new(PeerHealth {
                circuit: CircuitState::Closed,
                consecutive_failures: 0,
                recovered_at: None,
            }),
            h2_conn: tokio::sync::Mutex::new(None),
            routed_requests: AtomicU64::new(0),
            heartbeat_failures: AtomicU64::new(0),
            proxy_failures: AtomicU64::new(0),
        }
    }

    fn is_available(&self, now: Instant) -> bool {
        let mut h = self.health.lock();
        match h.circuit {
            CircuitState::Closed | CircuitState::HalfOpen => true,
            CircuitState::Open(until) => {
                if now >= until {
                    h.circuit = CircuitState::HalfOpen;
                    true
                } else {
                    false
                }
            }
        }
    }

    fn slow_start_weight(&self, now: Instant, duration: Duration) -> f64 {
        if duration.is_zero() {
            return 1.0;
        }
        let h = self.health.lock();
        match h.recovered_at {
            Some(ts) => {
                let elapsed = now.saturating_duration_since(ts).as_secs_f64();
                let frac = (elapsed / duration.as_secs_f64()).clamp(0.0, 1.0);
                0.15 + 0.85 * frac
            }
            None => 1.0,
        }
    }

    fn record_success(&self, now: Instant) {
        let mut h = self.health.lock();
        let was_degraded = !matches!(h.circuit, CircuitState::Closed);
        h.circuit = CircuitState::Closed;
        h.consecutive_failures = 0;
        if was_degraded {
            h.recovered_at = Some(now);
        }
    }

    fn record_failure(
        &self,
        cause: PeerFailure,
        now: Instant,
        threshold: u32,
        open_duration: Duration,
    ) {
        let counter = match cause {
            PeerFailure::Heartbeat => &self.heartbeat_failures,
            PeerFailure::Proxy => &self.proxy_failures,
        };
        counter.fetch_add(1, Ordering::Relaxed);
        let mut h = self.health.lock();
        h.consecutive_failures = h.consecutive_failures.saturating_add(1);
        if h.consecutive_failures >= threshold.max(1) || matches!(h.circuit, CircuitState::HalfOpen)
        {
            h.circuit = CircuitState::Open(now + open_duration);
        }
    }

    fn update_state(&self, next: NodeState) -> StateUpdate {
        let mut state = self.state.write();
        if next.node_id != self.config.node_id || next.role != self.config.role || next.effective_cap == 0 {
            state.1 = None;
            return StateUpdate::Invalid;
        }
        // A late proxy response or heartbeat must not replace a newer report,
        // refresh its TTL or trip the circuit breaker. Within one millisecond
        // prefer an explicit drain notice over an older readiness prediction.
        if state.1.is_some()
            && (next.timestamp_ms < state.0.timestamp_ms
                || (next.timestamp_ms == state.0.timestamp_ms && state.0.draining && !next.draining))
        {
            return StateUpdate::Stale;
        }
        *state = (next, Some(Instant::now()));
        StateUpdate::Applied
    }

    fn current_state(&self, now: Instant, ttl: Duration) -> Option<NodeState> {
        let state = self.state.read();
        // Use elapsed time on this machine. Cluster clocks need not be synchronized.
        (now.saturating_duration_since(state.1?) <= ttl).then(|| state.0.clone())
    }

    async fn drop_connection(&self) {
        *self.h2_conn.lock().await = None;
    }

    /// Acquire a cloned ready HTTP/2 `SendRequest` (or establish a fresh connection) under the
    /// mutex, releasing the lock BEFORE any response headers are awaited so slow responses never
    /// head-of-line block parallel multiplexed streams.
    async fn acquire_h2_sender(
        &self,
        mtls: Option<&Arc<rustls::ClientConfig>>,
        timeout: Duration,
    ) -> Result<(http2::SendRequest<Full<Bytes>>, bool), String> {
        let mut guard = self.h2_conn.lock().await;
        if let Some(ref sender) = *guard
            && sender.is_ready()
        {
            return Ok((sender.clone(), true));
        }
        *guard = None;
        let sender = connect_h2_peer(&self.config.proxy_url, mtls, timeout).await?;
        *guard = Some(sender.clone());
        Ok((sender, false))
    }

    async fn send_h2(
        &self,
        req: Request<Full<Bytes>>,
        mtls: Option<&Arc<rustls::ClientConfig>>,
        timeout: Duration,
        retry_safe: bool,
    ) -> Result<Response<hyper::body::Incoming>, SendH2Error> {
        let (mut sender, was_cached) = self
            .acquire_h2_sender(mtls, timeout)
            .await
            .map_err(SendH2Error::BeforeSend)?;

        // Wait for stream readiness and enqueue the request strictly OUTSIDE `self.h2_conn` lock!
        if let Err(err) = sender.ready().await {
            self.drop_connection().await;
            if was_cached {
                let (mut fresh, _) = self
                    .acquire_h2_sender(mtls, timeout)
                    .await
                    .map_err(SendH2Error::BeforeSend)?;
                fresh
                    .ready()
                    .await
                    .map_err(|e| SendH2Error::BeforeSend(format!("upstream HTTP/2 not ready: {e}")))?;
                let resp_fut = fresh.send_request(req);
                return await_h2_headers(resp_fut, timeout).await;
            }
            return Err(SendH2Error::BeforeSend(format!(
                "upstream HTTP/2 not ready: {err}"
            )));
        }

        let req_retry_copy = if was_cached { Some(req.clone()) } else { None };
        let resp_fut = sender.send_request(req);

        match await_h2_headers(resp_fut, timeout).await {
            Ok(resp) => Ok(resp),
            Err(err) => {
                let can_retry_cached = was_cached
                    && match &err {
                        SendH2Error::BeforeSend(_) => true,
                        SendH2Error::Indeterminate { .. } => retry_safe,
                    };
                if can_retry_cached
                    && let Some(retry_req) = req_retry_copy
                {
                    self.drop_connection().await;
                    let (mut fresh, _) = self
                        .acquire_h2_sender(mtls, timeout)
                        .await
                        .map_err(SendH2Error::BeforeSend)?;
                    fresh.ready().await.map_err(|e| {
                        SendH2Error::BeforeSend(format!("upstream HTTP/2 not ready: {e}"))
                    })?;
                    let retry_fut = fresh.send_request(retry_req);
                    return await_h2_headers(retry_fut, timeout).await;
                }
                Err(err)
            }
        }
    }
}

async fn await_h2_headers(
    resp_fut: impl std::future::Future<Output = hyper::Result<Response<hyper::body::Incoming>>>,
    timeout: Duration,
) -> Result<Response<hyper::body::Incoming>, SendH2Error> {
    match tokio::time::timeout(timeout, resp_fut).await {
        Ok(Ok(resp)) => Ok(resp),
        Ok(Err(e)) => {
            if e.is_canceled() {
                Err(SendH2Error::BeforeSend(format!(
                    "upstream HTTP/2 canceled before send: {e}"
                )))
            } else {
                Err(SendH2Error::Indeterminate {
                    timed_out: false,
                    message: format!("upstream HTTP/2 send failed: {e}"),
                })
            }
        }
        Err(_) => Err(SendH2Error::Indeterminate {
            timed_out: true,
            message: "upstream proxy request timed out".to_string(),
        }),
    }
}

async fn connect_h2_peer(
    proxy_url: &str,
    mtls: Option<&Arc<rustls::ClientConfig>>,
    timeout: Duration,
) -> Result<http2::SendRequest<Full<Bytes>>, String> {
    let parsed = url::Url::parse(proxy_url)
        .map_err(|e| format!("invalid peer proxy_url '{proxy_url}': {e}"))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| format!("peer proxy_url missing host: '{proxy_url}'"))?
        .to_string();
    let is_https = parsed.scheme().eq_ignore_ascii_case("https");
    let port = parsed.port_or_known_default().unwrap_or(if is_https { 443 } else { 80 });

    let tcp = tokio::time::timeout(timeout, TcpStream::connect((host.as_str(), port)))
        .await
        .map_err(|_| format!("connect to peer {host}:{port} timed out"))?
        .map_err(|e| format!("connect to peer {host}:{port} failed: {e}"))?;
    let _ = tcp.set_nodelay(true);

    if is_https {
        let cfg = mtls
            .cloned()
            .ok_or_else(|| "https peer proxy requires mtls_client_config".to_string())?;
        let connector = TlsConnector::from(cfg);
        let server_name = ServerName::try_from(host.clone())
            .map_err(|e| format!("invalid TLS peer server name '{host}': {e}"))?;
        let tls = tokio::time::timeout(timeout, connector.connect(server_name, tcp))
            .await
            .map_err(|_| format!("TLS handshake to peer {host}:{port} timed out"))?
            .map_err(|e| format!("TLS handshake to peer {host}:{port} failed: {e}"))?;
        let io = TokioIo::new(tls);
        let mut builder = http2::Builder::new(TokioExecutor::new());
        builder
            .timer(TokioTimer::new())
            .initial_stream_window_size(64 * 1024)
            .initial_connection_window_size(256 * 1024)
            .keep_alive_interval(Duration::from_secs(20))
            .keep_alive_timeout(Duration::from_secs(10));
        let (sender, conn) = builder
            .handshake(io)
            .await
            .map_err(|e| format!("HTTP/2 mTLS handshake failed: {e}"))?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Ok(sender)
    } else {
        let io = TokioIo::new(tcp);
        let mut builder = http2::Builder::new(TokioExecutor::new());
        builder
            .timer(TokioTimer::new())
            .initial_stream_window_size(64 * 1024)
            .initial_connection_window_size(256 * 1024)
            .keep_alive_interval(Duration::from_secs(20))
            .keep_alive_timeout(Duration::from_secs(10));
        let (sender, conn) = builder
            .handshake(io)
            .await
            .map_err(|e| format!("HTTP/2 h2c handshake failed: {e}"))?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Ok(sender)
    }
}

struct PeerInflightGuard {
    peer: Arc<PeerEntry>,
    started: Instant,
}

impl Drop for PeerInflightGuard {
    fn drop(&mut self) {
        self.peer.predicted_inflight.fetch_sub(1, Ordering::AcqRel);
        let _ = self.started;
    }
}

/// Snapshot of routing counters & peer health for observability and tests.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerBalancerStatus {
    pub node_id: String,
    pub role: NodeRole,
    pub healthy: bool,
    pub routed_requests: u64,
    /// Historical aggregate, including background health probes.
    pub failed_requests: u64,
    #[serde(default)]
    pub heartbeat_failures: u64,
    #[serde(default)]
    pub proxy_failures: u64,
    pub state: NodeState,
}

/// Selection outcome produced by [`ClusterBalancer::choose_target`].
#[derive(Debug, PartialEq, Eq)]
pub enum RouteDecision {
    Unavailable,
    Local,
    Peer(String),
}

/// Mosetta-aware cluster load balancer implementing:
/// - Write-to-primary affinity (avoids unnecessary `primary -> worker -> primary` SQL round-trips)
/// - Warm-isolate sticky affinity (`load < 75%`, healthy `wal_lag_ms`, low queue wait)
/// - Adaptive weighted least-loaded routing (`effective_cap`, `free_ratio`, EWMA `p95_ms`, `queue_wait_ms`)
/// - Per-peer circuit breaker + automatic transparent failover + slow-start on recovery
/// - Persistent HTTP/2 (`h2c` / mTLS) proxying with zero-buffer SSE streaming & cancellation propagation
pub struct ClusterBalancer {
    config: BalancerConfig,
    local_tracker: Arc<LocalNodeTracker>,
    peers: Vec<Arc<PeerEntry>>,
    peer_routing: RwLock<bool>,
    local_routed: AtomicU64,
    failover_count: AtomicU64,
    heartbeat_client: reqwest::Client,
}

impl ClusterBalancer {
    pub fn new(config: BalancerConfig, local_tracker: Arc<LocalNodeTracker>) -> Arc<Self> {
        let peers = config
            .peers
            .iter()
            .cloned()
            .map(|p| Arc::new(PeerEntry::new(p)))
            .collect();
        let heartbeat_client = reqwest::Client::builder()
            .timeout(config.heartbeat_timeout)
            .connect_timeout(config.heartbeat_timeout)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Arc::new(Self {
            config,
            local_tracker,
            peers,
            peer_routing: RwLock::new(true),
            local_routed: AtomicU64::new(0),
            failover_count: AtomicU64::new(0),
            heartbeat_client,
        })
    }

    pub fn config(&self) -> &BalancerConfig {
        &self.config
    }

    pub fn local_tracker(&self) -> &Arc<LocalNodeTracker> {
        &self.local_tracker
    }

    pub fn local_routed_count(&self) -> u64 {
        self.local_routed.load(Ordering::Relaxed)
    }

    pub fn failover_count(&self) -> u64 {
        self.failover_count.load(Ordering::Relaxed)
    }

    /// Process-local admission for the configured peers. This does not change
    /// heartbeat state, cancel existing responses or bypass readiness checks.
    /// A closed snapshot with zero in flight stays at zero until reopened.
    pub fn set_peer_routing(&self, enabled: bool) -> u32 {
        let mut gate = self.peer_routing.write();
        *gate = enabled;
        self.predicted_inflight_total()
    }

    pub(crate) fn peer_routing(&self) -> (bool, u32) {
        let gate = self.peer_routing.read();
        (*gate, self.predicted_inflight_total())
    }

    /// Total predicted in-flight proxied requests currently reserved across all peers.
    pub fn predicted_inflight_total(&self) -> u32 {
        self.peers
            .iter()
            .map(|p| p.predicted_inflight.load(Ordering::Acquire))
            .sum()
    }

    pub fn peer_statuses(&self) -> Vec<PeerBalancerStatus> {
        let now = Instant::now();
        self.peers
            .iter()
            .map(|p| {
                let heartbeat_failures = p.heartbeat_failures.load(Ordering::Relaxed);
                let proxy_failures = p.proxy_failures.load(Ordering::Relaxed);
                PeerBalancerStatus {
                    node_id: p.config.node_id.clone(),
                    role: p.config.role,
                    healthy: p.is_available(now) && !p.state.read().0.draining,
                    routed_requests: p.routed_requests.load(Ordering::Relaxed),
                    failed_requests: heartbeat_failures.saturating_add(proxy_failures),
                    heartbeat_failures,
                    proxy_failures,
                    state: p.state.read().0.clone(),
                }
            })
            .collect()
    }

    /// Manually update a peer's observed [`NodeState`] (also called automatically by heartbeats and
    /// `X-Mosetta-Node-State` response headers).
    pub fn update_peer_state(&self, node_id: &str, state: NodeState) {
        if let Some(peer) = self.peers.iter().find(|p| p.config.node_id == node_id) {
            peer.update_state(state);
        }
    }

    /// Run one passive heartbeat round across all peers, refreshing `NodeState` and circuit state.
    pub async fn poll_heartbeats_once(&self) {
        futures::future::join_all(self.peers.iter().map(|peer| async move {
            let url = format!(
                "{}{}",
                peer.config.internal_url.trim_end_matches('/'),
                CLUSTER_STATE_PATH
            );
            if let Ok(resp) = self.heartbeat_client.get(&url).send().await
                && resp.status().is_success()
                && let Ok(bytes) = resp.bytes().await
                && let Ok(state) = serde_json::from_slice::<NodeState>(&bytes)
            {
                match peer.update_state(state) {
                    StateUpdate::Applied => return peer.record_success(Instant::now()),
                    StateUpdate::Stale => return,
                    StateUpdate::Invalid => {}
                }
            }
            peer.record_failure(
                PeerFailure::Heartbeat,
                Instant::now(),
                self.config.cb_failure_threshold,
                self.config.cb_open_duration,
            );
        })).await;
    }

    /// Spawn the background passive heartbeat loop (every `250-500ms` by default) until `shutdown`.
    pub fn spawn_heartbeat_loop(
        self: &Arc<Self>,
        shutdown: CancellationToken,
    ) -> tokio::task::JoinHandle<()> {
        let bal = self.clone();
        let interval = self
            .config
            .heartbeat_interval
            .max(Duration::from_millis(50));
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = ticker.tick() => {
                        bal.poll_heartbeats_once().await;
                    }
                }
            }
        })
    }

    /// Select a compatible target, or fail closed when no valid writer or reader is available.
    pub fn choose_target(
        &self,
        intent: RequestIntent,
        policy: ContextPolicy,
        tenant_key: &str,
        project_id: Option<&str>,
        local_state: &NodeState,
        excluded_peers: &[String],
    ) -> RouteDecision {
        self.select_target(
            intent,
            policy,
            tenant_key,
            project_id,
            local_state,
            excluded_peers,
            *self.peer_routing.read(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn select_target(
        &self,
        intent: RequestIntent,
        policy: ContextPolicy,
        tenant_key: &str,
        project_id: Option<&str>,
        local_state: &NodeState,
        excluded_peers: &[String],
        routing_enabled: bool,
    ) -> RouteDecision {
        let peers = if routing_enabled {
            self.peers.as_slice()
        } else {
            &[]
        };
        let now = Instant::now();
        let ttl = self.config.heartbeat_interval.saturating_mul(3)
            .saturating_add(self.config.heartbeat_timeout);
        // Never promote a worker to a writer when the primary is unhealthy. The
        // same filters apply on retries, including when only one peer remains.
        let mut candidates = Vec::with_capacity(peers.len() + 1);
        if self.config.local_role != NodeRole::Edge {
            candidates.push((true, local_state.clone(), local_state.inflight, 1.0));
        }
        for peer in peers {
            if peer.config.role == NodeRole::Edge
                || excluded_peers.contains(&peer.config.node_id)
                || !peer.is_available(now)
            {
                continue;
            }
            let Some(st) = peer.current_state(now, ttl) else {
                continue;
            };
            if st.routing_revision != local_state.routing_revision {
                continue;
            }
            let pred = peer.predicted_inflight.load(Ordering::Acquire);
            let ss = peer.slow_start_weight(now, self.config.slow_start_duration);
            candidates.push((false, st, pred, ss));
        }

        // Compare positions, not just the presence of nonzero journal entries.
        // An independent edge can also see primary positions via its heartbeat.
        let primary = candidates.iter().find(|(_, st, _, _)| st.role == NodeRole::Primary);
        if primary.is_none() && self.peers.iter().any(|p| p.config.role == NodeRole::Primary) {
            // An edge configured to follow a primary cannot validate a read
            // against an expired or excluded writer's replication positions.
            return RouteDecision::Unavailable;
        }
        let app_ns = project_id.map(|pid| format!("app_{pid}"));
        let required = |name: &str| {
            let (_, writer, _, _) = primary?;
            Some((*writer.db_lsns.get(name)?, writer.generation(name)))
        };
        let registry = required("registry");
        let app = app_ns.as_deref().and_then(required);
        // Zero is a real LSN. Generation zero indicates an unopened writer.
        // An old heartbeat without generations cannot satisfy a versioned writer.
        let caught_up = |st: &NodeState, name: &str, position: Option<(u64, Option<u64>)>| {
            position.is_none_or(|(lsn, generation)| {
                generation != Some(0)
                    && st.generation(name) == generation
                    && st.db_lsns.get(name).is_some_and(|applied| *applied >= lsn)
            })
        };
        candidates.retain(|(_, st, _, _)| {
            if st.draining {
                return false;
            }
            st.role == NodeRole::Primary
                || (intent == RequestIntent::Read
                    && st.storage_ready
                    && st.replication_synced
                    && st.wal_lag_ms <= self.config.max_wal_lag_ms
                    && caught_up(st, "registry", registry)
                    && app_ns.as_deref().is_none_or(|ns| caught_up(st, ns, app)))
        });
        if candidates.is_empty() {
            return RouteDecision::Unavailable;
        }

        // Compute best baseline p95 across healthy candidates
        let best_p95 = candidates
            .iter()
            .map(|(_, st, _, _)| st.ewma_p95_ms.max(0.5))
            .fold(f64::INFINITY, f64::min)
            .max(1.0);

        // 2. Warm-isolate sticky affinity for Reads/SSR (if load < 75%, healthy WAL lag, and not write-stalled)
        let mut best_warm: Option<(bool, String, f64)> = None;
        for (is_local, st, pred, ss) in &candidates {
            if policy == ContextPolicy::Isolated || !st.has_warm_tenant(tenant_key, project_id) {
                continue;
            }
            let eff_inflight = st.inflight.max(*pred) as f64;
            let load_ratio = eff_inflight / (st.effective_cap.max(1) as f64);
            let p95_ok = st.ewma_p95_ms
                <= best_p95 * self.config.warm_affinity_max_p95_ratio + 5.0;
            if load_ratio < self.config.warm_affinity_max_load
                && st.wal_lag_ms <= self.config.max_wal_lag_ms
                && st.replication_synced
                && !st.backup_active
                && st.queue_wait_ms <= self.config.warm_affinity_max_queue_wait_ms
                && p95_ok
            {
                let sc = self.score_candidate(st, *pred, *ss);
                let replace = match &best_warm {
                    None => true,
                    Some((_, _, best_sc)) => sc > *best_sc,
                };
                if replace {
                    best_warm = Some((*is_local, st.node_id.clone(), sc));
                }
            }
        }
        if let Some((is_local, node_id, _)) = best_warm {
            return if is_local {
                RouteDecision::Local
            } else {
                RouteDecision::Peer(node_id)
            };
        }

        // 3. Adaptive Weighted Least-Loaded across all healthy candidates
        let mut best: Option<(bool, String, f64)> = None;
        for (is_local, st, pred, ss) in &candidates {
            let sc = self.score_candidate(st, *pred, *ss);
            let replace = match &best {
                None => true,
                Some((_, _, best_sc)) => sc > *best_sc,
            };
            if replace {
                best = Some((*is_local, st.node_id.clone(), sc));
            }
        }
        match best {
            Some((true, _, _)) | None => RouteDecision::Local,
            Some((false, node_id, _)) => RouteDecision::Peer(node_id),
        }
    }

    fn score_candidate(&self, state: &NodeState, predicted_inflight: u32, slow_start: f64) -> f64 {
        let cap = state.effective_cap.max(1) as f64;
        let inflight = state.inflight.max(predicted_inflight) as f64;
        let free = (cap - inflight).max(0.0);
        let free_ratio = free / cap;
        let latency_penalty = 1.0
            + (state.ewma_p95_ms.max(0.0) / 15.0)
            + (state.queue_wait_ms.max(0.0) / 8.0)
            + if state.backup_active { 3.0 } else { 0.0 };
        let lag_penalty = if state.wal_lag_ms > self.config.max_wal_lag_ms {
            10.0
        } else {
            1.0 + (state.wal_lag_ms as f64 / 1000.0)
        };
        (free.max(0.05) * (0.25 + free_ratio) * slow_start) / (latency_penalty * lag_penalty)
    }

    pub fn record_local_dispatch(&self) {
        self.local_routed.fetch_add(1, Ordering::Relaxed);
    }

    /// Forward a request to the chosen peer over persistent HTTP/2 (`h2c` / mTLS) with zero-buffer
    /// response streaming (`IngressBody::ProxyStream`) and passive `X-Mosetta-Node-State` ingestion.
    ///
    /// Returns:
    /// - `Ok(Some(response))` if proxied cleanly to a peer
    /// - `Ok(None)` if routing chose `Local` (or failed over to `Local` after peer failure)
    #[allow(clippy::too_many_arguments)]
    pub async fn try_route_to_peer(
        &self,
        intent: RequestIntent,
        policy: ContextPolicy,
        tenant_key: &str,
        project_id: Option<&str>,
        local_state: &NodeState,
        method: &Method,
        host: &str,
        path_and_query: &str,
        headers: &HeaderMap,
        client_ip: &str,
        trace_id: &str,
        body: Bytes,
    ) -> Option<Response<IngressBody>> {
        let mut excluded: Vec<String> = Vec::new();
        let max_attempts = self.peers.len().saturating_add(1);
        let retry_safe = is_retry_safe_request(method, headers);

        for attempt in 0..max_attempts {
            // Selection and reservation are one admission operation. A close
            // cannot report zero while a selected request is about to reserve.
            // Release the lock before any I/O. The guard follows the body.
            let (peer_id, peer, guard) = {
                let gate = self.peer_routing.read();
                let decision = self.select_target(
                    intent,
                    policy,
                    tenant_key,
                    project_id,
                    local_state,
                    &excluded,
                    *gate,
                );
                let peer_id = match decision {
                    RouteDecision::Unavailable => return Some(bad_gateway_response()),
                    RouteDecision::Local => {
                        self.record_local_dispatch();
                        return None;
                    }
                    RouteDecision::Peer(id) => id,
                };
                let Some(peer) = self.peers.iter().find(|p| p.config.node_id == peer_id) else {
                    return Some(bad_gateway_response());
                };
                peer.predicted_inflight.fetch_add(1, Ordering::AcqRel);
                let guard = PeerInflightGuard {
                    peer: peer.clone(),
                    started: Instant::now(),
                };
                (peer_id, peer, guard)
            };

            let req = match build_proxy_request(
                method,
                host,
                path_and_query,
                headers,
                client_ip,
                trace_id,
                &self.config.local_node_id,
                local_state.routing_revision.as_deref()
                    .map(|r| route_revision(r, tenant_key, project_id))
                    .as_deref(),
                body.clone(),
            ) {
                Ok(r) => r,
                Err(_) => {
                    drop(guard);
                    return Some(bad_gateway_response());
                }
            };

            match peer
                .send_h2(
                    req,
                    self.config.mtls_client_config.as_ref(),
                    self.config.proxy_timeout,
                    retry_safe,
                )
                .await
            {
                Ok(upstream_resp) => {
                    let now = Instant::now();
                    peer.record_success(now);
                    peer.routed_requests.fetch_add(1, Ordering::Relaxed);

                    let (mut parts, incoming) = upstream_resp.into_parts();
                    if let Some(raw_state) = parts
                        .headers
                        .remove(HEADER_NODE_STATE)
                        .and_then(|v| v.to_str().ok().map(str::to_string))
                        && let Some(parsed_state) = NodeState::decode_header(&raw_state)
                    {
                        peer.update_state(parsed_state);
                    }
                    // Only a pre-dispatch refusal is eligible. A real application
                    // 503 is passed through. This path never retries a mutation.
                    if parts.headers.remove(HEADER_ROUTE_DECLINED).is_some()
                        && parts.status == StatusCode::SERVICE_UNAVAILABLE
                        && intent == RequestIntent::Read
                        && matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
                    {
                        self.failover_count.fetch_add(1, Ordering::Relaxed);
                        excluded.push(peer_id);
                        continue;
                    }
                    // Strip hop-by-hop headers before returning to external client
                    parts.headers.remove(http::header::CONNECTION);
                    parts.headers.remove(http::header::TRANSFER_ENCODING);

                    let body = IngressBody::from_proxy_stream(incoming, Some(Box::new(guard)));
                    return Some(Response::from_parts(parts, body));
                }
                Err(err) => {
                    let now = Instant::now();
                    let (allow_failover, timed_out, err_msg) = match err {
                        SendH2Error::BeforeSend(msg) => (true, false, msg),
                        SendH2Error::Indeterminate { timed_out, message } => {
                            (retry_safe, timed_out, message)
                        }
                    };
                    tracing::warn!(
                        peer = %peer.config.node_id,
                        attempt,
                        retry_safe,
                        allow_failover,
                        error = %err_msg,
                        "cluster proxy failed"
                    );
                    drop(guard);
                    peer.drop_connection().await;
                    peer.record_failure(
                        PeerFailure::Proxy,
                        now,
                        self.config.cb_failure_threshold,
                        self.config.cb_open_duration,
                    );
                    if !allow_failover {
                        // Never silently retry a non-idempotent mutation after indeterminate outcome!
                        return Some(if timed_out {
                            gateway_timeout_response()
                        } else {
                            bad_gateway_response()
                        });
                    }
                    self.failover_count.fetch_add(1, Ordering::Relaxed);
                    excluded.push(peer_id);
                }
            }
        }

        // Local execution is permitted only by the selection above.
        Some(bad_gateway_response())
    }
}

#[allow(clippy::too_many_arguments)]
fn build_proxy_request(
    method: &Method,
    host: &str,
    path_and_query: &str,
    orig_headers: &HeaderMap,
    client_ip: &str,
    trace_id: &str,
    from_node_id: &str,
    revision: Option<&str>,
    body: Bytes,
) -> Result<Request<Full<Bytes>>, http::Error> {
    let uri = format!("http://{host}{path_and_query}");
    let mut builder = Request::builder()
        .method(method.clone())
        .version(Version::HTTP_2)
        .uri(uri);

    if let Some(headers) = builder.headers_mut() {
        for (name, val) in orig_headers {
            // Strip HTTP/1.1 hop-by-hop headers forbidden in HTTP/2
            if name == http::header::HOST
                || name == http::header::CONNECTION
                || name == http::header::TRANSFER_ENCODING
                || name == http::header::UPGRADE
                || name.as_str().eq_ignore_ascii_case("keep-alive")
                || name.as_str().eq_ignore_ascii_case("proxy-connection")
                || name.as_str().eq_ignore_ascii_case(HEADER_PROXY_HOP)
                || name.as_str().eq_ignore_ascii_case(HEADER_ROUTE_DECLINED)
                || name.as_str().eq_ignore_ascii_case(HEADER_ROUTE_REVISION)
                || name.as_str().eq_ignore_ascii_case(HEADER_NODE_STATE)
                || name.as_str().eq_ignore_ascii_case("x-mosetta-priority")
            {
                continue;
            }
            headers.append(name.clone(), val.clone());
        }
        if let Ok(v) = HeaderValue::from_str(client_ip) {
            headers.insert(HeaderName::from_static("x-real-ip"), v);
        }
        if let Ok(v) = HeaderValue::from_str(trace_id) {
            headers.insert(HeaderName::from_static("x-mosetta-trace-id"), v);
        }
        if let Some(revision) = revision {
            headers.insert(HEADER_ROUTE_REVISION, HeaderValue::from_str(revision)?);
        }
        if let Ok(v) = HeaderValue::from_str(from_node_id) {
            headers.insert(HeaderName::from_static(HEADER_PROXY_HOP), v);
        }
    }

    builder.body(Full::new(body))
}

/// Build an internal `502 Bad Gateway` response if an `Edge`-only node has zero healthy backends
/// or a non-idempotent proxied request fails with an indeterminate outcome.
pub fn bad_gateway_response() -> Response<IngressBody> {
    Response::builder()
        .status(StatusCode::BAD_GATEWAY)
        .body(IngressBody::from_bytes("Bad Gateway"))
        .unwrap()
}

/// Build an internal `504 Gateway Timeout` response for a timed-out non-idempotent proxied request.
pub fn gateway_timeout_response() -> Response<IngressBody> {
    Response::builder()
        .status(StatusCode::GATEWAY_TIMEOUT)
        .body(IngressBody::from_bytes("Gateway Timeout"))
        .unwrap()
}

fn epoch_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peer_routing_start_closed_filters_all_peers_and_reopening_preserves_ttl() {
        let local = LocalNodeTracker::new("primary", NodeRole::Primary, Some(1), 1.0);
        let config = BalancerConfig {
            peers: ["first", "second"]
                .into_iter()
                .map(|id| PeerNodeConfig {
                    node_id: id.into(),
                    role: NodeRole::Worker,
                    proxy_url: String::new(),
                    internal_url: String::new(),
                    effective_cap_hint: 64,
                })
                .collect(),
            ..Default::default()
        };
        let bal = ClusterBalancer::new(config, local.clone());
        assert_eq!(bal.set_peer_routing(false), 0);
        let report = |id: &str| {
            LocalNodeTracker::new(id, NodeRole::Worker, Some(64), 1.0).snapshot(Vec::new())
        };
        let select = || {
            bal.choose_target(
                RequestIntent::Read,
                ContextPolicy::Isolated,
                "site",
                None,
                &local.snapshot(Vec::new()),
                &[],
            )
        };
        for peer in &bal.peers {
            let id = &peer.config.node_id;
            bal.update_peer_state(id, report(id));
            assert_eq!(select(), RouteDecision::Local);
            peer.state.write().1 = Some(Instant::now() - Duration::from_secs(10));
        }
        assert_eq!(bal.set_peer_routing(true), 0);
        assert_eq!(select(), RouteDecision::Local);
        bal.update_peer_state("second", report("second"));
        assert_eq!(select(), RouteDecision::Peer("second".into()));
        bal.set_peer_routing(false);
        local.begin_drain();
        assert_eq!(select(), RouteDecision::Unavailable);
    }

    #[tokio::test]
    async fn peer_failures_distinguish_health_checks_from_proxy_attempts() {
        let local = LocalNodeTracker::new("primary", NodeRole::Primary, Some(1), 1.0);
        let config = BalancerConfig {
            peers: vec![PeerNodeConfig {
                node_id: "worker".into(),
                role: NodeRole::Worker,
                proxy_url: String::new(),
                internal_url: String::new(),
                effective_cap_hint: 1,
            }],
            ..Default::default()
        };
        let bal = ClusterBalancer::new(config, local);
        // A missing internal URL fails locally, without any client traffic.
        bal.poll_heartbeats_once().await;
        let first = &bal.peer_statuses()[0];
        assert_eq!(
            (
                first.heartbeat_failures,
                first.proxy_failures,
                first.failed_requests
            ),
            (1, 0, 1)
        );
        bal.peers[0].record_failure(
            PeerFailure::Proxy,
            Instant::now(),
            2,
            Duration::from_secs(1),
        );
        let mut wire = serde_json::to_value(&bal.peer_statuses()[0]).unwrap();
        assert_eq!(wire["heartbeatFailures"], 1);
        assert_eq!(wire["proxyFailures"], 1);
        assert_eq!(wire["failedRequests"], 2);
        assert_eq!(wire["routedRequests"], 0);
        let fields = wire.as_object_mut().unwrap();
        fields.remove("proxyFailures");
        fields.remove("heartbeatFailures");
        let legacy: PeerBalancerStatus = serde_json::from_value(wire).unwrap();
        assert_eq!(
            (
                legacy.failed_requests,
                legacy.proxy_failures,
                legacy.heartbeat_failures
            ),
            (2, 0, 0)
        );
    }

    #[test]
    fn late_heartbeat_is_neither_a_failure_nor_a_recovery() {
        let peer = PeerEntry::new(PeerNodeConfig {
            node_id: "reader".into(),
            role: NodeRole::Worker,
            proxy_url: String::new(),
            internal_url: String::new(),
            effective_cap_hint: 1,
        });
        let mut report = LocalNodeTracker::new("reader", NodeRole::Worker, Some(1), 1.0)
            .snapshot(Vec::new());
        report.draining = true;
        assert_eq!(peer.update_state(report.clone()), StateUpdate::Applied);
        let observed = peer.state.read().1;
        report.draining = false;
        assert_eq!(peer.update_state(report.clone()), StateUpdate::Stale);
        report.timestamp_ms -= 1;
        assert_eq!(peer.update_state(report.clone()), StateUpdate::Stale);
        assert!(peer.state.read().0.draining);
        assert_eq!(peer.state.read().1, observed);
        report.timestamp_ms += 2;
        assert_eq!(peer.update_state(report), StateUpdate::Applied);
        assert!(!peer.state.read().0.draining);
    }
}
