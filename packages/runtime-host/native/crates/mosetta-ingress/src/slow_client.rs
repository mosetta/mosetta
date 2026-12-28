//! Slow-client protection for `mosetta-ingress` (PM-0185):
//!
//! - Separate resource budgets per **connection**, trusted **owner/project**, and **node**.
//! - Bounded request-body buffering with idle read timeouts (`408 Request Timeout`) and
//!   per-owner/per-node overload protection (`429 Too Many Requests` / `503 Service Unavailable`).
//! - Client response write-idle detection for both HTTP/1.1 (`IdleTimeoutIo` + body watchdog)
//!   and multiplexed HTTP/2 (`StreamCancelExecutor` + per-stream body watchdog) that cancels
//!   only stalled consumers without ever disconnecting live idle SSE streams.
//!
//! Strictly zero dependencies on `v8`.

use crate::registry::SystemRole;
use bytes::Bytes;
use http::StatusCode;
use http_body::{Body, Frame, SizeHint};
use hyper::body::Incoming;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, AtomicUsize, Ordering};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

/// Maximum slice size yielded per `Full` body frame so large buffered responses
/// respect HTTP/2 flow-control windows and surface stalled readers promptly.
pub(crate) const MAX_FULL_FRAME_BYTES: usize = 16 * 1024;

/// Configuration for slow HTTP client protection on public listeners and proxy paths.
#[derive(Debug, Clone)]
pub struct SlowClientConfig {
    /// Maximum concurrent accepted public TCP/TLS connections per node (default: `2048`).
    pub max_connections: usize,
    /// Maximum concurrent HTTP/2 streams per connection (default: `128`).
    pub max_h2_concurrent_streams: u32,
    /// Initial HTTP/2 per-stream receive flow-control window in bytes (default: `64 KiB`).
    pub h2_initial_stream_window_size: u32,
    /// Initial HTTP/2 per-connection receive flow-control window in bytes (default: `256 KiB`).
    pub h2_initial_connection_window_size: u32,
    /// Maximum time allowed for completing a TLS handshake (default: `10s`).
    pub tls_handshake_timeout: Duration,
    /// Maximum time allowed for reading HTTP/1.1 request headers (default: `10s`).
    pub header_read_timeout: Duration,
    /// Optional HTTP/2 keep-alive PING interval (default: `Some(20s)`).
    pub http2_keep_alive_interval: Option<Duration>,
    /// HTTP/2 keep-alive PONG timeout (default: `10s`).
    pub http2_keep_alive_timeout: Duration,
    /// Maximum idle gap between incoming request body chunks (default: `15s`).
    pub body_read_idle_timeout: Duration,
    /// Maximum idle duration while response data is ready and the client makes zero read progress
    /// (default: `15s`). Disarmed while waiting for a live SSE producer.
    pub response_write_idle_timeout: Duration,
    /// Maximum concurrent in-flight request-body uploads across the node (default: `256`).
    pub max_node_inflight_uploads: usize,
    /// Maximum concurrent in-flight request-body uploads per trusted owner/project (default: `32`).
    pub max_project_inflight_uploads: usize,
    /// Maximum total buffered in-flight request/proxy body bytes across the node (default: `64 MiB`).
    pub max_node_body_buffer_bytes: usize,
    /// Maximum total buffered in-flight request/proxy body bytes per trusted owner/project (default: `16 MiB`).
    pub max_project_body_buffer_bytes: usize,
    /// Maximum concurrent active streaming responses across the node (default: `512`).
    pub max_node_streaming_responses: usize,
    /// Maximum concurrent active streaming responses per trusted owner/project (default: `64`).
    pub max_project_streaming_responses: usize,
}

