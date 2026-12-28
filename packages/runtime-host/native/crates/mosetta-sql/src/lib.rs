//! `mosetta-sql` — multi-namespace embedded SQLite engine with Group Commit,
//! concurrent WAL reader pools, `_mosetta_migrations`, Hrana v2 pipeline support,
//! and WAL-frame mTLS replication.
//!
//! Strictly isolated from `v8` (zero dependencies on `v8` or `libsql-server`).

mod budget;
pub mod db;
pub mod error;
pub mod hrana;
pub mod manager;
pub mod migrations;
mod policy;
mod replica_undo;
pub mod replication;
pub mod splitter;
pub mod types;
pub mod wal;

pub use budget::{SqlCapacityLimits, SqlRequest, SqlRequestLimits};
pub use db::{DbRole, NamespaceDb};
pub use error::SqlError;
pub use hrana::{
    HranaBatch, HranaBatchCond, HranaBatchResult, HranaBatchStep, HranaCol, HranaErrorPayload,
    HranaPipelineRequest, HranaPipelineResponse, HranaStmt, HranaStmtResult, HranaStreamRequest,
    HranaStreamResponse, HranaStreamResult, HranaValue, execute_hrana_pipeline,
};
pub use manager::SqlEngine;
pub use migrations::{DEFAULT_MIGRATIONS_TABLE, list_applied_migrations};
pub use mosetta_host_api::{AgingConfig, Priority};
pub use replication::{
    MtlsPemBundle, NamespacePosition, ReconnectConfig, ReplicaFollower, ReplicaManager,
    ReplicationHealthSnapshot, ReplicationMessage, ReplicationServer, ReplicationTracker,
    SNAPSHOT_CHUNK_BYTES, fetch_primary_namespaces,
};
pub use splitter::SqlScriptSplitter;
pub use types::{
    NamespaceKind, PreparedSql, QueryPriority, QueryResult, ReadConsistency, SqlColumn,
    SqlEngineConfig, SqlMetricsSnapshot, SqlPhaseTimings, SqlValue, SyncMode, normalize_namespace,
    validate_namespace,
};
pub use wal::WalFrameBatch;
