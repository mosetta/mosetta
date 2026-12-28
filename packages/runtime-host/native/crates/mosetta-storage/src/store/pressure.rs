// Private, thread-local failpoint: no filesystem is filled and concurrent tests are unaffected.
use super::*;
use rusqlite::{Connection, OpenFlags};
use std::cell::Cell;
use std::io::{Error, ErrorKind};
use tempfile::tempdir;

thread_local! { static FAIL_RENAME: Cell<bool> = const { Cell::new(false) }; }
pub(crate) fn before_rename() -> std::io::Result<()> {
    if FAIL_RENAME.replace(false) {
        return Err(Error::from(ErrorKind::StorageFull));
    }
    Ok(())
}

const KEY: &str = "projects/demo/index.json";
fn setup(root: &Path) -> ObjectStoreConfig {
    ObjectStoreConfig::new(root).with_layout(StorageLayout::Digest)
}
fn read_index(root: &Path) -> (String, Option<String>) {
    let c = Connection::open_with_flags(
        root.join(".objects.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    assert_eq!(
        c.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    c.query_row("SELECT etag,staged FROM objects WHERE key=?", [KEY], |r| {
        Ok((r.get(0)?, r.get(1)?))
    })
    .unwrap()
}
fn parts(root: &Path) -> usize {
    fs::read_dir(root)
        .unwrap()
        .filter(|e| {
            e.as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".part-")
        })
        .count()
}
async fn bytes(s: &ObjectStore) -> Vec<u8> {
    s.get_stream("code", KEY, ReadOptions::default())
        .await
        .unwrap()
        .collect_bytes()
        .await
        .unwrap()
}

#[tokio::test]
async fn pressure_index_full_preserves_publication_and_reclaims_unowned_staging() {
    let dir = tempdir().unwrap();
    let s = ObjectStore::open(setup(dir.path())).unwrap();
    let old = s
        .put_bytes("code", KEY, b"v1", Default::default())
        .await
        .unwrap();
    s.index.lock().set_page_limit(1);
    let err = s
        .put_bytes(
            "code",
            KEY,
            b"v2",
            PutOptions {
                metadata: BTreeMap::from([("bulk".into(), "x".repeat(65536))]),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_eq!(err.http_status(), 507, "{err}");
    assert_eq!(bytes(&s).await, b"v1");
    assert_eq!(parts(dir.path()), 0);
    drop(s);
    assert_eq!(read_index(dir.path()), (old.etag.clone(), None));
    let s = ObjectStore::open(setup(dir.path())).unwrap();
    assert_eq!(bytes(&s).await, b"v1");
    s.put_bytes(
        "code",
        KEY,
        b"v2",
        PutOptions {
            if_match: Some(old.etag),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(bytes(&s).await, b"v2");
}

#[tokio::test]
async fn pressure_rename_keeps_intent_replays_once_and_rejects_lost_payload() {
    for lose_part in [false, true] {
        let dir = tempdir().unwrap();
        let s = ObjectStore::open(setup(dir.path())).unwrap();
        let old = s
            .put_bytes("code", KEY, b"v1", Default::default())
            .await
            .unwrap();
        let path = s.index.lock().object_path("code", KEY, false).unwrap();
        FAIL_RENAME.set(true);
        let err = s
            .put_bytes("code", KEY, b"v2", Default::default())
            .await
            .unwrap_err();
        assert_eq!(err.http_status(), 507);
        assert_eq!(fs::read(&path).unwrap(), b"v1");
        assert!(s.all_entries().is_err());
        assert_eq!(parts(dir.path()), 1);
        drop(s);
        let (tag, part) = read_index(dir.path());
        assert_ne!(tag, old.etag);
        if lose_part {
            fs::remove_file(dir.path().join(part.unwrap())).unwrap();
            assert!(ObjectStore::open(setup(dir.path())).is_err());
            assert_eq!(fs::read(&path).unwrap(), b"v1");
            continue;
        }
        let s = ObjectStore::open(setup(dir.path())).unwrap();
        assert_eq!(bytes(&s).await, b"v2");
        let retry = s
            .put_bytes(
                "code",
                KEY,
                b"other",
                PutOptions {
                    if_match: Some(old.etag),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(retry.http_status(), 412);
        drop(s);
        assert_eq!(read_index(dir.path()), (tag, None));
        assert_eq!(parts(dir.path()), 0);
        assert_eq!(fs::read(path).unwrap(), b"v2");
    }
}