impl Default for SlowClientConfig {
    fn default() -> Self {
        Self {
            max_connections: 2048,
            max_h2_concurrent_streams: 128,
            h2_initial_stream_window_size: 64 * 1024,
            h2_initial_connection_window_size: 256 * 1024,
            tls_handshake_timeout: Duration::from_secs(10),
            header_read_timeout: Duration::from_secs(10),
            http2_keep_alive_interval: Some(Duration::from_secs(20)),
            http2_keep_alive_timeout: Duration::from_secs(10),
            body_read_idle_timeout: Duration::from_secs(15),
            response_write_idle_timeout: Duration::from_secs(15),
            max_node_inflight_uploads: 256,
            max_project_inflight_uploads: 32,
            max_node_body_buffer_bytes: 64 * 1024 * 1024,
            max_project_body_buffer_bytes: 16 * 1024 * 1024,
            max_node_streaming_responses: 512,
            max_project_streaming_responses: 64,
        }
    }
}

/// Trusted resource attribution derived strictly from the resolved `HostRoute`,
/// never from client-supplied headers or hostname aliases.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ResourceOwner {
    /// Guest project identified by canonical `project.id` (shared across all subdomains/custom domains).
    Project(String),
    /// Trusted platform system role (isolated from guest project budgets).
    System(SystemRole),
    /// Direct static `code.*` / `cdn.*` asset serving.
    Static,
    /// Direct `s3.*` gateway serving.
    S3,
    /// Declarative external reverse-proxy upstream keyed by canonical target URL.
    Upstream(String),
}

impl ResourceOwner {
    pub fn is_system(&self) -> bool {
        matches!(self, Self::System(_))
    }
}

/// Rejection cause when a slow-client resource budget is exceeded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LimitRejection {
    ProjectQuota,
    NodeOverloaded,
}

impl LimitRejection {
    pub fn http_status(self) -> StatusCode {
        match self {
            Self::ProjectQuota => StatusCode::TOO_MANY_REQUESTS,
            Self::NodeOverloaded => StatusCode::SERVICE_UNAVAILABLE,
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::ProjectQuota => "Too Many Requests",
            Self::NodeOverloaded => "Service Unavailable",
        }
    }
}

/// Live snapshot of per-owner active resource reservations.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct OwnerResourceUsage {
    pub inflight_uploads: usize,
    pub body_buffer_bytes: usize,
    pub streaming_responses: usize,
}

/// Live node-wide snapshot of slow-client resource reservations and protection counters.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SlowClientMetrics {
    pub active_connections: usize,
    pub active_uploads: usize,
    pub reserved_body_bytes: usize,
    pub active_streaming_responses: usize,
    pub tracked_owners: usize,
    pub rejected_connections: u64,
    pub rejected_uploads: u64,
    pub rejected_body_buffers: u64,
    pub rejected_streams: u64,
    pub body_read_timeouts: u64,
    pub response_write_timeouts: u64,
}

#[derive(Default)]
struct LimiterInner {
    node_uploads: usize,
    node_body_bytes: usize,
    node_streams: usize,
    owners: HashMap<ResourceOwner, OwnerResourceUsage>,
}

impl LimiterInner {
    fn prune_if_empty(&mut self, owner: &ResourceOwner) {
        if let Some(usage) = self.owners.get(owner)
            && usage.inflight_uploads == 0
            && usage.body_buffer_bytes == 0
            && usage.streaming_responses == 0
        {
            self.owners.remove(owner);
        }
    }
}

/// Node + per-owner resource governor for slow HTTP clients.
pub struct SlowClientLimiter {
    config: SlowClientConfig,
    conn_sem: Arc<Semaphore>,
    active_connections: AtomicUsize,
    inner: Mutex<LimiterInner>,
    rejected_connections: AtomicU64,
    rejected_uploads: AtomicU64,
    rejected_body_buffers: AtomicU64,
    rejected_streams: AtomicU64,
    body_read_timeouts: AtomicU64,
    response_write_timeouts: AtomicU64,
}

