use mosetta_sql::{
    PreparedSql, QueryPriority, ReadConsistency, SqlEngine, SqlEngineConfig, SqlError, SqlValue,
};
use std::time::{Duration, Instant};
use tempfile::TempDir;

#[tokio::test]
async fn stale_namespace_db_rejects_reads_after_close_namespace_without_reopening() {
    let dir = TempDir::new().unwrap();
    let engine = SqlEngine::open_primary(SqlEngineConfig::new(dir.path())).unwrap();
    let stale = engine.get_or_open("app_stale").unwrap();

    stale
        .query(
            PreparedSql::new(
                "CREATE TABLE t (v INTEGER NOT NULL); INSERT INTO t VALUES (42);",
                vec![],
            ),
            QueryPriority::Normal,
            ReadConsistency::Eventual,
        )
        .await
        .unwrap();

    // Warm both normal and high-priority reader pools.
    for priority in [QueryPriority::Normal, QueryPriority::High] {
        let qr = stale
            .query(
                PreparedSql::new("SELECT v FROM t", vec![]),
                priority,
                ReadConsistency::Eventual,
            )
            .await
            .unwrap();
        assert_eq!(qr.rows, vec![vec![SqlValue::Integer(42)]]);
    }

    let db_path = engine.db_path("app_stale").unwrap();
    engine.close_namespace("app_stale");

    // Stale Arc<NamespaceDb> must fail closed while the file still exists on disk.
    for priority in [QueryPriority::Normal, QueryPriority::High] {
        let err = stale
            .query(
                PreparedSql::new("SELECT v FROM t", vec![]),
                priority,
                ReadConsistency::Eventual,
            )
            .await
            .expect_err("closed NamespaceDb must not execute reads");
        assert!(
            matches!(err, SqlError::Closed),
            "expected SqlError::Closed for {priority:?}, got {err:?}"
        );
    }

    // Even if the backing file is removed, stale reads must return Closed (never attempt open).
    let _ = std::fs::remove_file(&db_path);
    for priority in [QueryPriority::Normal, QueryPriority::High] {
        let err = stale
            .query(
                PreparedSql::new("SELECT v FROM t", vec![]),
                priority,
                ReadConsistency::Eventual,
            )
            .await
            .expect_err("closed NamespaceDb must reject read after file removal");
        assert!(
            matches!(err, SqlError::Closed),
            "expected SqlError::Closed after unlink for {priority:?}, got {err:?}"
        );
    }

    // Strong read on closed handle must fail fast instead of waiting for LsnTimeout.
    let started = Instant::now();
    let err = stale
        .query(
            PreparedSql::new("SELECT 1", vec![]),
            QueryPriority::Normal,
            ReadConsistency::Strong {
                min_lsn: 999,
                timeout_ms: 5_000,
            },
        )
        .await
        .expect_err("closed NamespaceDb must not wait for LSN");
    assert!(matches!(err, SqlError::Closed), "got {err:?}");
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "closed strong read unexpectedly waited {:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn replica_clear_on_snapshot_and_promotion_keeps_readers_usable_until_terminal_close() {
    let primary_dir = TempDir::new().unwrap();
    let replica_dir = TempDir::new().unwrap();

    let primary = SqlEngine::open_primary(SqlEngineConfig::new(primary_dir.path())).unwrap();
    let replica = SqlEngine::open_replica(SqlEngineConfig::new(replica_dir.path())).unwrap();

    let p_db = primary.get_or_open("app_repl").unwrap();
    let r_db = replica.get_or_open("app_repl").unwrap();

    p_db.query(
        PreparedSql::new("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL); INSERT INTO kv VALUES ('a', 'v1');", vec![]),
        QueryPriority::Normal,
        ReadConsistency::Eventual,
    )
    .await
    .unwrap();

    // Snapshot #1 calls readers.clear() on replica; readers must remain usable.
    let (gen1, lsn1, snap1) = p_db.take_snapshot().await.unwrap();
    r_db.apply_replica_snapshot(gen1, lsn1, &snap1).unwrap();
    let qr1 = r_db
        .query(
            PreparedSql::new("SELECT v FROM kv WHERE k = 'a'", vec![]),
            QueryPriority::Normal,
            ReadConsistency::Eventual,
        )
        .await
        .unwrap();
    assert_eq!(qr1.rows, vec![vec![SqlValue::Text("v1".into())]]);

    // Snapshot #2 calls readers.clear() again while replica already has pooled readers.
    p_db.query(
        PreparedSql::new("UPDATE kv SET v = 'v2' WHERE k = 'a'", vec![]),
        QueryPriority::Normal,
        ReadConsistency::Eventual,
    )
    .await
    .unwrap();
    let (gen2, lsn2, snap2) = p_db.take_snapshot().await.unwrap();
    r_db.apply_replica_snapshot(gen2, lsn2, &snap2).unwrap();
    let qr2 = r_db
        .query(
            PreparedSql::new("SELECT v FROM kv WHERE k = 'a'", vec![]),
            QueryPriority::High,
            ReadConsistency::Eventual,
        )
        .await
        .unwrap();
    assert_eq!(qr2.rows, vec![vec![SqlValue::Text("v2".into())]]);

    // Promotion calls readers.clear() as well; reads and writes must continue working.
    r_db.promote_to_primary().unwrap();
    r_db.query(
        PreparedSql::new("UPDATE kv SET v = 'v3' WHERE k = 'a'", vec![]),
        QueryPriority::Normal,
        ReadConsistency::Eventual,
    )
    .await
    .unwrap();
    let qr3 = r_db
        .query(
            PreparedSql::new("SELECT v FROM kv WHERE k = 'a'", vec![]),
            QueryPriority::Normal,
            ReadConsistency::Eventual,
        )
        .await
        .unwrap();
    assert_eq!(qr3.rows, vec![vec![SqlValue::Text("v3".into())]]);

    // Terminal close via close_namespace must now reject stale reads.
    replica.close_namespace("app_repl");
    for priority in [QueryPriority::Normal, QueryPriority::High] {
        let err = r_db
            .query(
                PreparedSql::new("SELECT v FROM kv WHERE k = 'a'", vec![]),
                priority,
                ReadConsistency::Eventual,
            )
            .await
            .expect_err("terminal close must reject stale reads");
        assert!(matches!(err, SqlError::Closed), "got {err:?}");
    }
}
