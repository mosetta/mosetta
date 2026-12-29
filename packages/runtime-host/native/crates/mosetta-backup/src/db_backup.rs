use crate::config::BackupConfig;
use crate::crypto::{
    build_artifact_aad, gzip_and_encrypt_file, verify_and_decode_gzip_file,
};
use crate::error::BackupError;
use crate::manifest::{DatabaseEntry, WalSegmentEntry};
use crate::priority::spawn_background_blocking;
use crate::s3_client::{BackupStore, download_stream_to_file, upload_file_streaming};
use mosetta_sql::wal::{
    WalFrameBatch, apply_wal_batch_to_replica_file, remove_sidecar_files, replace_file_atomic,
};
use mosetta_sql::{SqlEngine, validate_namespace};
use rusqlite::{Connection, OpenFlags};
use std::collections::BTreeSet;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

const WAL_SEGMENT_MAGIC: &[u8; 4] = b"MWAL";
const WAL_SEGMENT_VERSION: u16 = 1;

/// Discover all SQLite database namespaces present in `sql_dir` and (optionally) open in `live_sql`.
///
/// Always places `registry` first when present, followed by sorted `app_*`, `pal_*`, and custom DBs.
pub fn discover_database_namespaces(
    sql_dir: &Path,
    live_sql: Option<&Arc<SqlEngine>>,
) -> Result<Vec<String>, BackupError> {
    let mut set = BTreeSet::new();

    if let Some(engine) = live_sql {
        for ns in engine.open_namespaces() {
            if validate_namespace(&ns).is_ok() {
                set.insert(ns);
            }
        }
    }

    if sql_dir.exists() {
        for entry in fs::read_dir(sql_dir)? {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let fname = entry.file_name();
            let Some(name) = fname.to_str() else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            if let Some(stem) = name.strip_suffix(".sqlite")
                && validate_namespace(stem).is_ok()
            {
                set.insert(stem.to_string());
            }
        }
    }

    let mut out = Vec::with_capacity(set.len());
    if set.remove("registry") {
        out.push("registry".to_string());
    }
    out.extend(set);
    Ok(out)
}