impl SlowClientLimiter {
    pub fn new(config: SlowClientConfig) -> Arc<Self> {
        let max_conns = config.max_connections.max(1);
        Arc::new(Self {
            config,
            conn_sem: Arc::new(Semaphore::new(max_conns)),
            active_connections: AtomicUsize::new(0),
            inner: Mutex::new(LimiterInner::default()),
            rejected_connections: AtomicU64::new(0),
            rejected_uploads: AtomicU64::new(0),
            rejected_body_buffers: AtomicU64::new(0),
            rejected_streams: AtomicU64::new(0),
            body_read_timeouts: AtomicU64::new(0),
            response_write_timeouts: AtomicU64::new(0),
        })
    }

    pub fn config(&self) -> &SlowClientConfig {
        &self.config
    }

    pub fn metrics(&self) -> SlowClientMetrics {
        let guard = self.inner.lock();
        SlowClientMetrics {
            active_connections: self.active_connections.load(Ordering::Acquire),
            active_uploads: guard.node_uploads,
            reserved_body_bytes: guard.node_body_bytes,
            active_streaming_responses: guard.node_streams,
            tracked_owners: guard.owners.len(),
            rejected_connections: self.rejected_connections.load(Ordering::Relaxed),
            rejected_uploads: self.rejected_uploads.load(Ordering::Relaxed),
            rejected_body_buffers: self.rejected_body_buffers.load(Ordering::Relaxed),
            rejected_streams: self.rejected_streams.load(Ordering::Relaxed),
            body_read_timeouts: self.body_read_timeouts.load(Ordering::Relaxed),
            response_write_timeouts: self.response_write_timeouts.load(Ordering::Relaxed),
        }
    }

    pub fn owner_usage(&self, owner: &ResourceOwner) -> OwnerResourceUsage {
        self.inner
            .lock()
            .owners
            .get(owner)
            .copied()
            .unwrap_or_default()
    }

