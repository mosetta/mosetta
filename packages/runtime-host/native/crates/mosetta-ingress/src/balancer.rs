use crate::body::IngressBody;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use http::header::{HeaderName, HeaderValue};
use http::{HeaderMap, Method, Request, Response, StatusCode, Version};
use http_body_util::Full;
use hyper::client::conn::http2;
use hyper_util::rt::{TokioExecutor, TokioIo};
use parking_lot::{Mutex, RwLock};
use rustls::pki_types::ServerName;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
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
/// Optional client/caller hint (`"read"` | `"write"`) for POST `ServerAction` intent.
pub const HEADER_ACTION_INTENT: &str = "x-mosetta-action-intent";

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
    pub backup_active: bool,
    pub timestamp_ms: u64,
}

impl NodeState {
    pub fn load_ratio(&self) -> f64 {
        (self.inflight as f64) / (self.effective_cap.max(1) as f64)
    }

    pub fn has_warm_tenant(&self, tenant_key: &str, project_id: Option<&str>) -> bool {
        self.warm_tenants.iter().any(|k| {
            k == tenant_key
                || project_id
                    .map(|pid| k == pid || k.starts_with(&format!("prj:{pid}:")))
                    .unwrap_or(false)
        })
    }

    pub fn encode_header(&self) -> Option<String> {
        let bytes = serde_json::to_vec(self).ok()?;
        Some(URL_SAFE_NO_PAD.encode(bytes))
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

/// Live local telemetry tracker embedded in `IngressState`.
pub struct LocalNodeTracker {
    node_id: String,
    role: NodeRole,
    effective_cap: u32,
    inflight: AtomicU32,
    latency: Mutex<LatencyWindow>,
    queue_wait_ms: Mutex<f64>,
    wal_lag_ms: AtomicU64,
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

    pub fn set_backup_active(&self, active: bool) {
        self.backup_active.store(active, Ordering::Relaxed);
    }

    pub fn snapshot(&self, warm_tenants: Vec<String>) -> NodeState {
        let inflight = self.inflight.load(Ordering::Acquire);
        let cap = self.effective_cap.max(1);
        let free_ratio = ((cap.saturating_sub(inflight)) as f64) / (cap as f64);
        NodeState {
            node_id: self.node_id.clone(),
            role: self.role,
            effective_cap: cap,
            inflight,
            free_ratio,
            queue_wait_ms: *self.queue_wait_ms.lock(),
            ewma_p95_ms: self.latency.lock().ewma_p95_ms(),
            warm_tenants,
            wal_lag_ms: self.wal_lag_ms.load(Ordering::Relaxed),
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
pub fn classify_request_intent(method: &Method, path: &str, headers: &HeaderMap) -> RequestIntent {
    if let Some(intent) = headers
        .get(HEADER_ACTION_INTENT)
        .and_then(|v| v.to_str().ok())
    {
        if intent.eq_ignore_ascii_case("read") {
            return RequestIntent::Read;
        }
        if intent.eq_ignore_ascii_case("write") {
            return RequestIntent::Write;
        }
    }
    match *method {
        Method::GET | Method::HEAD | Method::OPTIONS => RequestIntent::Read,
        Method::PUT | Method::PATCH | Method::DELETE => RequestIntent::Write,
        Method::POST => {
            // `POST /v1/...` and mutating POST actions route preferentially to primary
            let _ = path;
            RequestIntent::Write
        }
        _ => RequestIntent::Write,
    }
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
    last_heartbeat_ok: Option<Instant>,
}

struct PeerEntry {
    config: PeerNodeConfig,
    state: RwLock<NodeState>,
    predicted_inflight: AtomicU32,
    health: Mutex<PeerHealth>,
    h2_conn: tokio::sync::Mutex<Option<http2::SendRequest<Full<Bytes>>>>,
    routed_requests: AtomicU64,
    failed_requests: AtomicU64,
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
            wal_lag_ms: 0,
            backup_active: false,
            timestamp_ms: epoch_millis(),
        };
        Self {
            config,
            state: RwLock::new(initial),
            predicted_inflight: AtomicU32::new(0),
            health: Mutex::new(PeerHealth {
                circuit: CircuitState::Closed,
                consecutive_failures: 0,
                recovered_at: None,
                last_heartbeat_ok: None,
            }),
            h2_conn: tokio::sync::Mutex::new(None),
            routed_requests: AtomicU64::new(0),
            failed_requests: AtomicU64::new(0),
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
        h.last_heartbeat_ok = Some(now);
        if was_degraded {
            h.recovered_at = Some(now);
        }
    }

    fn record_failure(&self, now: Instant, threshold: u32, open_duration: Duration) {
        self.failed_requests.fetch_add(1, Ordering::Relaxed);
        let mut h = self.health.lock();
        h.consecutive_failures = h.consecutive_failures.saturating_add(1);
        if h.consecutive_failures >= threshold.max(1) || matches!(h.circuit, CircuitState::HalfOpen)
        {
            h.circuit = CircuitState::Open(now + open_duration);
        }
    }

    fn update_state(&self, next: NodeState) {
        *self.state.write() = next;
    }

    async fn drop_connection(&self) {
        *self.h2_conn.lock().await = None;
    }

    async fn send_h2(
        &self,
        req: Request<Full<Bytes>>,
        mtls: Option<&Arc<rustls::ClientConfig>>,
        timeout: Duration,
    ) -> Result<Response<hyper::body::Incoming>, String> {
        let mut guard = self.h2_conn.lock().await;
        if let Some(ref mut sender) = *guard
            && sender.is_ready()
            && let Ok(Ok(resp)) = tokio::time::timeout(timeout, sender.send_request(req.clone())).await
        {
            return Ok(resp);
        }

        // Open a fresh persistent HTTP/2 connection (`h2c` or mTLS `h2`)
        *guard = None;
        let mut sender = connect_h2_peer(&self.config.proxy_url, mtls, timeout).await?;
        let resp = tokio::time::timeout(timeout, sender.send_request(req))
            .await
            .map_err(|_| "upstream proxy request timed out".to_string())?
            .map_err(|e| format!("upstream HTTP/2 send failed: {e}"))?;
        *guard = Some(sender);
        Ok(resp)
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
        let (sender, conn) = http2::Builder::new(TokioExecutor::new())
            .handshake(io)
            .await
            .map_err(|e| format!("HTTP/2 mTLS handshake failed: {e}"))?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Ok(sender)
    } else {
        let io = TokioIo::new(tcp);
        let (sender, conn) = http2::Builder::new(TokioExecutor::new())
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
    pub failed_requests: u64,
    pub state: NodeState,
}

/// Selection outcome produced by [`ClusterBalancer::choose_target`].
pub enum RouteDecision {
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

    pub fn peer_statuses(&self) -> Vec<PeerBalancerStatus> {
        let now = Instant::now();
        self.peers
            .iter()
            .map(|p| PeerBalancerStatus {
                node_id: p.config.node_id.clone(),
                role: p.config.role,
                healthy: p.is_available(now),
                routed_requests: p.routed_requests.load(Ordering::Relaxed),
                failed_requests: p.failed_requests.load(Ordering::Relaxed),
                state: p.state.read().clone(),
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
        let now = Instant::now();
        for peer in &self.peers {
            let url = format!(
                "{}{}",
                peer.config.internal_url.trim_end_matches('/'),
                CLUSTER_STATE_PATH
            );
            match self.heartbeat_client.get(&url).send().await {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(bytes) = resp.bytes().await
                        && let Ok(state) = serde_json::from_slice::<NodeState>(&bytes)
                    {
                        peer.update_state(state);
                        peer.record_success(now);
                    }
                }
                _ => {
                    peer.record_failure(
                        now,
                        self.config.cb_failure_threshold,
                        self.config.cb_open_duration,
                    );
                }
            }
        }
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

    /// Select the optimal target node (`Local` or `Peer(node_id)`) for a dynamic request.
    pub fn choose_target(
        &self,
        intent: RequestIntent,
        tenant_key: &str,
        project_id: Option<&str>,
        local_state: &NodeState,
        excluded_peers: &[String],
    ) -> RouteDecision {
        let now = Instant::now();
        if self.peers.is_empty() {
            return RouteDecision::Local;
        }

        // Collect all healthy candidates: `(is_local, node_id, role, state, predicted_inflight, slow_start)`
        let mut candidates: Vec<(bool, String, NodeRole, NodeState, u32, f64)> = Vec::new();
        if self.config.local_role != NodeRole::Edge {
            candidates.push((
                true,
                local_state.node_id.clone(),
                local_state.role,
                local_state.clone(),
                local_state.inflight,
                1.0,
            ));
        }

        for peer in &self.peers {
            if excluded_peers.iter().any(|ex| ex == &peer.config.node_id) {
                continue;
            }
            if !peer.is_available(now) {
                continue;
            }
            let st = peer.state.read().clone();
            let pred = peer.predicted_inflight.load(Ordering::Acquire);
            let ss = peer.slow_start_weight(now, self.config.slow_start_duration);
            candidates.push((false, peer.config.node_id.clone(), peer.config.role, st, pred, ss));
        }

        if candidates.is_empty() {
            return RouteDecision::Local;
        }

        // 1. Write-to-primary affinity: SQL writes / mutating actions always prefer Primary
        if intent == RequestIntent::Write {
            let mut primary_candidates: Vec<_> = candidates
                .iter()
                .filter(|(_, _, role, _, _, _)| *role == NodeRole::Primary)
                .collect();
            if !primary_candidates.is_empty() {
                primary_candidates.sort_by(|a, b| {
                    let sa = self.score_candidate(&a.3, a.4, a.5);
                    let sb = self.score_candidate(&b.3, b.4, b.5);
                    sb.total_cmp(&sa)
                });
                let winner = primary_candidates[0];
                return if winner.0 {
                    RouteDecision::Local
                } else {
                    RouteDecision::Peer(winner.1.clone())
                };
            }
        }

        // Compute best baseline p95 across healthy candidates
        let best_p95 = candidates
            .iter()
            .map(|(_, _, _, st, _, _)| st.ewma_p95_ms.max(0.5))
            .fold(f64::INFINITY, f64::min)
            .max(1.0);

        // 2. Warm-isolate sticky affinity for Reads/SSR (if load < 75%, healthy WAL lag, and not write-stalled)
        let mut best_warm: Option<(bool, String, f64)> = None;
        for (is_local, node_id, _, st, pred, ss) in &candidates {
            if !st.has_warm_tenant(tenant_key, project_id) {
                continue;
            }
            let eff_inflight = st.inflight.max(*pred) as f64;
            let load_ratio = eff_inflight / (st.effective_cap.max(1) as f64);
            let p95_ok = st.ewma_p95_ms
                <= best_p95 * self.config.warm_affinity_max_p95_ratio + 5.0;
            if load_ratio < self.config.warm_affinity_max_load
                && st.wal_lag_ms <= self.config.max_wal_lag_ms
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
                    best_warm = Some((*is_local, node_id.clone(), sc));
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
        for (is_local, node_id, _, st, pred, ss) in &candidates {
            let sc = self.score_candidate(st, *pred, *ss);
            let replace = match &best {
                None => true,
                Some((_, _, best_sc)) => sc > *best_sc,
            };
            if replace {
                best = Some((*is_local, node_id.clone(), sc));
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

        for attempt in 0..max_attempts {
            let decision =
                self.choose_target(intent, tenant_key, project_id, local_state, &excluded);
            let peer_id = match decision {
                RouteDecision::Local => {
                    self.record_local_dispatch();
                    return None;
                }
                RouteDecision::Peer(id) => id,
            };

            let Some(peer) = self.peers.iter().find(|p| p.config.node_id == peer_id) else {
                self.record_local_dispatch();
                return None;
            };

            // Reserve predicted inflight immediately to prevent herding across concurrent arrivals
            peer.predicted_inflight.fetch_add(1, Ordering::AcqRel);
            let guard = PeerInflightGuard {
                peer: peer.clone(),
                started: Instant::now(),
            };

            let req = match build_proxy_request(
                method,
                host,
                path_and_query,
                headers,
                client_ip,
                trace_id,
                &self.config.local_node_id,
                body.clone(),
            ) {
                Ok(r) => r,
                Err(_) => {
                    drop(guard);
                    self.record_local_dispatch();
                    return None;
                }
            };

            match peer
                .send_h2(
                    req,
                    self.config.mtls_client_config.as_ref(),
                    self.config.proxy_timeout,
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
                    // Strip hop-by-hop headers before returning to external client
                    parts.headers.remove(http::header::CONNECTION);
                    parts.headers.remove(http::header::TRANSFER_ENCODING);

                    let body = IngressBody::from_proxy_stream(incoming, Some(Box::new(guard)));
                    return Some(Response::from_parts(parts, body));
                }
                Err(err) => {
                    let now = Instant::now();
                    tracing::warn!(
                        peer = %peer.config.node_id,
                        attempt,
                        error = %err,
                        "cluster proxy failed; triggering automatic failover"
                    );
                    drop(guard);
                    peer.drop_connection().await;
                    peer.record_failure(
                        now,
                        self.config.cb_failure_threshold,
                        self.config.cb_open_duration,
                    );
                    self.failover_count.fetch_add(1, Ordering::Relaxed);
                    excluded.push(peer_id);
                }
            }
        }

        // All peers failed -> fail over locally so client observes 0 errors!
        self.record_local_dispatch();
        None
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
        if let Ok(v) = HeaderValue::from_str(from_node_id) {
            headers.insert(HeaderName::from_static(HEADER_PROXY_HOP), v);
        }
    }

    builder.body(Full::new(body))
}

/// Build an internal `502 Bad Gateway` response if an `Edge`-only node has zero healthy backends.
pub fn bad_gateway_response() -> Response<IngressBody> {
    Response::builder()
        .status(StatusCode::BAD_GATEWAY)
        .body(IngressBody::from_bytes("Bad Gateway"))
        .unwrap()
}

fn epoch_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
