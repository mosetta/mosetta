// Test-local SQLite page and replica write limits. No volume or process limits are changed.
use super::*;
use crate::{
    MtlsPemBundle, PreparedSql, QueryPriority, ReadConsistency, ReplicaFollower, ReplicationServer,
    SqlEngine, SqlEngineConfig, SqlValue,
};
use rusqlite::Connection;
use std::cell::Cell;
use std::time::Duration;

thread_local! {
    static FAIL_PAGE: Cell<bool> = const { Cell::new(false) };
    static FAIL_PUBLISH_SYNC: Cell<Option<std::io::ErrorKind>> = const { Cell::new(None) };
    static FAIL_CREATE_MARKER: Cell<Option<std::io::ErrorKind>> = const { Cell::new(None) };
}

pub(super) fn after_page() -> std::io::Result<()> {
    if FAIL_PAGE.replace(false) {
        Err(std::io::ErrorKind::StorageFull.into())
    } else {
        Ok(())
    }
}

pub(crate) fn after_publish_dir_sync() -> Result<(), SqlError> {
    if let Some(kind) = FAIL_PUBLISH_SYNC.replace(None) {
        Err(SqlError::Io(kind.into()))
    } else {
        Ok(())
    }
}

pub(crate) fn on_create_recovery_marker() -> Result<(), SqlError> {
    if let Some(kind) = FAIL_CREATE_MARKER.replace(None) {
        Err(SqlError::Io(kind.into()))
    } else {
        Ok(())
    }
}

struct PublishSyncFault;

impl PublishSyncFault {
    fn arm(kind: std::io::ErrorKind) -> Self {
        FAIL_PUBLISH_SYNC.set(Some(kind));
        Self
    }
}

impl Drop for PublishSyncFault {
    fn drop(&mut self) {
        FAIL_PUBLISH_SYNC.set(None);
    }
}

struct CreateMarkerFault;

impl CreateMarkerFault {
    fn arm(kind: std::io::ErrorKind) -> Self {
        FAIL_CREATE_MARKER.set(Some(kind));
        Self
    }
}