    pub fn record_body_read_timeout(&self) {
        self.body_read_timeouts.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_response_write_timeout(&self) {
        self.response_write_timeouts.fetch_add(1, Ordering::Relaxed);
    }

    /// Reserve one public TCP/TLS connection slot. Returns `None` when `max_connections` is full.
    pub fn try_acquire_connection(self: &Arc<Self>) -> Option<ConnectionGuard> {
        let permit = match self.conn_sem.clone().try_acquire_owned() {
            Ok(p) => p,
            Err(_) => {
                self.rejected_connections.fetch_add(1, Ordering::Relaxed);
                return None;
            }
        };
        self.active_connections.fetch_add(1, Ordering::AcqRel);
        Some(ConnectionGuard {
            limiter: self.clone(),
            _permit: permit,
        })
    }

    /// Reserve one in-flight request-body upload slot for a trusted owner.
    /// Enforces both finite per-owner quota and the absolute node-wide ceiling
    /// for all public routes (including `System`).
    pub fn try_acquire_upload(
        self: &Arc<Self>,
        owner: ResourceOwner,
    ) -> Result<UploadGuard, LimitRejection> {
        let mut inner = self.inner.lock();
        let current_owner = inner
            .owners
            .get(&owner)
            .map_or(0, |u| u.inflight_uploads);
        if current_owner >= self.config.max_project_inflight_uploads.max(1) {
            self.rejected_uploads.fetch_add(1, Ordering::Relaxed);
            return Err(LimitRejection::ProjectQuota);
        }
        if inner.node_uploads >= self.config.max_node_inflight_uploads.max(1) {
            self.rejected_uploads.fetch_add(1, Ordering::Relaxed);
            return Err(LimitRejection::NodeOverloaded);
        }
        inner.node_uploads = inner.node_uploads.saturating_add(1);
        inner.owners.entry(owner.clone()).or_default().inflight_uploads += 1;
        Ok(UploadGuard {
            limiter: self.clone(),
            owner,
            active: true,
        })
    }

    /// Create an incremental RAII buffer lease for request/proxy body buffering.
    pub fn begin_body_buffer(self: &Arc<Self>, owner: ResourceOwner) -> BodyBufferLease {
        BodyBufferLease {
            limiter: self.clone(),
            owner,
            reserved: 0,
        }
    }

    fn try_reserve_body_bytes(
        &self,
        owner: &ResourceOwner,
        additional: usize,
    ) -> Result<(), LimitRejection> {
        if additional == 0 {
            return Ok(());
        }
        let mut inner = self.inner.lock();
        let current_owner = inner
            .owners
            .get(owner)
            .map_or(0, |u| u.body_buffer_bytes);
        if current_owner.saturating_add(additional) > self.config.max_project_body_buffer_bytes {
            self.rejected_body_buffers.fetch_add(1, Ordering::Relaxed);
            return Err(LimitRejection::ProjectQuota);
        }
        if inner.node_body_bytes.saturating_add(additional)
            > self.config.max_node_body_buffer_bytes
        {
            self.rejected_body_buffers.fetch_add(1, Ordering::Relaxed);
            return Err(LimitRejection::NodeOverloaded);
        }
        inner.node_body_bytes = inner.node_body_bytes.saturating_add(additional);
        let entry = inner.owners.entry(owner.clone()).or_default();
        entry.body_buffer_bytes = entry.body_buffer_bytes.saturating_add(additional);
        Ok(())
    }

    fn release_body_bytes(&self, owner: &ResourceOwner, bytes: usize) {
        if bytes == 0 {
            return;
        }
        let mut inner = self.inner.lock();
        inner.node_body_bytes = inner.node_body_bytes.saturating_sub(bytes);
        if let Some(entry) = inner.owners.get_mut(owner) {
            entry.body_buffer_bytes = entry.body_buffer_bytes.saturating_sub(bytes);
        }
        inner.prune_if_empty(owner);
    }

    /// Reserve one active streaming response slot for a trusted owner.
    /// Enforces both finite per-owner quota and the absolute node-wide ceiling
    /// for all public routes (including `System`).
    pub fn try_acquire_stream(
        self: &Arc<Self>,
        owner: ResourceOwner,
    ) -> Result<ResponseStreamGuard, LimitRejection> {
        let mut inner = self.inner.lock();
        let current_owner = inner
            .owners
            .get(&owner)
            .map_or(0, |u| u.streaming_responses);
        if current_owner >= self.config.max_project_streaming_responses.max(1) {
            self.rejected_streams.fetch_add(1, Ordering::Relaxed);
            return Err(LimitRejection::ProjectQuota);
        }
        if inner.node_streams >= self.config.max_node_streaming_responses.max(1) {
            self.rejected_streams.fetch_add(1, Ordering::Relaxed);
            return Err(LimitRejection::NodeOverloaded);
        }
        inner.node_streams = inner.node_streams.saturating_add(1);
        inner
            .owners
            .entry(owner.clone())
            .or_default()
            .streaming_responses += 1;
        Ok(ResponseStreamGuard {
            limiter: self.clone(),
            owner,
            active: true,
        })
    }
}

/// RAII guard for one accepted public TCP/TLS connection.
pub struct ConnectionGuard {
    limiter: Arc<SlowClientLimiter>,
    _permit: OwnedSemaphorePermit,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.limiter
            .active_connections
            .fetch_sub(1, Ordering::AcqRel);
    }
}

/// RAII guard for one in-flight request body upload.
pub struct UploadGuard {
    limiter: Arc<SlowClientLimiter>,
    owner: ResourceOwner,
    active: bool,
}

impl UploadGuard {
    pub fn release(mut self) {
        self.release_inner();
    }

    fn release_inner(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        let mut inner = self.limiter.inner.lock();
        inner.node_uploads = inner.node_uploads.saturating_sub(1);
        if let Some(entry) = inner.owners.get_mut(&self.owner) {
            entry.inflight_uploads = entry.inflight_uploads.saturating_sub(1);
        }
        inner.prune_if_empty(&self.owner);
    }
}

impl Drop for UploadGuard {
    fn drop(&mut self) {
        self.release_inner();
    }
}

/// Incremental RAII lease for buffered request/proxy body bytes.
pub struct BodyBufferLease {
    limiter: Arc<SlowClientLimiter>,
    owner: ResourceOwner,
    reserved: usize,
}

