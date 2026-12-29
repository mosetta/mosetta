use crate::config::BackupConfig;
use crate::crypto::ENCRYPTION_ALGORITHM_NAME;
use crate::db_backup::{
    backup_single_database, backup_wal_delta_for_namespace, discover_database_namespaces,
    restore_single_database, verify_database_entry, verify_wal_segment_entry,
};
use crate::error::BackupError;
use crate::manifest::{
    BackupManifest, BackupReport, BackupStats, MANIFEST_FORMAT_VERSION, PruneReport, RestoreReport,
    VerifyReport, WalDeltaReport, WalSegmentEntry,
};
use crate::s3_client::BackupStore;
use crate::storage_backup::{
    KnownBlobMap, backup_storage_objects, restore_storage_objects, verify_storage_objects,
};
use mosetta_sql::SqlEngine;
use mosetta_storage::{ObjectStore, ObjectStoreConfig, StorageLayout};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

// The base and all later segments form one contiguous chain per namespace.
// Reject gaps and overlaps before a restore starts replacing local files.
fn validate_wal_chain(manifest: &BackupManifest) -> Result<(), BackupError> {
    if manifest.wal_segments.len() as u64 != manifest.stats.wal_segments_count {
        return Err(BackupError::Integrity("WAL segment count mismatch".into()));
    }
    let mut positions = HashMap::new();
    for db in &manifest.databases {
        if positions
            .insert(&db.namespace, (db.generation, db.lsn))
            .is_some()
        {
            return Err(BackupError::Integrity(
                "duplicate database in manifest".into(),
            ));
        }
    }
    let mut ordered: Vec<_> = manifest.wal_segments.iter().collect();
    ordered.sort_by_key(|seg| (&seg.namespace, seg.from_lsn));
    for seg in ordered {
        let Some((generation, lsn)) = positions.get_mut(&seg.namespace) else {
            return Err(BackupError::Integrity(
                "WAL segment has no base database".into(),
            ));
        };
        if *generation == 0
            || seg.generation != *generation
            || lsn.checked_add(1) != Some(seg.from_lsn)
            || seg.batch_count == 0
            || lsn.checked_add(seg.batch_count) != Some(seg.to_lsn)
        {
            return Err(BackupError::Integrity("discontinuous WAL history".into()));
        }
        *lsn = seg.to_lsn;
    }
    Ok(())
}

/// Source handles for backing up a live or offline VPS node.
pub struct BackupSource {
    pub sql_dir: PathBuf,
    pub storage_dir: PathBuf,
    /// Optional live [`SqlEngine`] handle (enables LSN capture & incremental WAL delta backups).
    pub live_sql: Option<Arc<SqlEngine>>,
    /// Optional live [`ObjectStore`] handle (avoids re-opening `EXCLUSIVE` `.objects.sqlite`).
    pub live_storage: Option<Arc<ObjectStore>>,
    /// Storage layout used when opening `storage_dir` offline (`live_storage == None`).
    pub offline_storage_layout: StorageLayout,
}

impl BackupSource {
    pub fn live(
        sql: Arc<SqlEngine>,
        storage: Arc<ObjectStore>,
    ) -> Self {
        let sql_dir = sql.config().data_dir.clone();
        let storage_dir = storage.root().to_path_buf();
        let layout = storage.layout();
        Self {
            sql_dir,
            storage_dir,
            live_sql: Some(sql),
            live_storage: Some(storage),
            offline_storage_layout: layout,
        }
    }

    pub fn offline(
        sql_dir: impl Into<PathBuf>,
        storage_dir: impl Into<PathBuf>,
        layout: StorageLayout,
    ) -> Self {
        Self {
            sql_dir: sql_dir.into(),
            storage_dir: storage_dir.into(),
            live_sql: None,
            live_storage: None,
            offline_storage_layout: layout,
        }
    }
}

/// High-level disaster-recovery orchestrator for `backup`, `backup_wal_delta`, `verify`,
/// `restore`, and `prune`.
pub struct BackupService {
    store: Arc<dyn BackupStore>,
    config: BackupConfig,
}

impl BackupService {
    pub fn new(store: Arc<dyn BackupStore>, config: BackupConfig) -> Self {
        Self { store, config }
    }