impl Drop for CreateMarkerFault {
    fn drop(&mut self) {
        FAIL_CREATE_MARKER.set(None);
    }
}
fn snapshot(path: &Path, version: i64) -> Vec<u8> {
    let c = Connection::open(path).unwrap();
    c.execute_batch("PRAGMA page_size=4096; CREATE TABLE publication(version INTEGER PRIMARY KEY, content BLOB)").unwrap();
    c.execute(
        "INSERT INTO publication VALUES (?,zeroblob(32768))",
        [version],
    )
    .unwrap();
    drop(c);
    std::fs::read(path).unwrap()
}
fn check(path: &Path, version: i64) {
    let c = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(
        c.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert_eq!(
        c.query_row("SELECT version FROM publication", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        version
    );
}
fn make_batch(data: &[u8]) -> WalFrameBatch {
    let mut pages: Vec<_> = data
        .as_chunks::<4096>()
        .0
        .iter()
        .enumerate()
        .map(|(n, b)| ((n + 1) as u32, b.to_vec()))
        .collect();
    // Modify a user-data page first, not just the header.
    pages.swap(0, 1);
    let count = pages.len() as u32;
    WalFrameBatch {
        namespace: "app_p".into(),
        generation: 1,
        lsn: 2,
        page_size: 4096,
        db_page_count: count,
        crc32c: WalFrameBatch::compute_crc(1, 2, 4096, count, &pages),
        pages,
    }
}
#[test]
fn pressure_replica_does_not_expose_partial_pages_or_advance_lsn() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let old = snapshot(&root.join("old.db"), 1);
    let batch = make_batch(&snapshot(&root.join("new.db"), 2));
    let engine = SqlEngine::open_replica(SqlEngineConfig::new(root)).unwrap();
    let db = engine.get_or_open("app_p").unwrap();
    let path = engine.db_path("app_p").unwrap();
    db.apply_replica_snapshot(1, 1, &old).unwrap();
    check(&path, 1);
    FAIL_PAGE.set(true);
    assert!(
        matches!(db.apply_replica_wal_batch(&batch),Err(SqlError::Io(ref e)) if e.kind()==std::io::ErrorKind::StorageFull)
    );
    assert_eq!(db.current_lsn(), 1);
    check(&path, 1);
    assert_eq!(db.apply_replica_wal_batch(&batch).unwrap(), 2);
    assert_eq!(db.apply_replica_wal_batch(&batch).unwrap(), 2);
    check(&path, 2);
    drop(db);
    engine.shutdown();
    check(&path, 2);
}

#[test]
fn pressure_interrupted_replica_replays_undo_before_open() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let path = root.join("app_p.sqlite");
    let old = snapshot(&path, 1);
    let batch = make_batch(&snapshot(&root.join("new.db"), 2));
    FAIL_PAGE.set(true);
    let failed = crate::replica_undo::protected_apply(&path, &batch, || {
        apply_wal_batch_to_replica_file(&path, &batch)
    });
    assert!(failed.is_err());
    assert_ne!(std::fs::read(&path).unwrap(), old);
    let engine = SqlEngine::open_replica(SqlEngineConfig::new(root)).unwrap();
    engine.get_or_open("app_p").unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), old);
    check(&path, 1);
    engine.shutdown();
}
#[tokio::test]
async fn pressure_sqlite_full_aborts_publication_batch_and_reopens() {
    let temp = tempfile::tempdir().unwrap();
    let engine = SqlEngine::open_primary(SqlEngineConfig::new(temp.path())).unwrap();
    let db = engine.get_or_open("app_p").unwrap();
    let path = engine.db_path("app_p").unwrap();
    let stmt = |s: &str| PreparedSql::new(s, vec![]);
    db.batch(vec![
        stmt("CREATE TABLE publication(version INTEGER PRIMARY KEY, content BLOB)"),
        stmt("INSERT INTO publication VALUES(1,zeroblob(16))"),
    ])
    .await
    .unwrap();
    check(&path, 1);
    db.batch(vec![stmt("PRAGMA max_page_count=4")])
        .await
        .unwrap();
    let e = db
        .batch(vec![
            stmt("UPDATE publication SET version=2"),
            stmt("INSERT INTO publication VALUES(3,zeroblob(65536))"),
        ])
        .await
        .unwrap_err();
    assert_eq!(e.sqlite_code(), Some("SQLITE_FULL"), "{e}");
    check(&path, 1);
    drop(db);
    engine.shutdown();
    check(&path, 1);
    let again = SqlEngine::open_primary(SqlEngineConfig::new(temp.path())).unwrap();
    let db = again.get_or_open("app_p").unwrap();
    db.batch(vec![stmt(
        "UPDATE publication SET version=2,content=zeroblob(65536)",
    )])
    .await
    .unwrap();
    check(&path, 2);
    again.shutdown();
}

async fn read_version(db: &crate::NamespaceDb) -> Result<i64, SqlError> {
    let qr = db
        .query(
            PreparedSql::new("SELECT version FROM publication", vec![]),
            QueryPriority::Normal,
            ReadConsistency::Eventual,
        )
        .await?;
    match qr.rows.first().and_then(|r| r.first()) {
        Some(SqlValue::Integer(v)) => Ok(*v),
        other => panic!("unexpected query result: {other:?}"),
    }
}

fn mtls_test_bundles() -> (MtlsPemBundle, MtlsPemBundle) {
    use rcgen::{BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair};
    let mut ca_params = CertificateParams::default();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Mosetta Pressure Test CA");
    let ca_key = KeyPair::generate().unwrap();
    let ca_cert = ca_params.self_signed(&ca_key).unwrap();
    let ca_pem = ca_cert.pem().into_bytes();

    let mut srv_params = CertificateParams::new(vec!["localhost".into()]).unwrap();
    srv_params
        .extended_key_usages
        .push(ExtendedKeyUsagePurpose::ServerAuth);
    let srv_key = KeyPair::generate().unwrap();
    let srv_cert = srv_params.signed_by(&srv_key, &ca_cert, &ca_key).unwrap();

    let mut cli_params = CertificateParams::new(vec!["replica.local".into()]).unwrap();
    cli_params
        .extended_key_usages
        .push(ExtendedKeyUsagePurpose::ClientAuth);
    let cli_key = KeyPair::generate().unwrap();
    let cli_cert = cli_params.signed_by(&cli_key, &ca_cert, &ca_key).unwrap();

    (
        MtlsPemBundle {
            ca_cert_pem: ca_pem.clone(),
            cert_chain_pem: srv_cert.pem().into_bytes(),
            private_key_pem: srv_key.serialize_pem().into_bytes(),
        },
        MtlsPemBundle {
            ca_cert_pem: ca_pem,
            cert_chain_pem: cli_cert.pem().into_bytes(),
            private_key_pem: cli_key.serialize_pem().into_bytes(),
        },
    )
}