/// Create a non-blocking online binary snapshot of one SQLite database via `rusqlite::backup::Backup`,
/// compress + optionally encrypt it, and stream-upload to `store`.
#[allow(clippy::too_many_arguments)]
pub async fn backup_single_database(
    store: &dyn BackupStore,
    config: &BackupConfig,
    snapshot_id: &str,
    sql_dir: &Path,
    live_sql: Option<&Arc<SqlEngine>>,
    namespace: &str,
    scratch_dir: &Path,
) -> Result<DatabaseEntry, BackupError> {
    validate_namespace(namespace)?;
    let db_path = sql_dir.join(format!("{namespace}.sqlite"));
    if !db_path.exists() {
        return Err(BackupError::NotFound(format!(
            "SQLite database '{namespace}' missing on disk"
        )));
    }

    if db_path.with_added_extension("apply-undo").try_exists()? {
        return Err(BackupError::Integrity("replica requires recovery before backup".into()));
    }
    crate::space::check(scratch_dir, fs::metadata(&db_path)?.len())?;

    // Record floor LSN before online backup so subsequent WAL deltas starting after `lsn` never miss a commit.
    let (generation, lsn_before) = if let Some(engine) = live_sql {
        if let Ok(db) = engine.get_or_open(namespace) {
            (db.current_generation(), db.current_lsn())
        } else {
            (0, 0)
        }
    } else {
        (0, 0)
    };

    let ext = if config.encryption_key.is_some() {
        "sqlite.gz.enc"
    } else {
        "sqlite.gz"
    };
    let artifact_key = format!(
        "{}snapshots/{snapshot_id}/databases/{namespace}.{ext}",
        config.prefix
    );
    let aad = build_artifact_aad(snapshot_id, &artifact_key);

    let snap_tmp = scratch_dir.join(format!("{namespace}-{}.backup.sqlite", Uuid::new_v4()));
    let encoded_tmp = scratch_dir.join(format!("{namespace}-{}.{ext}", Uuid::new_v4()));
    let enc_key = config.encryption_key.clone();
    let pages_per_step = config.pages_per_backup_step.max(16);
    let step_pause = config.backup_step_pause;
    let db_path_clone = db_path.clone();
    let snap_tmp_clone = snap_tmp.clone();
    let encoded_tmp_clone = encoded_tmp.clone();

    // Run stepped SQLite Online Backup + streaming gzip/encryption on a dedicated low-priority
    // (`nice` / `QOS_CLASS_BACKGROUND`) OS thread so Group Commit writers and foreground SQL
    // reader threads are never starved or degraded.
    let (stats, mutable_objects_count) = spawn_background_blocking("mosetta-backup-db", move || {
        let res = (|| -> Result<_, BackupError> {
            run_online_sqlite_backup(&db_path_clone, &snap_tmp_clone, pages_per_step, step_pause)?;
            crate::space::check(&snap_tmp_clone, 0)?;
            let mutable_count = inspect_mutable_objects_count(&snap_tmp_clone)?;
            let stats = gzip_and_encrypt_file(
                &snap_tmp_clone,
                &encoded_tmp_clone,
                enc_key.as_ref(),
                &aad,
            )?;
            Ok((stats, mutable_count))
        })();
        let _ = fs::remove_file(&snap_tmp_clone);
        remove_sidecar_files(&snap_tmp_clone);
        res
    })
    .await
    .map_err(|e| BackupError::Io(std::io::Error::other(format!("db backup thread: {e}"))))??;

    let lsn_after = if let Some(engine) = live_sql {
        engine
            .get_or_open(namespace)
            .map(|db| db.current_lsn())
            .unwrap_or(lsn_before)
    } else {
        lsn_before
    };

    let upload_res = upload_file_streaming(
        store,
        &artifact_key,
        &encoded_tmp,
        "application/octet-stream",
    )
    .await;
    let _ = fs::remove_file(&encoded_tmp);
    upload_res?;

    Ok(DatabaseEntry {
        namespace: namespace.to_string(),
        artifact_key,
        raw_sha256: stats.raw_sha256,
        raw_size: stats.raw_size,
        stored_sha256: stats.stored_sha256,
        stored_size: stats.stored_size,
        generation,
        lsn: lsn_before,
        lsn_high: lsn_after.max(lsn_before),
        mutable_objects_count,
    })
}

fn run_online_sqlite_backup(
    src_path: &Path,
    dst_path: &Path,
    pages_per_step: i32,
    step_pause: Duration,
) -> Result<(), BackupError> {
    let _ = fs::remove_file(dst_path);
    remove_sidecar_files(dst_path);

    let src_conn = Connection::open_with_flags(
        src_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    src_conn.busy_timeout(Duration::from_secs(10))?;

    let mut dst_conn = Connection::open_with_flags(
        dst_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    dst_conn.execute_batch("PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF;")?;

    {
        let backup = rusqlite::backup::Backup::new(&src_conn, &mut dst_conn)?;
        backup.run_to_completion(pages_per_step, step_pause, None)?;
    }

    drop(dst_conn);
    drop(src_conn);
    remove_sidecar_files(dst_path);
    Ok(())
}

fn inspect_mutable_objects_count(sqlite_path: &Path) -> Result<Option<u64>, BackupError> {
    let conn = Connection::open_with_flags(
        sqlite_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vps_mutable_objects' LIMIT 1",
            [],
            |row| row.get(0),
        )
        .ok();
    if exists.is_none() {
        return Ok(None);
    }
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM vps_mutable_objects", [], |row| {
        row.get(0)
    })?;
    Ok(Some(count.max(0) as u64))
}