impl BodyBufferLease {
    pub fn reserve(&mut self, additional: usize) -> Result<(), LimitRejection> {
        self.limiter
            .try_reserve_body_bytes(&self.owner, additional)?;
        self.reserved = self.reserved.saturating_add(additional);
        Ok(())
    }

    pub fn release(mut self) {
        self.release_inner();
    }

    fn release_inner(&mut self) {
        if self.reserved == 0 {
            return;
        }
        let amount = self.reserved;
        self.reserved = 0;
        self.limiter.release_body_bytes(&self.owner, amount);
    }
}

impl Drop for BodyBufferLease {
    fn drop(&mut self) {
        self.release_inner();
    }
}

/// RAII guard for one active streaming response.
pub struct ResponseStreamGuard {
    limiter: Arc<SlowClientLimiter>,
    owner: ResourceOwner,
    active: bool,
}

impl Drop for ResponseStreamGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        let mut inner = self.limiter.inner.lock();
        inner.node_streams = inner.node_streams.saturating_sub(1);
        if let Some(entry) = inner.owners.get_mut(&self.owner) {
            entry.streaming_responses = entry.streaming_responses.saturating_sub(1);
        }
        inner.prune_if_empty(&self.owner);
    }
}

// ---------------------------------------------------------------------------
// Per-stream HTTP/2 cancellation executor (delegates tracking to ConnectionTasks)
// ---------------------------------------------------------------------------

tokio::task_local! {
    static STREAM_ABORT: CancellationToken;
}

/// Returns the per-stream abort token when running inside an HTTP/2 stream task
/// spawned by [`StreamCancelExecutor`], or `None` for HTTP/1.1 connection tasks.
pub(crate) fn current_stream_abort() -> Option<CancellationToken> {
    STREAM_ABORT.try_with(Clone::clone).ok()
}

/// Thin [`hyper::rt::Executor`] wrapper over `ConnectionTasks` that gives every
/// HTTP/2 stream task its own [`CancellationToken`] so a single stalled H2 stream
/// can be aborted (`RST_STREAM`) without affecting sibling streams or graceful drain.
#[derive(Clone)]
pub(crate) struct StreamCancelExecutor {
    inner: crate::drain::ConnectionTasks,
}

impl StreamCancelExecutor {
    pub(crate) fn new(inner: crate::drain::ConnectionTasks) -> Self {
        Self { inner }
    }
}

impl<F: Future + Send + 'static> hyper::rt::Executor<F> for StreamCancelExecutor {
    fn execute(&self, task: F) {
        let abort = CancellationToken::new();
        let watch = abort.clone();
        self.inner.spawn(STREAM_ABORT.scope(abort, async move {
            tokio::select! {
                biased;
                _ = watch.cancelled() => {}
                _ = task => {}
            }
        }));
    }
}

// ---------------------------------------------------------------------------
// Write-idle timeout I/O wrapper (protects HTTP/1.1 & whole-connection stalls
// without timing out idle live SSE streams)
// ---------------------------------------------------------------------------

/// `AsyncRead + AsyncWrite` wrapper that enforces an idle timeout ONLY while
/// `poll_write` / `poll_flush` is blocked waiting for a stalled client socket.
/// Never times out `poll_read`, so quiet live SSE streams stay open indefinitely.
pub(crate) struct IdleTimeoutIo<T> {
    inner: T,
    write_idle_timeout: Duration,
    write_deadline: Option<Pin<Box<tokio::time::Sleep>>>,
    limiter: Arc<SlowClientLimiter>,
}

impl<T> IdleTimeoutIo<T> {
    pub(crate) fn new(
        inner: T,
        write_idle_timeout: Duration,
        limiter: Arc<SlowClientLimiter>,
    ) -> Self {
        Self {
            inner,
            write_idle_timeout,
            write_deadline: None,
            limiter,
        }
    }