#[tokio::test]
async fn post_publish_wal_dir_sync_blocks_reads_promotion_and_survives_restart() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let old = snapshot(&root.join("old.db"), 1);
    let new = snapshot(&root.join("new.db"), 2);
    let batch = make_batch(&new);

    let engine = SqlEngine::open_replica(SqlEngineConfig::new(root)).unwrap();
    let db = engine.get_or_open("app_p").unwrap();
    let path = engine.db_path("app_p").unwrap();
    db.apply_replica_snapshot(1, 1, &old).unwrap();
    assert_eq!(read_version(&db).await.unwrap(), 1);

    // Fail sync_directory after `.apply-undo` has already been removed.
    {
        let _fault = PublishSyncFault::arm(std::io::ErrorKind::Other);
        let err = db.apply_replica_wal_batch(&batch).unwrap_err();
        assert!(matches!(err, SqlError::Io(_)), "expected I/O error, got {err}");
    }
    assert!(!path.with_added_extension("apply-undo").exists());
    assert!(path.with_added_extension("recovery-required").exists());
    assert_eq!(db.current_lsn(), 0);
    assert_eq!(db.current_generation(), 0);
    assert!(matches!(read_version(&db).await, Err(SqlError::Replication(_))));
    assert!(matches!(db.promote_to_primary(), Err(SqlError::Replication(_))));
    assert!(matches!(
        db.apply_replica_wal_batch(&batch),
        Err(SqlError::Replication(_))
    ));

    // Restart: primary open must refuse unconfirmed DB; replica open stays blocked until snapshot.
    drop(db);
    engine.shutdown();

    let primary_try = SqlEngine::open_primary(SqlEngineConfig::new(root)).unwrap();
    assert!(matches!(
        primary_try.get_or_open("app_p"),
        Err(SqlError::Replication(_))
    ));
    primary_try.shutdown();

    let reopened = SqlEngine::open_replica(SqlEngineConfig::new(root)).unwrap();
    let db = reopened.get_or_open("app_p").unwrap();
    assert!(matches!(read_version(&db).await, Err(SqlError::Replication(_))));
    assert!(matches!(db.promote_to_primary(), Err(SqlError::Replication(_))));
    assert!(matches!(
        db.apply_replica_wal_batch(&batch),
        Err(SqlError::Replication(_))
    ));

    // A pre-rename snapshot error must not unblock a tainted replica.
    assert!(db.apply_replica_snapshot(1, 2, b"not-a-sqlite-db").is_err());
    assert!(matches!(read_version(&db).await, Err(SqlError::Replication(_))));
    assert!(matches!(db.promote_to_primary(), Err(SqlError::Replication(_))));

    // Full snapshot clears the recovery marker and restores reads and promotion.
    db.apply_replica_snapshot(1, 2, &new).unwrap();
    assert!(!path.with_added_extension("recovery-required").exists());
    assert_eq!(db.current_generation(), 1);
    assert_eq!(db.current_lsn(), 2);
    assert_eq!(read_version(&db).await.unwrap(), 2);
    assert_eq!(db.promote_to_primary().unwrap(), (2, 2));
    drop(db);
    reopened.shutdown();
}