    pub fn config(&self) -> &BackupConfig {
        &self.config
    }

    pub fn store(&self) -> &Arc<dyn BackupStore> {
        &self.store
    }

    pub fn manifest_key(&self, snapshot_id: &str) -> String {
        format!("{}snapshots/{snapshot_id}/manifest.json", self.config.prefix)
    }

    /// List all committed snapshot IDs (those with an existing `manifest.json`), sorted oldest -> newest.
    ///
    /// Incomplete snapshots without `manifest.json` are automatically excluded.
    pub async fn list_snapshots(&self) -> Result<Vec<String>, BackupError> {
        let snapshots_prefix = format!("{}snapshots/", self.config.prefix);
        let keys = self.store.list_prefix(&snapshots_prefix).await?;
        let mut ids = Vec::new();
        for key in keys {
            if let Some(rest) = key.strip_prefix(&snapshots_prefix)
                && let Some(id) = rest.strip_suffix("/manifest.json")
                && !id.is_empty()
                && !id.contains('/')
            {
                ids.push(id.to_string());
            }
        }
        ids.sort();
        ids.dedup();
        Ok(ids)
    }

    /// Resolve `"latest"` or an explicit snapshot ID to a concrete committed snapshot ID.
    pub async fn resolve_snapshot_id(&self, snapshot_ref: &str) -> Result<String, BackupError> {
        if snapshot_ref == "latest" {
            let snapshots = self.list_snapshots().await?;
            snapshots
                .into_iter()
                .last()
                .ok_or_else(|| BackupError::NotFound("no committed snapshots found".into()))
        } else {
            if snapshot_ref.is_empty() || snapshot_ref.contains('/') || snapshot_ref.contains("..") {
                return Err(BackupError::InvalidConfig(format!(
                    "invalid snapshot id '{snapshot_ref}'"
                )));
            }
            Ok(snapshot_ref.to_string())
        }
    }

    /// Load and validate a snapshot's `manifest.json`.
    pub async fn load_manifest(&self, snapshot_id: &str) -> Result<BackupManifest, BackupError> {
        let key = self.manifest_key(snapshot_id);
        let bytes = self
            .store
            .get_bytes(&key)
            .await?
            .ok_or_else(|| BackupError::NotFound(key.clone()))?;
        let manifest: BackupManifest = serde_json::from_slice(&bytes)?;
        if manifest.format_version != MANIFEST_FORMAT_VERSION {
            return Err(BackupError::Integrity(format!(
                "unsupported manifest format_version {} (expected {MANIFEST_FORMAT_VERSION})",
                manifest.format_version
            )));
        }
        if manifest.snapshot_id != snapshot_id {
            return Err(BackupError::Integrity(format!(
                "manifest snapshot_id '{}' does not match requested '{snapshot_id}'",
                manifest.snapshot_id
            )));
        }
        validate_wal_chain(&manifest)?;
        Ok(manifest)
    }

    /// Perform a full online DR backup:
    /// 1. Discover and online-snapshot every SQLite database (`rusqlite::backup::Backup` non-blocking).
    /// 2. Content-addressed streaming sync of all `mosetta-storage` objects (deduping unchanged blobs).
    /// 3. Write `manifest.json` as the FINAL atomic commit point.
    pub async fn backup(&self, source: &BackupSource) -> Result<BackupReport, BackupError> {
        let started = Instant::now();
        let (snapshot_id, created_at, created_at_unix_ms) = generate_snapshot_identity();
        let scratch = create_scratch_dir(&snapshot_id)?;
        let res = self
            .backup_inner(source, &snapshot_id, &created_at, created_at_unix_ms, started, &scratch)
            .await;
        let _ = fs::remove_dir_all(&scratch);
        res
    }

