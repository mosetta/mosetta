//! `mosetta-orchestrator` — fair admission scheduler, affinity + least-loaded spill routing,
//! granular LRU module eviction, and deterministic per-invocation capability grants.
//!
//! Strictly **zero** dependencies on `v8`; interacts with any JS runtime exclusively via
//! [`mosetta_host_api::JsEngine`] and [`mosetta_host_api::HostOps`].

pub mod accounting;
pub mod admission;
pub mod error;
pub mod grant;
pub mod key;
pub mod lru;
pub mod metrics;

pub use accounting::{
    CpuUsageSnapshot, FailureBreakdown, FailureKind, IoAndBufferSnapshot, LatencySummary,
    ProjectAccounting, ProjectAccountingConfig, ProjectAccountingSnapshot, ProjectUsageEntry,
    ResourceUsageSnapshot, SqlUsageSnapshot,
};
pub use admission::{AdmissionPermit, FairAdmission, FairAdmissionConfig};
pub use error::OrchestratorError;
pub use grant::{ActiveInvocationGuard, GrantIssuer};
pub use key::{PoolClass, TenantKey};
pub use lru::{LruConfig, ModuleLease, ModuleLruTracker};
pub use metrics::{OrchestratorMetrics, OrchestratorMetricsSnapshot};
pub use mosetta_host_api::{AgingConfig, Priority};

use accounting::{InvocationAccountingGuard, UsageHandle};
use mosetta_host_api::{
    BodyStream, CallScope, EngineError, EngineStats, ExecutionLimits, ExecutorKind, GrantSpec,
    HostOps, HttpRequest, HttpResponseHead, InvocationGrant, InvocationRequest, InvocationResponse,
    InvocationStats, JsEngine, ModuleGraph, ResponseBody,
};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

/// Configuration for [`Orchestrator`].
#[derive(Debug, Clone)]
pub struct OrchestratorConfig {
    pub admission: FairAdmissionConfig,
    pub lru: LruConfig,
    /// Optional interval for background idle-module LRU sweeping (`None` disables the background task).
    pub lru_sweep_interval: Option<Duration>,
}

impl Default for OrchestratorConfig {
    fn default() -> Self {
        Self {
            admission: FairAdmissionConfig::default(),
            lru: LruConfig::default(),
            lru_sweep_interval: Some(Duration::from_secs(30)),
        }
    }
}

/// Complete orchestrated dispatch specification.
pub struct OrchestratedInvocation {
    pub tenant: TenantKey,
    /// Optional separate quota tenant used ONLY for fair admission accounting (e.g. a guest site
    /// handled by `sys:platform` fallback is charged against its `PoolClass::Project` quota rather
    /// than consuming a `PoolClass::System` slot needed by nested `sys:auth` / `sys:api` calls).
    pub admission_tenant: Option<TenantKey>,
    initiator_project_id: Option<String>,
    parent: Option<CallScope>,
    pub delegations: mosetta_host_api::Delegations,
    /// Reissued at dispatch only. A child never inherits its parent's authority.
    pub collector_read: Option<Arc<mosetta_host_api::CollectorRead>>,
    pub module: Arc<ModuleGraph>,
    pub request: HttpRequest,
    pub grant_spec: GrantSpec,
    pub limits: ExecutionLimits,
    pub cancel: CancellationToken,
    pub priority: Priority,
    pub static_env_json: Option<String>,
    pub props_json: Option<String>,
}

impl OrchestratedInvocation {
    pub fn new(tenant: TenantKey, module: Arc<ModuleGraph>, request: HttpRequest) -> Self {
        let limits = ExecutionLimits::default();
        let (db_namespace, priority) = match tenant.pool {
            PoolClass::System => ("registry".to_string(), Priority::Critical),
            PoolClass::Project => (format!("app_{}", tenant.project_id), Priority::Normal),
        };
        let grant_spec = GrantSpec {
            invocation_id: String::new(),
            project_id: tenant.project_id.clone(),
            db_namespace,
            default_bucket: "code".to_string(),
            max_subrequests: limits.max_subrequests,
            allow_outbound_fetch: true,
            allowed_bindings: module.bindings.clone(),
        };
        Self {
            tenant,
            admission_tenant: None,
            initiator_project_id: None,
            parent: None,
            delegations: Arc::default(),
            collector_read: None,
            module,
            request,
            grant_spec,
            limits,
            cancel: CancellationToken::new(),
            priority,
            static_env_json: None,
            props_json: None,
        }
    }