#[tokio::test]
async fn post_publish_snapshot_dir_sync_blocks_reads_promotion_and_survives_restart() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let old = snapshot(&root.join("old.db"), 1);
    let new = snapshot(&root.join("new.db"), 2);
    let batch = make_batch(&new);

    let engine = SqlEngine::open_replica(SqlEngineConfig::new(root)).unwrap();
    let db = engine.get_or_open("app_p").unwrap();
    let path = engine.db_path("app_p").unwrap();
    db.apply_replica_snapshot(1, 1, &old).unwrap();
    assert_eq!(read_version(&db).await.unwrap(), 1);

    // Fail sync_directory after atomic snapshot rename.
    {
        let _fault = PublishSyncFault::arm(std::io::ErrorKind::StorageFull);
        let err = db.apply_replica_snapshot(1, 5, &new).unwrap_err();
        assert!(
            matches!(err, SqlError::Io(ref e) if e.kind() == std::io::ErrorKind::StorageFull),
            "expected StorageFull, got {err}"
        );
    }
    assert!(path.with_added_extension("recovery-required").exists());
    assert_eq!(db.current_lsn(), 0);
    assert_eq!(db.current_generation(), 0);
    assert!(matches!(read_version(&db).await, Err(SqlError::Replication(_))));
    assert!(matches!(db.promote_to_primary(), Err(SqlError::Replication(_))));
    assert!(matches!(
        db.apply_replica_wal_batch(&batch),
        Err(SqlError::Replication(_))
    ));

    // Restart preserves the block for both primary and replica opens.
    drop(db);
    engine.shutdown();

    let primary_try = SqlEngine::open_primary(SqlEngineConfig::new(root)).unwrap();
    assert!(matches!(
        primary_try.get_or_open("app_p"),
        Err(SqlError::Replication(_))
    ));
    primary_try.shutdown();

    let reopened = SqlEngine::open_replica(SqlEngineConfig::new(root)).unwrap();
    let db = reopened.get_or_open("app_p").unwrap();
    assert!(matches!(read_version(&db).await, Err(SqlError::Replication(_))));
    assert!(matches!(db.promote_to_primary(), Err(SqlError::Replication(_))));

    // Also cover the streamed `apply_replica_snapshot_file` post-rename sync failure path.
    let staged_fail = root.join("staged_fail.sqlite");
    std::fs::write(&staged_fail, &new).unwrap();
    {
        let _fault = PublishSyncFault::arm(std::io::ErrorKind::Other);
        let err = db
            .apply_replica_snapshot_file(1, 6, &staged_fail)
            .unwrap_err();
        assert!(matches!(err, SqlError::Io(_)), "expected I/O error, got {err}");
    }
    assert!(path.with_added_extension("recovery-required").exists());
    assert!(matches!(read_version(&db).await, Err(SqlError::Replication(_))));
    assert!(matches!(db.promote_to_primary(), Err(SqlError::Replication(_))));

    // Clean streamed snapshot heals the replica and removes the marker.
    let staged_ok = root.join("staged_ok.sqlite");
    std::fs::write(&staged_ok, &new).unwrap();
    db.apply_replica_snapshot_file(1, 6, &staged_ok).unwrap();
    assert!(!path.with_added_extension("recovery-required").exists());
    assert_eq!(db.current_generation(), 1);
    assert_eq!(db.current_lsn(), 6);
    assert_eq!(read_version(&db).await.unwrap(), 2);
    assert_eq!(db.promote_to_primary().unwrap(), (2, 6));
    drop(db);
    reopened.shutdown();
}

#[tokio::test]
async fn pre_publish_snapshot_error_preserves_healthy_replica() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let old = snapshot(&root.join("old.db"), 1);

    let engine = SqlEngine::open_replica(SqlEngineConfig::new(root)).unwrap();
    let db = engine.get_or_open("app_p").unwrap();
    db.apply_replica_snapshot(1, 1, &old).unwrap();

    assert!(db.apply_replica_snapshot(1, 2, b"invalid").is_err());
    assert_eq!(db.current_generation(), 1);
    assert_eq!(db.current_lsn(), 1);
    assert_eq!(read_version(&db).await.unwrap(), 1);
    assert_eq!(db.promote_to_primary().unwrap(), (2, 1));
    drop(db);
    engine.shutdown();
}

