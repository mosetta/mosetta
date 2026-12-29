use crate::{
    CacheOpUsage, CpuTurnKind, EngineError, ExecutorKind, FetchOpUsage, ResourceUsageSink,
    SqlOpUsage, StorageOpUsage,
};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::Instant;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

/// Exact capability descriptors issued by the trusted loader, independent of the JS heap.
pub type Delegations = Arc<[serde_json::Value]>;

/// An operation selected by the host from the current project's issued fetcher.
/// It is never deserialized from JS or forwarded to another invocation.
pub struct CollectorRead {
    project_id: String,
    operation: String,
    body: parking_lot::Mutex<Option<Vec<u8>>>,
}

impl std::fmt::Debug for CollectorRead {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CollectorRead").finish_non_exhaustive()
    }
}

impl CollectorRead {
    pub fn new(project_id: String, operation: String, body: Vec<u8>) -> Self {
        Self {
            project_id,
            operation,
            body: parking_lot::Mutex::new(Some(body)),
        }
    }

    /// A callback can send only the request it was admitted for, once.
    pub fn claim(&self, project: &str, operation: &str, body: &[u8]) -> Option<&str> {
        if project != self.project_id || operation != self.operation {
            return None;
        }
        let mut pending = self.body.lock();
        if pending.as_deref()? != body {
            return None;
        }
        pending.take();
        Some(&self.project_id)
    }
}

struct EventBatch(Box<str>);

impl std::fmt::Debug for EventBatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EventBatch").finish_non_exhaustive()
    }
}

/// Host-only metadata. No caller-selected string or serialized JS payload carries trust.
#[derive(Clone, Debug)]
pub struct CallScope {
    pub delegations: Delegations,
    pub collector_read: Option<Arc<CollectorRead>>,
    pub cache_scope: Option<Arc<str>>,
    pub system: bool,
    pub builder: bool,
    pub quota: Option<String>,
    /// Trusted stable project ID of the root initiator (`None` for pure node/system work).
    /// Propagated across all nested invocations (including `sys:*`) without changing permissions,
    /// admission quota, or concurrency slots.
    pub initiator_project_id: Option<Arc<str>>,
    /// Optional host-only accounting sink bound to the initiator's bounded usage bucket.
    pub usage_sink: Option<Arc<dyn ResourceUsageSink>>,
    pub depth: u8,
    /// A project lane is already held by an ancestor of this call.
    pub has_project_ancestor: bool,
    pub deadline: Option<Instant>,
    pub cancel: CancellationToken,
    pub children: Arc<Semaphore>,
    pub foreground: Arc<AtomicBool>,
    pub buffer_budget: Arc<std::sync::atomic::AtomicUsize>,
    pub max_response_bytes: usize,
}

impl Default for CallScope {
    fn default() -> Self {
        let max_response_bytes = crate::ExecutionLimits::default().max_response_bytes;
        Self {
            delegations: Arc::default(),
            collector_read: None,
            cache_scope: None,
            system: false,
            builder: false,
            quota: None,
            initiator_project_id: None,
            usage_sink: None,
            depth: 0,
            has_project_ancestor: false,
            deadline: None,
            cancel: CancellationToken::new(),
            children: Arc::new(Semaphore::new(16)),
            foreground: Arc::new(AtomicBool::new(true)),
            buffer_budget: Arc::new(std::sync::atomic::AtomicUsize::new(max_response_bytes)),
            max_response_bytes,
        }
    }
}

/// Serializable descriptor of the capabilities granted to a single invocation.
///
/// Designed to cross a process boundary (IPC) without raw pointers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrantSpec {
    pub invocation_id: String,
    pub project_id: String,
    pub db_namespace: String,
    pub default_bucket: String,
    pub max_subrequests: u32,
    pub allow_outbound_fetch: bool,
    pub allowed_bindings: Vec<String>,
}

