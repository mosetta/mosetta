use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Current schema version of `manifest.json`.
pub const MANIFEST_FORMAT_VERSION: u32 = 1;

/// Atomic snapshot manifest stored at `<prefix>snapshots/<snapshotId>/manifest.json`.
///
/// Written strictly as the FINAL step of a backup so incomplete snapshots are never visible
/// as committed `latest` snapshots.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupManifest {
    pub format_version: u32,
    pub snapshot_id: String,
    pub created_at: String,
    pub created_at_unix_ms: u64,
    pub node_id: String,
    pub encrypted: bool,
    pub encryption_algorithm: Option<String>,
    pub storage_layout: String,
    pub storage_origin: String,
    pub databases: Vec<DatabaseEntry>,
    #[serde(default)]
    pub wal_segments: Vec<WalSegmentEntry>,
    pub objects: Vec<StoredObjectEntry>,
    pub stats: BackupStats,
}

/// Metadata for one backed-up SQLite database inside a snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DatabaseEntry {
    pub namespace: String,
    pub artifact_key: String,
    pub raw_sha256: String,
    pub raw_size: u64,
    pub stored_sha256: String,
    pub stored_size: u64,
    pub generation: u64,
    /// Conservative floor LSN captured before starting online backup (WAL deltas start after this).
    pub lsn: u64,
    /// Ceiling LSN observed right after online backup completed.
    pub lsn_high: u64,
    /// Row count of `vps_mutable_objects` when present (e.g. in `registry.sqlite`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mutable_objects_count: Option<u64>,
}

/// Metadata for one incremental WAL delta segment attached to a snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalSegmentEntry {
    pub namespace: String,
    pub artifact_key: String,
    pub generation: u64,
    pub from_lsn: u64,
    pub to_lsn: u64,
    pub batch_count: u64,
    pub raw_sha256: String,
    pub raw_size: u64,
    pub stored_sha256: String,
    pub stored_size: u64,
}

/// Metadata for one object from `mosetta-storage` (`.objects.sqlite`) pointing to a deduplicated blob.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredObjectEntry {
    pub bucket: String,
    pub key: String,
    pub size: u64,
    pub etag: String,
    pub content_type: String,
    pub cache_control: String,
    #[serde(default)]
    pub metadata: BTreeMap<String, String>,
    pub plaintext_sha256: String,
    pub blob_key: String,
    pub stored_sha256: String,
    pub stored_size: u64,
}

/// Summary counters persisted in `manifest.json` (contains zero secrets or DB contents).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupStats {
    pub databases_count: u64,
    pub wal_segments_count: u64,
    pub objects_total: u64,
    pub objects_uploaded: u64,
    pub objects_skipped: u64,
    pub bytes_uploaded: u64,
    pub duration_ms: u64,
}

/// Result returned by [`crate::BackupService::backup`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupReport {
    pub snapshot_id: String,
    pub manifest_key: String,
    pub encrypted: bool,
    pub databases_backed_up: u64,
    pub objects_total: u64,
    pub objects_uploaded: u64,
    pub objects_skipped: u64,
    pub bytes_uploaded: u64,
    pub duration_ms: u64,
}

/// Result returned by [`crate::BackupService::backup_wal_delta`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalDeltaReport {
    pub snapshot_id: String,
    pub segments_uploaded: u64,
    pub batches_uploaded: u64,
    pub bytes_uploaded: u64,
}

/// Result returned by [`crate::BackupService::verify`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerifyReport {
    pub snapshot_id: String,
    pub encrypted: bool,
    pub databases_verified: u64,
    pub wal_segments_verified: u64,
    pub blobs_verified: u64,
    pub objects_verified: u64,
    pub total_bytes_verified: u64,
    pub duration_ms: u64,
}

/// Result returned by [`crate::BackupService::restore`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestoreReport {
    pub snapshot_id: String,
    pub databases_restored: u64,
    pub wal_segments_applied: u64,
    pub wal_batches_applied: u64,
    pub objects_restored: u64,
    pub total_bytes_restored: u64,
    pub duration_ms: u64,
}

/// Result returned by [`crate::BackupService::prune`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PruneReport {
    pub snapshots_kept: u64,
    pub snapshots_deleted: u64,
    pub snapshot_objects_deleted: u64,
    pub orphan_blobs_deleted: u64,
}
