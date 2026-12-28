use crate::error::OrchestratorError;
use mosetta_host_api::{
    CacheOpUsage, CpuTurnKind, EngineError, ExecutorKind, FetchOpUsage, InvocationGrant,
    InvocationStats, ResourceUsageSink, SqlOpOutcome, SqlOpUsage, StorageOpUsage,
};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Instant;

const HIST_LINEAR_BUCKETS: usize = 16;
const HIST_LOG_GROUPS: usize = 27;
const HIST_SUB_BUCKETS: usize = 4;
const HIST_BUCKETS: usize = HIST_LINEAR_BUCKETS + HIST_LOG_GROUPS * HIST_SUB_BUCKETS + 1;

/// Configuration for bounded-cardinality per-project resource accounting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProjectAccountingConfig {
    /// Maximum number of distinct per-project series tracked simultaneously.
    /// Projects beyond this cap (and evicted idle series) are aggregated into `overflow`
    /// so total accounting remains strictly conserved with O(1) memory.
    pub max_tracked_projects: usize,
}

impl Default for ProjectAccountingConfig {
    fn default() -> Self {
        Self {
            max_tracked_projects: 256,
        }
    }
}

/// Classification of terminal invocation errors and admission rejections (strictly zero PII).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FailureKind {
    FairLimitExceeded,
    QueueTimeout,
    ShuttingDown,
    Cancelled,
    WallTimeout,
    CpuLimit,
    StartupCpuLimit,
    MemoryLimit,
    SubrequestLimit,
    ResponseSizeLimit,
    SsrfBlocked,
    CapabilityRevoked,
    JsException,
    HostOpError,
    ModuleLoadError,
    EngineUnavailable,
    Internal,
}

impl FailureKind {
    pub fn from_engine_error(err: &EngineError) -> Self {
        match err {
            EngineError::CpuLimitExceeded { .. } => Self::CpuLimit,
            EngineError::StartupCpuLimitExceeded { .. } => Self::StartupCpuLimit,
            EngineError::MemoryLimitExceeded { .. } => Self::MemoryLimit,
            EngineError::WallTimeoutExceeded { .. } => Self::WallTimeout,
            EngineError::SubrequestLimitExceeded { .. } => Self::SubrequestLimit,
            EngineError::ResponseSizeLimitExceeded { .. } => Self::ResponseSizeLimit,
            EngineError::SsrfBlocked { .. } => Self::SsrfBlocked,
            EngineError::CapabilityRevoked { .. } => Self::CapabilityRevoked,
            EngineError::Cancelled => Self::Cancelled,
            EngineError::ModuleLoadError(_) => Self::ModuleLoadError,
            EngineError::JsException(_) => Self::JsException,
            EngineError::HostOpError(_) => Self::HostOpError,
            EngineError::EngineUnavailable(_) => Self::EngineUnavailable,
            EngineError::Internal(_) => Self::Internal,
        }
    }

    pub fn from_orchestrator_error(err: &OrchestratorError) -> Self {
        match err {
            OrchestratorError::FairLimitExceeded { .. } => Self::FairLimitExceeded,
            OrchestratorError::QueueTimeout { .. } => Self::QueueTimeout,
            OrchestratorError::ShuttingDown => Self::ShuttingDown,
            OrchestratorError::Engine(e) => Self::from_engine_error(e),
        }
    }
}

/// Failure/rejection counters broken down by cause (zero PII, zero error messages).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailureBreakdown {
    pub fair_limit_exceeded: u64,
    pub queue_timeout: u64,
    pub shutting_down: u64,
    pub cancelled: u64,
    pub wall_timeout: u64,
    pub cpu_limit: u64,
    pub startup_cpu_limit: u64,
    pub memory_limit: u64,
    pub subrequest_limit: u64,
    pub response_size_limit: u64,
    pub ssrf_blocked: u64,
    pub capability_revoked: u64,
    pub js_exception: u64,
    pub host_op_error: u64,
    pub module_load_error: u64,
    pub engine_unavailable: u64,
    pub internal: u64,
}

impl FailureBreakdown {
    fn add_assign(&mut self, other: &Self) {
        self.fair_limit_exceeded = self
            .fair_limit_exceeded
            .saturating_add(other.fair_limit_exceeded);
        self.queue_timeout = self.queue_timeout.saturating_add(other.queue_timeout);
        self.shutting_down = self.shutting_down.saturating_add(other.shutting_down);
        self.cancelled = self.cancelled.saturating_add(other.cancelled);
        self.wall_timeout = self.wall_timeout.saturating_add(other.wall_timeout);
        self.cpu_limit = self.cpu_limit.saturating_add(other.cpu_limit);
        self.startup_cpu_limit = self
            .startup_cpu_limit
            .saturating_add(other.startup_cpu_limit);
        self.memory_limit = self.memory_limit.saturating_add(other.memory_limit);
        self.subrequest_limit = self
            .subrequest_limit
            .saturating_add(other.subrequest_limit);
        self.response_size_limit = self
            .response_size_limit
            .saturating_add(other.response_size_limit);
        self.ssrf_blocked = self.ssrf_blocked.saturating_add(other.ssrf_blocked);
        self.capability_revoked = self
            .capability_revoked
            .saturating_add(other.capability_revoked);
        self.js_exception = self.js_exception.saturating_add(other.js_exception);
        self.host_op_error = self.host_op_error.saturating_add(other.host_op_error);
        self.module_load_error = self
            .module_load_error
            .saturating_add(other.module_load_error);
        self.engine_unavailable = self
            .engine_unavailable
            .saturating_add(other.engine_unavailable);
        self.internal = self.internal.saturating_add(other.internal);
    }
}

/// Latency summary in microseconds for completed/terminated root invocations.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LatencySummary {
    pub samples: u64,
    pub total_us: u64,
    pub p50_us: u64,
    pub p95_us: u64,
    pub p99_us: u64,
    pub max_us: u64,
}

/// CPU accounting broken down by executor pool and turn kind.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CpuUsageSnapshot {
    pub total_us: u64,
    pub project_executor_us: u64,
    pub system_executor_us: u64,
    pub startup_us: u64,
    pub turns_total: u64,
    pub project_executor_turns: u64,
    pub system_executor_turns: u64,
}

impl CpuUsageSnapshot {
    fn add_assign(&mut self, other: &Self) {
        self.total_us = self.total_us.saturating_add(other.total_us);
        self.project_executor_us = self
            .project_executor_us
            .saturating_add(other.project_executor_us);
        self.system_executor_us = self
            .system_executor_us
            .saturating_add(other.system_executor_us);
        self.startup_us = self.startup_us.saturating_add(other.startup_us);
        self.turns_total = self.turns_total.saturating_add(other.turns_total);
        self.project_executor_turns = self
            .project_executor_turns
            .saturating_add(other.project_executor_turns);
        self.system_executor_turns = self
            .system_executor_turns
            .saturating_add(other.system_executor_turns);
    }
}

/// Observable SQL resource usage attributed to an initiator (strictly zero SQL text or params).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlUsageSnapshot {
    pub ops: u64,
    pub statements: u64,
    pub time_us: u64,
    pub input_bytes: u64,
    pub output_bytes: u64,
    pub rows_read: u64,
    pub rows_written: u64,
    pub errors: u64,
    pub cancellations: u64,
    pub capacity_rejections: u64,
    pub denied: u64,
}

impl SqlUsageSnapshot {
    fn add_assign(&mut self, other: &Self) {
        self.ops = self.ops.saturating_add(other.ops);
        self.statements = self.statements.saturating_add(other.statements);
        self.time_us = self.time_us.saturating_add(other.time_us);
        self.input_bytes = self.input_bytes.saturating_add(other.input_bytes);
        self.output_bytes = self.output_bytes.saturating_add(other.output_bytes);
        self.rows_read = self.rows_read.saturating_add(other.rows_read);
        self.rows_written = self.rows_written.saturating_add(other.rows_written);
        self.errors = self.errors.saturating_add(other.errors);
        self.cancellations = self.cancellations.saturating_add(other.cancellations);
        self.capacity_rejections = self
            .capacity_rejections
            .saturating_add(other.capacity_rejections);
        self.denied = self.denied.saturating_add(other.denied);
    }
}