#[tokio::test]
async fn post_publish_failure_recovers_via_mtls_follower_snapshot_retransmission() {
    let primary_dir = tempfile::tempdir().unwrap();
    let replica_dir = tempfile::tempdir().unwrap();
    let (srv_bundle, cli_bundle) = mtls_test_bundles();

    let primary =
        SqlEngine::open_primary(SqlEngineConfig::new(primary_dir.path()).with_wal_capture(true))
            .unwrap();
    let p_db = primary.get_or_open("app_p").unwrap();
    p_db.batch(vec![
        PreparedSql::new(
            "CREATE TABLE publication(version INTEGER PRIMARY KEY, content BLOB)",
            vec![],
        ),
        PreparedSql::new("INSERT INTO publication VALUES (1, zeroblob(8192))", vec![]),
    ])
    .await
    .unwrap();

    let server = ReplicationServer::bind(
        "127.0.0.1:0".parse().unwrap(),
        primary.clone(),
        &srv_bundle,
    )
        .await
        .unwrap();
    let addr = server.local_addr();

    let replica = SqlEngine::open_replica(SqlEngineConfig::new(replica_dir.path())).unwrap();
    let mut follower = ReplicaFollower::start(
        addr,
        "localhost",
        "app_p",
        replica.clone(),
        cli_bundle.clone(),
    )
    .await
    .unwrap();
    let r_db = replica.get_or_open("app_p").unwrap();
    let lsn1 = p_db.current_lsn();
    r_db.wait_for_lsn(lsn1, Duration::from_secs(5)).await.unwrap();
    assert_eq!(read_version(&r_db).await.unwrap(), 1);

    // Pause follower, capture next WAL batch from primary, and inject a post-publish dir sync failure.
    follower.stop().await;
    let mut wal_rx = p_db.subscribe_wal();
    p_db.batch(vec![PreparedSql::new(
        "UPDATE publication SET version = 2, content = zeroblob(8192)",
        vec![],
    )])
    .await
    .unwrap();
    let batch = tokio::time::timeout(Duration::from_secs(5), wal_rx.recv())
        .await
        .expect("timed out waiting for primary WAL batch")
        .unwrap();

    {
        let _fault = PublishSyncFault::arm(std::io::ErrorKind::Other);
        assert!(matches!(r_db.apply_replica_wal_batch(&batch), Err(SqlError::Io(_))));
    }
    assert_eq!(r_db.current_generation(), 0);
    assert_eq!(r_db.current_lsn(), 0);
    assert!(matches!(read_version(&r_db).await, Err(SqlError::Replication(_))));
    assert!(matches!(r_db.promote_to_primary(), Err(SqlError::Replication(_))));

    // Restart the replica engine to verify recovery across both restart and mTLS retransmission.
    drop(r_db);
    replica.shutdown();

    let restarted = SqlEngine::open_replica(SqlEngineConfig::new(replica_dir.path())).unwrap();
    let r_db = restarted.get_or_open("app_p").unwrap();
    assert!(matches!(read_version(&r_db).await, Err(SqlError::Replication(_))));

    // Reconnecting sends Hello(gen=0, lsn=0), forcing a full chunked snapshot that heals the replica.
    let mut follower = ReplicaFollower::start(
        addr,
        "localhost",
        "app_p",
        restarted.clone(),
        cli_bundle,
    )
    .await
    .unwrap();
    assert_eq!(read_version(&r_db).await.unwrap(), 2);

    // Confirm live incremental WAL streaming works again after recovery.
    p_db.batch(vec![PreparedSql::new(
        "UPDATE publication SET version = 3",
        vec![],
    )])
    .await
    .unwrap();
    let lsn3 = p_db.current_lsn();
    r_db.wait_for_lsn(lsn3, Duration::from_secs(5)).await.unwrap();
    assert_eq!(read_version(&r_db).await.unwrap(), 3);

    follower.stop().await;
    assert_eq!(r_db.promote_to_primary().unwrap().1, lsn3);

    drop(r_db);
    drop(p_db);
    restarted.shutdown();
    server.shutdown().await;
    primary.shutdown();
}

#[tokio::test]
async fn rollback_post_unlink_dir_sync_failure_blocks_until_snapshot() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let old = snapshot(&root.join("old.db"), 1);
    let new = snapshot(&root.join("new.db"), 2);
    let batch = make_batch(&new);

    let engine = SqlEngine::open_replica(SqlEngineConfig::new(root)).unwrap();
    let db = engine.get_or_open("app_p").unwrap();
    let path = engine.db_path("app_p").unwrap();
    db.apply_replica_snapshot(1, 1, &old).unwrap();

    // Fail mid-apply AND fail the trailing dir sync during undo rollback.
    FAIL_PAGE.set(true);
    {
        let _fault = PublishSyncFault::arm(std::io::ErrorKind::Other);
        let err = db.apply_replica_wal_batch(&batch).unwrap_err();
        assert!(matches!(err, SqlError::Io(_)), "expected I/O error, got {err}");
    }
    assert!(path.with_added_extension("recovery-required").exists());
    assert_eq!(db.current_lsn(), 0);
    assert!(matches!(read_version(&db).await, Err(SqlError::Replication(_))));
    assert!(matches!(db.promote_to_primary(), Err(SqlError::Replication(_))));

    db.apply_replica_snapshot(1, 2, &new).unwrap();
    assert!(!path.with_added_extension("recovery-required").exists());
    assert_eq!(read_version(&db).await.unwrap(), 2);
    drop(db);
    engine.shutdown();
}