    async fn backup_inner(
        &self,
        source: &BackupSource,
        snapshot_id: &str,
        created_at: &str,
        created_at_unix_ms: u64,
        started: Instant,
        scratch: &Path,
    ) -> Result<BackupReport, BackupError> {
        let is_encrypted = self.config.encryption_key.is_some();

        crate::space::check(scratch, 0)?;

        // Pre-load deduplication map from latest committed manifest (if matching encryption setting)
        let known_blobs = self.load_known_blobs_from_latest(is_encrypted).await;

        // 1. Online backup of every SQLite database
        let namespaces =
            discover_database_namespaces(&source.sql_dir, source.live_sql.as_ref())?;
        let mut databases = Vec::with_capacity(namespaces.len());
        let mut db_bytes_uploaded = 0u64;

        for ns in &namespaces {
            let entry = backup_single_database(
                self.store.as_ref(),
                &self.config,
                snapshot_id,
                &source.sql_dir,
                source.live_sql.as_ref(),
                ns,
                scratch,
            )
            .await?;
            db_bytes_uploaded += entry.stored_size;
            databases.push(entry);
        }

        // 2. Streaming content-addressed sync of static storage objects
        let storage_handle = match &source.live_storage {
            Some(s) => s.clone(),
            None => open_offline_object_store(&source.storage_dir, source.offline_storage_layout)?,
        };
        let storage_sync = backup_storage_objects(
            self.store.as_ref(),
            &self.config,
            &storage_handle,
            known_blobs,
        )
        .await?;

        let total_bytes_uploaded = db_bytes_uploaded + storage_sync.bytes_uploaded;
        let duration_ms = started.elapsed().as_millis() as u64;

        let stats = BackupStats {
            databases_count: databases.len() as u64,
            wal_segments_count: 0,
            objects_total: storage_sync.objects.len() as u64,
            objects_uploaded: storage_sync.objects_uploaded,
            objects_skipped: storage_sync.objects_skipped,
            bytes_uploaded: total_bytes_uploaded,
            duration_ms,
        };

        let manifest = BackupManifest {
            format_version: MANIFEST_FORMAT_VERSION,
            snapshot_id: snapshot_id.to_string(),
            created_at: created_at.to_string(),
            created_at_unix_ms,
            node_id: self.config.node_id.clone(),
            encrypted: is_encrypted,
            encryption_algorithm: is_encrypted.then(|| ENCRYPTION_ALGORITHM_NAME.to_string()),
            storage_layout: storage_sync.storage_layout,
            storage_origin: storage_sync.storage_origin,
            databases,
            wal_segments: Vec::new(),
            objects: storage_sync.objects,
            stats: stats.clone(),
        };

        // 3. Write `manifest.json` LAST as the atomic commit point!
        let manifest_key = self.manifest_key(snapshot_id);
        let manifest_bytes = serde_json::to_vec_pretty(&manifest)?;
        self.store
            .put_bytes(&manifest_key, manifest_bytes, "application/json")
            .await?;

        tracing::info!(
            target: "mosetta_backup",
            snapshot_id = %snapshot_id,
            encrypted = is_encrypted,
            databases = stats.databases_count,
            objects_total = stats.objects_total,
            objects_uploaded = stats.objects_uploaded,
            objects_skipped = stats.objects_skipped,
            bytes_uploaded = stats.bytes_uploaded,
            duration_ms = stats.duration_ms,
            "snapshot backup completed"
        );

        Ok(BackupReport {
            snapshot_id: snapshot_id.to_string(),
            manifest_key,
            encrypted: is_encrypted,
            databases_backed_up: stats.databases_count,
            objects_total: stats.objects_total,
            objects_uploaded: stats.objects_uploaded,
            objects_skipped: stats.objects_skipped,
            bytes_uploaded: stats.bytes_uploaded,
            duration_ms,
        })
    }

    /// Export incremental WAL segments committed since `snapshot_ref` (or its last WAL segment)
    /// and atomically update `manifest.json`.
    pub async fn backup_wal_delta(
        &self,
        snapshot_ref: &str,
        live_sql: &Arc<SqlEngine>,
    ) -> Result<WalDeltaReport, BackupError> {
        let snapshot_id = self.resolve_snapshot_id(snapshot_ref).await?;
        let mut manifest = self.load_manifest(&snapshot_id).await?;
        if manifest.encrypted && self.config.encryption_key.is_none() {
            return Err(BackupError::MissingEncryptionKey);
        }

        let scratch = create_scratch_dir(&format!("wal-{snapshot_id}"))?;
        let res = self
            .backup_wal_delta_inner(&snapshot_id, &mut manifest, live_sql, &scratch)
            .await;
        let _ = fs::remove_dir_all(&scratch);
        res
    }