/// Encode a sequence of verified [`WalFrameBatch`] records into compact binary `MWAL` v1 format.
pub fn encode_wal_segment(batches: &[WalFrameBatch]) -> Result<Vec<u8>, BackupError> {
    let mut out = Vec::new();
    out.extend_from_slice(WAL_SEGMENT_MAGIC);
    out.extend_from_slice(&WAL_SEGMENT_VERSION.to_be_bytes());
    out.extend_from_slice(&(batches.len() as u32).to_be_bytes());

    for batch in batches {
        batch.verify_crc()?;
        let ns_bytes = batch.namespace.as_bytes();
        if ns_bytes.len() > u16::MAX as usize {
            return Err(BackupError::Integrity("WAL batch namespace too long".into()));
        }
        out.extend_from_slice(&(ns_bytes.len() as u16).to_be_bytes());
        out.extend_from_slice(ns_bytes);
        out.extend_from_slice(&batch.generation.to_be_bytes());
        out.extend_from_slice(&batch.lsn.to_be_bytes());
        out.extend_from_slice(&batch.page_size.to_be_bytes());
        out.extend_from_slice(&batch.db_page_count.to_be_bytes());
        out.extend_from_slice(&batch.crc32c.to_be_bytes());
        out.extend_from_slice(&(batch.pages.len() as u32).to_be_bytes());
        for (page_no, page_bytes) in &batch.pages {
            out.extend_from_slice(&page_no.to_be_bytes());
            out.extend_from_slice(&(page_bytes.len() as u32).to_be_bytes());
            out.extend_from_slice(page_bytes);
        }
    }
    Ok(out)
}

/// Decode and CRC32C-verify a binary `MWAL` v1 WAL segment payload.
pub fn decode_wal_segment(raw: &[u8]) -> Result<Vec<WalFrameBatch>, BackupError> {
    let mut cur = Cursor::new(raw);
    let mut magic = [0u8; 4];
    cur.read_exact(&mut magic)
        .map_err(|_| BackupError::Integrity("truncated WAL segment magic".into()))?;
    if &magic != WAL_SEGMENT_MAGIC {
        return Err(BackupError::Integrity("invalid WAL segment magic".into()));
    }
    let version = read_u16(&mut cur)?;
    if version != WAL_SEGMENT_VERSION {
        return Err(BackupError::Integrity(format!(
            "unsupported WAL segment version {version}"
        )));
    }
    let count = read_u32(&mut cur)? as usize;
    let mut batches = Vec::with_capacity(count.min(4096));

    for _ in 0..count {
        let ns_len = read_u16(&mut cur)? as usize;
        let mut ns_buf = vec![0u8; ns_len];
        cur.read_exact(&mut ns_buf)
            .map_err(|_| BackupError::Integrity("truncated WAL namespace".into()))?;
        let namespace = String::from_utf8(ns_buf)
            .map_err(|_| BackupError::Integrity("non-UTF8 WAL namespace".into()))?;
        validate_namespace(&namespace)?;

        let generation = read_u64(&mut cur)?;
        let lsn = read_u64(&mut cur)?;
        let page_size = read_u32(&mut cur)?;
        let db_page_count = read_u32(&mut cur)?;
        let crc32c = read_u32(&mut cur)?;
        let page_count = read_u32(&mut cur)? as usize;

        let mut pages = Vec::with_capacity(page_count.min(1024));
        for _ in 0..page_count {
            let page_no = read_u32(&mut cur)?;
            let page_len = read_u32(&mut cur)? as usize;
            if page_len != page_size as usize {
                return Err(BackupError::Integrity(format!(
                    "WAL page length {page_len} != page_size {page_size}"
                )));
            }
            let mut page_bytes = vec![0u8; page_len];
            cur.read_exact(&mut page_bytes)
                .map_err(|_| BackupError::Integrity("truncated WAL page bytes".into()))?;
            pages.push((page_no, page_bytes));
        }

        let batch = WalFrameBatch {
            namespace,
            generation,
            lsn,
            page_size,
            db_page_count,
            pages,
            crc32c,
        };
        batch.verify_crc()?;
        batches.push(batch);
    }

    if cur.position() != raw.len() as u64 {
        return Err(BackupError::Integrity(
            "unexpected trailing bytes in WAL segment".into(),
        ));
    }

    Ok(batches)
}