#[tokio::test]
async fn marker_creation_failure_aborts_before_mutation_and_allows_retry() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let v1 = snapshot(&root.join("v1.db"), 1);
    let v2 = snapshot(&root.join("v2.db"), 2);
    let v3 = snapshot(&root.join("v3.db"), 3);
    let batch2 = make_batch(&v2);

    let engine = SqlEngine::open_replica(SqlEngineConfig::new(root)).unwrap();
    let db = engine.get_or_open("app_p").unwrap();
    let path = engine.db_path("app_p").unwrap();
    db.apply_replica_snapshot(1, 1, &v1).unwrap();

    // Failing to create `.recovery-required` before WAL apply must leave the replica healthy.
    {
        let _fault = CreateMarkerFault::arm(std::io::ErrorKind::StorageFull);
        let err = db.apply_replica_wal_batch(&batch2).unwrap_err();
        assert!(
            matches!(err, SqlError::Io(ref e) if e.kind() == std::io::ErrorKind::StorageFull),
            "expected StorageFull, got {err}"
        );
    }
    assert!(!path.with_added_extension("apply-undo").exists());
    assert!(!path.with_added_extension("recovery-required").exists());
    assert_eq!(db.current_lsn(), 1);
    assert_eq!(read_version(&db).await.unwrap(), 1);

    // Retry of the same WAL batch succeeds cleanly once space/inodes return.
    assert_eq!(db.apply_replica_wal_batch(&batch2).unwrap(), 2);
    assert_eq!(read_version(&db).await.unwrap(), 2);

    // Same pre-publication guard for snapshot replacement.
    {
        let _fault = CreateMarkerFault::arm(std::io::ErrorKind::StorageFull);
        let err = db.apply_replica_snapshot(1, 3, &v3).unwrap_err();
        assert!(
            matches!(err, SqlError::Io(ref e) if e.kind() == std::io::ErrorKind::StorageFull),
            "expected StorageFull, got {err}"
        );
    }
    assert!(!path.with_added_extension("recovery-required").exists());
    assert_eq!(db.current_lsn(), 2);
    assert_eq!(read_version(&db).await.unwrap(), 2);

    db.apply_replica_snapshot(1, 3, &v3).unwrap();
    assert_eq!(db.current_lsn(), 3);
    assert_eq!(read_version(&db).await.unwrap(), 3);
    assert_eq!(db.promote_to_primary().unwrap(), (2, 3));
    drop(db);
    engine.shutdown();
}