    async fn backup_wal_delta_inner(
        &self,
        snapshot_id: &str,
        manifest: &mut BackupManifest,
        live_sql: &Arc<SqlEngine>,
        scratch: &Path,
    ) -> Result<WalDeltaReport, BackupError> {
        let mut segments_uploaded = 0u64;
        let mut batches_uploaded = 0u64;
        let mut bytes_uploaded = 0u64;

        // Track highest captured LSN per namespace across base DB snapshot + existing WAL segments
        let mut cursor_lsn: HashMap<String, u64> = HashMap::new();
        for db in &manifest.databases {
            cursor_lsn.insert(db.namespace.clone(), db.lsn);
        }
        for seg in &manifest.wal_segments {
            cursor_lsn
                .entry(seg.namespace.clone())
                .and_modify(|v| *v = (*v).max(seg.to_lsn))
                .or_insert(seg.to_lsn);
        }

        let mut new_segments: Vec<WalSegmentEntry> = Vec::new();
        for db_entry in &manifest.databases {
            let from_lsn = *cursor_lsn.get(&db_entry.namespace).unwrap_or(&db_entry.lsn);
            if let Some(seg) = backup_wal_delta_for_namespace(
                self.store.as_ref(),
                &self.config,
                snapshot_id,
                live_sql,
                db_entry,
                from_lsn,
                scratch,
            )
            .await?
            {
                segments_uploaded += 1;
                batches_uploaded += seg.batch_count;
                bytes_uploaded += seg.stored_size;
                new_segments.push(seg);
            }
        }

        if !new_segments.is_empty() {
            manifest.wal_segments.extend(new_segments);
            manifest.stats.wal_segments_count = manifest.wal_segments.len() as u64;
            let manifest_key = self.manifest_key(snapshot_id);
            let manifest_bytes = serde_json::to_vec_pretty(&manifest)?;
            self.store
                .put_bytes(&manifest_key, manifest_bytes, "application/json")
                .await?;
        }

        tracing::info!(
            target: "mosetta_backup",
            snapshot_id = %snapshot_id,
            segments_uploaded,
            batches_uploaded,
            bytes_uploaded,
            "WAL delta backup completed"
        );

        Ok(WalDeltaReport {
            snapshot_id: snapshot_id.to_string(),
            segments_uploaded,
            batches_uploaded,
            bytes_uploaded,
        })
    }

    /// Download and verify every artifact of a snapshot (manifest, all DBs, all WAL segments,
    /// all unique content-addressed blobs, SHA-256 digests, and AES-256-GCM tags).
    ///
    /// Fails closed on any missing object, wrong encryption key, or 1-byte tamper.
    pub async fn verify(&self, snapshot_ref: &str) -> Result<VerifyReport, BackupError> {
        let started = Instant::now();
        let snapshot_id = self.resolve_snapshot_id(snapshot_ref).await?;
        let manifest = self.load_manifest(&snapshot_id).await?;
        let key = self.require_key_for_manifest(&manifest)?;

        let scratch = create_scratch_dir(&format!("verify-{snapshot_id}"))?;
        let res = self
            .verify_inner(&snapshot_id, &manifest, key, started, &scratch)
            .await;
        let _ = fs::remove_dir_all(&scratch);
        res
    }

    async fn verify_inner(
        &self,
        snapshot_id: &str,
        manifest: &BackupManifest,
        key: Option<&crate::config::EncryptionKey>,
        started: Instant,
        scratch: &Path,
    ) -> Result<VerifyReport, BackupError> {
        let mut total_bytes = 0u64;

        for db in &manifest.databases {
            verify_database_entry(self.store.as_ref(), snapshot_id, db, key, scratch).await?;
            total_bytes += db.raw_size;
        }

        for seg in &manifest.wal_segments {
            verify_wal_segment_entry(self.store.as_ref(), snapshot_id, seg, key, scratch).await?;
            total_bytes += seg.raw_size;
        }

        let (blobs_verified, blob_bytes) =
            verify_storage_objects(self.store.as_ref(), &manifest.objects, key).await?;
        total_bytes += blob_bytes;

        let duration_ms = started.elapsed().as_millis() as u64;
        tracing::info!(
            target: "mosetta_backup",
            snapshot_id = %snapshot_id,
            databases = manifest.databases.len(),
            wal_segments = manifest.wal_segments.len(),
            blobs = blobs_verified,
            duration_ms,
            "snapshot verification PASS"
        );

        Ok(VerifyReport {
            snapshot_id: snapshot_id.to_string(),
            encrypted: manifest.encrypted,
            databases_verified: manifest.databases.len() as u64,
            wal_segments_verified: manifest.wal_segments.len() as u64,
            blobs_verified,
            objects_verified: manifest.objects.len() as u64,
            total_bytes_verified: total_bytes,
            duration_ms,
        })
    }