impl Default for GrantSpec {
    fn default() -> Self {
        Self {
            invocation_id: "inv-default".to_string(),
            project_id: "default".to_string(),
            db_namespace: "app_default".to_string(),
            default_bucket: "code".to_string(),
            max_subrequests: 50,
            allow_outbound_fetch: true,
            allowed_bindings: vec![
                "DATABASE".to_string(),
                "STORE".to_string(),
                "SECRETS".to_string(),
                "INVOKE".to_string(),
            ],
        }
    }
}

/// Live per-invocation capability handle with atomic revocation and subrequest accounting.
///
/// Held for the duration of the request, streaming response body, and `ctx.waitUntil` tasks,
/// then atomically revoked on completion, client cancellation, or error.
#[derive(Debug)]
pub struct InvocationGrant {
    spec: GrantSpec,
    scope: CallScope,
    stop: CancellationToken,
    active: AtomicBool,
    subrequests_used: AtomicU32,
    turn_cpu_recorded: AtomicBool,
    turn_cpu_us: AtomicU64,
    revoked_reason: RwLock<Option<String>>,
    returned_events: std::sync::OnceLock<EventBatch>,
}

impl InvocationGrant {
    pub fn new(spec: GrantSpec) -> Arc<Self> {
        Self::scoped(spec, CallScope::default())
    }

    pub fn new_system(spec: GrantSpec) -> Arc<Self> {
        Self::scoped(
            spec,
            CallScope {
                system: true,
                ..Default::default()
            },
        )
    }

    pub fn scope(&self) -> &CallScope {
        &self.scope
    }
    pub fn is_system(&self) -> bool {
        self.scope.system
    }
    pub fn is_nested(&self) -> bool {
        self.scope.depth != 0
    }
    /// Trusted stable initiator project ID (`None` for pure node/system-initiated calls).
    pub fn initiator_project_id(&self) -> Option<&str> {
        self.scope.initiator_project_id.as_deref()
    }
    /// Executor pool class for this specific invocation (`System` vs `Project`).
    pub fn executor_kind(&self) -> ExecutorKind {
        if self.scope.system {
            ExecutorKind::System
        } else {
            ExecutorKind::Project
        }
    }
    /// Record an actually executed engine CPU turn (startup, dispatch, timer, I/O continuation).
    /// Marks the grant as having per-turn CPU accounting so completion stats will not double-count.
    pub fn record_cpu_turn(&self, kind: CpuTurnKind, cpu_us: u64) {
        self.turn_cpu_recorded.store(true, Ordering::Release);
        self.turn_cpu_us.fetch_add(cpu_us, Ordering::Relaxed);
        if let Some(sink) = &self.scope.usage_sink {
            sink.record_cpu_turn(self.executor_kind(), kind, cpu_us);
        }
    }
    /// Returns `true` if the engine already reported CPU via per-turn hooks on this grant.
    pub fn has_turn_cpu_accounting(&self) -> bool {
        self.turn_cpu_recorded.load(Ordering::Acquire)
    }
    /// Cumulative CPU microseconds reported via per-turn hooks on this grant.
    pub fn turn_cpu_us(&self) -> u64 {
        self.turn_cpu_us.load(Ordering::Acquire)
    }
    pub fn record_sql_op(&self, usage: SqlOpUsage) {
        if let Some(sink) = &self.scope.usage_sink {
            sink.record_sql_op(self.executor_kind(), usage);
        }
    }
    pub fn record_storage_op(&self, usage: StorageOpUsage) {
        if let Some(sink) = &self.scope.usage_sink {
            sink.record_storage_op(self.executor_kind(), usage);
        }
    }
    pub fn record_fetch_op(&self, usage: FetchOpUsage) {
        if let Some(sink) = &self.scope.usage_sink {
            sink.record_fetch_op(self.executor_kind(), usage);
        }
    }
    pub fn record_cache_op(&self, usage: CacheOpUsage) {
        if let Some(sink) = &self.scope.usage_sink {
            sink.record_cache_op(self.executor_kind(), usage);
        }
    }
    pub fn record_buffer_bytes(&self, bytes: u64) {
        if bytes > 0
            && let Some(sink) = &self.scope.usage_sink
        {
            sink.record_buffer_bytes(bytes);
        }
    }
    /// Only the current loader can collect guest events, never an HTTP client.
    pub fn report_events(&self, events: String) {
        if events.len() <= 64 * 1024
            && !self.is_system()
            && self.is_active()
            && self
                .scope
                .delegations
                .iter()
                .any(|cap| cap["__mosettaCap"] == "telemetry" && cap["returnToLoader"] == true)
        {
            let _ = self
                .returned_events
                .set(EventBatch(events.into_boxed_str()));
        }
    }