/// Export newly committed WAL frame batches after `from_lsn` for `namespace`, compress + encrypt,
/// and upload to `<prefix>snapshots/<snapshotId>/wal/<namespace>/<from_lsn>-<to_lsn>.wal.gz[.enc]`.
#[allow(clippy::too_many_arguments)]
pub async fn backup_wal_delta_for_namespace(
    store: &dyn BackupStore,
    config: &BackupConfig,
    snapshot_id: &str,
    live_sql: &Arc<SqlEngine>,
    base: &DatabaseEntry,
    from_lsn: u64,
    scratch_dir: &Path,
) -> Result<Option<WalSegmentEntry>, BackupError> {
    let namespace = base.namespace.as_str();
    let db = live_sql.get_or_open(namespace)?;
    let Some((generation, batches)) = db.wal_batches_after(from_lsn) else {
        return Err(BackupError::WalHistoryUnavailable {
            namespace: namespace.to_string(),
            from_lsn,
        });
    };
    // Check even an empty result: the writer may have restarted and reused
    // the cursor value. A new history always needs a new full snapshot.
    if generation == 0 || generation != base.generation || from_lsn > db.current_lsn() {
        return Err(BackupError::WalHistoryUnavailable {
            namespace: namespace.to_string(),
            from_lsn,
        });
    }
    if batches.is_empty() {
        return Ok(None);
    }

    let first_lsn = batches.first().map(|b| b.lsn).unwrap_or(from_lsn);
    let to_lsn = batches.last().map(|b| b.lsn).unwrap_or(from_lsn);
    let batch_count = batches.len() as u64;

    let ext = if config.encryption_key.is_some() {
        "wal.gz.enc"
    } else {
        "wal.gz"
    };
    let artifact_key = format!(
        "{}snapshots/{snapshot_id}/wal/{namespace}/{first_lsn}-{to_lsn}.{ext}",
        config.prefix
    );
    let aad = build_artifact_aad(snapshot_id, &artifact_key);

    let raw_tmp = scratch_dir.join(format!("wal-{namespace}-{}.raw", Uuid::new_v4()));
    let enc_tmp = scratch_dir.join(format!("wal-{namespace}-{}.{ext}", Uuid::new_v4()));
    let enc_key = config.encryption_key.clone();
    let raw_tmp_c = raw_tmp.clone();
    let enc_tmp_c = enc_tmp.clone();

    let stats = tokio::task::spawn_blocking(move || {
        let res = (|| -> Result<_, BackupError> {
            let encoded = encode_wal_segment(&batches)?;
            if let Some(dir) = raw_tmp_c.parent() {
                crate::space::check(dir, encoded.len() as u64)?;
            }
            fs::write(&raw_tmp_c, &encoded)?;
            gzip_and_encrypt_file(&raw_tmp_c, &enc_tmp_c, enc_key.as_ref(), &aad)
        })();
        let _ = fs::remove_file(&raw_tmp_c);
        res
    })
    .await
    .map_err(|e| BackupError::Io(std::io::Error::other(format!("wal backup join: {e}"))))??;

    let upload_res = upload_file_streaming(
        store,
        &artifact_key,
        &enc_tmp,
        "application/octet-stream",
    )
    .await;
    let _ = fs::remove_file(&enc_tmp);
    upload_res?;

    Ok(Some(WalSegmentEntry {
        namespace: namespace.to_string(),
        artifact_key,
        generation,
        from_lsn: first_lsn,
        to_lsn,
        batch_count,
        raw_sha256: stats.raw_sha256,
        raw_size: stats.raw_size,
        stored_sha256: stats.stored_sha256,
        stored_size: stats.stored_size,
    }))
}