    /// Cleanly restore all SQLite databases (with WAL delta replay + mandatory `PRAGMA integrity_check`)
    /// and all static storage objects (rebuilding `.objects.sqlite`) into empty target directories.
    pub async fn restore(
        &self,
        snapshot_ref: &str,
        target_sql_dir: &Path,
        target_storage_dir: &Path,
    ) -> Result<RestoreReport, BackupError> {
        let started = Instant::now();
        ensure_empty_or_create(target_sql_dir)?;
        ensure_empty_or_create(target_storage_dir)?;

        let snapshot_id = self.resolve_snapshot_id(snapshot_ref).await?;
        let manifest = self.load_manifest(&snapshot_id).await?;
        let key = self.require_key_for_manifest(&manifest)?;

        let scratch = create_scratch_dir(&format!("restore-{snapshot_id}"))?;
        let res = self
            .restore_inner(
                &snapshot_id,
                &manifest,
                key,
                target_sql_dir,
                target_storage_dir,
                started,
                &scratch,
            )
            .await;
        let _ = fs::remove_dir_all(&scratch);
        res
    }

    #[allow(clippy::too_many_arguments)]
    async fn restore_inner(
        &self,
        snapshot_id: &str,
        manifest: &BackupManifest,
        key: Option<&crate::config::EncryptionKey>,
        target_sql_dir: &Path,
        target_storage_dir: &Path,
        started: Instant,
        scratch: &Path,
    ) -> Result<RestoreReport, BackupError> {
        let mut wal_segments_applied = 0u64;
        let mut wal_batches_applied = 0u64;
        let mut total_bytes_restored = 0u64;

        for db in &manifest.databases {
            let matching_wal: Vec<&WalSegmentEntry> = manifest
                .wal_segments
                .iter()
                .filter(|s| s.namespace == db.namespace)
                .collect();
            let (segs, batches, bytes) = restore_single_database(
                self.store.as_ref(),
                snapshot_id,
                db,
                &matching_wal,
                key,
                target_sql_dir,
                scratch,
            )
            .await?;
            wal_segments_applied += segs;
            wal_batches_applied += batches;
            total_bytes_restored += bytes;
        }

        let (objects_restored, storage_bytes) = restore_storage_objects(
            self.store.as_ref(),
            &manifest.storage_layout,
            &manifest.storage_origin,
            &manifest.objects,
            key,
            target_storage_dir,
        )
        .await?;
        total_bytes_restored += storage_bytes;

        let duration_ms = started.elapsed().as_millis() as u64;
        tracing::info!(
            target: "mosetta_backup",
            snapshot_id = %snapshot_id,
            databases = manifest.databases.len(),
            wal_segments_applied,
            wal_batches_applied,
            objects_restored,
            total_bytes_restored,
            duration_ms,
            "snapshot restore completed"
        );

        Ok(RestoreReport {
            snapshot_id: snapshot_id.to_string(),
            databases_restored: manifest.databases.len() as u64,
            wal_segments_applied,
            wal_batches_applied,
            objects_restored,
            total_bytes_restored,
            duration_ms,
        })
    }