/// Observable I/O, cache, and in-process buffer accounting (distinct from process RSS).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct IoAndBufferSnapshot {
    pub ingress_request_bytes: u64,
    pub ingress_response_bytes: u64,
    pub internal_buffer_bytes: u64,
    pub fetch_ops: u64,
    pub fetch_wait_us: u64,
    pub fetch_tx_bytes: u64,
    pub fetch_rx_bytes: u64,
    pub fetch_errors: u64,
    pub storage_ops: u64,
    pub storage_wait_us: u64,
    pub storage_read_bytes: u64,
    pub storage_write_bytes: u64,
    pub storage_errors: u64,
    pub cache_hits: u64,
    pub cache_misses: u64,
    pub cache_writes: u64,
    pub cache_bytes_written: u64,
}

impl IoAndBufferSnapshot {
    fn add_assign(&mut self, other: &Self) {
        self.ingress_request_bytes = self
            .ingress_request_bytes
            .saturating_add(other.ingress_request_bytes);
        self.ingress_response_bytes = self
            .ingress_response_bytes
            .saturating_add(other.ingress_response_bytes);
        self.internal_buffer_bytes = self
            .internal_buffer_bytes
            .saturating_add(other.internal_buffer_bytes);
        self.fetch_ops = self.fetch_ops.saturating_add(other.fetch_ops);
        self.fetch_wait_us = self.fetch_wait_us.saturating_add(other.fetch_wait_us);
        self.fetch_tx_bytes = self.fetch_tx_bytes.saturating_add(other.fetch_tx_bytes);
        self.fetch_rx_bytes = self.fetch_rx_bytes.saturating_add(other.fetch_rx_bytes);
        self.fetch_errors = self.fetch_errors.saturating_add(other.fetch_errors);
        self.storage_ops = self.storage_ops.saturating_add(other.storage_ops);
        self.storage_wait_us = self.storage_wait_us.saturating_add(other.storage_wait_us);
        self.storage_read_bytes = self
            .storage_read_bytes
            .saturating_add(other.storage_read_bytes);
        self.storage_write_bytes = self
            .storage_write_bytes
            .saturating_add(other.storage_write_bytes);
        self.storage_errors = self.storage_errors.saturating_add(other.storage_errors);
        self.cache_hits = self.cache_hits.saturating_add(other.cache_hits);
        self.cache_misses = self.cache_misses.saturating_add(other.cache_misses);
        self.cache_writes = self.cache_writes.saturating_add(other.cache_writes);
        self.cache_bytes_written = self
            .cache_bytes_written
            .saturating_add(other.cache_bytes_written);
    }
}

/// Complete resource usage snapshot for one attribution subject (`node`, one project, or `overflow`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourceUsageSnapshot {
    pub active_invocations: usize,
    pub active_root_invocations: usize,
    pub active_project_executors: usize,
    pub active_system_executors: usize,
    pub queued_invocations: usize,
    pub root_invocations_total: u64,
    pub nested_invocations_total: u64,
    pub queue_wait_us_total: u64,
    pub queue_wait_us_max: u64,
    pub cpu: CpuUsageSnapshot,
    pub sql: SqlUsageSnapshot,
    pub io: IoAndBufferSnapshot,
    pub errors_total: u64,
    pub failures: FailureBreakdown,
    pub latency: LatencySummary,
}

impl ResourceUsageSnapshot {
    fn add_without_latency(&mut self, other: &Self) {
        self.active_invocations = self
            .active_invocations
            .saturating_add(other.active_invocations);
        self.active_root_invocations = self
            .active_root_invocations
            .saturating_add(other.active_root_invocations);
        self.active_project_executors = self
            .active_project_executors
            .saturating_add(other.active_project_executors);
        self.active_system_executors = self
            .active_system_executors
            .saturating_add(other.active_system_executors);
        self.queued_invocations = self
            .queued_invocations
            .saturating_add(other.queued_invocations);
        self.root_invocations_total = self
            .root_invocations_total
            .saturating_add(other.root_invocations_total);
        self.nested_invocations_total = self
            .nested_invocations_total
            .saturating_add(other.nested_invocations_total);
        self.queue_wait_us_total = self
            .queue_wait_us_total
            .saturating_add(other.queue_wait_us_total);
        self.queue_wait_us_max = self.queue_wait_us_max.max(other.queue_wait_us_max);
        self.cpu.add_assign(&other.cpu);
        self.sql.add_assign(&other.sql);
        self.io.add_assign(&other.io);
        self.errors_total = self.errors_total.saturating_add(other.errors_total);
        self.failures.add_assign(&other.failures);
    }
}

/// One tracked project entry in an operator resource accounting snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectUsageEntry {
    pub project_id: String,
    pub usage: ResourceUsageSnapshot,
}

/// Bounded-cardinality operator snapshot of per-project and node-level resource consumption.
///
/// Strictly free of PII, SQL text, keys, URLs, or headers. Reports logical/observable buffers
/// rather than claiming an exact per-project breakdown of process RSS.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectAccountingSnapshot {
    pub max_tracked_projects: usize,
    pub tracked_projects: usize,
    pub evicted_series_total: u64,
    pub overflow_assignments_total: u64,
    /// Pure node/system-initiated work (`initiator_project_id == None`), separated from tenants.
    pub node: ResourceUsageSnapshot,
    /// Aggregated usage of untracked and evicted projects so totals remain conserved.
    pub overflow: ResourceUsageSnapshot,
    /// Active / recently active tracked project series (bounded by `max_tracked_projects`).
    pub projects: Vec<ProjectUsageEntry>,
    /// Exact sum across `node + overflow + projects`.
    pub total: ResourceUsageSnapshot,
}

struct LatencyHistogram {
    buckets: [AtomicU64; HIST_BUCKETS],
    samples: AtomicU64,
    total_us: AtomicU64,
    max_us: AtomicU64,
}

impl Default for LatencyHistogram {
    fn default() -> Self {
        Self {
            buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            samples: AtomicU64::new(0),
            total_us: AtomicU64::new(0),
            max_us: AtomicU64::new(0),
        }
    }
}

impl fmt::Debug for LatencyHistogram {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LatencyHistogram")
            .field("samples", &self.samples.load(Ordering::Relaxed))
            .field("max_us", &self.max_us.load(Ordering::Relaxed))
            .finish()
    }
}

#[derive(Clone)]
struct RawHistogram {
    buckets: [u64; HIST_BUCKETS],
    samples: u64,
    total_us: u64,
    max_us: u64,
}

impl Default for RawHistogram {
    fn default() -> Self {
        Self {
            buckets: [0; HIST_BUCKETS],
            samples: 0,
            total_us: 0,
            max_us: 0,
        }
    }
}

impl LatencyHistogram {
    #[inline]
    fn bucket_index(us: u64) -> usize {
        if us < HIST_LINEAR_BUCKETS as u64 {
            return us as usize;
        }
        let msb = (63 - us.leading_zeros()) as usize;
        let group = msb - 4;
        if group >= HIST_LOG_GROUPS {
            return HIST_BUCKETS - 1;
        }
        let sub = ((us >> (msb - 2)) & 0b11) as usize;
        HIST_LINEAR_BUCKETS + group * HIST_SUB_BUCKETS + sub
    }