/// Verify a backed-up database artifact (stored SHA-256, AES-256-GCM decryption, gunzip, raw SHA-256, SQLite header).
pub async fn verify_database_entry(
    store: &dyn BackupStore,
    snapshot_id: &str,
    entry: &DatabaseEntry,
    encryption_key: Option<&crate::config::EncryptionKey>,
    scratch_dir: &Path,
) -> Result<(), BackupError> {
    let dl_tmp = scratch_dir.join(format!("verify-db-{}-{}.tmp", entry.namespace, Uuid::new_v4()));
    let dl_res = download_stream_to_file(store, &entry.artifact_key, &dl_tmp).await;
    if let Err(e) = dl_res {
        let _ = fs::remove_file(&dl_tmp);
        return Err(e);
    }

    let aad = build_artifact_aad(snapshot_id, &entry.artifact_key);
    let key = encryption_key.cloned();
    let stored_sha = entry.stored_sha256.clone();
    let raw_sha = entry.raw_sha256.clone();
    let raw_size = entry.raw_size;
    let dl_tmp_c = dl_tmp.clone();

    let res = tokio::task::spawn_blocking(move || {
        let header = verify_and_decode_gzip_file(
            &dl_tmp_c,
            None,
            key.as_ref(),
            &aad,
            &stored_sha,
            &raw_sha,
            raw_size,
        )?;
        if header.len() < 16 || &header[0..16] != b"SQLite format 3\0" {
            return Err(BackupError::Integrity(
                "decoded database artifact does not start with SQLite format 3 header".into(),
            ));
        }
        Ok::<(), BackupError>(())
    })
    .await
    .map_err(|e| BackupError::Io(std::io::Error::other(format!("verify db join: {e}"))))?;

    let _ = fs::remove_file(&dl_tmp);
    res
}

/// The manifest and the stored frame stream must describe the same history.
fn validate_segment(entry: &WalSegmentEntry, batches: &[WalFrameBatch]) -> Result<(), BackupError> {
    if entry.generation == 0
        || batches.is_empty()
        || batches.len() as u64 != entry.batch_count
        || batches.last().map(|batch| batch.lsn) != Some(entry.to_lsn)
        || batches.iter().enumerate().any(|(offset, batch)| {
            batch.generation != entry.generation
                || entry.from_lsn.checked_add(offset as u64) != Some(batch.lsn)
        })
    {
        return Err(BackupError::Integrity(
            "WAL frames do not match segment history".into(),
        ));
    }
    Ok(())
}

/// Verify a backed-up WAL segment artifact (stored SHA-256, AES-256-GCM, gunzip, raw SHA-256, CRC32C of all batches).
pub async fn verify_wal_segment_entry(
    store: &dyn BackupStore,
    snapshot_id: &str,
    entry: &WalSegmentEntry,
    encryption_key: Option<&crate::config::EncryptionKey>,
    scratch_dir: &Path,
) -> Result<(), BackupError> {
    let dl_tmp = scratch_dir.join(format!("verify-wal-{}.tmp", Uuid::new_v4()));
    let raw_tmp = scratch_dir.join(format!("verify-wal-{}.raw", Uuid::new_v4()));
    if let Err(e) = download_stream_to_file(store, &entry.artifact_key, &dl_tmp).await {
        let _ = fs::remove_file(&dl_tmp);
        return Err(e);
    }

    let aad = build_artifact_aad(snapshot_id, &entry.artifact_key);
    let key = encryption_key.cloned();
    let stored_sha = entry.stored_sha256.clone();
    let raw_sha = entry.raw_sha256.clone();
    let raw_size = entry.raw_size;
    let expected = entry.clone();
    let dl_tmp_c = dl_tmp.clone();
    let raw_tmp_c = raw_tmp.clone();

    let res = tokio::task::spawn_blocking(move || {
        verify_and_decode_gzip_file(
            &dl_tmp_c,
            Some(&raw_tmp_c),
            key.as_ref(),
            &aad,
            &stored_sha,
            &raw_sha,
            raw_size,
        )?;
        let raw_bytes = fs::read(&raw_tmp_c)?;
        let batches = decode_wal_segment(&raw_bytes)?;
        validate_segment(&expected, &batches)
    })
    .await
    .map_err(|e| BackupError::Io(std::io::Error::other(format!("verify wal join: {e}"))))?;

    let _ = fs::remove_file(&dl_tmp);
    let _ = fs::remove_file(&raw_tmp);
    res
}