    /// Retain the newest `keep_snapshots` committed snapshots, delete older snapshots, and safely
    /// garbage-collect orphaned blobs under `<prefix>blobs/` that are not referenced by ANY kept manifest.
    pub async fn prune(&self, keep_snapshots: usize) -> Result<PruneReport, BackupError> {
        if keep_snapshots == 0 {
            return Err(BackupError::InvalidConfig(
                "keep_snapshots must be >= 1".into(),
            ));
        }

        let snapshots = self.list_snapshots().await?;
        if snapshots.len() <= keep_snapshots {
            return Ok(PruneReport {
                snapshots_kept: snapshots.len() as u64,
                snapshots_deleted: 0,
                snapshot_objects_deleted: 0,
                orphan_blobs_deleted: 0,
            });
        }

        let split_at = snapshots.len() - keep_snapshots;
        let to_delete = &snapshots[..split_at];
        let to_keep = &snapshots[split_at..];

        self.delete_snapshots_inner(to_delete, to_keep).await
    }

    /// Delete a single committed snapshot by ID and safely garbage-collect orphaned blobs under
    /// `<prefix>blobs/` that are not referenced by ANY remaining committed manifest.
    pub async fn prune_snapshot(&self, snapshot_id: &str) -> Result<PruneReport, BackupError> {
        self.delete_snapshots(&[snapshot_id]).await
    }

    /// Delete specific committed snapshots by ID and safely garbage-collect orphaned blobs under
    /// `<prefix>blobs/` that are not referenced by ANY remaining committed manifest.
    pub async fn delete_snapshots(&self, snapshot_ids: &[&str]) -> Result<PruneReport, BackupError> {
        for &id in snapshot_ids {
            if id.is_empty() || id.contains('/') || id.contains("..") {
                return Err(BackupError::InvalidConfig(format!(
                    "invalid snapshot id '{id}'"
                )));
            }
        }

        let all_snapshots = self.list_snapshots().await?;
        if snapshot_ids.is_empty() {
            return Ok(PruneReport {
                snapshots_kept: all_snapshots.len() as u64,
                snapshots_deleted: 0,
                snapshot_objects_deleted: 0,
                orphan_blobs_deleted: 0,
            });
        }

        let existing: HashSet<&str> = all_snapshots.iter().map(String::as_str).collect();
        let mut delete_set: HashSet<&str> = HashSet::with_capacity(snapshot_ids.len());
        for &id in snapshot_ids {
            if !existing.contains(id) {
                return Err(BackupError::NotFound(self.manifest_key(id)));
            }
            delete_set.insert(id);
        }

        let mut to_delete = Vec::with_capacity(delete_set.len());
        let mut to_keep = Vec::with_capacity(all_snapshots.len().saturating_sub(delete_set.len()));
        for id in all_snapshots {
            if delete_set.contains(id.as_str()) {
                to_delete.push(id);
            } else {
                to_keep.push(id);
            }
        }

        self.delete_snapshots_inner(&to_delete, &to_keep).await
    }

    async fn delete_snapshots_inner(
        &self,
        to_delete: &[String],
        to_keep: &[String],
    ) -> Result<PruneReport, BackupError> {
        // 1. Collect EVERY exact `blob_key` referenced by ANY kept snapshot BEFORE deleting anything!
        let mut live_blobs: HashSet<String> = HashSet::new();
        for kept_id in to_keep {
            let manifest = self.load_manifest(kept_id).await?;
            for obj in &manifest.objects {
                live_blobs.insert(obj.blob_key.clone());
            }
        }

        // 2. Delete target snapshots (delete `manifest.json` FIRST so partial prune is fail-safe)
        let mut snapshot_objects_deleted = 0u64;
        for old_id in to_delete {
            let manifest_key = self.manifest_key(old_id);
            self.store.delete(&manifest_key).await?;
            snapshot_objects_deleted += 1;

            let snap_prefix = format!("{}snapshots/{old_id}/", self.config.prefix);
            let keys = self.store.list_prefix(&snap_prefix).await?;
            for k in keys {
                if k == manifest_key {
                    continue;
                }
                self.store.delete(&k).await?;
                snapshot_objects_deleted += 1;
            }
        }

        // 3. Garbage-collect orphaned blobs not referenced by any kept snapshot (exact key match)
        let blobs_prefix = format!("{}blobs/", self.config.prefix);
        let all_blobs = self.store.list_prefix(&blobs_prefix).await?;
        let mut orphan_blobs_deleted = 0u64;
        for blob_key in all_blobs {
            if !live_blobs.contains(&blob_key) {
                self.store.delete(&blob_key).await?;
                orphan_blobs_deleted += 1;
            }
        }

        tracing::info!(
            target: "mosetta_backup",
            snapshots_kept = to_keep.len(),
            snapshots_deleted = to_delete.len(),
            snapshot_objects_deleted,
            orphan_blobs_deleted,
            "backup prune completed"
        );

        Ok(PruneReport {
            snapshots_kept: to_keep.len() as u64,
            snapshots_deleted: to_delete.len() as u64,
            snapshot_objects_deleted,
            orphan_blobs_deleted,
        })
    }

