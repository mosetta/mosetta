//! Isolated test-only prototype of a bounded child compute pool on top of the existing
//! public `V8Engine`, `ModuleGraph`, `InvocationGrant`, and `HostOps` surfaces.
//!
//! Honest scope limits (not simulated):
//! - Uses `HostOpRequest::InvokeWorker` (`env.INVOKE`) because no dedicated child host op or
//!   `Worker` global exists yet.
//! - Copies bytes through `HttpRequest.body: Vec<u8>` (not zero-copy `BackingStore` or
//!   `SharedArrayBuffer` / `CompiledWasmModule` transfer).
//! - Parent detaches its `ArrayBuffer` (`buf.transfer()`) only after a 0-byte `/reserve` succeeds.
//! - Propagates shared wall-clock deadline and cancellation; tracks child CPU via
//!   `InvocationStats.cpu_time_us`, while simultaneous dynamic CPU sharing needs engine support.

use mosetta_engine_v8::{V8Engine, V8EngineConfig, V8EngineOptions};
use mosetta_host_api::{
    BoxFuture, CallScope, ContextPolicy, EngineError, EngineStats, GrantSpec, HostOpRequest,
    HostOpResponse, HostOps, HttpRequest, HttpResponseData, InvocationGrant, InvocationRequest,
    JsEngine, ModuleFormat, ModuleGraph,
};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, oneshot};
use tokio_util::sync::CancellationToken;

pub const RESERVED_CHILD_TARGET: &str = "child";

#[derive(Debug, Clone)]
pub struct ChildPoolConfig {
    pub physical_threads: usize,
    pub max_children_per_project: usize,
    pub max_children_per_parent: usize,
    pub max_payload_bytes: usize,
    pub max_in_flight_bytes: usize,
    pub child_cpu_ms: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PoolSnapshot {
    pub active_total: usize,
    pub running_children: usize,
    pub active_bytes: usize,
    pub pending_reservations: usize,
    pub completed_runs: usize,
    pub rejected_capacity: usize,
    pub rejected_bytes: usize,
    pub rejected_policy: usize,
    pub late_replies_discarded: usize,
    pub child_denied_host_ops: usize,
}

#[derive(Clone)]
pub struct VerifiedChildTarget {
    pub version: u64,
    pub child_graph: Arc<ModuleGraph>,
}

impl VerifiedChildTarget {
    pub fn from_parent_graph(
        parent_graph: &ModuleGraph,
        allowed_entry: &str,
    ) -> Result<Self, EngineError> {
        let resolved = parent_graph.resolve(None, allowed_entry).ok_or_else(|| {
            denied(format!(
                "child entrypoint '{allowed_entry}' missing in parent graph '{}'",
                parent_graph.id
            ))
        })?;
        let entry = parent_graph
            .modules
            .get(&resolved)
            .ok_or_else(|| denied(format!("child entrypoint '{resolved}' missing")))?;
        if entry.format != ModuleFormat::Esm {
            return Err(denied(format!(
                "child entrypoint '{resolved}' must be ESM, got {:?}",
                entry.format
            )));
        }
        let mut child = ModuleGraph::multi_esm(
            format!("child:{}:{resolved}", parent_graph.id),
            parent_graph.version,
            resolved,
            parent_graph.modules.clone(),
        );
        child.bindings.clear();
        Ok(Self {
            version: parent_graph.version,
            child_graph: Arc::new(child),
        })
    }
}

struct PendingReservation {
    project_id: String,
    parent_inv_id: String,
    reserved_bytes: usize,
}

#[derive(Default)]
struct PoolState {
    active_total: usize,
    running_children: usize,
    active_bytes: usize,
    per_project: HashMap<String, usize>,
    per_parent: HashMap<String, usize>,
    next_reservation_id: u64,
    reservations: HashMap<u64, PendingReservation>,
    completed_runs: usize,
    rejected_capacity: usize,
    rejected_bytes: usize,
    rejected_policy: usize,
    late_replies_discarded: usize,
}

#[derive(Default)]
pub struct DenyAllChildHostOps {
    denied_attempts: AtomicUsize,
}

impl DenyAllChildHostOps {
    pub fn denied_attempts(&self) -> usize {
        self.denied_attempts.load(Ordering::Acquire)
    }
}

impl HostOps for DenyAllChildHostOps {
    fn invoke<'a>(
        &'a self,
        _grant: &'a InvocationGrant,
        op: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        self.denied_attempts.fetch_add(1, Ordering::AcqRel);
        Box::pin(async move { Err(denied(format!("child forbids host ops: {op:?}"))) })
    }
}

