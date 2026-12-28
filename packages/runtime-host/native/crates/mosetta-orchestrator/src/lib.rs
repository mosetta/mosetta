//! `mosetta-orchestrator` — fair admission scheduler, affinity + least-loaded spill routing,
//! granular LRU module eviction, and deterministic per-invocation capability grants.
//!
//! Strictly **zero** dependencies on `v8`; interacts with any JS runtime exclusively via
//! [`mosetta_host_api::JsEngine`] and [`mosetta_host_api::HostOps`].

pub mod admission;
pub mod error;
pub mod grant;
pub mod key;
pub mod lru;
pub mod metrics;

pub use admission::{AdmissionPermit, FairAdmission, FairAdmissionConfig};
pub use error::OrchestratorError;
pub use grant::{ActiveInvocationGuard, GrantIssuer};
pub use key::{PoolClass, TenantKey};
pub use lru::{LruConfig, ModuleLease, ModuleLruTracker};
pub use metrics::{OrchestratorMetrics, OrchestratorMetricsSnapshot};
pub use mosetta_host_api::{AgingConfig, Priority};

use mosetta_host_api::{
    BodyStream, CallScope, EngineError, EngineStats, ExecutionLimits, GrantSpec, HostOps,
    HttpRequest, HttpResponseHead, InvocationGrant, InvocationRequest, InvocationResponse,
    InvocationStats, JsEngine, ModuleGraph, ResponseBody,
};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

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
    parent: Option<CallScope>,
    pub delegations: mosetta_host_api::Delegations,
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
            parent: None,
            delegations: Arc::default(),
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
    shutdown_token: CancellationToken,
}

impl Orchestrator {
    pub fn new(
        engine: Arc<dyn JsEngine>,
        host_ops: Arc<dyn HostOps>,
        config: OrchestratorConfig,
    ) -> Arc<Self> {
        let metrics = Arc::new(OrchestratorMetrics::default());
        let admission = FairAdmission::new(config.admission, metrics.clone());
        let lru = ModuleLruTracker::new(config.lru, metrics.clone());
        let grants = GrantIssuer::new(metrics.clone());
        let shutdown_token = CancellationToken::new();

        let orch = Arc::new(Self {
            engine,
            host_ops,
            admission,
            lru,
            grants,
            metrics,
            shutdown_token: shutdown_token.clone(),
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
        let now = std::time::Instant::now();
        let own_deadline = now
            .checked_add(Duration::from_millis(inv.limits.wall_timeout_ms))
            .ok_or_else(|| EngineError::Internal("invalid invocation timeout".into()))?;
        let deadline = inv
            .parent
            .as_ref()
            .and_then(|p| p.deadline)
            .map_or(own_deadline, |t| t.min(own_deadline));
        let timeout = || EngineError::WallTimeoutExceeded {
            limit_ms: inv.limits.wall_timeout_ms,
        };
        if now >= deadline {
            return Err(timeout().into());
        }
        let mut scope = CallScope {
            delegations: inv.delegations,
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
            nested =
                Some(scope.children.clone().try_acquire_owned().map_err(|_| {
                    EngineError::HostOpError("nested invocation limit reached".into())
                })?);
        }
        let permit = if shares_slot {
            None
        } else {
            tokio::select! {
                biased;
                _ = inv.cancel.cancelled() => return Err(EngineError::Cancelled.into()),
                result = self.admission.acquire_with_priority(quota_tenant, inv.priority) => Some(result?),
                _ = tokio::time::sleep_until(deadline.into()) => return Err(timeout().into()),
            }
        };
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return Err(timeout().into());
        }
        inv.limits.wall_timeout_ms = remaining.as_millis().max(1) as u64;
        if inv.cancel.is_cancelled() {
            return Err(EngineError::Cancelled.into());
        }
        // Dropping the service future before headers must terminate outstanding engine work.
        let abort = inv.cancel.clone().drop_guard();

        // 2. Synchronous warm-module lease + LRU tracking (approximate graph size in bytes)
        let approx_bytes: usize = inv
            .module
            .modules
            .values()
            .map(|m| m.source.len())
            .sum::<usize>()
            .saturating_add(4096);
        let lease = self
            .lru
            .reserve(&inv.tenant, &inv.module.id, approx_bytes, self.engine.as_ref());

        // 3. Issue deterministic per-invocation grant bound to RAII lifecycle guard
        let (grant, guard) = self
            .grants
            .issue(inv.grant_spec, permit, nested, scope, lease);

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

                tokio::spawn(async move {
                    loop {
                        tokio::select! {
                            biased;
                            _ = cancel_watch.cancelled() => {
                                // Client disconnected or dropped stream: revoke grant immediately
                                // and propagate cancellation to the producer isolate.
                                guard_stream.grant().scope().cancel.cancel();
                                guard_stream.revoke_now("client cancelled stream");
                                inner_stream.cancel();
                                break;
                            }
                            maybe_chunk = inner_stream.next_chunk() => {
                                match maybe_chunk {
                                    Some(Ok(chunk)) => {
                                        if chunk_tx.send(Ok(chunk)).await.is_err() {
                                            guard_stream.grant().scope().cancel.cancel();
                                            guard_stream.revoke_now("stream receiver dropped");
                                            inner_stream.cancel();
                                            break;
                                        }
                                    }
                                    Some(Err(e)) => {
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
                    guard_stream.revoke_now("stream completed");
                    let _ = comp_tx.send(res);
                });

                ResponseBody::Stream(BodyStream::new(chunk_rx, client_cancel))
            }
            other => {
                // Full response body is already materialized: release the foreground admission
                // permit immediately while keeping the grant & module lease alive until `waitUntil` finishes.
                guard.release_admission_permit();
                let guard_comp = guard.clone();
                tokio::spawn(async move {
                    let res = match raw_completion.await {
                        Ok(r) => r,
                        Err(_) => Ok(InvocationStats::default()),
                    };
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

    pub async fn shutdown(&self) {
        self.admission.mark_shutting_down();
        self.shutdown_token.cancel();
        self.engine.shutdown().await;
    }
}
