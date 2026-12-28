use mosetta_host_api::{AgingConfig, Priority};
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use std::path::PathBuf;
use std::time::Duration;

/// Durability barrier mode for SQLite WAL commits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SyncMode {
    /// `PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;` (macOS `F_FULLFSYNC`, Linux `fsync`/`fdatasync`).
    #[default]
    FullFsync,
    /// `PRAGMA synchronous = FULL; PRAGMA fullfsync = OFF;` (POSIX `fsync`).
    Full,
    /// `PRAGMA synchronous = NORMAL; PRAGMA fullfsync = OFF;` (WAL checkpoint fsync).
    Normal,
}

/// Scheduling priority for concurrent SQL reads and Group Commit writes (`P0 > P1 > P2`).
///
/// High/Critical queries (such as `registry` / auth lookups and cluster-forwarded SQL) execute
/// ahead of `Normal` and `Background` work while anti-starvation aging guarantees `Background`
/// work makes bounded progress.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum QueryPriority {
    High,
    #[default]
    Normal,
    Background,
}

impl From<Priority> for QueryPriority {
    fn from(p: Priority) -> Self {
        match p {
            Priority::Critical => Self::High,
            Priority::Normal => Self::Normal,
            Priority::Background => Self::Background,
        }
    }
}

impl From<QueryPriority> for Priority {
    fn from(p: QueryPriority) -> Self {
        match p {
            QueryPriority::High => Self::Critical,
            QueryPriority::Normal => Self::Normal,
            QueryPriority::Background => Self::Background,
        }
    }
}

/// Read consistency mode for replicated databases.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ReadConsistency {
    /// Serve immediately from the local snapshot.
    #[default]
    Eventual,
    /// Wait until the local replica has applied at least `min_lsn` (bounded by `timeout_ms`).
    Strong { min_lsn: u64, timeout_ms: u64 },
}

/// Logical namespace classification for multi-tenant SQLite databases.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NamespaceKind {
    /// Shared platform control-plane database (`registry.sqlite`), pinned in memory & high-priority.
    Registry,
    /// Isolated per-project database (`app_<projectId>.sqlite`).
    App(String),
    /// Isolated per-project internal service/outbox database (`internal_<projectId>.sqlite`).
    Internal(String),
    /// Per-palette database under ADR-0095 (`pal_<hash>.sqlite` or `app_palette-<hash>.sqlite`).
    Palette(String),
    /// Generic validated namespace (`<name>.sqlite`).
    Custom(String),
}

impl NamespaceKind {
    pub fn classify(namespace: &str) -> Result<Self, crate::SqlError> {
        let canonical = normalize_namespace(namespace)?;
        if canonical == "registry" {
            Ok(Self::Registry)
        } else if let Some(hash) = canonical.strip_prefix("app_palette-") {
            Ok(Self::Palette(hash.to_string()))
        } else if let Some(project) = canonical.strip_prefix("app_") {
            Ok(Self::App(project.to_string()))
        } else if let Some(project) = canonical.strip_prefix("internal_") {
            Ok(Self::Internal(project.to_string()))
        } else if let Some(hash) = canonical.strip_prefix("pal_") {
            Ok(Self::Palette(hash.to_string()))
        } else {
            Ok(Self::Custom(canonical))
        }
    }

    pub fn is_pinned(&self) -> bool {
        matches!(self, Self::Registry)
    }

    pub fn default_priority(&self) -> QueryPriority {
        match self {
            Self::Registry => QueryPriority::High,
            _ => QueryPriority::Normal,
        }
    }
}

/// Normalize legacy `sqld` namespace names into `mosetta-sql`'s canonical flat `.sqlite` stem:
/// - `default` -> `registry`
/// - `app-<id>` (including `app-palette-<hash>`) -> `app_<id>`
/// - `internal-<id>` -> `internal_<id>`
/// - `pal-<hash>` -> `pal_<hash>`
///
/// Guarantees a single deterministic file and cache key across legacy `sqld` layouts and native
/// `mosetta-rt` callers without altering interior hyphens (e.g. UUIDs).
pub fn normalize_namespace(namespace: &str) -> Result<String, crate::SqlError> {
    validate_namespace(namespace)?;
    if namespace == "default" || namespace == "registry" {
        return Ok("registry".to_string());
    }
    if let Some(rest) = namespace.strip_prefix("app-") {
        if rest.is_empty() {
            return Err(crate::SqlError::InvalidNamespace(namespace.to_string()));
        }
        return Ok(format!("app_{rest}"));
    }
    if let Some(rest) = namespace.strip_prefix("internal-") {
        if rest.is_empty() {
            return Err(crate::SqlError::InvalidNamespace(namespace.to_string()));
        }
        return Ok(format!("internal_{rest}"));
    }
    if let Some(rest) = namespace.strip_prefix("pal-") {
        if rest.is_empty() {
            return Err(crate::SqlError::InvalidNamespace(namespace.to_string()));
        }
        return Ok(format!("pal_{rest}"));
    }
    Ok(namespace.to_string())
}