#[tokio::test]
async fn repeated_post_publish_failures_and_reopen_heal_via_replication_without_marker_creation() {
    let primary_dir = tempfile::tempdir().unwrap();
    let replica_dir = tempfile::tempdir().unwrap();
    let (srv_bundle, cli_bundle) = mtls_test_bundles();

    let primary =
        SqlEngine::open_primary(SqlEngineConfig::new(primary_dir.path()).with_wal_capture(true))
            .unwrap();
    let p_db = primary.get_or_open("app_p").unwrap();
    p_db.batch(vec![
        PreparedSql::new(
            "CREATE TABLE publication(version INTEGER PRIMARY KEY, content BLOB)",
            vec![],
        ),
        PreparedSql::new("INSERT INTO publication VALUES (1, zeroblob(8192))", vec![]),
    ])
    .await
    .unwrap();

    let server = ReplicationServer::bind(
        "127.0.0.1:0".parse().unwrap(),
        primary.clone(),
        &srv_bundle,
    )
    .await
    .unwrap();
    let addr = server.local_addr();

    let replica = SqlEngine::open_replica(SqlEngineConfig::new(replica_dir.path())).unwrap();
    let mut follower = ReplicaFollower::start(
        addr,
        "localhost",
        "app_p",
        replica.clone(),
        cli_bundle.clone(),
    )
    .await
    .unwrap();
    let r_db = replica.get_or_open("app_p").unwrap();
    let r_path = replica.db_path("app_p").unwrap();
    let marker = r_path.with_added_extension("recovery-required");
    r_db.wait_for_lsn(p_db.current_lsn(), Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(read_version(&r_db).await.unwrap(), 1);
    assert!(!marker.exists());

    // Capture WAL batch v2 and fail post-publish dir sync: pre-created marker stays on disk
    // without allocating any file after the failure.
    follower.stop().await;
    let mut wal_rx = p_db.subscribe_wal();
    p_db.batch(vec![PreparedSql::new(
        "UPDATE publication SET version = 2, content = zeroblob(8192)",
        vec![],
    )])
    .await
    .unwrap();
    let batch2 = tokio::time::timeout(Duration::from_secs(5), wal_rx.recv())
        .await
        .unwrap()
        .unwrap();
    let (_, _, snap2) = p_db.take_snapshot().await.unwrap();

    {
        let _fault = PublishSyncFault::arm(std::io::ErrorKind::StorageFull);
        let err = r_db.apply_replica_wal_batch(&batch2).unwrap_err();
        assert!(matches!(err, SqlError::Io(ref e) if e.kind() == std::io::ErrorKind::StorageFull));
    }
    assert!(marker.exists());
    assert!(matches!(read_version(&r_db).await, Err(SqlError::Replication(_))));
    assert!(matches!(r_db.promote_to_primary(), Err(SqlError::Replication(_))));

    // Reopen #1: primary refuses; replica stays blocked.
    drop(r_db);
    replica.shutdown();

    let primary_try = SqlEngine::open_primary(SqlEngineConfig::new(replica_dir.path())).unwrap();
    assert!(matches!(
        primary_try.get_or_open("app_p"),
        Err(SqlError::Replication(_))
    ));
    primary_try.shutdown();

    let reopen1 = SqlEngine::open_replica(SqlEngineConfig::new(replica_dir.path())).unwrap();
    let r_db = reopen1.get_or_open("app_p").unwrap();
    assert!(matches!(read_version(&r_db).await, Err(SqlError::Replication(_))));
    assert!(matches!(r_db.promote_to_primary(), Err(SqlError::Replication(_))));

    // Repeated failure during recovery snapshot with marker creation ALSO disabled:
    // because the marker is already on disk, recovery never tries to allocate a new marker,
    // and the second post-rename sync failure keeps the marker and block intact.
    {
        let _no_marker_create = CreateMarkerFault::arm(std::io::ErrorKind::StorageFull);
        let _sync_fail = PublishSyncFault::arm(std::io::ErrorKind::Other);
        let err = r_db.apply_replica_snapshot(1, 2, &snap2).unwrap_err();
        assert!(
            matches!(err, SqlError::Io(ref e) if e.kind() == std::io::ErrorKind::Other),
            "expected post-rename sync error (not marker creation), got {err}"
        );
    }
    assert!(marker.exists());
    assert!(matches!(read_version(&r_db).await, Err(SqlError::Replication(_))));
    assert!(matches!(r_db.promote_to_primary(), Err(SqlError::Replication(_))));

    // Reopen #2: protection still holds after repeated failure without manual intervention.
    drop(r_db);
    reopen1.shutdown();

    let primary_try = SqlEngine::open_primary(SqlEngineConfig::new(replica_dir.path())).unwrap();
    assert!(matches!(
        primary_try.get_or_open("app_p"),
        Err(SqlError::Replication(_))
    ));
    primary_try.shutdown();

    let reopen2 = SqlEngine::open_replica(SqlEngineConfig::new(replica_dir.path())).unwrap();
    let r_db = reopen2.get_or_open("app_p").unwrap();
    assert!(matches!(read_version(&r_db).await, Err(SqlError::Replication(_))));
    assert!(matches!(r_db.promote_to_primary(), Err(SqlError::Replication(_))));

    // Automatic healing via mTLS follower without manual marker removal.
    let mut follower = ReplicaFollower::start(
        addr,
        "localhost",
        "app_p",
        reopen2.clone(),
        cli_bundle,
    )
    .await
    .unwrap();
    assert!(!marker.exists());
    assert_eq!(read_version(&r_db).await.unwrap(), 2);

    p_db.batch(vec![PreparedSql::new(
        "UPDATE publication SET version = 3",
        vec![],
    )])
    .await
    .unwrap();
    let lsn3 = p_db.current_lsn();
    r_db.wait_for_lsn(lsn3, Duration::from_secs(5)).await.unwrap();
    assert_eq!(read_version(&r_db).await.unwrap(), 3);

    follower.stop().await;
    assert_eq!(r_db.promote_to_primary().unwrap().1, lsn3);

    drop(r_db);
    drop(p_db);
    reopen2.shutdown();
    server.shutdown().await;
    primary.shutdown();
}