    async fn load_known_blobs_from_latest(&self, want_encrypted: bool) -> KnownBlobMap {
        let mut map = KnownBlobMap::new();
        let Ok(latest_id) = self.resolve_snapshot_id("latest").await else {
            return map;
        };
        let Ok(manifest) = self.load_manifest(&latest_id).await else {
            return map;
        };
        if manifest.encrypted != want_encrypted {
            return map;
        }
        for obj in manifest.objects {
            map.insert(
                obj.plaintext_sha256,
                (obj.blob_key, obj.stored_sha256, obj.stored_size),
            );
        }
        map
    }

    fn require_key_for_manifest(
        &self,
        manifest: &BackupManifest,
    ) -> Result<Option<&crate::config::EncryptionKey>, BackupError> {
        if manifest.encrypted {
            let key = self
                .config
                .encryption_key
                .as_ref()
                .ok_or(BackupError::MissingEncryptionKey)?;
            Ok(Some(key))
        } else {
            Ok(None)
        }
    }
}

fn open_offline_object_store(
    storage_dir: &Path,
    hint_layout: StorageLayout,
) -> Result<Arc<ObjectStore>, BackupError> {
    // Auto-detect layout from existing `.objects.sqlite` `source.origin` if present
    let db_path = storage_dir.join(".objects.sqlite");
    let detected = if db_path.exists() {
        let conn = rusqlite::Connection::open_with_flags(
            &db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        let origin: Option<String> = conn
            .query_row("SELECT origin FROM source WHERE id = 1", [], |r| r.get(0))
            .ok();
        match origin.as_deref() {
            Some("digest:v1") => (StorageLayout::Digest, None),
            Some(other) => (StorageLayout::Path, Some(other.to_string())),
            None => (hint_layout, None),
        }
    } else {
        (hint_layout, None)
    };

    let mut cfg = ObjectStoreConfig::new(storage_dir).with_layout(detected.0);
    if let Some(origin) = detected.1 {
        cfg.origin = Some(origin);
    }
    Ok(ObjectStore::open(cfg)?)
}

fn ensure_empty_or_create(dir: &Path) -> Result<(), BackupError> {
    if dir.exists() {
        if !dir.is_dir() {
            return Err(BackupError::NonEmptyTarget(format!(
                "'{}' is not a directory",
                dir.display()
            )));
        }
        if fs::read_dir(dir)?.next().is_some() {
            return Err(BackupError::NonEmptyTarget(format!(
                "'{}' already contains files",
                dir.display()
            )));
        }
    } else {
        fs::create_dir_all(dir)?;
    }
    Ok(())
}

fn create_scratch_dir(label: &str) -> Result<PathBuf, BackupError> {
    let dir = std::env::temp_dir().join(format!(
        "mosetta-backup-{label}-{}",
        Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn generate_snapshot_identity() -> (String, String, u64) {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs();
    let millis = dur.subsec_millis();
    let unix_ms = secs.saturating_mul(1000).saturating_add(millis as u64);
    let iso = mosetta_sql::migrations::format_unix_ms_iso8601(secs, millis);
    // "2026-12-27T03:15:00.123Z" -> "20261227T031500123Z-<8hex>"
    let compact = format!(
        "{}{}{}T{}{}{}{:03}Z",
        &iso[0..4],
        &iso[5..7],
        &iso[8..10],
        &iso[11..13],
        &iso[14..16],
        &iso[17..19],
        millis
    );
    let suffix = Uuid::new_v4().simple().to_string();
    let snapshot_id = format!("{compact}-{}", &suffix[..8]);
    (snapshot_id, iso, unix_ms)
}