/// Strict validation of database namespace identifiers to prevent path traversal.
pub fn validate_namespace(namespace: &str) -> Result<(), crate::SqlError> {
    if namespace.is_empty() || namespace.len() > 128 {
        return Err(crate::SqlError::InvalidNamespace(namespace.to_string()));
    }
    let bytes = namespace.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return Err(crate::SqlError::InvalidNamespace(namespace.to_string()));
    }
    if namespace.contains("..") {
        return Err(crate::SqlError::InvalidNamespace(namespace.to_string()));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    {
        return Err(crate::SqlError::InvalidNamespace(namespace.to_string()));
    }
    Ok(())
}

/// Configuration for [`crate::SqlEngine`].
#[derive(Debug, Clone)]
pub struct SqlEngineConfig {
    pub data_dir: PathBuf,
    pub sync_mode: SyncMode,
    /// Maximum number of concurrently open non-pinned databases before LRU eviction.
    pub max_open_dbs: usize,
    /// Admission budget for SQL issued by external invocations.
    pub capacity: crate::SqlCapacityLimits,
    /// Concurrent `READ_ONLY` WAL reader connections per normal namespace.
    pub readers_per_db: usize,
    /// Dedicated high-priority reader connections per namespace (reserved for priority reads).
    pub high_priority_readers_per_db: usize,
    /// Prepared statement cache capacity per SQLite connection.
    pub stmt_cache_capacity: usize,
    /// Maximum number of concurrent write requests merged into one Group Commit transaction.
    pub max_group_size: usize,
    /// Optional microsecond linger window to coalesce writers (0 = drain immediately ready queue).
    pub group_linger_us: u64,
    /// Busy timeout for SQLite connections.
    pub busy_timeout: Duration,
    /// Enable WAL frame capture for primary-to-replica replication.
    pub enable_wal_capture: bool,
    /// Number of recent committed WAL batches retained in memory per DB for fast replica catch-up.
    pub wal_history_limit: usize,
    /// Global byte budget across all open databases for in-memory WAL frame history (default 16 MiB).
    /// History is only retained for databases with active replication subscribers or incremental backup
    /// retention enabled, preventing unbounded memory growth when idle.
    pub wal_history_max_bytes: usize,
    /// Safe post-capture `PRAGMA wal_checkpoint(PASSIVE)` threshold (bytes) when WAL capture is
    /// enabled (`0` disables automatic passive checkpointing). Prevents unbounded `-wal` growth.
    pub wal_checkpoint_threshold_bytes: u64,
    /// Anti-starvation aging configuration for `P0 > P1 > P2` SQL reader and writer queues.
    pub aging: AgingConfig,
}

impl SqlEngineConfig {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            sync_mode: SyncMode::FullFsync,
            max_open_dbs: 256,
            capacity: crate::SqlCapacityLimits::default(),
            readers_per_db: 4,
            high_priority_readers_per_db: 2,
            stmt_cache_capacity: 128,
            max_group_size: 128,
            group_linger_us: 0,
            busy_timeout: Duration::from_secs(5),
            enable_wal_capture: false,
            wal_history_limit: 2048,
            wal_history_max_bytes: 16 * 1024 * 1024,
            wal_checkpoint_threshold_bytes: 16 * 1024 * 1024,
            aging: AgingConfig::default(),
        }
    }

    pub fn with_aging(mut self, aging: AgingConfig) -> Self {
        self.aging = aging;
        self
    }

    pub fn with_sync_mode(mut self, mode: SyncMode) -> Self {
        self.sync_mode = mode;
        self
    }

    pub fn with_max_open_dbs(mut self, max_open_dbs: usize) -> Self {
        self.max_open_dbs = max_open_dbs.max(1);
        self
    }

    pub fn with_readers_per_db(mut self, readers: usize) -> Self {
        self.readers_per_db = readers.max(1);
        self
    }

    pub fn with_wal_capture(mut self, enabled: bool) -> Self {
        self.enable_wal_capture = enabled;
        self
    }

    pub fn with_wal_checkpoint_threshold_bytes(mut self, threshold_bytes: u64) -> Self {
        self.wal_checkpoint_threshold_bytes = threshold_bytes;
        self
    }

    pub fn with_wal_history_max_bytes(mut self, max_bytes: usize) -> Self {
        self.wal_history_max_bytes = max_bytes;
        self
    }

    pub fn with_max_group_size(mut self, size: usize) -> Self {
        self.max_group_size = size.max(1);
        self
    }

    pub fn with_group_linger_us(mut self, us: u64) -> Self {
        self.group_linger_us = us;
        self
    }
}