    #[inline]
    fn bucket_upper_bound(idx: usize, max_us: u64) -> u64 {
        if idx < HIST_LINEAR_BUCKETS {
            return (idx as u64).min(max_us);
        }
        if idx >= HIST_BUCKETS - 1 {
            return max_us;
        }
        let offset = idx - HIST_LINEAR_BUCKETS;
        let group = offset / HIST_SUB_BUCKETS;
        let sub = (offset % HIST_SUB_BUCKETS) as u64;
        let msb = group + 4;
        let base = 1u64 << msb;
        let step = 1u64 << (msb - 2);
        let hi = base.saturating_add(sub.saturating_add(1).saturating_mul(step)).saturating_sub(1);
        hi.min(max_us)
    }

    fn record(&self, us: u64) {
        let idx = Self::bucket_index(us);
        self.buckets[idx].fetch_add(1, Ordering::Relaxed);
        self.samples.fetch_add(1, Ordering::Relaxed);
        self.total_us.fetch_add(us, Ordering::Relaxed);
        atomic_max(&self.max_us, us);
    }

    fn snapshot_raw(&self) -> RawHistogram {
        let mut buckets = [0u64; HIST_BUCKETS];
        for (dst, src) in buckets.iter_mut().zip(self.buckets.iter()) {
            *dst = src.load(Ordering::Relaxed);
        }
        RawHistogram {
            buckets,
            samples: self.samples.load(Ordering::Relaxed),
            total_us: self.total_us.load(Ordering::Relaxed),
            max_us: self.max_us.load(Ordering::Relaxed),
        }
    }
}

impl RawHistogram {
    fn merge(&mut self, other: &Self) {
        if other.samples == 0 && other.max_us == 0 {
            return;
        }
        for (dst, src) in self.buckets.iter_mut().zip(other.buckets.iter()) {
            if *src > 0 {
                *dst = dst.saturating_add(*src);
            }
        }
        self.samples = self.samples.saturating_add(other.samples);
        self.total_us = self.total_us.saturating_add(other.total_us);
        self.max_us = self.max_us.max(other.max_us);
    }

    /// Compute p50, p95, and p99 in a single pass over the fixed buckets.
    fn summary(&self) -> LatencySummary {
        let total: u64 = self.buckets.iter().copied().sum();
        if total == 0 {
            return LatencySummary {
                samples: self.samples,
                total_us: self.total_us,
                p50_us: 0,
                p95_us: 0,
                p99_us: 0,
                max_us: self.max_us,
            };
        }
        let t50 = total.saturating_mul(50).div_ceil(100).max(1);
        let t95 = total.saturating_mul(95).div_ceil(100).max(1);
        let t99 = total.saturating_mul(99).div_ceil(100).max(1);
        let (mut p50, mut p95, mut p99) = (None, None, None);
        let mut seen = 0u64;
        for (idx, &count) in self.buckets.iter().enumerate() {
            if count == 0 {
                continue;
            }
            seen = seen.saturating_add(count);
            if p50.is_none() && seen >= t50 {
                p50 = Some(LatencyHistogram::bucket_upper_bound(idx, self.max_us));
            }
            if p95.is_none() && seen >= t95 {
                p95 = Some(LatencyHistogram::bucket_upper_bound(idx, self.max_us));
            }
            if seen >= t99 {
                p99 = Some(LatencyHistogram::bucket_upper_bound(idx, self.max_us));
                break;
            }
        }
        let p50_us = p50.unwrap_or(self.max_us);
        let p95_us = p95.unwrap_or(self.max_us).max(p50_us);
        let p99_us = p99.unwrap_or(self.max_us).max(p95_us);
        LatencySummary {
            samples: self.samples,
            total_us: self.total_us,
            p50_us,
            p95_us,
            p99_us,
            max_us: self.max_us,
        }
    }
}

#[inline]
fn atomic_max(target: &AtomicU64, value: u64) {
    let mut cur = target.load(Ordering::Relaxed);
    while value > cur {
        match target.compare_exchange_weak(cur, value, Ordering::AcqRel, Ordering::Relaxed) {
            Ok(_) => break,
            Err(actual) => cur = actual,
        }
    }
}

/// Lock-free atomic counters for one accounting bucket (`node`, one tracked project, or `overflow`).
#[derive(Debug, Default)]
pub(crate) struct UsageCounters {
    live_handles: AtomicUsize,
    last_seq: AtomicU64,

    pub active_invocations: AtomicUsize,
    pub active_root_invocations: AtomicUsize,
    pub active_project_executors: AtomicUsize,
    pub active_system_executors: AtomicUsize,
    pub queued_invocations: AtomicUsize,
    pub root_invocations_total: AtomicU64,
    pub nested_invocations_total: AtomicU64,
    pub queue_wait_us_total: AtomicU64,
    pub queue_wait_us_max: AtomicU64,

    pub cpu_total_us: AtomicU64,
    pub cpu_project_executor_us: AtomicU64,
    pub cpu_system_executor_us: AtomicU64,
    pub cpu_startup_us: AtomicU64,
    pub cpu_turns_total: AtomicU64,
    pub cpu_project_executor_turns: AtomicU64,
    pub cpu_system_executor_turns: AtomicU64,

    pub sql_ops: AtomicU64,
    pub sql_statements: AtomicU64,
    pub sql_time_us: AtomicU64,
    pub sql_input_bytes: AtomicU64,
    pub sql_output_bytes: AtomicU64,
    pub sql_rows_read: AtomicU64,
    pub sql_rows_written: AtomicU64,
    pub sql_errors: AtomicU64,
    pub sql_cancellations: AtomicU64,
    pub sql_capacity_rejections: AtomicU64,
    pub sql_denied: AtomicU64,

    pub ingress_request_bytes: AtomicU64,
    pub ingress_response_bytes: AtomicU64,
    pub internal_buffer_bytes: AtomicU64,
    pub fetch_ops: AtomicU64,
    pub fetch_wait_us: AtomicU64,
    pub fetch_tx_bytes: AtomicU64,
    pub fetch_rx_bytes: AtomicU64,
    pub fetch_errors: AtomicU64,
    pub storage_ops: AtomicU64,
    pub storage_wait_us: AtomicU64,
    pub storage_read_bytes: AtomicU64,
    pub storage_write_bytes: AtomicU64,
    pub storage_errors: AtomicU64,
    pub cache_hits: AtomicU64,
    pub cache_misses: AtomicU64,
    pub cache_writes: AtomicU64,
    pub cache_bytes_written: AtomicU64,

    pub errors_total: AtomicU64,
    pub fail_fair_limit_exceeded: AtomicU64,
    pub fail_queue_timeout: AtomicU64,
    pub fail_shutting_down: AtomicU64,
    pub fail_cancelled: AtomicU64,
    pub fail_wall_timeout: AtomicU64,
    pub fail_cpu_limit: AtomicU64,
    pub fail_startup_cpu_limit: AtomicU64,
    pub fail_memory_limit: AtomicU64,
    pub fail_subrequest_limit: AtomicU64,
    pub fail_response_size_limit: AtomicU64,
    pub fail_ssrf_blocked: AtomicU64,
    pub fail_capability_revoked: AtomicU64,
    pub fail_js_exception: AtomicU64,
    pub fail_host_op_error: AtomicU64,
    pub fail_module_load_error: AtomicU64,
    pub fail_engine_unavailable: AtomicU64,
    pub fail_internal: AtomicU64,

    latency: LatencyHistogram,
}

impl UsageCounters {
    pub(crate) fn record_invocation_started(&self, is_root: bool) {
        if is_root {
            self.root_invocations_total.fetch_add(1, Ordering::Relaxed);
        } else {
            self.nested_invocations_total
                .fetch_add(1, Ordering::Relaxed);
        }
    }

    pub(crate) fn record_queue_wait_us(&self, wait_us: u64) {
        if wait_us > 0 {
            self.queue_wait_us_total
                .fetch_add(wait_us, Ordering::Relaxed);
            atomic_max(&self.queue_wait_us_max, wait_us);
        }
    }

    pub(crate) fn record_ingress_request_bytes(&self, bytes: u64) {
        if bytes > 0 {
            self.ingress_request_bytes
                .fetch_add(bytes, Ordering::Relaxed);
        }
    }