pub struct ChildPool {
    config: ChildPoolConfig,
    engine: Arc<V8Engine>,
    child_host: Arc<DenyAllChildHostOps>,
    state: Mutex<PoolState>,
    changed: Notify,
}

impl ChildPool {
    pub fn new(config: ChildPoolConfig) -> Result<Arc<Self>, EngineError> {
        let slots = config.physical_threads.max(1);
        // `V8EngineOptions::system_threads` always reserves lane 0 for system work when
        // `worker_threads >= 2`; allocate `slots + 1` with `Some(0)` to get `slots` project lanes.
        let (worker_threads, system_threads) = if slots == 1 {
            (1, None)
        } else {
            (slots + 1, Some(0))
        };
        let engine = V8Engine::with_options(
            V8EngineConfig {
                worker_threads,
                max_cached_contexts_per_thread: 1,
                max_concurrent_per_thread: 1,
            },
            V8EngineOptions {
                system_threads,
                fresh_context: true,
                code_cache: false,
            },
        )?;
        Ok(Arc::new(Self {
            config,
            engine: Arc::new(engine),
            child_host: Arc::new(DenyAllChildHostOps::default()),
            state: Mutex::new(PoolState::default()),
            changed: Notify::new(),
        }))
    }

    pub fn host_ops_for_parent(
        self: &Arc<Self>,
        target: VerifiedChildTarget,
        parent_inv_id: impl Into<String>,
    ) -> Arc<ParentChildHostOps> {
        Arc::new(ParentChildHostOps {
            pool: self.clone(),
            target,
            parent_inv_id: parent_inv_id.into(),
            child_cpu_us: AtomicU64::new(0),
            reply_gate: Mutex::new(None),
        })
    }

    pub fn deny_host_ops(&self) -> Arc<DenyAllChildHostOps> {
        self.child_host.clone()
    }

    pub fn engine_stats(&self) -> EngineStats {
        self.engine.stats()
    }

    pub fn snapshot(&self) -> PoolSnapshot {
        let s = self.state.lock();
        PoolSnapshot {
            active_total: s.active_total,
            running_children: s.running_children,
            active_bytes: s.active_bytes,
            pending_reservations: s.reservations.len(),
            completed_runs: s.completed_runs,
            rejected_capacity: s.rejected_capacity,
            rejected_bytes: s.rejected_bytes,
            rejected_policy: s.rejected_policy,
            late_replies_discarded: s.late_replies_discarded,
            child_denied_host_ops: self.child_host.denied_attempts(),
        }
    }

    pub fn active_for_project(&self, project_id: &str) -> usize {
        self.state.lock().per_project.get(project_id).copied().unwrap_or(0)
    }

    pub async fn wait_until_running(&self, min_running: usize, timeout: Duration) {
        tokio::time::timeout(timeout, async {
            loop {
                let notified = self.changed.notified();
                if self.state.lock().running_children >= min_running {
                    return;
                }
                notified.await;
            }
        })
        .await
        .expect("timed out waiting for child computation to start running");
    }

    pub async fn wait_until_drained(&self, timeout: Duration) {
        tokio::time::timeout(timeout, async {
            loop {
                let notified = self.changed.notified();
                {
                    let s = self.state.lock();
                    if s.active_total == 0
                        && s.running_children == 0
                        && s.active_bytes == 0
                        && s.reservations.is_empty()
                    {
                        return;
                    }
                }
                notified.await;
            }
        })
        .await
        .expect("timed out waiting for child pool to drain");
    }