    /// Propagate deadlines and resource accounting, never the parent's permissions.
    pub fn with_parent(mut self, parent: CallScope) -> Self {
        self.cancel = parent.cancel.child_token();
        self.parent = Some(parent);
        self
    }

    pub fn with_admission_tenant(mut self, admission_tenant: TenantKey) -> Self {
        self.admission_tenant = Some(admission_tenant);
        self
    }

    /// Explicitly set the trusted stable project ID of the root initiator for resource accounting.
    /// Ignored on nested calls where the parent already carries an initiator project ID, and never
    /// alters permissions, admission quota, or concurrency slots.
    pub fn with_initiator_project_id(mut self, project_id: impl Into<String>) -> Self {
        self.initiator_project_id = Some(project_id.into());
        self
    }

    pub fn with_grant_spec(mut self, grant_spec: GrantSpec) -> Self {
        self.grant_spec = grant_spec;
        self
    }

    pub fn with_limits(mut self, limits: ExecutionLimits) -> Self {
        self.limits = limits;
        self
    }

    pub fn with_cancel(mut self, cancel: CancellationToken) -> Self {
        self.cancel = cancel;
        self
    }

    pub fn with_priority(mut self, priority: Priority) -> Self {
        self.priority = priority;
        self
    }

    pub fn with_static_env_json(mut self, json: Option<String>) -> Self {
        self.static_env_json = json;
        self
    }

    pub fn with_props_json(mut self, json: Option<String>) -> Self {
        self.props_json = json;
        self
    }
}

/// Response returned by [`Orchestrator::invoke`].
///
/// Holds the live [`InvocationGrant`] handle so callers/tests can inspect deterministic
/// revocation as well as read buffered or zero-buffer streaming responses.
pub struct OrchestratedResponse {
    pub head: HttpResponseHead,
    pub body: ResponseBody,
    pub grant: Arc<InvocationGrant>,
    pub completion: oneshot::Receiver<Result<InvocationStats, EngineError>>,
}

impl OrchestratedResponse {
    /// Collect the full response body AND wait for background `waitUntil` completion (`InvocationStats`).
    pub async fn into_buffered(
        self,
    ) -> Result<(HttpResponseHead, Vec<u8>, InvocationStats), EngineError> {
        let bytes = self.body.collect_bytes().await?;
        let stats = match self.completion.await {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => return Err(e),
            Err(_) => InvocationStats::default(),
        };
        Ok((self.head, bytes, stats))
    }

    /// Collect the full response body and return IMMEDIATELY without waiting for background
    /// `ctx.waitUntil(...)` tasks. Used by internal `INVOKE` / `EvalDynamic` bridges so HTTP
    /// responses are never delayed by background telemetry or async post-response work.
    pub async fn into_buffered_response(self) -> Result<(HttpResponseHead, Vec<u8>), EngineError> {
        let scope = self.grant.scope();
        let charge = |len: usize, total: usize| {
            let limit = scope.max_response_bytes;
            let err = || EngineError::ResponseSizeLimitExceeded {
                limit_bytes: limit,
                actual_bytes: total,
            };
            if total > limit {
                return Err(err());
            }
            // fetch_update was renamed in Rust 1.99. Keep support for earlier stable toolchains.
            #[allow(deprecated)]
            scope
                .buffer_budget
                .fetch_update(
                    std::sync::atomic::Ordering::AcqRel,
                    std::sync::atomic::Ordering::Acquire,
                    |remaining| remaining.checked_sub(len),
                )
                .map(|_| ())
                .map_err(|_| err())
        };
        let bytes = match self.body {
            ResponseBody::Empty => Vec::new(),
            ResponseBody::Bytes(b) => {
                charge(b.len(), b.len())?;
                b
            }
            ResponseBody::Stream(mut stream) => {
                let mut bytes = Vec::new();
                while let Some(part) = stream.next_chunk().await {
                    let part = part?;
                    charge(part.len(), bytes.len().saturating_add(part.len()))?;
                    bytes.extend_from_slice(&part);
                }
                bytes
            }
        };
        Ok((self.head, bytes))
    }
}

