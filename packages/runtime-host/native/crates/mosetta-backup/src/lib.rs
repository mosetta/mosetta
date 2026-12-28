//! `mosetta-backup` — native disaster-recovery backup engine for `mosetta-rt`.
//!
//! Provides:
//! - Non-blocking online binary SQLite backups (`rusqlite::backup::Backup`) across `registry.sqlite`,
//!   `app_*.sqlite`, and `pal_*.sqlite`, plus incremental CRC32C WAL delta segments.
//! - Direct content-addressed streaming static object sync over `mosetta-storage` (`.objects.sqlite`)
//!   with SHA-256 deduplication and constant-memory streaming.
//! - Optional chunked `AES-256-GCM` (`MEB1`) envelope encryption via `ring` with AAD binding.
//! - Pure-Rust AWS SigV4 streaming S3 client (`S3BackupStore`) + local filesystem store (`FsBackupStore`).
//! - Atomic `manifest.json` commit points, fail-closed `verify`, clean `restore` with mandatory
//!   `PRAGMA integrity_check === "ok"`, orphan-safe `prune`, and primary-gated singleflight `BackupScheduler`.
//!
//! Strictly isolated from `v8` (zero V8 dependencies).

pub mod config;
pub mod crypto;
pub mod db_backup;
pub mod error;
pub mod manifest;
pub mod priority;
pub mod s3_client;
pub mod scheduler;
mod space;
pub mod service;
pub mod storage_backup;

pub use config::{BackupConfig, EncryptionKey, S3AddressingStyle, S3BackupConfig, normalize_prefix};
pub use crypto::{
    BoxAsyncRead, BoxByteStream, DEFAULT_CHUNK_SIZE, ENCRYPTION_ALGORITHM_NAME,
    EncodedArtifactStats, MEB1_FORMAT_VERSION, MEB1_MAGIC, Meb1SyncReader, StreamDigestSummary,
    build_artifact_aad, build_blob_aad, encrypted_stream_len,
};
pub use db_backup::{
    decode_wal_segment, discover_database_namespaces, encode_wal_segment,
    verify_sqlite_integrity_ok,
};
pub use error::BackupError;
pub use manifest::{
    BackupManifest, BackupReport, BackupStats, DatabaseEntry, MANIFEST_FORMAT_VERSION, PruneReport,
    RestoreReport, StoredObjectEntry, VerifyReport, WalDeltaReport, WalSegmentEntry,
};
pub use s3_client::{
    BackupStore, BoxFuture, FsBackupStore, ParsedListPage, S3BackupStore,
    parse_list_objects_v2_xml,
};
pub use scheduler::{
    BackupSchedule, BackupScheduler, BackupSchedulerConfig, BackupSchedulerMetrics, CronSchedule,
    ScheduledRunOutcome,
};
pub use service::{BackupService, BackupSource};
