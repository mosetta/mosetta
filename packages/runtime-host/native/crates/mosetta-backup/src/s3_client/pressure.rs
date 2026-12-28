use super::*;
use crate::{BackupConfig, BackupService, BackupSource};
use mosetta_storage::StorageLayout;
use std::cell::Cell;
use std::io::{Error, ErrorKind};
use std::sync::Arc;

thread_local! { static FAIL_SUFFIX: Cell<&'static str> = const { Cell::new("") }; }
pub(super) fn before_rename(key: &str) -> std::io::Result<()> {
    let suffix = FAIL_SUFFIX.get();
    if !suffix.is_empty() && key.ends_with(suffix) {
        FAIL_SUFFIX.set("");
        return Err(Error::from(ErrorKind::StorageFull));
    }
    Ok(())
}
fn no_temporary_files(path: &Path) {
    for entry in std::fs::read_dir(path).unwrap() {
        let e = entry.unwrap();
        assert!(!e.file_name().to_string_lossy().starts_with(".part-"));
        if e.file_type().unwrap().is_dir() {
            no_temporary_files(&e.path())
        }
    }
}

#[tokio::test]
async fn pressure_partial_upload_does_not_replace_object() {
    let dir = tempfile::tempdir().unwrap();
    let store = FsBackupStore::open(dir.path()).unwrap();
    let key = "snapshots/p/manifest.json";
    store
        .put_bytes(key, b"sealed".to_vec(), "application/json")
        .await
        .unwrap();
    let stream = futures::stream::iter([
        Ok(Bytes::from_static(b"partial")),
        Err(BackupError::Io(Error::from(ErrorKind::StorageFull))),
    ]);
    let failed = store
        .put_stream(key, 32, "application/json", Box::pin(stream))
        .await
        .unwrap_err();
    assert_eq!(failed.kind(), "storage_full");
    no_temporary_files(dir.path());
    assert_eq!(std::fs::read(dir.path().join(key)).unwrap(), b"sealed");
    #[cfg(unix)]
    {
        // A bounded synthetic request larger than any available volume must fail before polling.
        let stream = futures::stream::empty();
        let e = store
            .put_stream(key, u64::MAX, "application/json", Box::pin(stream))
            .await
            .unwrap_err();
        assert_eq!(e.kind(), "storage_full");
    }
}

#[tokio::test]
async fn pressure_backup_reopens_only_fully_committed_manifests() {
    let root = tempfile::tempdir().unwrap();
    let sql = root.path().join("sql");
    let objects = root.path().join("objects");
    let dest = root.path().join("backup");
    std::fs::create_dir_all(&sql).unwrap();
    std::fs::create_dir_all(&objects).unwrap();
    let db = rusqlite::Connection::open(sql.join("registry.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE docs(id INTEGER PRIMARY KEY); INSERT INTO docs VALUES(1);")
        .unwrap();
    let source = BackupSource::offline(&sql, &objects, StorageLayout::Path);
    let service = || {
        BackupService::new(
            Arc::new(FsBackupStore::open(&dest).unwrap()),
            BackupConfig::default(),
        )
    };
    let first = service().backup(&source).await.unwrap();
    db.execute("INSERT INTO docs VALUES(2)", []).unwrap();
    drop(db);
    for target in [".sqlite.gz", "/manifest.json"] {
        FAIL_SUFFIX.set(target);
        let err = service().backup(&source).await.unwrap_err();
        assert_eq!(err.kind(), "storage_full");
        assert_eq!(FAIL_SUFFIX.get(), "");
        assert_eq!(
            service().list_snapshots().await.unwrap(),
            std::slice::from_ref(&first.snapshot_id)
        );
        service().verify("latest").await.unwrap();
        no_temporary_files(&dest);
    }
    let last = service().backup(&source).await.unwrap();
    assert_eq!(service().list_snapshots().await.unwrap().len(), 2);
    service().verify(&last.snapshot_id).await.unwrap();
    for (id, n) in [(first.snapshot_id, 1), (last.snapshot_id, 2)] {
        let output = root.path().join(format!("restored-{n}"));
        service()
            .restore(&id, &output, &root.path().join(format!("objects-{n}")))
            .await
            .unwrap();
        let restored = rusqlite::Connection::open_with_flags(
            output.join("registry.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        assert_eq!(
            restored
                .query_row("SELECT count(*) FROM docs", [], |r| r.get::<_, i32>(0))
                .unwrap(),
            n
        );
    }
}