    fn poll_write_stall(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.write_idle_timeout.is_zero() {
            return Poll::Pending;
        }
        let sleep = self
            .write_deadline
            .get_or_insert_with(|| Box::pin(tokio::time::sleep(self.write_idle_timeout)));
        match sleep.as_mut().poll(cx) {
            Poll::Ready(()) => {
                self.write_deadline = None;
                self.limiter.record_response_write_timeout();
                Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "client response write idle timeout",
                )))
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for IdleTimeoutIo<T> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_read(cx, buf)
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for IdleTimeoutIo<T> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_write(cx, buf) {
            Poll::Ready(Ok(n)) => {
                if n > 0 || buf.is_empty() {
                    this.write_deadline = None;
                }
                Poll::Ready(Ok(n))
            }
            Poll::Ready(Err(e)) => {
                this.write_deadline = None;
                Poll::Ready(Err(e))
            }
            Poll::Pending => match this.poll_write_stall(cx) {
                Poll::Ready(Err(e)) => Poll::Ready(Err(e)),
                _ => Poll::Pending,
            },
        }
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_write_vectored(cx, bufs) {
            Poll::Ready(Ok(n)) => {
                if n > 0 {
                    this.write_deadline = None;
                }
                Poll::Ready(Ok(n))
            }
            Poll::Ready(Err(e)) => {
                this.write_deadline = None;
                Poll::Ready(Err(e))
            }
            Poll::Pending => match this.poll_write_stall(cx) {
                Poll::Ready(Err(e)) => Poll::Ready(Err(e)),
                _ => Poll::Pending,
            },
        }
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_flush(cx) {
            Poll::Ready(res) => {
                this.write_deadline = None;
                Poll::Ready(res)
            }
            Poll::Pending => this.poll_write_stall(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_shutdown(cx) {
            Poll::Ready(res) => {
                this.write_deadline = None;
                Poll::Ready(res)
            }
            Poll::Pending => this.poll_write_stall(cx),
        }
    }
}

// ---------------------------------------------------------------------------
// Per-response consumer-stall watchdog (detects stalled HTTP/2 stream windows
// & stalled HTTP/1.1 consumers without falsely killing silent live SSE)
// ---------------------------------------------------------------------------

struct WatchdogShared {
    epoch: Instant,
    timeout: Duration,
    /// `0` = disarmed (waiting on producer or closed); `> 0` = deadline ms since `epoch`.
    armed_deadline_ms: AtomicU64,
    closed: AtomicBool,
    timed_out: AtomicBool,
    notify: Notify,
    limiter: Arc<SlowClientLimiter>,
    abort_token: Option<CancellationToken>,
}

/// Lightweight handle owned by `IngressBody::Guarded` to detect stalled consumers.
pub(crate) struct ResponseWatchdog {
    shared: Arc<WatchdogShared>,
}

impl ResponseWatchdog {
    /// Start a consumer-stall watchdog. If `arm_immediately` is true (e.g. for ready-to-send
    /// `StorageStream` or multi-chunk `Full` bodies), the first deadline is armed upfront to catch
    /// clients that advertise HTTP/2 `INITIAL_WINDOW_SIZE = 0`. For `EngineStream` / `ProxyStream`,
    /// pass `arm_immediately = false` so quiet live SSE producers never time out.
    pub(crate) fn spawn(
        timeout: Duration,
        limiter: Arc<SlowClientLimiter>,
        abort_token: Option<CancellationToken>,
        arm_immediately: bool,
    ) -> Option<Self> {
        if timeout.is_zero() {
            return None;
        }
        let initial_dl = if arm_immediately {
            timeout.as_millis().max(1) as u64
        } else {
            0
        };
        let shared = Arc::new(WatchdogShared {
            epoch: Instant::now(),
            timeout,
            armed_deadline_ms: AtomicU64::new(initial_dl),
            closed: AtomicBool::new(false),
            timed_out: AtomicBool::new(false),
            notify: Notify::new(),
            limiter,
            abort_token,
        });
        let bg = shared.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                loop {
                    if bg.closed.load(Ordering::Acquire) {
                        break;
                    }
                    let dl = bg.armed_deadline_ms.load(Ordering::Acquire);
                    if dl == 0 {
                        bg.notify.notified().await;
                        continue;
                    }
                    let target = bg.epoch + Duration::from_millis(dl);
                    tokio::select! {
                        biased;
                        _ = bg.notify.notified() => continue,
                        _ = tokio::time::sleep_until(target.into()) => {
                            if bg.closed.load(Ordering::Acquire) {
                                break;
                            }
                            let current = bg.armed_deadline_ms.load(Ordering::Acquire);
                            let elapsed = bg.epoch.elapsed().as_millis() as u64;
                            if current != 0 && current <= elapsed {
                                bg.timed_out.store(true, Ordering::Release);
                                bg.closed.store(true, Ordering::Release);
                                bg.limiter.record_response_write_timeout();
                                if let Some(ref tok) = bg.abort_token {
                                    tok.cancel();
                                }
                                break;
                            }
                        }
                    }
                }
            });
        }
        Some(Self { shared })
    }

    pub(crate) fn is_timed_out(&self) -> bool {
        self.shared.timed_out.load(Ordering::Acquire)
    }

    /// Disarm while waiting for the upstream/engine producer (live idle SSE).
    pub(crate) fn disarm(&self) {
        self.shared.armed_deadline_ms.store(0, Ordering::Release);
    }

    /// Arm after yielding a non-final frame: the consumer must poll again before `timeout`.
    pub(crate) fn arm(&self) {
        let elapsed = self.shared.epoch.elapsed().as_millis() as u64;
        let dl = elapsed
            .saturating_add(self.shared.timeout.as_millis().max(1) as u64)
            .max(1);
        let prev = self.shared.armed_deadline_ms.swap(dl, Ordering::AcqRel);
        if prev == 0 {
            self.shared.notify.notify_one();
        }
    }

    pub(crate) fn close(&self) {
        if !self.shared.closed.swap(true, Ordering::AcqRel) {
            self.shared.armed_deadline_ms.store(0, Ordering::Release);
            self.shared.notify.notify_one();
        }
    }
}