/// Restore one SQLite database into `target_sql_dir`, apply any matching WAL delta segments in LSN order,
/// enforce `PRAGMA integrity_check === "ok"`, and atomically rename `.part -> <namespace>.sqlite`.
///
/// Returns `(wal_segments_applied, wal_batches_applied, restored_bytes)`.
#[allow(clippy::too_many_arguments)]
pub async fn restore_single_database(
    store: &dyn BackupStore,
    snapshot_id: &str,
    entry: &DatabaseEntry,
    wal_segments: &[&WalSegmentEntry],
    encryption_key: Option<&crate::config::EncryptionKey>,
    target_sql_dir: &Path,
    scratch_dir: &Path,
) -> Result<(u64, u64, u64), BackupError> {
    validate_namespace(&entry.namespace)?;
    let final_path = target_sql_dir.join(format!("{}.sqlite", entry.namespace));
    let part_path = target_sql_dir.join(format!("{}.sqlite.part", entry.namespace));
    let dl_tmp = scratch_dir.join(format!("restore-db-{}-{}.tmp", entry.namespace, Uuid::new_v4()));

    if let Err(e) = download_stream_to_file(store, &entry.artifact_key, &dl_tmp).await {
        let _ = fs::remove_file(&dl_tmp);
        return Err(e);
    }

    let aad = build_artifact_aad(snapshot_id, &entry.artifact_key);
    let key_clone = encryption_key.cloned();
    let stored_sha = entry.stored_sha256.clone();
    let raw_sha = entry.raw_sha256.clone();
    let raw_size = entry.raw_size;
    let dl_tmp_c = dl_tmp.clone();
    let part_path_c = part_path.clone();

    let decode_res = tokio::task::spawn_blocking(move || {
        let header = verify_and_decode_gzip_file(
            &dl_tmp_c,
            Some(&part_path_c),
            key_clone.as_ref(),
            &aad,
            &stored_sha,
            &raw_sha,
            raw_size,
        )?;
        if header.len() < 16 || &header[0..16] != b"SQLite format 3\0" {
            return Err(BackupError::Integrity(
                "restored database artifact is not a valid SQLite 3 file".into(),
            ));
        }
        Ok::<(), BackupError>(())
    })
    .await
    .map_err(|e| BackupError::Io(std::io::Error::other(format!("restore db join: {e}"))))?;

    let _ = fs::remove_file(&dl_tmp);
    if let Err(e) = decode_res {
        let _ = fs::remove_file(&part_path);
        return Err(e);
    }

    // Apply incremental WAL segments in strict ascending LSN order
    let mut ordered: Vec<&WalSegmentEntry> = wal_segments.to_vec();
    ordered.sort_by_key(|s| (s.from_lsn, s.to_lsn));

    let mut applied_segments = 0u64;
    let mut applied_batches = 0u64;
    let mut applied_lsn = entry.lsn;
    for seg in ordered {
        if seg.namespace != entry.namespace
            || seg.generation != entry.generation
            || applied_lsn.checked_add(1) != Some(seg.from_lsn)
        {
            let _ = fs::remove_file(&part_path);
            return Err(BackupError::Integrity(
                "discontinuous restore history".into(),
            ));
        }
        applied_lsn = seg.to_lsn;
        let expected = seg.clone();
        let seg_dl = scratch_dir.join(format!("restore-wal-{}.tmp", Uuid::new_v4()));
        let seg_raw = scratch_dir.join(format!("restore-wal-{}.raw", Uuid::new_v4()));
        if let Err(e) = download_stream_to_file(store, &seg.artifact_key, &seg_dl).await {
            let _ = fs::remove_file(&seg_dl);
            let _ = fs::remove_file(&part_path);
            return Err(e);
        }

        let seg_aad = build_artifact_aad(snapshot_id, &seg.artifact_key);
        let seg_key = encryption_key.cloned();
        let seg_stored_sha = seg.stored_sha256.clone();
        let seg_raw_sha = seg.raw_sha256.clone();
        let seg_raw_size = seg.raw_size;
        let part_for_wal = part_path.clone();
        let seg_dl_c = seg_dl.clone();
        let seg_raw_c = seg_raw.clone();

        let apply_res = tokio::task::spawn_blocking(move || {
            verify_and_decode_gzip_file(
                &seg_dl_c,
                Some(&seg_raw_c),
                seg_key.as_ref(),
                &seg_aad,
                &seg_stored_sha,
                &seg_raw_sha,
                seg_raw_size,
            )?;
            let raw_bytes = fs::read(&seg_raw_c)?;
            let batches = decode_wal_segment(&raw_bytes)?;
            validate_segment(&expected, &batches)?;
            let count = batches.len() as u64;
            for batch in &batches {
                apply_wal_batch_to_replica_file(&part_for_wal, batch)?;
            }
            Ok::<u64, BackupError>(count)
        })
        .await
        .map_err(|e| BackupError::Io(std::io::Error::other(format!("apply wal join: {e}"))))?;

        let _ = fs::remove_file(&seg_dl);
        let _ = fs::remove_file(&seg_raw);
        match apply_res {
            Ok(batch_cnt) => {
                applied_segments += 1;
                applied_batches += batch_cnt;
            }
            Err(e) => {
                let _ = fs::remove_file(&part_path);
                return Err(e);
            }
        }
    }

    // Mandatory `PRAGMA integrity_check === "ok"` BEFORE committing restored database!
    let check_path = part_path.clone();
    let expected_has_mutable = entry.mutable_objects_count.is_some();
    let check_res = tokio::task::spawn_blocking(move || {
        verify_sqlite_integrity_ok(&check_path)?;
        if expected_has_mutable && inspect_mutable_objects_count(&check_path)?.is_none() {
            return Err(BackupError::Integrity(
                "restored database is missing expected vps_mutable_objects table".into(),
            ));
        }
        Ok::<(), BackupError>(())
    })
    .await
    .map_err(|e| BackupError::Io(std::io::Error::other(format!("integrity check join: {e}"))))?;

    if let Err(e) = check_res {
        let _ = fs::remove_file(&part_path);
        return Err(e);
    }

    let restored_size = fs::metadata(&part_path)?.len();
    remove_sidecar_files(&final_path);
    replace_file_atomic(&part_path, &final_path)?;
    #[cfg(unix)]
    fs::File::open(target_sql_dir)?.sync_all()?;

    Ok((applied_segments, applied_batches, restored_size))
}