    pub fn returned_events(&self) -> Option<&str> {
        self.returned_events.get().map(|batch| batch.0.as_ref())
    }

    pub fn cancel_token(&self) -> CancellationToken {
        self.stop.clone()
    }
    pub fn deadline(&self) -> Option<Instant> {
        self.scope.deadline
    }

    pub fn scoped(spec: GrantSpec, scope: CallScope) -> Arc<Self> {
        Arc::new(Self {
            spec,
            stop: scope.cancel.child_token(),
            scope,
            active: AtomicBool::new(true),
            subrequests_used: AtomicU32::new(0),
            turn_cpu_recorded: AtomicBool::new(false),
            turn_cpu_us: AtomicU64::new(0),
            revoked_reason: RwLock::new(None),
            returned_events: std::sync::OnceLock::new(),
        })
    }

    pub fn for_project(project_id: impl Into<String>, max_subrequests: u32) -> Arc<Self> {
        let project_id = project_id.into();
        let db_namespace = format!("app_{project_id}");
        let initiator: Arc<str> = Arc::from(project_id.as_str());
        Self::scoped(
            GrantSpec {
                invocation_id: format!("inv-{project_id}"),
                project_id,
                db_namespace,
                max_subrequests,
                ..GrantSpec::default()
            },
            CallScope {
                initiator_project_id: Some(initiator),
                ..Default::default()
            },
        )
    }

    pub fn spec(&self) -> &GrantSpec {
        &self.spec
    }