impl Drop for ResponseWatchdog {
    fn drop(&mut self) {
        self.close();
    }
}

// ---------------------------------------------------------------------------
// Streaming request-body adapters with idle read timeout & byte limits
// ---------------------------------------------------------------------------

/// `http_body::Body` adapter wrapping `hyper::body::Incoming` for streaming upstream proxies.
/// Enforces per-chunk `body_read_idle_timeout` and `max_bytes`, recording `408`/`413` on failure.
pub(crate) struct IdleTimeoutRequestBody {
    inner: Incoming,
    idle_timeout: Duration,
    max_bytes: usize,
    read_bytes: usize,
    sleep: Option<Pin<Box<tokio::time::Sleep>>>,
    limiter: Arc<SlowClientLimiter>,
    error_status: Arc<AtomicU16>,
    _upload_guard: Option<UploadGuard>,
}

impl IdleTimeoutRequestBody {
    pub(crate) fn new(
        inner: Incoming,
        idle_timeout: Duration,
        max_bytes: usize,
        limiter: Arc<SlowClientLimiter>,
        error_status: Arc<AtomicU16>,
        upload_guard: Option<UploadGuard>,
    ) -> Self {
        Self {
            inner,
            idle_timeout,
            max_bytes,
            read_bytes: 0,
            sleep: None,
            limiter,
            error_status,
            _upload_guard: upload_guard,
        }
    }
}