/// Typed SQLite value used across `mosetta-sql` and Hrana v2.
#[derive(Debug, Clone, PartialEq)]
pub enum SqlValue {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl SqlValue {
    /// Convert a JSON parameter coming from JS/HostOps into a typed SQLite parameter.
    pub fn from_json(v: &JsonValue) -> Result<Self, crate::SqlError> {
        match v {
            JsonValue::Null => Ok(Self::Null),
            JsonValue::Bool(b) => Ok(Self::Integer(if *b { 1 } else { 0 })),
            JsonValue::Number(n) => {
                if let Some(i) = n.as_i64() {
                    Ok(Self::Integer(i))
                } else if let Some(u) = n.as_u64() {
                    if u <= i64::MAX as u64 {
                        Ok(Self::Integer(u as i64))
                    } else {
                        Ok(Self::Real(u as f64))
                    }
                } else if let Some(f) = n.as_f64() {
                    if !f.is_finite() {
                        return Err(crate::SqlError::InvalidParameter(
                            "non-finite float parameter".to_string(),
                        ));
                    }
                    Ok(Self::Real(f))
                } else {
                    Err(crate::SqlError::InvalidParameter(
                        "unsupported numeric value".to_string(),
                    ))
                }
            }
            JsonValue::String(s) => Ok(Self::Text(s.clone())),
            JsonValue::Array(arr) => {
                // Support byte arrays passed from JS Uint8Array serialization
                let mut bytes = Vec::with_capacity(arr.len());
                for item in arr {
                    let b = item.as_u64().ok_or_else(|| {
                        crate::SqlError::InvalidParameter(
                            "array SQL parameter must contain bytes (0..=255)".to_string(),
                        )
                    })?;
                    if b > 255 {
                        return Err(crate::SqlError::InvalidParameter(
                            "byte value out of range".to_string(),
                        ));
                    }
                    bytes.push(b as u8);
                }
                Ok(Self::Blob(bytes))
            }
            JsonValue::Object(map) => {
                // Support `{ "$blobBase64": "..." }` or `{ "type": "Buffer", "data": [...] }`
                if let Some(b64) = map.get("$blobBase64").and_then(|v| v.as_str()) {
                    use base64::Engine as _;
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(b64)
                        .map_err(|e| crate::SqlError::InvalidParameter(format!("invalid base64 blob: {e}")))?;
                    return Ok(Self::Blob(bytes));
                }
                Err(crate::SqlError::InvalidParameter(
                    "object SQL parameters are not supported".to_string(),
                ))
            }
        }
    }

    pub fn to_json(&self) -> JsonValue {
        match self {
            Self::Null => JsonValue::Null,
            Self::Integer(i) => json!(i),
            Self::Real(f) => {
                if f.is_finite() {
                    json!(f)
                } else {
                    JsonValue::Null
                }
            }
            Self::Text(s) => JsonValue::String(s.clone()),
            Self::Blob(bytes) => {
                JsonValue::Array(bytes.iter().map(|b| JsonValue::from(*b)).collect())
            }
        }
    }

    pub fn to_rusqlite(&self) -> rusqlite::types::Value {
        match self {
            Self::Null => rusqlite::types::Value::Null,
            Self::Integer(i) => rusqlite::types::Value::Integer(*i),
            Self::Real(f) => rusqlite::types::Value::Real(*f),
            Self::Text(s) => rusqlite::types::Value::Text(s.clone()),
            Self::Blob(b) => rusqlite::types::Value::Blob(b.clone()),
        }
    }