    pub async fn shutdown(&self) {
        self.engine.shutdown().await;
    }

    fn release_slot(
        &self,
        project_id: &str,
        parent_inv_id: &str,
        reserved_bytes: usize,
        was_running: bool,
    ) {
        let mut s = self.state.lock();
        s.active_total = s.active_total.saturating_sub(1);
        if was_running {
            s.running_children = s.running_children.saturating_sub(1);
        }
        s.active_bytes = s.active_bytes.saturating_sub(reserved_bytes);
        decrement_map(&mut s.per_project, project_id);
        decrement_map(&mut s.per_parent, parent_inv_id);
        drop(s);
        self.changed.notify_waiters();
    }

    fn release_abandoned_for_parent(&self, parent_inv_id: &str) {
        let mut s = self.state.lock();
        let ids: Vec<u64> = s
            .reservations
            .iter()
            .filter_map(|(&id, r)| (r.parent_inv_id == parent_inv_id).then_some(id))
            .collect();
        let released = !ids.is_empty();
        for id in ids {
            if let Some(res) = s.reservations.remove(&id) {
                s.active_total = s.active_total.saturating_sub(1);
                s.active_bytes = s.active_bytes.saturating_sub(res.reserved_bytes);
                decrement_map(&mut s.per_project, &res.project_id);
                decrement_map(&mut s.per_parent, &res.parent_inv_id);
            }
        }
        drop(s);
        if released {
            self.changed.notify_waiters();
        }
    }

    fn try_reserve(
        &self,
        grant: &InvocationGrant,
        parent_inv_id: &str,
        declared_bytes: usize,
    ) -> Result<HttpResponseData, EngineError> {
        if !grant.is_active() {
            return Err(EngineError::Cancelled);
        }
        if let Some(deadline) = grant.deadline()
            && Instant::now() >= deadline
        {
            return Err(EngineError::WallTimeoutExceeded { limit_ms: 0 });
        }
        if declared_bytes > self.config.max_payload_bytes {
            self.state.lock().rejected_bytes += 1;
            return Ok(status_text(413, "bytes_quota_exceeded"));
        }

        let project_id = &grant.spec().project_id;
        let mut s = self.state.lock();
        if s.per_parent.get(parent_inv_id).copied().unwrap_or(0) >= self.config.max_children_per_parent {
            s.rejected_capacity += 1;
            return Ok(status_text(429, "parent_child_limit"));
        }
        if s.per_project.get(project_id).copied().unwrap_or(0) >= self.config.max_children_per_project {
            s.rejected_capacity += 1;
            return Ok(status_text(429, "project_child_limit"));
        }
        if s.active_total >= self.config.physical_threads {
            s.rejected_capacity += 1;
            return Ok(status_text(503, "pool_saturated"));
        }
        if s.active_bytes.saturating_add(declared_bytes) > self.config.max_in_flight_bytes {
            s.rejected_bytes += 1;
            return Ok(status_text(503, "pool_bytes_saturated"));
        }

        s.next_reservation_id += 1;
        let res_id = s.next_reservation_id;
        s.active_total += 1;
        s.active_bytes += declared_bytes;
        *s.per_project.entry(project_id.clone()).or_insert(0) += 1;
        *s.per_parent.entry(parent_inv_id.to_string()).or_insert(0) += 1;
        s.reservations.insert(
            res_id,
            PendingReservation {
                project_id: project_id.clone(),
                parent_inv_id: parent_inv_id.to_string(),
                reserved_bytes: declared_bytes,
            },
        );
        drop(s);
        self.changed.notify_waiters();

        Ok(HttpResponseData {
            status: 200,
            headers: vec![("x-child-reservation".into(), res_id.to_string())],
            body: res_id.to_string().into_bytes(),
        })
    }

