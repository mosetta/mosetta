use mosetta_backup::{BackupConfig, BackupError, BackupService, BackupSource, FsBackupStore};
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig};
use mosetta_storage::{ObjectStore, ObjectStoreConfig, StorageLayout};
use std::sync::Arc;
use tempfile::TempDir;

#[tokio::test]
async fn a_new_writer_requires_a_new_base_before_appending_deltas() {
    let temp = TempDir::new().unwrap();
    let open = || {
        let sql = SqlEngine::open_primary(
            SqlEngineConfig::new(temp.path().join("sql")).with_wal_capture(true),
        )
        .unwrap();
        sql.set_incremental_backup_enabled(true);
        sql
    };
    let storage = ObjectStore::open(
        ObjectStoreConfig::new(temp.path().join("files")).with_layout(StorageLayout::Path),
    )
    .unwrap();
    let backups = BackupService::new(
        Arc::new(FsBackupStore::open(temp.path().join("snapshots")).unwrap()),
        BackupConfig::new("test"),
    );
    let sql = open();
    sql.query_prepared(
        "registry",
        PreparedSql::new("CREATE TABLE t (id INTEGER PRIMARY KEY)", vec![]),
        QueryPriority::High,
    )
    .await
    .unwrap();
    let first = backups
        .backup(&BackupSource::live(sql.clone(), storage.clone()))
        .await
        .unwrap();
    let original = backups.load_manifest(&first.snapshot_id).await.unwrap();
    assert_eq!(original.databases[0].lsn, 1);
    sql.shutdown();
    drop(sql);

    let next = open();
    for i in 1..=2 {
        next.query_prepared(
            "registry",
            PreparedSql::new(format!("INSERT INTO t VALUES ({i})"), vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
        // Both a numerically equal and a higher position belong to another history.
        let result = backups.backup_wal_delta(&first.snapshot_id, &next).await;
        assert!(
            matches!(result, Err(BackupError::WalHistoryUnavailable { .. })),
            "{result:?}"
        );
        assert_eq!(
            backups.load_manifest(&first.snapshot_id).await.unwrap(),
            original
        );
    }
    backups.verify(&first.snapshot_id).await.unwrap();
    let second = backups
        .backup(&BackupSource::live(next.clone(), storage))
        .await
        .unwrap();
    next.query_prepared(
        "registry",
        PreparedSql::new("INSERT INTO t VALUES (3)", vec![]),
        QueryPriority::High,
    )
    .await
    .unwrap();
    let report = backups
        .backup_wal_delta(&second.snapshot_id, &next)
        .await
        .unwrap();
    assert_eq!(report.segments_uploaded, 1);
    assert_eq!(
        backups
            .verify(&second.snapshot_id)
            .await
            .unwrap()
            .wal_segments_verified,
        1
    );
}

#[tokio::test]
async fn verify_and_restore_reject_wrong_wal_positions_before_installing_the_database() {
    let temp = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(
        SqlEngineConfig::new(temp.path().join("sql")).with_wal_capture(true),
    )
    .unwrap();
    sql.set_incremental_backup_enabled(true);
    sql.query_prepared(
        "registry",
        PreparedSql::new("CREATE TABLE t (id INTEGER PRIMARY KEY)", vec![]),
        QueryPriority::High,
    )
    .await
    .unwrap();
    let files = ObjectStore::open(
        ObjectStoreConfig::new(temp.path().join("files")).with_layout(StorageLayout::Path),
    )
    .unwrap();
    let snapshots = temp.path().join("snapshots");
    let backups = BackupService::new(
        Arc::new(FsBackupStore::open(&snapshots).unwrap()),
        BackupConfig::new("test"),
    );
    let report = backups
        .backup(&BackupSource::live(sql.clone(), files))
        .await
        .unwrap();
    let id = &report.snapshot_id;
    for i in 1..=2 {
        sql.query_prepared(
            "registry",
            PreparedSql::new(format!("INSERT INTO t VALUES ({i})"), vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
        backups.backup_wal_delta(id, &sql).await.unwrap();
    }
    let manifest = backups.load_manifest(id).await.unwrap();
    let key = snapshots.join(backups.manifest_key(id));
    assert_eq!(manifest.wal_segments.len(), 2);
    for case in [
        "gap",
        "overlap",
        "missing",
        "wrong-db",
        "generation",
        "frames",
    ] {
        let mut candidate = manifest.clone();
        let segment = &mut candidate.wal_segments[1];
        match case {
            "gap" => {
                segment.from_lsn += 1;
                segment.to_lsn += 1;
            }
            "overlap" => {
                segment.from_lsn -= 1;
                segment.to_lsn -= 1;
            }
            "missing" => {
                candidate.wal_segments.pop();
            }
            "wrong-db" => segment.namespace = "app_unknown".into(),
            "generation" => segment.generation += 1,
            "frames" => {
                // Self-consistent metadata, but incompatible with actual frame bytes.
                candidate.databases[0].generation += 1;
                for seg in &mut candidate.wal_segments {
                    seg.generation += 1;
                }
            }
            _ => unreachable!(),
        }
        std::fs::write(&key, serde_json::to_vec(&candidate).unwrap()).unwrap();
        assert!(
            matches!(backups.verify(id).await, Err(BackupError::Integrity(_))),
            "{case}"
        );
        let db = temp.path().join(case).join("db");
        let storage = temp.path().join(case).join("storage");
        assert!(
            matches!(
                backups.restore(id, &db, &storage).await,
                Err(BackupError::Integrity(_))
            ),
            "{case}"
        );
        assert!(!db.join("registry.sqlite").exists(), "{case}");
    }
    std::fs::write(&key, serde_json::to_vec(&manifest).unwrap()).unwrap();
    let db = temp.path().join("clean");
    backups
        .restore(id, &db, &temp.path().join("restored-files"))
        .await
        .unwrap();
    let restored = rusqlite::Connection::open(db.join("registry.sqlite")).unwrap();
    let values = restored
        .query_row("SELECT count(*),sum(id) FROM t", [], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        })
        .unwrap();
    assert_eq!(values, (2, 3));
}