    #[inline]
    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
            && !self.stop.is_cancelled()
            && self
                .deadline()
                .is_none_or(|deadline| Instant::now() < deadline)
    }

    /// Atomically revoke all capabilities for this invocation.
    pub fn revoke(&self, reason: impl Into<String>) {
        if self
            .active
            .compare_exchange(true, false, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            *self.revoked_reason.write() = Some(reason.into());
            self.stop.cancel();
        }
    }

    pub fn revoked_reason(&self) -> Option<String> {
        self.revoked_reason.read().clone()
    }

    /// Ensure the grant has not been revoked before servicing a host op.
    pub fn check_active(&self) -> Result<(), EngineError> {
        if self.is_active() {
            Ok(())
        } else {
            let reason = self
                .revoked_reason
                .read()
                .clone()
                .unwrap_or_else(|| "invocation ended".to_string());
            Err(EngineError::CapabilityRevoked { reason })
        }
    }

    /// Ensure a named binding is permitted for this invocation.
    pub fn check_binding(&self, binding: &str) -> Result<(), EngineError> {
        self.check_active()?;
        if self.spec.allowed_bindings.iter().any(|b| b == binding) {
            Ok(())
        } else {
            Err(EngineError::CapabilityRevoked {
                reason: format!("binding '{binding}' not granted"),
            })
        }
    }

    /// Atomically charge one outbound subrequest against the grant's budget.
    pub fn consume_subrequest(&self) -> Result<u32, EngineError> {
        self.check_active()?;
        if !self.spec.allow_outbound_fetch {
            return Err(EngineError::CapabilityRevoked {
                reason: "outbound fetch not permitted".to_string(),
            });
        }
        let next = self.subrequests_used.fetch_add(1, Ordering::AcqRel) + 1;
        if next > self.spec.max_subrequests {
            Err(EngineError::SubrequestLimitExceeded {
                limit: self.spec.max_subrequests,
            })
        } else {
            Ok(next)
        }
    }

    pub fn subrequests_used(&self) -> u32 {
        self.subrequests_used.load(Ordering::Acquire)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CacheOpUsage, FetchOpUsage, SqlOpOutcome, SqlOpUsage, StorageOpUsage};
    use parking_lot::Mutex;

    #[derive(Debug, Default)]
    struct SpySink {
        turns: Mutex<Vec<(ExecutorKind, CpuTurnKind, u64)>>,
        sql_ops: Mutex<u64>,
        storage_ops: Mutex<u64>,
        fetch_ops: Mutex<u64>,
        cache_ops: Mutex<u64>,
        buffer_bytes: Mutex<u64>,
    }

    impl ResourceUsageSink for SpySink {
        fn record_cpu_turn(&self, executor: ExecutorKind, kind: CpuTurnKind, cpu_us: u64) {
            self.turns.lock().push((executor, kind, cpu_us));
        }
        fn record_sql_op(&self, _executor: ExecutorKind, _usage: SqlOpUsage) {
            *self.sql_ops.lock() += 1;
        }
        fn record_storage_op(&self, _executor: ExecutorKind, _usage: StorageOpUsage) {
            *self.storage_ops.lock() += 1;
        }
        fn record_fetch_op(&self, _executor: ExecutorKind, _usage: FetchOpUsage) {
            *self.fetch_ops.lock() += 1;
        }
        fn record_cache_op(&self, _executor: ExecutorKind, _usage: CacheOpUsage) {
            *self.cache_ops.lock() += 1;
        }
        fn record_buffer_bytes(&self, bytes: u64) {
            *self.buffer_bytes.lock() += bytes;
        }
    }

    #[test]
    fn grant_preserves_trusted_initiator_and_forwards_usage_to_sink() {
        let sink = Arc::new(SpySink::default());
        let sys_for_project = InvocationGrant::scoped(
            GrantSpec {
                project_id: "sys:auth".into(),
                ..Default::default()
            },
            CallScope {
                system: true,
                initiator_project_id: Some(Arc::from("proj-origin")),
                usage_sink: Some(sink.clone()),
                ..Default::default()
            },
        );
        assert_eq!(sys_for_project.initiator_project_id(), Some("proj-origin"));
        assert_eq!(sys_for_project.executor_kind(), ExecutorKind::System);
        assert!(!sys_for_project.has_turn_cpu_accounting());

        sys_for_project.record_cpu_turn(CpuTurnKind::Startup, 40);
        sys_for_project.record_cpu_turn(CpuTurnKind::Turn, 60);
        assert!(sys_for_project.has_turn_cpu_accounting());
        assert_eq!(sys_for_project.turn_cpu_us(), 100);

        sys_for_project.record_sql_op(SqlOpUsage {
            statements: 1,
            outcome: SqlOpOutcome::Ok,
            ..Default::default()
        });
        sys_for_project.record_storage_op(StorageOpUsage::default());
        sys_for_project.record_fetch_op(FetchOpUsage::default());
        sys_for_project.record_cache_op(CacheOpUsage::default());
        sys_for_project.record_buffer_bytes(512);

        assert_eq!(
            *sink.turns.lock(),
            vec![
                (ExecutorKind::System, CpuTurnKind::Startup, 40),
                (ExecutorKind::System, CpuTurnKind::Turn, 60),
            ]
        );
        assert_eq!(*sink.sql_ops.lock(), 1);
        assert_eq!(*sink.storage_ops.lock(), 1);
        assert_eq!(*sink.fetch_ops.lock(), 1);
        assert_eq!(*sink.cache_ops.lock(), 1);
        assert_eq!(*sink.buffer_bytes.lock(), 512);

        let pure_sys = InvocationGrant::new_system(GrantSpec::default());
        assert_eq!(pure_sys.initiator_project_id(), None);
        assert_eq!(pure_sys.executor_kind(), ExecutorKind::System);

        let prj = InvocationGrant::for_project("proj-direct", 5);
        assert_eq!(prj.initiator_project_id(), Some("proj-direct"));
        assert_eq!(prj.executor_kind(), ExecutorKind::Project);
    }
}