    pub fn from_rusqlite_ref(v: rusqlite::types::ValueRef<'_>) -> Self {
        match v {
            rusqlite::types::ValueRef::Null => Self::Null,
            rusqlite::types::ValueRef::Integer(i) => Self::Integer(i),
            rusqlite::types::ValueRef::Real(f) => Self::Real(f),
            rusqlite::types::ValueRef::Text(t) => {
                Self::Text(String::from_utf8_lossy(t).into_owned())
            }
            rusqlite::types::ValueRef::Blob(b) => Self::Blob(b.to_vec()),
        }
    }
}

/// Structured timing & volume metrics for a single SQL operation or Group Commit batch.
///
/// Never contains SQL query text, parameter values, or PII.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlPhaseTimings {
    pub queue_wait_us: u64,
    pub begin_us: u64,
    pub statements_us: u64,
    pub commit_us: u64,
    pub group_size: u32,
    pub rows_read: u64,
    pub rows_written: u64,
}

/// Cumulative observability snapshot across `SqlEngine` (safe to expose in telemetry/health).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SqlMetricsSnapshot {
    // Host-op SQL only. Wait includes slot acquisition and dispatch to SQLite.
    #[serde(default)]
    pub scoped_queue_wait_us: u64,
    #[serde(default)]
    pub scoped_statements_us: u64,
    #[serde(default)]
    pub scoped_rejections: u64,
    #[serde(default)]
    pub scoped_cancellations: u64,
    #[serde(default)]
    pub scoped_requests: u64,
    #[serde(default)]
    pub scoped_active_requests: usize,
    #[serde(default)]
    pub scoped_active_bytes: usize,

    pub total_reads: u64,
    pub total_high_priority_reads: u64,
    pub total_writes: u64,
    pub total_groups: u64,
    pub max_group_size: u32,
    pub avg_group_size: f64,
    pub total_queue_wait_us: u64,
    pub total_begin_us: u64,
    pub total_statements_us: u64,
    pub total_commit_us: u64,
    pub total_rows_read: u64,
    pub total_rows_written: u64,
    pub open_dbs: usize,
    pub total_evictions: u64,
    #[serde(default)]
    pub wal_history_bytes: usize,
}

/// Column metadata returned alongside rows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlColumn {
    pub name: String,
    pub decltype: Option<String>,
}

/// Result of executing one SQL statement.
#[derive(Debug, Clone, PartialEq)]
pub struct QueryResult {
    pub columns: Vec<SqlColumn>,
    pub rows: Vec<Vec<SqlValue>>,
    pub changes: u64,
    pub last_row_id: i64,
    pub rows_read: u64,
    pub rows_written: u64,
    pub timings: SqlPhaseTimings,
}

impl QueryResult {
    /// Convert into Mosetta's `IDatabaseQuery` JSON wire format expected by `@mosetta/server-action`.
    pub fn to_mosetta_json(&self) -> JsonValue {
        let columns: Vec<&str> = self.columns.iter().map(|c| c.name.as_str()).collect();
        let mut result = json!({
            "columns": columns,
            "changes": self.changes,
            "lastRowId": self.last_row_id,
            "rowsRead": self.rows_read,
            "rowsWritten": self.rows_written,
        });
        // Move the row array directly into the response. json! would serialize
        // the intermediate JSON tree again, duplicating every BLOB element.
        result["rows"] = JsonValue::Array(
            self.rows
                .iter()
                .map(|row| JsonValue::Array(row.iter().map(SqlValue::to_json).collect()))
                .collect(),
        );
        result
    }
}

/// Statement + typed parameters ready for execution.
#[derive(Debug, Clone, PartialEq)]
pub struct PreparedSql {
    pub sql: String,
    pub params: Vec<SqlValue>,
}

impl PreparedSql {
    pub fn new(sql: impl Into<String>, params: Vec<SqlValue>) -> Self {
        Self {
            sql: sql.into(),
            params,
        }
    }

    pub fn from_json(sql: impl Into<String>, params: &[JsonValue]) -> Result<Self, crate::SqlError> {
        let mut parsed = Vec::with_capacity(params.len());
        for p in params {
            parsed.push(SqlValue::from_json(p)?);
        }
        Ok(Self {
            sql: sql.into(),
            params: parsed,
        })
    }
}