/// Run SQLite `PRAGMA integrity_check` and fail closed unless the sole result is `"ok"`.
pub fn verify_sqlite_integrity_ok(db_path: &Path) -> Result<(), BackupError> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let mut stmt = conn.prepare("PRAGMA integrity_check")?;
    let rows: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if rows.len() != 1 || rows[0] != "ok" {
        return Err(BackupError::Integrity(format!(
            "PRAGMA integrity_check failed for '{}'",
            db_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("sqlite")
        )));
    }
    Ok(())
}

fn read_u16(cur: &mut Cursor<&[u8]>) -> Result<u16, BackupError> {
    let mut b = [0u8; 2];
    cur.read_exact(&mut b)
        .map_err(|_| BackupError::Integrity("truncated WAL u16 field".into()))?;
    Ok(u16::from_be_bytes(b))
}

fn read_u32(cur: &mut Cursor<&[u8]>) -> Result<u32, BackupError> {
    let mut b = [0u8; 4];
    cur.read_exact(&mut b)
        .map_err(|_| BackupError::Integrity("truncated WAL u32 field".into()))?;
    Ok(u32::from_be_bytes(b))
}

fn read_u64(cur: &mut Cursor<&[u8]>) -> Result<u64, BackupError> {
    let mut b = [0u8; 8];
    cur.read_exact(&mut b)
        .map_err(|_| BackupError::Integrity("truncated WAL u64 field".into()))?;
    Ok(u64::from_be_bytes(b))
}

#[allow(dead_code)]
fn _ensure_pathbuf_imported(_: PathBuf) {}