    pub(crate) fn record_ingress_response_bytes(&self, bytes: u64) {
        if bytes > 0 {
            self.ingress_response_bytes
                .fetch_add(bytes, Ordering::Relaxed);
        }
    }

    pub(crate) fn record_internal_buffer_bytes(&self, bytes: u64) {
        if bytes > 0 {
            self.internal_buffer_bytes
                .fetch_add(bytes, Ordering::Relaxed);
        }
    }

    pub(crate) fn record_failure(&self, kind: FailureKind) {
        self.errors_total.fetch_add(1, Ordering::Relaxed);
        let counter = match kind {
            FailureKind::FairLimitExceeded => &self.fail_fair_limit_exceeded,
            FailureKind::QueueTimeout => &self.fail_queue_timeout,
            FailureKind::ShuttingDown => &self.fail_shutting_down,
            FailureKind::Cancelled => &self.fail_cancelled,
            FailureKind::WallTimeout => &self.fail_wall_timeout,
            FailureKind::CpuLimit => &self.fail_cpu_limit,
            FailureKind::StartupCpuLimit => &self.fail_startup_cpu_limit,
            FailureKind::MemoryLimit => &self.fail_memory_limit,
            FailureKind::SubrequestLimit => &self.fail_subrequest_limit,
            FailureKind::ResponseSizeLimit => &self.fail_response_size_limit,
            FailureKind::SsrfBlocked => &self.fail_ssrf_blocked,
            FailureKind::CapabilityRevoked => &self.fail_capability_revoked,
            FailureKind::JsException => &self.fail_js_exception,
            FailureKind::HostOpError => &self.fail_host_op_error,
            FailureKind::ModuleLoadError => &self.fail_module_load_error,
            FailureKind::EngineUnavailable => &self.fail_engine_unavailable,
            FailureKind::Internal => &self.fail_internal,
        };
        counter.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn record_root_latency_us(&self, us: u64) {
        self.latency.record(us);
    }

    /// Snapshot raw counters and histogram buckets without computing latency percentiles yet.
    fn snapshot_raw(&self) -> (ResourceUsageSnapshot, RawHistogram) {
        let raw_hist = self.latency.snapshot_raw();
        let snap = ResourceUsageSnapshot {
            active_invocations: self.active_invocations.load(Ordering::Acquire),
            active_root_invocations: self.active_root_invocations.load(Ordering::Acquire),
            active_project_executors: self.active_project_executors.load(Ordering::Acquire),
            active_system_executors: self.active_system_executors.load(Ordering::Acquire),
            queued_invocations: self.queued_invocations.load(Ordering::Acquire),
            root_invocations_total: self.root_invocations_total.load(Ordering::Relaxed),
            nested_invocations_total: self.nested_invocations_total.load(Ordering::Relaxed),
            queue_wait_us_total: self.queue_wait_us_total.load(Ordering::Relaxed),
            queue_wait_us_max: self.queue_wait_us_max.load(Ordering::Relaxed),
            cpu: CpuUsageSnapshot {
                total_us: self.cpu_total_us.load(Ordering::Relaxed),
                project_executor_us: self.cpu_project_executor_us.load(Ordering::Relaxed),
                system_executor_us: self.cpu_system_executor_us.load(Ordering::Relaxed),
                startup_us: self.cpu_startup_us.load(Ordering::Relaxed),
                turns_total: self.cpu_turns_total.load(Ordering::Relaxed),
                project_executor_turns: self.cpu_project_executor_turns.load(Ordering::Relaxed),
                system_executor_turns: self.cpu_system_executor_turns.load(Ordering::Relaxed),
            },
            sql: SqlUsageSnapshot {
                ops: self.sql_ops.load(Ordering::Relaxed),
                statements: self.sql_statements.load(Ordering::Relaxed),
                time_us: self.sql_time_us.load(Ordering::Relaxed),
                input_bytes: self.sql_input_bytes.load(Ordering::Relaxed),
                output_bytes: self.sql_output_bytes.load(Ordering::Relaxed),
                rows_read: self.sql_rows_read.load(Ordering::Relaxed),
                rows_written: self.sql_rows_written.load(Ordering::Relaxed),
                errors: self.sql_errors.load(Ordering::Relaxed),
                cancellations: self.sql_cancellations.load(Ordering::Relaxed),
                capacity_rejections: self.sql_capacity_rejections.load(Ordering::Relaxed),
                denied: self.sql_denied.load(Ordering::Relaxed),
            },
            io: IoAndBufferSnapshot {
                ingress_request_bytes: self.ingress_request_bytes.load(Ordering::Relaxed),
                ingress_response_bytes: self.ingress_response_bytes.load(Ordering::Relaxed),
                internal_buffer_bytes: self.internal_buffer_bytes.load(Ordering::Relaxed),
                fetch_ops: self.fetch_ops.load(Ordering::Relaxed),
                fetch_wait_us: self.fetch_wait_us.load(Ordering::Relaxed),
                fetch_tx_bytes: self.fetch_tx_bytes.load(Ordering::Relaxed),
                fetch_rx_bytes: self.fetch_rx_bytes.load(Ordering::Relaxed),
                fetch_errors: self.fetch_errors.load(Ordering::Relaxed),
                storage_ops: self.storage_ops.load(Ordering::Relaxed),
                storage_wait_us: self.storage_wait_us.load(Ordering::Relaxed),
                storage_read_bytes: self.storage_read_bytes.load(Ordering::Relaxed),
                storage_write_bytes: self.storage_write_bytes.load(Ordering::Relaxed),
                storage_errors: self.storage_errors.load(Ordering::Relaxed),
                cache_hits: self.cache_hits.load(Ordering::Relaxed),
                cache_misses: self.cache_misses.load(Ordering::Relaxed),
                cache_writes: self.cache_writes.load(Ordering::Relaxed),
                cache_bytes_written: self.cache_bytes_written.load(Ordering::Relaxed),
            },
            errors_total: self.errors_total.load(Ordering::Relaxed),
            failures: FailureBreakdown {
                fair_limit_exceeded: self.fail_fair_limit_exceeded.load(Ordering::Relaxed),
                queue_timeout: self.fail_queue_timeout.load(Ordering::Relaxed),
                shutting_down: self.fail_shutting_down.load(Ordering::Relaxed),
                cancelled: self.fail_cancelled.load(Ordering::Relaxed),
                wall_timeout: self.fail_wall_timeout.load(Ordering::Relaxed),
                cpu_limit: self.fail_cpu_limit.load(Ordering::Relaxed),
                startup_cpu_limit: self.fail_startup_cpu_limit.load(Ordering::Relaxed),
                memory_limit: self.fail_memory_limit.load(Ordering::Relaxed),
                subrequest_limit: self.fail_subrequest_limit.load(Ordering::Relaxed),
                response_size_limit: self.fail_response_size_limit.load(Ordering::Relaxed),
                ssrf_blocked: self.fail_ssrf_blocked.load(Ordering::Relaxed),
                capability_revoked: self.fail_capability_revoked.load(Ordering::Relaxed),
                js_exception: self.fail_js_exception.load(Ordering::Relaxed),
                host_op_error: self.fail_host_op_error.load(Ordering::Relaxed),
                module_load_error: self.fail_module_load_error.load(Ordering::Relaxed),
                engine_unavailable: self.fail_engine_unavailable.load(Ordering::Relaxed),
                internal: self.fail_internal.load(Ordering::Relaxed),
            },
            latency: LatencySummary::default(),
        };
        (snap, raw_hist)
    }
}

impl ResourceUsageSink for UsageCounters {
    fn record_cpu_turn(&self, executor: ExecutorKind, kind: CpuTurnKind, cpu_us: u64) {
        self.cpu_total_us.fetch_add(cpu_us, Ordering::Relaxed);
        self.cpu_turns_total.fetch_add(1, Ordering::Relaxed);
        if kind == CpuTurnKind::Startup {
            self.cpu_startup_us.fetch_add(cpu_us, Ordering::Relaxed);
        }
        match executor {
            ExecutorKind::Project => {
                self.cpu_project_executor_us
                    .fetch_add(cpu_us, Ordering::Relaxed);
                self.cpu_project_executor_turns
                    .fetch_add(1, Ordering::Relaxed);
            }
            ExecutorKind::System => {
                self.cpu_system_executor_us
                    .fetch_add(cpu_us, Ordering::Relaxed);
                self.cpu_system_executor_turns
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    fn record_sql_op(&self, _executor: ExecutorKind, usage: SqlOpUsage) {
        self.sql_ops.fetch_add(1, Ordering::Relaxed);
        if usage.statements > 0 {
            self.sql_statements
                .fetch_add(usage.statements, Ordering::Relaxed);
        }
        if usage.duration_us > 0 {
            self.sql_time_us
                .fetch_add(usage.duration_us, Ordering::Relaxed);
        }
        if usage.input_bytes > 0 {
            self.sql_input_bytes
                .fetch_add(usage.input_bytes, Ordering::Relaxed);
        }
        if usage.output_bytes > 0 {
            self.sql_output_bytes
                .fetch_add(usage.output_bytes, Ordering::Relaxed);
        }
        if usage.rows_read > 0 {
            self.sql_rows_read
                .fetch_add(usage.rows_read, Ordering::Relaxed);
        }
        if usage.rows_written > 0 {
            self.sql_rows_written
                .fetch_add(usage.rows_written, Ordering::Relaxed);
        }
        match usage.outcome {
            SqlOpOutcome::Ok => {}
            SqlOpOutcome::Cancelled => {
                self.sql_cancellations.fetch_add(1, Ordering::Relaxed);
            }
            SqlOpOutcome::Capacity => {
                self.sql_capacity_rejections.fetch_add(1, Ordering::Relaxed);
            }
            SqlOpOutcome::Denied => {
                self.sql_denied.fetch_add(1, Ordering::Relaxed);
            }
            SqlOpOutcome::Error => {
                self.sql_errors.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    fn record_storage_op(&self, _executor: ExecutorKind, usage: StorageOpUsage) {
        self.storage_ops.fetch_add(1, Ordering::Relaxed);
        if usage.duration_us > 0 {
            self.storage_wait_us
                .fetch_add(usage.duration_us, Ordering::Relaxed);
        }
        if usage.read_bytes > 0 {
            self.storage_read_bytes
                .fetch_add(usage.read_bytes, Ordering::Relaxed);
        }
        if usage.write_bytes > 0 {
            self.storage_write_bytes
                .fetch_add(usage.write_bytes, Ordering::Relaxed);
        }
        if !usage.ok {
            self.storage_errors.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn record_fetch_op(&self, _executor: ExecutorKind, usage: FetchOpUsage) {
        self.fetch_ops.fetch_add(1, Ordering::Relaxed);
        if usage.duration_us > 0 {
            self.fetch_wait_us
                .fetch_add(usage.duration_us, Ordering::Relaxed);
        }
        if usage.tx_bytes > 0 {
            self.fetch_tx_bytes
                .fetch_add(usage.tx_bytes, Ordering::Relaxed);
        }
        if usage.rx_bytes > 0 {
            self.fetch_rx_bytes
                .fetch_add(usage.rx_bytes, Ordering::Relaxed);
        }
        if !usage.ok {
            self.fetch_errors.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn record_cache_op(&self, _executor: ExecutorKind, usage: CacheOpUsage) {
        if usage.hit {
            self.cache_hits.fetch_add(1, Ordering::Relaxed);
        }
        if usage.miss {
            self.cache_misses.fetch_add(1, Ordering::Relaxed);
        }
        if usage.write_bytes > 0 {
            self.cache_writes.fetch_add(1, Ordering::Relaxed);
            self.cache_bytes_written
                .fetch_add(usage.write_bytes, Ordering::Relaxed);
        }
    }

    fn record_buffer_bytes(&self, bytes: u64) {
        self.record_internal_buffer_bytes(bytes);
    }
}

/// Live handle pinning a tracked project series against eviction until every reference
/// (grant, CallScope, engine turn, HostOp, and completion guard) has been dropped.
pub(crate) struct UsageHandle {
    counters: Arc<UsageCounters>,
    pinned: bool,
}

impl UsageHandle {
    pub(crate) fn counters(&self) -> &Arc<UsageCounters> {
        &self.counters
    }
}

impl fmt::Debug for UsageHandle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UsageHandle").finish_non_exhaustive()
    }
}

impl Drop for UsageHandle {
    fn drop(&mut self) {
        if self.pinned {
            self.counters.live_handles.fetch_sub(1, Ordering::AcqRel);
        }
    }
}

impl ResourceUsageSink for UsageHandle {
    fn record_cpu_turn(&self, executor: ExecutorKind, kind: CpuTurnKind, cpu_us: u64) {
        self.counters.record_cpu_turn(executor, kind, cpu_us);
    }

    fn record_sql_op(&self, executor: ExecutorKind, usage: SqlOpUsage) {
        self.counters.record_sql_op(executor, usage);
    }

    fn record_storage_op(&self, executor: ExecutorKind, usage: StorageOpUsage) {
        self.counters.record_storage_op(executor, usage);
    }

    fn record_fetch_op(&self, executor: ExecutorKind, usage: FetchOpUsage) {
        self.counters.record_fetch_op(executor, usage);
    }

    fn record_cache_op(&self, executor: ExecutorKind, usage: CacheOpUsage) {
        self.counters.record_cache_op(executor, usage);
    }

    fn record_buffer_bytes(&self, bytes: u64) {
        self.counters.record_buffer_bytes(bytes);
    }
}

/// RAII accounting guard attached to [`crate::ActiveInvocationGuard`] so active counters and
/// terminal outcomes are recorded exactly once across completion, cancellation, error, or shutdown.
pub(crate) struct InvocationAccountingGuard {
    handle: Arc<UsageHandle>,
    executor: ExecutorKind,
    is_root: bool,
    started_at: Instant,
    active_released: AtomicBool,
    outcome_recorded: AtomicBool,
}

impl InvocationAccountingGuard {
    pub(crate) fn new(
        handle: Arc<UsageHandle>,
        executor: ExecutorKind,
        is_root: bool,
        started_at: Instant,
    ) -> Self {
        let c = handle.counters();
        c.active_invocations.fetch_add(1, Ordering::AcqRel);
        if is_root {
            c.active_root_invocations.fetch_add(1, Ordering::AcqRel);
        }
        match executor {
            ExecutorKind::Project => {
                c.active_project_executors.fetch_add(1, Ordering::AcqRel);
            }
            ExecutorKind::System => {
                c.active_system_executors.fetch_add(1, Ordering::AcqRel);
            }
        }
        Self {
            handle,
            executor,
            is_root,
            started_at,
            active_released: AtomicBool::new(false),
            outcome_recorded: AtomicBool::new(false),
        }
    }

    pub(crate) fn record_response_bytes(&self, bytes: u64) {
        if self.is_root {
            self.handle.counters().record_ingress_response_bytes(bytes);
        } else {
            self.handle.counters().record_internal_buffer_bytes(bytes);
        }
    }

    pub(crate) fn record_completion(
        &self,
        grant: &InvocationGrant,
        res: &Result<InvocationStats, EngineError>,
    ) {
        if self
            .outcome_recorded
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            match res {
                Ok(stats) => {
                    // Only fall back to InvocationStats CPU when the engine did not report
                    // per-turn CPU via `grant.record_cpu_turn(...)` (prevents double-counting).
                    if !grant.has_turn_cpu_accounting() && stats.cpu_time_us > 0 {
                        self.handle.record_cpu_turn(
                            self.executor,
                            CpuTurnKind::Turn,
                            stats.cpu_time_us,
                        );
                    }
                }
                Err(err) => {
                    self.handle
                        .counters()
                        .record_failure(FailureKind::from_engine_error(err));
                }
            }
            if self.is_root {
                self.handle
                    .counters()
                    .record_root_latency_us(self.started_at.elapsed().as_micros() as u64);
            }
        }
    }

    pub(crate) fn record_failure(&self, kind: FailureKind) {
        if self
            .outcome_recorded
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            self.handle.counters().record_failure(kind);
            if self.is_root {
                self.handle
                    .counters()
                    .record_root_latency_us(self.started_at.elapsed().as_micros() as u64);
            }
        }
    }

    pub(crate) fn release_active(&self, revoke_reason: &str) {
        if !self.outcome_recorded.load(Ordering::Acquire) {
            let kind = if revoke_reason == "runtime shutdown" {
                FailureKind::ShuttingDown
            } else {
                FailureKind::Cancelled
            };
            self.record_failure(kind);
        }
        if self
            .active_released
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            let c = self.handle.counters();
            c.active_invocations.fetch_sub(1, Ordering::AcqRel);
            if self.is_root {
                c.active_root_invocations.fetch_sub(1, Ordering::AcqRel);
            }
            match self.executor {
                ExecutorKind::Project => {
                    c.active_project_executors.fetch_sub(1, Ordering::AcqRel);
                }
                ExecutorKind::System => {
                    c.active_system_executors.fetch_sub(1, Ordering::AcqRel);
                }
            }
        }
    }
}

impl Drop for InvocationAccountingGuard {
    fn drop(&mut self) {
        self.release_active("invocation dropped");
    }
}

#[derive(Clone, Default)]
struct EvictedAccumulator {
    usage: ResourceUsageSnapshot,
    hist: RawHistogram,
}

#[derive(Default)]
struct ProjectTable {
    entries: HashMap<Arc<str>, Arc<UsageCounters>>,
    lru: VecDeque<(Arc<str>, u64)>,
    /// Cumulative counters folded exclusively from evicted idle series under the table write lock.
    /// Captured together with `entries` under a single read lock so snapshots never drop or
    /// double-count a series across concurrent evictions.
    evicted: EvictedAccumulator,
    evictions: u64,
    overflow_assignments: u64,
}

/// Bounded-cardinality registry tracking per-project and node-level resource consumption.
pub struct ProjectAccounting {
    config: ProjectAccountingConfig,
    node: Arc<UsageHandle>,
    /// Direct overflow bucket used only when all tracked slots are active (never receives evictions).
    overflow_live: Arc<UsageHandle>,
    table: RwLock<ProjectTable>,
    touch_seq: AtomicU64,
}

impl ProjectAccounting {
    pub fn new(config: ProjectAccountingConfig) -> Self {
        Self {
            config,
            node: Arc::new(UsageHandle {
                counters: Arc::new(UsageCounters::default()),
                pinned: false,
            }),
            overflow_live: Arc::new(UsageHandle {
                counters: Arc::new(UsageCounters::default()),
                pinned: false,
            }),
            table: RwLock::new(ProjectTable::default()),
            touch_seq: AtomicU64::new(1),
        }
    }

    pub fn config(&self) -> ProjectAccountingConfig {
        self.config
    }

    /// Resolve a pinned handle for the trusted initiator project ID (`None` -> node/system bucket).
    pub(crate) fn acquire(&self, initiator: Option<&str>) -> Arc<UsageHandle> {
        let Some(project_id) = initiator else {
            return self.node.clone();
        };

        // Fast path: already tracked (shared read lock only).
        {
            let table = self.table.read();
            if let Some(counters) = table.entries.get(project_id) {
                counters.live_handles.fetch_add(1, Ordering::AcqRel);
                let seq = self.touch_seq.fetch_add(1, Ordering::Relaxed) + 1;
                counters.last_seq.store(seq, Ordering::Relaxed);
                return Arc::new(UsageHandle {
                    counters: counters.clone(),
                    pinned: true,
                });
            }
        }

        // Slow path: insert or evict one idle LRU entry (or route to overflow if all slots are active).
        let mut table = self.table.write();
        if let Some(counters) = table.entries.get(project_id) {
            counters.live_handles.fetch_add(1, Ordering::AcqRel);
            let seq = self.touch_seq.fetch_add(1, Ordering::Relaxed) + 1;
            counters.last_seq.store(seq, Ordering::Relaxed);
            return Arc::new(UsageHandle {
                counters: counters.clone(),
                pinned: true,
            });
        }

        if self.config.max_tracked_projects == 0 {
            table.overflow_assignments = table.overflow_assignments.saturating_add(1);
            return self.overflow_live.clone();
        }

        if table.entries.len() >= self.config.max_tracked_projects {
            let max_steps = table.lru.len().saturating_mul(2).saturating_add(8);
            let mut evicted = false;
            for _ in 0..max_steps {
                let Some((cand_id, queued_seq)) = table.lru.pop_front() else {
                    break;
                };
                let Some(cand) = table.entries.get(&cand_id) else {
                    continue;
                };
                let cur_seq = cand.last_seq.load(Ordering::Relaxed);
                if cur_seq != queued_seq {
                    table.lru.push_back((cand_id, cur_seq));
                    continue;
                }
                if cand.live_handles.load(Ordering::Acquire) > 0 {
                    table.lru.push_back((cand_id, cur_seq));
                    continue;
                }
                if let Some(victim) = table.entries.remove(&cand_id) {
                    // Fold idle victim into `table.evicted` under write lock so any snapshot
                    // sees `victim` either in `entries` or in `evicted`, never neither and never both.
                    let (v_usage, v_hist) = victim.snapshot_raw();
                    table.evicted.usage.add_without_latency(&v_usage);
                    table.evicted.hist.merge(&v_hist);
                    table.evictions = table.evictions.saturating_add(1);
                    evicted = true;
                }
                break;
            }
            if !evicted {
                table.overflow_assignments = table.overflow_assignments.saturating_add(1);
                return self.overflow_live.clone();
            }
        }

        let id: Arc<str> = Arc::from(project_id);
        let seq = self.touch_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let counters = Arc::new(UsageCounters::default());
        counters.live_handles.store(1, Ordering::Relaxed);
        counters.last_seq.store(seq, Ordering::Relaxed);
        table.entries.insert(id.clone(), counters.clone());
        table.lru.push_back((id, seq));
        Arc::new(UsageHandle {
            counters,
            pinned: true,
        })
    }

    /// Take a consistent, bounded-cardinality snapshot for operators.
    pub fn snapshot(&self) -> ProjectAccountingSnapshot {
        self.snapshot_top(None)
    }

    /// Take an operator snapshot keeping at most `limit` top tracked projects in `projects`
    /// and folding any remaining tracked projects into the view's `overflow` bucket.
    ///
    /// Acquires `table.read()` only long enough to clone the evicted accumulator and Arc references
    /// to live tracked rows. Counter reads, histogram percentiles, sorting, and top-N folding run
    /// completely outside the lock so operator snapshots never stall request dispatch or rotation.
    pub fn snapshot_top(&self, limit: Option<usize>) -> ProjectAccountingSnapshot {
        let (
            mut overflow_snap,
            mut overflow_hist,
            series_refs,
            evicted_series_total,
            overflow_assignments_total,
        ) = {
            let table = self.table.read();
            let mut refs = Vec::with_capacity(table.entries.len());
            for (id, counters) in &table.entries {
                refs.push((id.clone(), counters.clone()));
            }
            (
                table.evicted.usage.clone(),
                table.evicted.hist.clone(),
                refs,
                table.evictions,
                table.overflow_assignments,
            )
        };

        // Read direct-overflow and node counters outside the lock; neither is ever moved to/from `entries`.
        let (live_ov_snap, live_ov_hist) = self.overflow_live.counters().snapshot_raw();
        overflow_snap.add_without_latency(&live_ov_snap);
        overflow_hist.merge(&live_ov_hist);

        let (mut node_snap, node_hist) = self.node.counters().snapshot_raw();
        node_snap.latency = node_hist.summary();

        let mut tracked: Vec<(Arc<str>, ResourceUsageSnapshot, RawHistogram)> =
            Vec::with_capacity(series_refs.len());
        for (id, counters) in series_refs {
            let (usage, hist) = counters.snapshot_raw();
            tracked.push((id, usage, hist));
        }

        let cmp_rows = |a: &(Arc<str>, ResourceUsageSnapshot, RawHistogram),
                        b: &(Arc<str>, ResourceUsageSnapshot, RawHistogram)| {
            b.1.cpu
                .total_us
                .cmp(&a.1.cpu.total_us)
                .then_with(|| b.1.sql.time_us.cmp(&a.1.sql.time_us))
                .then_with(|| {
                    (b.1.root_invocations_total + b.1.nested_invocations_total)
                        .cmp(&(a.1.root_invocations_total + a.1.nested_invocations_total))
                })
                .then_with(|| a.0.cmp(&b.0))
        };

        if let Some(max_items) = limit
            && tracked.len() > max_items
        {
            if max_items > 0 {
                tracked.select_nth_unstable_by(max_items - 1, cmp_rows);
                tracked[..max_items].sort_by(cmp_rows);
            }
            for (_, usage, hist) in tracked.drain(max_items..) {
                overflow_snap.add_without_latency(&usage);
                overflow_hist.merge(&hist);
            }
        } else {
            tracked.sort_by(cmp_rows);
        }

        overflow_snap.latency = overflow_hist.summary();

        let mut total_snap = ResourceUsageSnapshot::default();
        let mut total_hist = RawHistogram::default();
        total_snap.add_without_latency(&node_snap);
        total_hist.merge(&node_hist);
        total_snap.add_without_latency(&overflow_snap);
        total_hist.merge(&overflow_hist);

        let mut projects = Vec::with_capacity(tracked.len());
        for (id, mut usage, hist) in tracked {
            usage.latency = hist.summary();
            total_snap.add_without_latency(&usage);
            total_hist.merge(&hist);
            projects.push(ProjectUsageEntry {
                project_id: id.to_string(),
                usage,
            });
        }
        total_snap.latency = total_hist.summary();

        ProjectAccountingSnapshot {
            max_tracked_projects: self.config.max_tracked_projects,
            tracked_projects: projects.len(),
            evicted_series_total,
            overflow_assignments_total,
            node: node_snap,
            overflow: overflow_snap,
            projects,
            total: total_snap,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latency_histogram_percentiles_and_merging() {
        let h1 = LatencyHistogram::default();
        for _ in 0..90 {
            h1.record(1_000);
        }
        for _ in 0..8 {
            h1.record(20_000);
        }
        for _ in 0..2 {
            h1.record(100_000);
        }
        let s1 = h1.snapshot_raw().summary();
        assert_eq!(s1.samples, 100);
        assert_eq!(s1.max_us, 100_000);
        assert!(s1.p50_us >= 1_000 && s1.p50_us <= 1_279);
        assert!(s1.p95_us >= 20_000 && s1.p95_us <= 24_575);
        assert_eq!(s1.p99_us, 100_000);
        assert!(s1.p50_us <= s1.p95_us && s1.p95_us <= s1.p99_us && s1.p99_us <= s1.max_us);

        let h2 = LatencyHistogram::default();
        h2.record(5);
        h2.record(u64::MAX / 2);
        let mut merged_raw = h1.snapshot_raw();
        merged_raw.merge(&h2.snapshot_raw());
        let merged = merged_raw.summary();
        assert_eq!(merged.samples, 102);
        assert_eq!(merged.max_us, u64::MAX / 2);
    }

    #[test]
    fn concurrent_rotation_during_snapshots_preserves_monotonic_total_cpu() {
        let acc = Arc::new(ProjectAccounting::new(ProjectAccountingConfig {
            max_tracked_projects: 32,
        }));
        let done = Arc::new(AtomicBool::new(false));
        let writers = 4usize;
        let per_writer = 2_500u64; // 10,000 total distinct projects rotating through 32 slots
        let cpu_per_project = 17u64;

        let mut handles = Vec::new();
        for w in 0..writers {
            let acc_w = acc.clone();
            handles.push(std::thread::spawn(move || {
                for i in 0..per_writer {
                    let pid = format!("rot-{w}-{i:05}");
                    let h = acc_w.acquire(Some(&pid));
                    h.counters().record_invocation_started(true);
                    h.record_cpu_turn(ExecutorKind::Project, CpuTurnKind::Turn, cpu_per_project);
                    h.counters().record_root_latency_us(120);
                    drop(h);
                }
            }));
        }

        // Continuously sample snapshot_top(20) while writers evict thousands of series concurrently.
        let reader = {
            let acc_r = acc.clone();
            let done_r = done.clone();
            std::thread::spawn(move || {
                let mut prev_cpu = 0u64;
                let mut prev_inv = 0u64;
                let mut snapshots = 0u64;
                while !done_r.load(Ordering::Acquire) {
                    let snap = acc_r.snapshot_top(Some(20));
                    assert!(snap.projects.len() <= 20);
                    assert!(
                        snap.total.cpu.total_us >= prev_cpu,
                        "total CPU regressed during rotation: prev={prev_cpu}, curr={}",
                        snap.total.cpu.total_us
                    );
                    assert!(
                        snap.total.root_invocations_total >= prev_inv,
                        "total invocations regressed during rotation: prev={prev_inv}, curr={}",
                        snap.total.root_invocations_total
                    );
                    let sum_proj_cpu: u64 =
                        snap.projects.iter().map(|p| p.usage.cpu.total_us).sum();
                    assert_eq!(
                        sum_proj_cpu + snap.overflow.cpu.total_us + snap.node.cpu.total_us,
                        snap.total.cpu.total_us
                    );
                    prev_cpu = snap.total.cpu.total_us;
                    prev_inv = snap.total.root_invocations_total;
                    snapshots += 1;
                }
                snapshots
            })
        };

        for h in handles {
            h.join().unwrap();
        }
        done.store(true, Ordering::Release);
        let sampled = reader.join().unwrap();
        assert!(sampled > 0, "reader must observe concurrent rotation");

        let final_snap = acc.snapshot_top(Some(20));
        let expected_projects = (writers as u64) * per_writer;
        assert_eq!(final_snap.projects.len(), 20);
        assert_eq!(final_snap.total.root_invocations_total, expected_projects);
        assert_eq!(
            final_snap.total.cpu.total_us,
            expected_projects * cpu_per_project
        );
        assert_eq!(final_snap.total.active_invocations, 0);
        assert!(final_snap.evicted_series_total > 0);
    }

    #[test]
    fn bounded_series_conserves_totals_across_ten_thousand_projects() {
        let acc = ProjectAccounting::new(ProjectAccountingConfig {
            max_tracked_projects: 64,
        });
        // Node work stays isolated from projects
        let node = acc.acquire(None);
        node.counters().record_invocation_started(true);
        node.record_cpu_turn(ExecutorKind::System, CpuTurnKind::Turn, 777);
        drop(node);

        for i in 0..10_000u64 {
            let pid = format!("proj-{i}");
            let h = acc.acquire(Some(&pid));
            h.counters().record_invocation_started(true);
            h.record_cpu_turn(ExecutorKind::Project, CpuTurnKind::Turn, 10);
            h.record_sql_op(
                ExecutorKind::Project,
                SqlOpUsage {
                    statements: 1,
                    duration_us: 25,
                    input_bytes: 32,
                    output_bytes: 64,
                    rows_read: 2,
                    rows_written: 1,
                    outcome: SqlOpOutcome::Ok,
                },
            );
            h.counters().record_root_latency_us(100);
            drop(h);
        }

        let snap = acc.snapshot();
        assert_eq!(snap.max_tracked_projects, 64);
        assert_eq!(snap.tracked_projects, 64);
        assert_eq!(snap.projects.len(), 64);
        assert_eq!(snap.evicted_series_total, 10_000 - 64);
        assert_eq!(snap.node.cpu.total_us, 777);
        assert_eq!(snap.node.root_invocations_total, 1);

        let sum_project_cpu: u64 = snap.projects.iter().map(|p| p.usage.cpu.total_us).sum();
        assert_eq!(sum_project_cpu + snap.overflow.cpu.total_us, 100_000);
        assert_eq!(snap.total.cpu.total_us, 100_777);
        assert_eq!(snap.total.sql.ops, 10_000);
        assert_eq!(snap.total.sql.time_us, 250_000);
        assert_eq!(snap.total.sql.rows_read, 20_000);
        assert_eq!(snap.total.root_invocations_total, 10_001);
        assert_eq!(snap.total.latency.samples, 10_000);

        // Top-N projection also conserves totals exactly
        let top10 = acc.snapshot_top(Some(10));
        assert_eq!(top10.projects.len(), 10);
        assert_eq!(top10.total.cpu.total_us, 100_777);
        let top10_cpu: u64 = top10.projects.iter().map(|p| p.usage.cpu.total_us).sum();
        assert_eq!(top10_cpu + top10.overflow.cpu.total_us, 100_000);
    }

    #[test]
    fn active_series_are_never_evicted_and_overflow_preserves_active_gauges() {
        let acc = ProjectAccounting::new(ProjectAccountingConfig {
            max_tracked_projects: 2,
        });
        let h1 = acc.acquire(Some("p1"));
        let h2 = acc.acquire(Some("p2"));
        let g1 = InvocationAccountingGuard::new(h1.clone(), ExecutorKind::Project, true, Instant::now());
        let g2 = InvocationAccountingGuard::new(h2.clone(), ExecutorKind::Project, true, Instant::now());

        // Third concurrent project cannot evict active p1/p2 -> lands in overflow
        let h3 = acc.acquire(Some("p3"));
        let g3 = InvocationAccountingGuard::new(h3.clone(), ExecutorKind::Project, true, Instant::now());

        let mid = acc.snapshot();
        assert_eq!(mid.tracked_projects, 2);
        assert_eq!(mid.overflow_assignments_total, 1);
        assert_eq!(mid.overflow.active_invocations, 1);
        assert_eq!(mid.total.active_invocations, 3);

        g1.record_failure(FailureKind::Cancelled);
        g2.record_failure(FailureKind::WallTimeout);
        g3.record_failure(FailureKind::Cancelled);
        drop(g3);
        drop(h3);
        drop(g2);
        drop(h2);
        drop(g1);
        drop(h1);

        let end = acc.snapshot();
        assert_eq!(end.total.active_invocations, 0);
        assert_eq!(end.overflow.active_invocations, 0);
        assert_eq!(end.total.errors_total, 3);
        assert_eq!(end.total.failures.cancelled, 2);
        assert_eq!(end.total.failures.wall_timeout, 1);
    }

    #[test]
    #[ignore]
    fn synthetic_microbench_accounting_10k_and_top20() {
        fn rss_kib() -> u64 {
            let pid = std::process::id().to_string();
            std::process::Command::new("ps")
                .args(["-o", "rss=", "-p", &pid])
                .output()
                .ok()
                .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse().ok())
                .unwrap_or(0)
        }

        let pids: Vec<String> = (0..10_000).map(|i| format!("p-{i:05}")).collect();
        let rss0 = rss_kib();

        // A. Pure ProjectAccounting: 10,000 distinct cold initiators (max=256)
        let acc = ProjectAccounting::new(ProjectAccountingConfig {
            max_tracked_projects: 256,
        });
        let t_cold = Instant::now();
        for pid in &pids {
            let h = acc.acquire(Some(pid));
            h.counters().record_invocation_started(true);
            h.record_cpu_turn(ExecutorKind::Project, CpuTurnKind::Turn, 25);
            h.counters().record_root_latency_us(150);
            drop(h);
        }
        let dt_cold = t_cold.elapsed();
        let rss_cold = rss_kib();

        // B. Pure ProjectAccounting: 10,000 hot hits across the 256 tracked projects (zero eviction)
        let t_hot = Instant::now();
        for i in 0..10_000usize {
            let h = acc.acquire(Some(&pids[9_744 + (i % 256)]));
            h.counters().record_invocation_started(true);
            h.record_cpu_turn(ExecutorKind::Project, CpuTurnKind::Turn, 25);
            h.counters().record_root_latency_us(150);
            drop(h);
        }
        let dt_hot = t_hot.elapsed();

        // C. Pure ProjectAccounting: 10,000 distinct initiators (max=0 overflow-only)
        let acc0 = ProjectAccounting::new(ProjectAccountingConfig {
            max_tracked_projects: 0,
        });
        let t_ov = Instant::now();
        for pid in &pids {
            let h = acc0.acquire(Some(pid));
            h.counters().record_invocation_started(true);
            h.record_cpu_turn(ExecutorKind::Project, CpuTurnKind::Turn, 25);
            h.counters().record_root_latency_us(150);
            drop(h);
        }
        let dt_ov = t_ov.elapsed();

        // D. snapshot_top(20) x 1,000 on 256 tracked rows
        let t_top20 = Instant::now();
        let mut last = acc.snapshot_top(Some(20));
        for _ in 1..1_000 {
            last = acc.snapshot_top(Some(20));
        }
        let dt_top20 = t_top20.elapsed();
        assert_eq!(last.projects.len(), 20);

        // E. 4-thread concurrent 10,000 distinct rotations (max=256)
        let acc_mt = Arc::new(ProjectAccounting::new(ProjectAccountingConfig {
            max_tracked_projects: 256,
        }));
        let pids_arc = Arc::new(pids);
        let t_mt = Instant::now();
        let mut threads = Vec::new();
        for w in 0..4usize {
            let a = acc_mt.clone();
            let ps = pids_arc.clone();
            threads.push(std::thread::spawn(move || {
                for i in (w * 2_500)..((w + 1) * 2_500) {
                    let h = a.acquire(Some(&ps[i]));
                    h.counters().record_invocation_started(true);
                    h.record_cpu_turn(ExecutorKind::Project, CpuTurnKind::Turn, 25);
                    h.counters().record_root_latency_us(150);
                    drop(h);
                }
            }));
        }
        for t in threads {
            t.join().unwrap();
        }
        let dt_mt = t_mt.elapsed();
        let rss_end = rss_kib();

        eprintln!("=== PURE ProjectAccounting MICROBENCH ===");
        eprintln!(
            "cold_10k_max256: {:?} ({:.2} us/op), rss_kib: {} -> {}",
            dt_cold,
            dt_cold.as_secs_f64() * 1e6 / 10_000.0,
            rss0,
            rss_cold
        );
        eprintln!(
            "hot_10k_max256:  {:?} ({:.2} us/op)",
            dt_hot,
            dt_hot.as_secs_f64() * 1e6 / 10_000.0
        );
        eprintln!(
            "ov_10k_max0:     {:?} ({:.2} us/op)",
            dt_ov,
            dt_ov.as_secs_f64() * 1e6 / 10_000.0
        );
        eprintln!(
            "mt4_10k_max256:  {:?} ({:.2} us/op), rss_kib_end: {}",
            dt_mt,
            dt_mt.as_secs_f64() * 1e6 / 10_000.0,
            rss_end
        );
        eprintln!(
            "snapshot_top20 (1000x): {:?} ({:.2} us/call), series_struct_bytes={}",
            dt_top20,
            dt_top20.as_secs_f64() * 1e6 / 1_000.0,
            std::mem::size_of::<UsageCounters>()
        );
    }
}