/// Production isolate orchestrator sitting between `mosetta-ingress` and any [`JsEngine`].
pub struct Orchestrator {
    engine: Arc<dyn JsEngine>,
    host_ops: Arc<dyn HostOps>,
    admission: FairAdmission,
    lru: Arc<ModuleLruTracker>,
    grants: GrantIssuer,
    metrics: Arc<OrchestratorMetrics>,
    accounting: Arc<ProjectAccounting>,
    shutdown_token: CancellationToken,
    completions: TaskTracker,
}

impl Orchestrator {
    pub fn new(
        engine: Arc<dyn JsEngine>,
        host_ops: Arc<dyn HostOps>,
        config: OrchestratorConfig,
    ) -> Arc<Self> {
        Self::with_accounting(
            engine,
            host_ops,
            config,
            ProjectAccountingConfig::default(),
        )
    }

    pub fn with_accounting(
        engine: Arc<dyn JsEngine>,
        host_ops: Arc<dyn HostOps>,
        config: OrchestratorConfig,
        accounting_config: ProjectAccountingConfig,
    ) -> Arc<Self> {
        let metrics = Arc::new(OrchestratorMetrics::default());
        let admission = FairAdmission::new(config.admission, metrics.clone());
        let lru = ModuleLruTracker::new(config.lru, metrics.clone());
        let grants = GrantIssuer::new(metrics.clone());
        let accounting = Arc::new(ProjectAccounting::new(accounting_config));
        let shutdown_token = CancellationToken::new();

        let orch = Arc::new(Self {
            engine,
            host_ops,
            admission,
            lru,
            grants,
            metrics,
            accounting,
            shutdown_token: shutdown_token.clone(),
            completions: TaskTracker::new(),
        });

        if let Some(interval) = config.lru_sweep_interval
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let weak = Arc::downgrade(&orch);
            handle.spawn(async move {
                let mut ticker = tokio::time::interval(interval.max(Duration::from_millis(50)));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                ticker.tick().await;
                loop {
                    tokio::select! {
                        _ = shutdown_token.cancelled() => break,
                        _ = ticker.tick() => {
                            if let Some(o) = weak.upgrade() {
                                o.evict_idle_now();
                                o.admission.prune_idle_projects();
                            } else {
                                break;
                            }
                        }
                    }
                }
            });
        }

