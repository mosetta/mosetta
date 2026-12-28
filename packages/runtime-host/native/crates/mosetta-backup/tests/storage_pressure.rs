//! Exercise the OS write/flush paths in a disposable subprocess. RLIMIT_FSIZE
//! affects that child only; the machine never runs out of free space.
#![cfg(unix)]
use mosetta_backup::{BackupConfig, BackupService, BackupSource, BackupStore, FsBackupStore};
use mosetta_sql::{PreparedSql, SqlEngine, SqlEngineConfig};
use mosetta_storage::{ObjectStore, ObjectStoreConfig, ReadOptions};
use rusqlite::{Connection, OpenFlags};
use std::{path::Path, sync::Arc};

fn read_sql(root: &Path) -> (i64, i64) {
    let conn =
        Connection::open_with_flags(root.join("app_p.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    assert_eq!(
        conn.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    conn.query_row("SELECT count(*), max(version) FROM publication", [], |r| {
        Ok((r.get(0)?, r.get(1)?))
    })
    .unwrap()
}

fn clean(dir: &Path) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        assert!(!entry.file_name().to_string_lossy().starts_with(".part-"));
        if entry.file_type().unwrap().is_dir() {
            clean(&entry.path());
        }
    }
}

#[tokio::test]
async fn pressure_bounded_wal_object_and_backup_writes() {
    const FLAG: &str = "MOSETTA_UNIX_FSIZE_PROBE_CHILD";
    if std::env::var_os(FLAG).is_none() {
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "pressure_bounded_wal_object_and_backup_writes",
                "--nocapture",
            ])
            .env(FLAG, "1")
            .output()
            .unwrap();
        assert!(result.status.success(), "{:?}", result);
        assert!(String::from_utf8_lossy(&result.stdout).contains("verified limited writes"));
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let sql = root.join("sql");
    let media = root.join("media");
    let archive = root.join("archive");
    let engine = SqlEngine::open_primary(SqlEngineConfig::new(&sql)).unwrap();
    let db = engine.get_or_open("app_p").unwrap();
    let stmt = |s: &str| PreparedSql::new(s, vec![]);
    db.batch(vec![
        stmt("CREATE TABLE publication(version INTEGER PRIMARY KEY, data BLOB)"),
        stmt("INSERT INTO publication VALUES(1,'ok')"),
    ])
    .await
    .unwrap();
    let store = ObjectStore::open(ObjectStoreConfig::new(&media)).unwrap();
    let key = "demo/manifest.json";
    store
        .put_bytes("code", key, b"old", Default::default())
        .await
        .unwrap();
    let dest = Arc::new(FsBackupStore::open(&archive).unwrap());
    let source = BackupSource::live(engine.clone(), store.clone());
    let service = BackupService::new(dest.clone(), BackupConfig::default());
    let baseline = service.backup(&source).await.unwrap();
    // Prepare one additional large database while unrestricted. Its scratch copy
    // will exceed the cap before any manifest can be published.
    let extra = Connection::open(sql.join("app_other.sqlite")).unwrap();
    extra
        .execute_batch("CREATE TABLE data(b BLOB); INSERT INTO data VALUES(zeroblob(524288));")
        .unwrap();
    drop(extra);
    let mut previous = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: this subprocess contains only this test. Ignore SIGXFSZ so a
    // too-large write returns EFBIG. Restore the previous soft limit below.
    unsafe {
        assert_eq!(libc::getrlimit(libc::RLIMIT_FSIZE, &mut previous), 0);
        assert_ne!(libc::signal(libc::SIGXFSZ, libc::SIG_IGN), libc::SIG_ERR);
        let capped = libc::rlimit {
            rlim_cur: 128 * 1024,
            rlim_max: previous.rlim_max,
        };
        assert_eq!(libc::setrlimit(libc::RLIMIT_FSIZE, &capped), 0);
    }
    let payload = vec![42; 512 * 1024];
    let lsn = db.current_lsn();
    let failed = db
        .batch(vec![
            stmt("UPDATE publication SET version=2"),
            stmt("INSERT INTO publication VALUES(3,zeroblob(524288))"),
        ])
        .await
        .unwrap_err();
    assert!(
        matches!(failed.sqlite_code(), Some("SQLITE_IOERR" | "SQLITE_FULL")),
        "{failed}"
    );
    assert_eq!(db.current_lsn(), lsn);
    assert_eq!(read_sql(&sql), (1, 1));
    assert!(
        store
            .put_bytes("code", key, &payload, Default::default())
            .await
            .is_err()
    );
    assert!(
        dest.put_bytes(
            "snapshots/failure/manifest.json",
            payload,
            "application/json"
        )
        .await
        .is_err()
    );
    assert!(service.backup(&source).await.is_err());
    assert_eq!(
        service.list_snapshots().await.unwrap(),
        vec![baseline.snapshot_id]
    );
    clean(&media);
    clean(&archive);
    // SAFETY: restore the unmodified limits from this process.
    unsafe {
        assert_eq!(libc::setrlimit(libc::RLIMIT_FSIZE, &previous), 0);
    }
    drop(db);
    drop(source);
    drop(store);
    engine.shutdown();
    drop(engine);
    assert_eq!(read_sql(&sql), (1, 1));
    let engine = SqlEngine::open_primary(SqlEngineConfig::new(&sql)).unwrap();
    let store = ObjectStore::open(ObjectStoreConfig::new(&media)).unwrap();
    assert_eq!(
        store
            .get_stream("code", key, ReadOptions::default())
            .await
            .unwrap()
            .collect_bytes()
            .await
            .unwrap(),
        b"old"
    );
    let db = engine.get_or_open("app_p").unwrap();
    db.batch(vec![stmt(
        "INSERT INTO publication VALUES(2,zeroblob(524288))",
    )])
    .await
    .unwrap();
    assert_eq!(read_sql(&sql), (2, 2));
    let service = BackupService::new(
        Arc::new(FsBackupStore::open(&archive).unwrap()),
        BackupConfig::default(),
    );
    service.verify("latest").await.unwrap();
    let source = BackupSource::live(engine.clone(), store);
    let backup = service.backup(&source).await.unwrap();
    service.verify(&backup.snapshot_id).await.unwrap();
    engine.shutdown();
    println!("verified limited writes");
}