    fn take_reservation(
        self: &Arc<Self>,
        grant: &InvocationGrant,
        parent_inv_id: &str,
        res_id: u64,
    ) -> Result<SlotGuard, EngineError> {
        let mut s = self.state.lock();
        let Some(res) = s.reservations.get(&res_id) else {
            s.rejected_policy += 1;
            return Err(denied("unknown or already-consumed child reservation"));
        };
        if res.parent_inv_id != parent_inv_id || res.project_id != grant.spec().project_id {
            s.rejected_policy += 1;
            return Err(denied("child reservation does not belong to caller"));
        }
        let res = s.reservations.remove(&res_id).expect("checked above");
        s.running_children += 1;
        drop(s);
        self.changed.notify_waiters();
        Ok(SlotGuard {
            pool: self.clone(),
            project_id: res.project_id,
            parent_inv_id: res.parent_inv_id,
            reserved_bytes: res.reserved_bytes,
            was_running: true,
        })
    }
}

struct SlotGuard {
    pool: Arc<ChildPool>,
    project_id: String,
    parent_inv_id: String,
    reserved_bytes: usize,
    was_running: bool,
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        self.pool.release_slot(
            &self.project_id,
            &self.parent_inv_id,
            self.reserved_bytes,
            self.was_running,
        );
    }
}

struct CancelChildOnDrop {
    child_grant: Arc<InvocationGrant>,
    child_cancel: CancellationToken,
    armed: bool,
}

impl Drop for CancelChildOnDrop {
    fn drop(&mut self) {
        if self.armed {
            self.child_grant.revoke("parent invocation cancelled");
            self.child_cancel.cancel();
        }
    }
}

pub struct ParentChildHostOps {
    pool: Arc<ChildPool>,
    target: VerifiedChildTarget,
    parent_inv_id: String,
    child_cpu_us: AtomicU64,
    reply_gate: Mutex<Option<oneshot::Receiver<()>>>,
}

impl ParentChildHostOps {
    /// Hold the next reply and its slot until the test finishes checking admission.
    pub fn pause_next_reply(&self) -> oneshot::Sender<()> {
        let (tx, rx) = oneshot::channel();
        *self.reply_gate.lock() = Some(rx);
        tx
    }

    pub fn child_cpu_us(&self) -> u64 {
        self.child_cpu_us.load(Ordering::Acquire)
    }
}

impl Drop for ParentChildHostOps {
    fn drop(&mut self) {
        self.pool.release_abandoned_for_parent(&self.parent_inv_id);
    }
}

