use serde::{Deserialize, Serialize};
use std::fmt::Debug;

/// Execution pool class for attributing work to the executor while preserving the initiator.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutorKind {
    Project,
    System,
}

/// Kind of engine CPU slice actually executed on a worker thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CpuTurnKind {
    Startup,
    Turn,
}

/// Classification of SQL host operation outcomes (strictly free of SQL text or parameters).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SqlOpOutcome {
    #[default]
    Ok,
    Cancelled,
    Capacity,
    Denied,
    Error,
}

/// Observed resource metrics for one completed, failed, or cancelled SQL host operation.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SqlOpUsage {
    pub statements: u64,
    pub duration_us: u64,
    pub input_bytes: u64,
    pub output_bytes: u64,
    pub rows_read: u64,
    pub rows_written: u64,
    pub outcome: SqlOpOutcome,
}

/// Observed resource metrics for one object storage host operation (strictly free of keys/paths).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StorageOpUsage {
    pub duration_us: u64,
    pub read_bytes: u64,
    pub write_bytes: u64,
    pub ok: bool,
}

/// Observed resource metrics for one outbound fetch host operation (strictly free of URLs/headers).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FetchOpUsage {
    pub duration_us: u64,
    pub tx_bytes: u64,
    pub rx_bytes: u64,
    pub ok: bool,
}

/// Observed resource metrics for one process-cache host operation.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CacheOpUsage {
    pub hit: bool,
    pub miss: bool,
    pub write_bytes: u64,
}

/// Host-only accounting sink attached to [`crate::CallScope`] by the orchestrator.
///
/// Engines (`mosetta-engine-v8`) and host operations (`mosetta-host-ops`) report actually executed
/// CPU turns, SQL time/bytes, and I/O directly to the initiator's bounded accounting bucket with
/// zero locks and zero PII.
pub trait ResourceUsageSink: Send + Sync + Debug + 'static {
    fn record_cpu_turn(&self, executor: ExecutorKind, kind: CpuTurnKind, cpu_us: u64);
    fn record_sql_op(&self, executor: ExecutorKind, usage: SqlOpUsage);
    fn record_storage_op(&self, executor: ExecutorKind, usage: StorageOpUsage);
    fn record_fetch_op(&self, executor: ExecutorKind, usage: FetchOpUsage);
    fn record_cache_op(&self, executor: ExecutorKind, usage: CacheOpUsage);
    fn record_buffer_bytes(&self, bytes: u64);
}