        orch
    }

    pub fn engine(&self) -> &Arc<dyn JsEngine> {
        &self.engine
    }

    pub fn host_ops(&self) -> &Arc<dyn HostOps> {
        &self.host_ops
    }

    pub fn engine_stats(&self) -> EngineStats {
        self.engine.stats()
    }

    pub fn metrics(&self) -> OrchestratorMetricsSnapshot {
        self.metrics.snapshot(self.lru.warm_count())
    }

    /// Operator snapshot of bounded-cardinality per-project and node-level resource consumption.
    pub fn project_accounting_snapshot(&self) -> ProjectAccountingSnapshot {
        self.accounting.snapshot()
    }

    /// Operator snapshot capped to at most `limit` top tracked projects, folding any additional
    /// tracked projects into the snapshot's `overflow` bucket so totals remain conserved.
    pub fn project_accounting_snapshot_top(&self, limit: usize) -> ProjectAccountingSnapshot {
        self.accounting.snapshot_top(Some(limit))
    }

    pub fn warm_tenant_keys(&self, limit: usize) -> Vec<String> {
        self.lru.warm_tenant_keys(limit)
    }

    pub fn admission_capacity(&self) -> (usize, usize) {
        self.admission.active_capacity()
    }

    pub fn evict_idle_now(&self) -> usize {
        self.lru.evict_idle(self.engine.as_ref())
    }

    pub fn evict_idle_at(&self, now: std::time::Instant) -> usize {
        self.lru.evict_idle_at(self.engine.as_ref(), now)
    }

    /// A dynamic loader replaced the code in one exact project scope.
    pub fn retire_loader_version(&self, owner: &str, worker: &str, version: u64) {
        let key = TenantKey::project(owner, worker, version);
        self.lru.retire_loader_version(&key, self.engine.as_ref());
    }

    pub fn invalidate_project(&self, project_id: &str) -> usize {
        self.lru.invalidate_project(project_id, self.engine.as_ref())
    }

    pub fn invalidate_module(&self, module_id: &str, version: Option<u64>) -> usize {
        self.lru
            .invalidate_module(module_id, version, self.engine.as_ref())
    }

    /// Execute an orchestrated invocation with fair admission, warm-module affinity tracking,
    /// deterministic capability granting, and guaranteed revocation on finish/cancel/error.
    pub async fn invoke(
        &self,
        mut inv: OrchestratedInvocation,
    ) -> Result<OrchestratedResponse, OrchestratorError> {
        // 1. Fair admission (System pool isolated from Project pool + per-project concurrency cap + P0 > P1 > P2).
        //    When `admission_tenant` is set (e.g. guest site executed via `sys:platform`), charge
        //    admission against the incoming guest site's quota instead of `PoolClass::System`.
        let quota_tenant = inv.admission_tenant.as_ref().unwrap_or(&inv.tenant);
        let quota =
            (quota_tenant.pool == PoolClass::Project).then(|| quota_tenant.project_id.clone());
        let own_initiator: Option<Arc<str>> = inv
            .initiator_project_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Arc::from)
            .or_else(|| {
                (quota_tenant.pool == PoolClass::Project)
                    .then(|| Arc::from(quota_tenant.project_id.as_str()))
            });
        let is_root = inv.parent.is_none();
        let initiator_project_id: Option<Arc<str>> = inv
            .parent
            .as_ref()
            .and_then(|p| p.initiator_project_id.clone())
            .or(own_initiator);
        let usage_handle = self.accounting.acquire(initiator_project_id.as_deref());
        usage_handle.counters().record_invocation_started(is_root);
        let executor_kind = match inv.tenant.pool {
            PoolClass::System => ExecutorKind::System,
            PoolClass::Project => ExecutorKind::Project,
        };
        let now = std::time::Instant::now();
        let record_pre_engine_failure = |handle: &UsageHandle, kind: FailureKind| {
            handle.counters().record_failure(kind);
            if is_root {
                handle
                    .counters()
                    .record_root_latency_us(now.elapsed().as_micros() as u64);
            }
        };
        let own_deadline = match now.checked_add(Duration::from_millis(inv.limits.wall_timeout_ms))
        {
            Some(d) => d,
            None => {
                record_pre_engine_failure(&usage_handle, FailureKind::Internal);
                return Err(EngineError::Internal("invalid invocation timeout".into()).into());
            }
        };
        let deadline = inv
            .parent
            .as_ref()
            .and_then(|p| p.deadline)
            .map_or(own_deadline, |t| t.min(own_deadline));
        let timeout = || EngineError::WallTimeoutExceeded {
            limit_ms: inv.limits.wall_timeout_ms,
        };
        if now >= deadline {
            record_pre_engine_failure(&usage_handle, FailureKind::WallTimeout);
            return Err(timeout().into());
        }
        let mut scope = CallScope {
            delegations: inv.delegations,
            collector_read: inv.collector_read,
            cache_scope: inv
                .grant_spec
                .allowed_bindings
                .iter()
                .any(|b| b == "CACHE")
                .then(|| {
                    Arc::from(format!(
                        "{:?}",
                        (
                            inv.tenant.pool,
                            &quota,
                            &inv.tenant.project_id,
                            &inv.grant_spec.db_namespace,
                            &inv.grant_spec.allowed_bindings,
                            &inv.module.id,
                            inv.module.version
                        )
                    ))
                }),
            system: inv.tenant.pool == PoolClass::System,
            builder: inv.tenant.pool == PoolClass::System
                && inv
                    .grant_spec
                    .allowed_bindings
                    .iter()
                    .any(|b| b == "BUILDER"),
            cancel: inv.cancel.clone(),
            deadline: Some(deadline),
            quota,
            initiator_project_id,
            usage_sink: Some(usage_handle.clone()),
            max_response_bytes: inv.limits.max_response_bytes,
            buffer_budget: Arc::new(std::sync::atomic::AtomicUsize::new(
                inv.limits.max_response_bytes,
            )),
            ..CallScope::default()
        };
        let mut nested = None;
        let mut shares_slot = false;
        if let Some(parent) = inv.parent {
            if parent.depth >= 8 {
                record_pre_engine_failure(&usage_handle, FailureKind::HostOpError);
                return Err(EngineError::HostOpError("invocation depth exceeded".into()).into());
            }
            scope.depth = parent.depth + 1;
            scope.has_project_ancestor = parent.has_project_ancestor || !parent.system;
            scope.children = parent.children;
            scope.buffer_budget = parent.buffer_budget;
            scope.max_response_bytes = scope.max_response_bytes.min(parent.max_response_bytes);
            shares_slot = scope.quota == parent.quota
                && parent.foreground.load(std::sync::atomic::Ordering::Acquire);
            // Never wait behind a sibling while holding its parent's slot.
            nested = Some(match scope.children.clone().try_acquire_owned() {
                Ok(p) => p,
                Err(_) => {
                    record_pre_engine_failure(&usage_handle, FailureKind::HostOpError);
                    return Err(
                        EngineError::HostOpError("nested invocation limit reached".into()).into(),
                    );
                }
            });
        }
        let permit = if shares_slot {
            None
        } else {
            struct AdmissionAbortGuard {
                handle: Arc<UsageHandle>,
                started_at: std::time::Instant,
                wait_start: std::time::Instant,
                is_root: bool,
                armed: bool,
            }
            impl Drop for AdmissionAbortGuard {
                fn drop(&mut self) {
                    if self.armed {
                        self.handle
                            .counters()
                            .record_queue_wait_us(self.wait_start.elapsed().as_micros() as u64);
                        self.handle.counters().record_failure(FailureKind::Cancelled);
                        if self.is_root {
                            self.handle
                                .counters()
                                .record_root_latency_us(self.started_at.elapsed().as_micros() as u64);
                        }
                    }
                }
            }
            let wait_start = std::time::Instant::now();
            let mut wait_guard = AdmissionAbortGuard {
                handle: usage_handle.clone(),
                started_at: now,
                wait_start,
                is_root,
                armed: true,
            };
            let queued_counter = &usage_handle.counters().queued_invocations;
            let acquired = tokio::select! {
                biased;
                _ = inv.cancel.cancelled() => {
                    wait_guard.armed = false;
                    usage_handle
                        .counters()
                        .record_queue_wait_us(wait_start.elapsed().as_micros() as u64);
                    record_pre_engine_failure(&usage_handle, FailureKind::Cancelled);
                    return Err(EngineError::Cancelled.into());
                }
                result = self.admission.acquire_with_priority_tracked(
                    quota_tenant,
                    inv.priority,
                    Some(queued_counter),
                ) => {
                    wait_guard.armed = false;
                    match result {
                        Ok((permit, waited_us)) => {
                            usage_handle.counters().record_queue_wait_us(waited_us);
                            permit
                        }
                        Err(err) => {
                            let waited_us = match &err {
                                OrchestratorError::QueueTimeout { waited_ms, .. }
                                    if *waited_ms == 0 =>
                                {
                                    0
                                }
                                OrchestratorError::ShuttingDown => 0,
                                _ => wait_start.elapsed().as_micros() as u64,
                            };
                            usage_handle.counters().record_queue_wait_us(waited_us);
                            record_pre_engine_failure(
                                &usage_handle,
                                FailureKind::from_orchestrator_error(&err),
                            );
                            return Err(err);
                        }
                    }
                }
                _ = tokio::time::sleep_until(deadline.into()) => {
                    wait_guard.armed = false;
                    usage_handle
                        .counters()
                        .record_queue_wait_us(wait_start.elapsed().as_micros() as u64);
                    record_pre_engine_failure(&usage_handle, FailureKind::WallTimeout);
                    return Err(timeout().into());
                }
            };
            Some(acquired)
        };
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            record_pre_engine_failure(&usage_handle, FailureKind::WallTimeout);
            return Err(timeout().into());
        }
        inv.limits.wall_timeout_ms = remaining.as_millis().max(1) as u64;
        if inv.cancel.is_cancelled() {
            record_pre_engine_failure(&usage_handle, FailureKind::Cancelled);
            return Err(EngineError::Cancelled.into());
        }
        // Dropping the service future before headers must terminate outstanding engine work.
        let abort = inv.cancel.clone().drop_guard();

        let req_body_bytes = inv.request.body.len() as u64;
        if is_root {
            usage_handle
                .counters()
                .record_ingress_request_bytes(req_body_bytes);
        } else {
            usage_handle
                .counters()
                .record_internal_buffer_bytes(req_body_bytes);
        }

        // 2. Synchronous warm-module lease + LRU tracking (approximate graph size in bytes)
        let approx_bytes: usize = inv
            .module
            .modules
            .values()
            .map(|m| m.source.len())
            .sum::<usize>()
            .saturating_add(4096);
        let engine_owner = if scope.system {
            inv.grant_spec.project_id.as_str()
        } else {
            scope
                .quota
                .as_deref()
                .unwrap_or(inv.grant_spec.project_id.as_str())
        };
        let lease = self.lru.reserve_for_owner(
            &inv.tenant,
            &inv.module.id,
            engine_owner,
            &inv.grant_spec.project_id,
            approx_bytes,
            self.engine.as_ref(),
        );

        // 3. Issue deterministic per-invocation grant bound to RAII lifecycle guard
        let accounting_guard =
            InvocationAccountingGuard::new(usage_handle, executor_kind, is_root, now);
        let (grant, guard) = self.grants.issue_with_accounting(
            inv.grant_spec,
            permit,
            nested,
            scope,
            lease,
            Some(accounting_guard),
        );

        let engine_req = InvocationRequest::new(inv.module, inv.request)
            .with_grant(grant.clone())
            .with_limits(inv.limits)
            .with_cancel(inv.cancel)
            .with_priority(inv.priority)
            .with_static_env_json(inv.static_env_json)
            .with_props_json(inv.props_json);

        // 4. Invoke underlying engine
        let resp: InvocationResponse =
            match self.engine.invoke(engine_req, self.host_ops.clone()).await {
                Ok(r) => r,
                Err(e) => {
                    guard.record_failure(FailureKind::from_engine_error(&e));
                    guard.revoke_now(format!("engine invoke error: {e}"));
                    return Err(OrchestratorError::Engine(e));
                }
            };

        abort.disarm();

        // 5. Bind guard lifetime to response streaming + waitUntil completion so the grant and
        //    admission slot stay active while streaming and are atomically revoked immediately on
        //    completion, error, or client disconnect.
        let guard = Arc::new(guard);
        let (comp_tx, comp_rx) = oneshot::channel();
        let raw_completion = resp.completion;

        let body = match resp.body {
            ResponseBody::Stream(mut inner_stream) => {
                let (chunk_tx, chunk_rx) = mpsc::channel::<Result<Vec<u8>, EngineError>>(32);
                let client_cancel = CancellationToken::new();
                let cancel_watch = client_cancel.clone();
                let guard_stream = guard.clone();

                self.track_completion(guard, async move {
                    loop {
                        tokio::select! {
                            biased;
                            _ = cancel_watch.cancelled() => {
                                // Client disconnected or dropped stream: revoke grant immediately
                                // and propagate cancellation to the producer isolate.
                                guard_stream.record_failure(FailureKind::Cancelled);
                                guard_stream.grant().scope().cancel.cancel();
                                guard_stream.revoke_now("client cancelled stream");
                                inner_stream.cancel();
                                break;
                            }
                            maybe_chunk = inner_stream.next_chunk() => {
                                match maybe_chunk {
                                    Some(Ok(chunk)) => {
                                        let chunk_len = chunk.len() as u64;
                                        if chunk_tx.send(Ok(chunk)).await.is_err() {
                                            guard_stream.record_failure(FailureKind::Cancelled);
                                            guard_stream.grant().scope().cancel.cancel();
                                            guard_stream.revoke_now("stream receiver dropped");
                                            inner_stream.cancel();
                                            break;
                                        }
                                        guard_stream.record_response_bytes(chunk_len);
                                    }
                                    Some(Err(e)) => {
                                        guard_stream
                                            .record_failure(FailureKind::from_engine_error(&e));
                                        let _ = chunk_tx.send(Err(e)).await;
                                        guard_stream.revoke_now("stream error");
                                        break;
                                    }
                                    None => break,
                                }
                            }
                        }
                    }
                    drop(chunk_tx);
                    // Release the foreground admission slot as soon as the HTTP response stream
                    // ends so background `waitUntil` tasks cannot starve incoming requests.
                    guard_stream.release_admission_permit();
                    let res = match raw_completion.await {
                        Ok(r) => r,
                        Err(_) => Ok(InvocationStats::default()),
                    };
                    guard_stream.record_completion(&res);
                    guard_stream.revoke_now("stream completed");
                    let _ = comp_tx.send(res);
                });

                ResponseBody::Stream(BodyStream::new(chunk_rx, client_cancel))
            }
            other => {
                if let ResponseBody::Bytes(ref b) = other {
                    guard.record_response_bytes(b.len() as u64);
                }
                // Full response body is already materialized: release the foreground admission
                // permit immediately while keeping the grant & module lease alive until `waitUntil` finishes.
                guard.release_admission_permit();
                let guard_comp = guard.clone();
                self.track_completion(guard, async move {
                    let res = match raw_completion.await {
                        Ok(r) => r,
                        Err(_) => Ok(InvocationStats::default()),
                    };
                    guard_comp.record_completion(&res);
                    guard_comp.revoke_now("completed");
                    let _ = comp_tx.send(res);
                });
                other
            }
        };

        Ok(OrchestratedResponse {
            head: resp.head,
            body,
            grant,
            completion: comp_rx,
        })
    }

    // Completion futures can outlive their sockets. On forced shutdown drop
    // even a blocked stream send or an unresolved waitUntil, and revoke its grant.
    fn track_completion(
        &self,
        guard: Arc<ActiveInvocationGuard>,
        completion: impl Future<Output = ()> + Send + 'static,
    ) {
        let shutdown = self.shutdown_token.clone();
        self.completions.spawn(async move {
            tokio::select! {
                biased;
                _ = shutdown.cancelled() => {
                    guard.grant().scope().cancel.cancel();
                    guard.revoke_now("runtime shutdown");
                }
                _ = completion => {}
            }
        });
    }

    /// Wait for response and waitUntil tasks after all ingress services have
    /// stopped accepting calls. Nested work may still finish during this wait.
    pub async fn wait_for_completions(&self) {
        self.completions.close();
        self.completions.wait().await;
    }

    pub async fn shutdown(&self) {
        self.admission.mark_shutting_down();
        self.shutdown_token.cancel();
        self.wait_for_completions().await;
        self.engine.shutdown().await;
    }
}