impl HostOps for ParentChildHostOps {
    fn invoke<'a>(
        &'a self,
        grant: &'a InvocationGrant,
        op: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        Box::pin(async move {
            let HostOpRequest::InvokeWorker {
                target_worker,
                target_version,
                request,
            } = op
            else {
                self.pool.state.lock().rejected_policy += 1;
                return Err(denied("only reserved child target is allowed"));
            };

            if target_worker != RESERVED_CHILD_TARGET || target_version != self.target.version {
                self.pool.state.lock().rejected_policy += 1;
                return Err(denied(format!(
                    "unverified child target '{target_worker}' v{target_version}"
                )));
            }
            if request.header("x-child-entry").is_some() {
                self.pool.state.lock().rejected_policy += 1;
                return Err(denied("caller cannot override verified child entrypoint"));
            }

            match url_path(&request.url) {
                "/reserve" => {
                    if !request.body.is_empty() {
                        self.pool.state.lock().rejected_policy += 1;
                        return Err(denied("/reserve must not carry payload bytes"));
                    }
                    let declared_bytes = request
                        .header("x-child-bytes")
                        .and_then(|v| v.parse::<usize>().ok())
                        .ok_or_else(|| {
                            self.pool.state.lock().rejected_policy += 1;
                            denied("missing x-child-bytes header")
                        })?;
                    Ok(HostOpResponse::Http(self.pool.try_reserve(
                        grant,
                        &self.parent_inv_id,
                        declared_bytes,
                    )?))
                }
                "/run" => {
                    let res_id = request
                        .header("x-child-reservation")
                        .and_then(|v| v.parse::<u64>().ok())
                        .ok_or_else(|| {
                            self.pool.state.lock().rejected_policy += 1;
                            denied("missing x-child-reservation header")
                        })?;
                    let slot = self.pool.take_reservation(grant, &self.parent_inv_id, res_id)?;

                    if request.body.len() > slot.reserved_bytes
                        || request.body.len() > self.pool.config.max_payload_bytes
                    {
                        self.pool.state.lock().rejected_bytes += 1;
                        return Err(EngineError::HostOpError(format!(
                            "child payload {} exceeds reserved {} bytes",
                            request.body.len(),
                            slot.reserved_bytes
                        )));
                    }
                    if !grant.is_active() {
                        return Err(EngineError::Cancelled);
                    }
                    let remaining_wall = match grant.deadline() {
                        Some(deadline) => {
                            let rem = deadline.saturating_duration_since(Instant::now());
                            if rem.is_zero() {
                                return Err(EngineError::WallTimeoutExceeded { limit_ms: 0 });
                            }
                            rem
                        }
                        None => Duration::from_secs(5),
                    };

                    let child_cancel = grant.cancel_token().child_token();
                    let child_grant = InvocationGrant::scoped(
                        GrantSpec {
                            invocation_id: format!("child-{res_id}"),
                            project_id: grant.spec().project_id.clone(),
                            db_namespace: String::new(),
                            default_bucket: String::new(),
                            max_subrequests: 0,
                            allow_outbound_fetch: false,
                            allowed_bindings: Vec::new(),
                        },
                        CallScope {
                            system: false,
                            depth: grant.scope().depth.saturating_add(1),
                            has_project_ancestor: true,
                            initiator_project_id: grant.scope().initiator_project_id.clone(),
                            deadline: grant.deadline(),
                            cancel: child_cancel.clone(),
                            max_response_bytes: self.pool.config.max_payload_bytes,
                            ..Default::default()
                        },
                    );

                    // Forward only safe test control headers (never auth/secrets).
                    let mode = request.header("x-child-mode").map(str::to_owned);
                    let repeats = request.header("x-child-repeats").map(str::to_owned);
                    let mut child_http = HttpRequest::post("https://child.invalid/run", request.body);
                    if let Some(m) = mode {
                        child_http = child_http.with_header("x-child-mode", m);
                    }
                    if let Some(r) = repeats {
                        child_http = child_http.with_header("x-child-repeats", r);
                    }

                    let mut child_req =
                        InvocationRequest::new(self.target.child_graph.clone(), child_http)
                            .with_grant(child_grant.clone());
                    child_req.cancel = child_cancel.clone();
                    child_req.limits.context_policy = ContextPolicy::Isolated;
                    // Round up to whole milliseconds so `submitted + wall_timeout_ms` never
                    // undercuts `grant.deadline()`; V8Engine clamps the effective deadline to
                    // `min(submitted + wall_timeout_ms, grant.deadline())`.
                    child_req.limits.wall_timeout_ms =
                        u64::try_from(remaining_wall.as_nanos().div_ceil(1_000_000))
                            .unwrap_or(u64::MAX)
                            .max(1);
                    child_req.limits.request_cpu_ms = self.pool.config.child_cpu_ms;
                    child_req.limits.max_response_bytes = self.pool.config.max_payload_bytes;

                    let (tx, rx) = oneshot::channel();
                    let engine = self.pool.engine.clone();
                    let child_host = self.pool.child_host.clone();
                    let pool = self.pool.clone();
                    let max_payload = self.pool.config.max_payload_bytes;
                    let parent_cancel = grant.cancel_token();
                    let child_grant_bg = child_grant.clone();
                    let child_cancel_bg = child_cancel.clone();
                    let reply_gate = self.reply_gate.lock().take();

                    tokio::spawn(async move {
                        let _slot = slot;
                        let outcome = async {
                            let resp = engine.invoke(child_req, child_host).await?;
                            let (head, body, stats) = resp.into_buffered().await?;
                            if body.len() > max_payload {
                                pool.state.lock().rejected_bytes += 1;
                                return Err(EngineError::ResponseSizeLimitExceeded {
                                    limit_bytes: max_payload,
                                    actual_bytes: body.len(),
                                });
                            }
                            Ok((
                                HttpResponseData {
                                    status: head.status,
                                    headers: head.headers,
                                    body,
                                },
                                stats.cpu_time_us,
                            ))
                        }
                        .await;

                        if let Some(release) = reply_gate {
                            let _ = release.await;
                        }
                        let deadline_passed = child_grant_bg
                            .deadline()
                            .is_some_and(|d| Instant::now() >= d);
                        if parent_cancel.is_cancelled()
                            || child_cancel_bg.is_cancelled()
                            || deadline_passed
                        {
                            if outcome.is_ok() {
                                pool.state.lock().late_replies_discarded += 1;
                            }
                            child_grant_bg.revoke(if deadline_passed {
                                "child discarded after deadline"
                            } else {
                                "child discarded after parent cancel"
                            });
                            if deadline_passed
                                && !parent_cancel.is_cancelled()
                                && !child_cancel_bg.is_cancelled()
                            {
                                let _ =
                                    tx.send(Err(EngineError::WallTimeoutExceeded { limit_ms: 0 }));
                            }
                            return;
                        }
                        match outcome {
                            Ok(pair) => {
                                if tx.send(Ok(pair)).is_err() {
                                    pool.state.lock().late_replies_discarded += 1;
                                } else {
                                    pool.state.lock().completed_runs += 1;
                                }
                            }
                            Err(err) => {
                                let _ = tx.send(Err(err));
                            }
                        }
                    });

                    let mut cancel_guard = CancelChildOnDrop {
                        child_grant,
                        child_cancel,
                        armed: true,
                    };
                    let res = rx.await.map_err(|_| EngineError::Cancelled)?;
                    cancel_guard.armed = false;
                    if !grant.is_active() {
                        if res.is_ok() {
                            self.pool.state.lock().late_replies_discarded += 1;
                        }
                        return Err(EngineError::Cancelled);
                    }
                    let (data, cpu_us) = match res {
                        Ok(pair) => {
                            if grant.deadline().is_some_and(|d| Instant::now() >= d) {
                                self.pool.state.lock().late_replies_discarded += 1;
                                return Err(EngineError::WallTimeoutExceeded { limit_ms: 0 });
                            }
                            pair
                        }
                        Err(err @ EngineError::WallTimeoutExceeded { .. }) => {
                            // If the child timed out slightly ahead of `grant.deadline()` (e.g.
                            // millisecond rounding on a separate worker timer/watchdog), align
                            // with the shared deadline so the parent observes wall timeout
                            // instead of surfacing the HostOp error as a JS rejection.
                            if let Some(deadline) = grant.deadline()
                                && Instant::now() < deadline
                            {
                                let stopped = grant.cancel_token();
                                tokio::select! {
                                    biased;
                                    _ = stopped.cancelled() => return Err(EngineError::Cancelled),
                                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {}
                                }
                            }
                            return Err(err);
                        }
                        Err(err) => return Err(err),
                    };
                    self.child_cpu_us.fetch_add(cpu_us, Ordering::AcqRel);
                    Ok(HostOpResponse::Http(data))
                }
                other => {
                    self.pool.state.lock().rejected_policy += 1;
                    Err(denied(format!("unsupported child endpoint '{other}'")))
                }
            }
        })
    }
}

fn denied(reason: impl Into<String>) -> EngineError {
    EngineError::CapabilityRevoked {
        reason: reason.into(),
    }
}

fn status_text(status: u16, msg: &str) -> HttpResponseData {
    HttpResponseData {
        status,
        headers: Vec::new(),
        body: msg.as_bytes().to_vec(),
    }
}

fn decrement_map(map: &mut HashMap<String, usize>, key: &str) {
    if let Some(count) = map.get_mut(key) {
        *count = count.saturating_sub(1);
        if *count == 0 {
            map.remove(key);
        }
    }
}

fn url_path(url: &str) -> &str {
    let without_scheme = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let path = &without_scheme[without_scheme.find('/').unwrap_or(without_scheme.len())..];
    path.split('?').next().unwrap_or(path)
}