impl Body for IdleTimeoutRequestBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => {
                this.sleep = None;
                if let Some(data) = frame.data_ref() {
                    let next = this.read_bytes.saturating_add(data.len());
                    if next > this.max_bytes {
                        this.error_status
                            .store(StatusCode::PAYLOAD_TOO_LARGE.as_u16(), Ordering::Release);
                        return Poll::Ready(Some(Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "request payload too large",
                        ))));
                    }
                    this.read_bytes = next;
                }
                Poll::Ready(Some(Ok(frame)))
            }
            Poll::Ready(Some(Err(e))) => {
                this.sleep = None;
                this.error_status
                    .store(StatusCode::BAD_REQUEST.as_u16(), Ordering::Release);
                Poll::Ready(Some(Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    e.to_string(),
                ))))
            }
            Poll::Ready(None) => {
                this.sleep = None;
                this._upload_guard = None;
                Poll::Ready(None)
            }
            Poll::Pending => {
                if this.idle_timeout.is_zero() {
                    return Poll::Pending;
                }
                let sleep = this
                    .sleep
                    .get_or_insert_with(|| Box::pin(tokio::time::sleep(this.idle_timeout)));
                match sleep.as_mut().poll(cx) {
                    Poll::Ready(()) => {
                        this.sleep = None;
                        this._upload_guard = None;
                        this.limiter.record_body_read_timeout();
                        this.error_status
                            .store(StatusCode::REQUEST_TIMEOUT.as_u16(), Ordering::Release);
                        Poll::Ready(Some(Err(io::Error::new(
                            io::ErrorKind::TimedOut,
                            "request body read idle timeout",
                        ))))
                    }
                    Poll::Pending => Poll::Pending,
                }
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

/// Zero-task `AsyncRead` adapter over `hyper::body::Incoming` for streaming S3 uploads.
/// Propagates read errors and idle timeouts directly into `S3Gateway::handle` without
/// spawning background pump tasks or fabricating EOF on client disconnects.
pub(crate) struct IncomingAsyncRead {
    inner: Incoming,
    current: Bytes,
    idle_timeout: Duration,
    sleep: Option<Pin<Box<tokio::time::Sleep>>>,
    limiter: Arc<SlowClientLimiter>,
    timed_out: Arc<AtomicBool>,
    done: bool,
}

impl IncomingAsyncRead {
    pub(crate) fn new(
        inner: Incoming,
        idle_timeout: Duration,
        limiter: Arc<SlowClientLimiter>,
        timed_out: Arc<AtomicBool>,
    ) -> Self {
        Self {
            inner,
            current: Bytes::new(),
            idle_timeout,
            sleep: None,
            limiter,
            timed_out,
            done: false,
        }
    }
}

impl AsyncRead for IncomingAsyncRead {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        loop {
            if !this.current.is_empty() {
                let n = this.current.len().min(buf.remaining());
                buf.put_slice(&this.current.split_to(n));
                return Poll::Ready(Ok(()));
            }
            if this.done {
                return Poll::Ready(Ok(()));
            }
            match Pin::new(&mut this.inner).poll_frame(cx) {
                Poll::Ready(Some(Ok(frame))) => {
                    this.sleep = None;
                    if let Ok(data) = frame.into_data()
                        && !data.is_empty()
                    {
                        this.current = data;
                    }
                }
                Poll::Ready(Some(Err(e))) => {
                    this.sleep = None;
                    this.done = true;
                    return Poll::Ready(Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        e.to_string(),
                    )));
                }
                Poll::Ready(None) => {
                    this.sleep = None;
                    this.done = true;
                    return Poll::Ready(Ok(()));
                }
                Poll::Pending => {
                    if this.idle_timeout.is_zero() {
                        return Poll::Pending;
                    }
                    let sleep = this
                        .sleep
                        .get_or_insert_with(|| Box::pin(tokio::time::sleep(this.idle_timeout)));
                    match sleep.as_mut().poll(cx) {
                        Poll::Ready(()) => {
                            this.sleep = None;
                            this.done = true;
                            this.timed_out.store(true, Ordering::Release);
                            this.limiter.record_body_read_timeout();
                            return Poll::Ready(Err(io::Error::new(
                                io::ErrorKind::TimedOut,
                                "S3 request body read idle timeout",
                            )));
                        }
                        Poll::Pending => return Poll::Pending,
                    }
                }
            }
        }
    }
}

/// Abort a spawned Tokio task immediately when dropped.
pub(crate) struct AbortOnDrop(pub(crate) tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}
