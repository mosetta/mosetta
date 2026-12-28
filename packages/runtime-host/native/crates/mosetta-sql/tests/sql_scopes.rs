use mosetta_host_api::{SqlMigration, SqlStatement};
use mosetta_sql::{SqlEngine, SqlEngineConfig, SqlError, SqlRequest, SqlRequestLimits, SqlValue};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tempfile::TempDir;

fn guest() -> SqlRequest {
    SqlRequest::guest(None, || false)
}
fn stmt(sql: &str) -> SqlStatement {
    SqlStatement {
        sql: sql.into(),
        params: vec![],
    }
}
async fn count(engine: &SqlEngine, table: &str) -> i64 {
    let rows = engine
        .query_json_scoped(
            "app_a",
            &format!("SELECT count(*) FROM {table}"),
            &[],
            guest(),
        )
        .await
        .unwrap()
        .rows;
    let SqlValue::Integer(count) = rows[0][0] else {
        panic!("expected an integer")
    };
    count
}

#[tokio::test]
async fn sqlite_authorizer_follows_each_call_and_protects_migration_ledger() {
    let dir = TempDir::new().unwrap();
    let db = SqlEngine::open_primary(SqlEngineConfig::new(dir.path())).unwrap();
    for ns in ["default", "registry", "internal-a", "internal_a"] {
        assert!(matches!(
            db.query_json_scoped(ns, "SELECT 1", &[], guest()).await,
            Err(SqlError::Denied)
        ));
    }
    let migration=SqlMigration{name:"001".into(),sql:"CREATE TABLE items(id INTEGER PRIMARY KEY); CREATE TABLE audit(id INTEGER); CREATE TRIGGER log AFTER INSERT ON items BEGIN INSERT INTO audit VALUES(new.id); END;".into()};
    let apply = || db.migrate_scoped("app-a", vec![migration.clone()], guest());
    assert_eq!(apply().await.unwrap(), vec!["001"]);
    assert!(apply().await.unwrap().is_empty());
    let insert = "INSERT INTO items DEFAULT VALUES";
    db.query_json_scoped("app_a", insert, &[], guest())
        .await
        .unwrap();
    db.query_json_scoped(
        "app_a",
        "ALTER TABLE items ADD COLUMN value TEXT",
        &[],
        guest(),
    )
    .await
    .unwrap();
    assert!(
        db.query_json_scoped("app_a", insert, &[], guest().read_only())
            .await
            .is_err()
    );
    assert_eq!(count(&db, "audit").await, 1);

    for sql in [
        "ATTACH ':memory:' AS other",
        "PRAGMA writable_schema = ON",
        "CREATE TEMP TABLE transient (a)",
        "SELECT load_extension('unavailable')",
        "SAVEPOINT another",
        "ROLLBACK",
        "DELETE FROM _MOSETTA_MIGRATIONS",
        "DROP TABLE _mosetta_migrations",
        "ALTER TABLE _mosetta_migrations RENAME TO history",
    ] {
        let result = db
            .batch_json_scoped("app_a", &[stmt(insert), stmt(sql), stmt(insert)], guest())
            .await;
        assert!(result.is_err(), "{sql} should have been denied");
    }
    assert_eq!(count(&db, "items").await, 1);
    assert_eq!(count(&db, "audit").await, 1);
    assert_eq!(count(&db, "_mosetta_migrations").await, 1);
    let err = db
        .query_json_scoped(
            "app_a",
            "SELECT * FROM missing_sensitive_data",
            &[],
            guest(),
        )
        .await
        .unwrap_err();
    assert!(!format!("{err:?}").contains("sensitive"));
    let denied = SqlMigration {
        name: "002".into(),
        sql: "INSERT INTO items DEFAULT VALUES; DELETE FROM _mosetta_migrations".into(),
    };
    assert!(
        db.migrate_scoped("app_a", vec![denied], guest())
            .await
            .is_err()
    );
    assert_eq!(count(&db, "items").await, 1);
    assert_eq!(count(&db, "_mosetta_migrations").await, 1);
    db.query_json_scoped("app_a", insert, &[], guest())
        .await
        .unwrap();
    assert_eq!(count(&db, "audit").await, 2);
}

#[tokio::test]
async fn budgets_cover_batch_and_returning_before_commit() {
    let dir = TempDir::new().unwrap();
    let db = SqlEngine::open_primary(SqlEngineConfig::new(dir.path()).with_group_linger_us(2000))
        .unwrap();
    let run = |sql, req| db.query_json_scoped("app_a", sql, &[], req);
    run("CREATE TABLE t(v)", guest()).await.unwrap();
    let limited = || {
        guest().with_limits(SqlRequestLimits {
            rows: 3,
            result_bytes: 12,
            ..Default::default()
        })
    };
    for n in 2..=4 {
        let blob = format!("SELECT zeroblob({n})");
        assert_eq!(
            db.query_json_scoped("app_a", &blob, &[], limited())
                .await
                .is_ok(),
            n <= 3
        );
        let rows = format!(
            "WITH RECURSIVE t(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM t WHERE i<{n}) SELECT 'a' FROM t"
        );
        assert_eq!(
            db.query_json_scoped("app_a", &rows, &[], limited())
                .await
                .is_ok(),
            n <= 3
        );
        let stmts = vec![stmt("SELECT 'abcd'"); n];
        assert_eq!(
            db.batch_json_scoped("app_a", &stmts, limited())
                .await
                .is_ok(),
            n <= 3
        );
        let write = format!("INSERT INTO t VALUES (zeroblob({n})) RETURNING v");
        assert_eq!(
            db.query_json_scoped("app_a", &write, &[], limited())
                .await
                .is_ok(),
            n <= 3
        );
    }
    assert_eq!(count(&db, "t").await, 2);
    let bad = [
        stmt("INSERT INTO t VALUES (1)"),
        stmt("INSERT INTO t VALUES ('abcdefghijklm') RETURNING v"),
    ];
    let (bad, ok) = tokio::join!(
        db.batch_json_scoped("app_a", &bad, limited()),
        run("INSERT INTO t VALUES ('ok')", guest())
    );
    assert!(matches!(bad, Err(SqlError::Limit("result bytes"))));
    ok.unwrap();
    assert_eq!(count(&db, "t").await, 3);
    let tiny = || {
        guest().with_limits(SqlRequestLimits {
            input_bytes: 8,
            ..Default::default()
        })
    };
    run("SELECT 1", tiny()).await.unwrap();
    assert!(matches!(
        run("SELECT 12", tiny()).await,
        Err(SqlError::Limit("input bytes"))
    ));
    let single = || {
        guest().with_limits(SqlRequestLimits {
            statements: 1,
            ..Default::default()
        })
    };
    assert!(matches!(
        run("SELECT 1; SELECT 2", single()).await,
        Err(SqlError::Limit("statement count"))
    ));
    assert!(matches!(
        db.batch_json_scoped("app_a", &[stmt("SELECT 1"), stmt("SELECT 1")], single())
            .await,
        Err(SqlError::Limit("statement count"))
    ));
}

#[tokio::test]
async fn cancelled_writer_is_skipped_and_charged_until_dequeued() {
    let dir = TempDir::new().unwrap();
    let mut config = SqlEngineConfig::new(dir.path());
    config.capacity.requests_per_namespace = 1;
    let db = SqlEngine::open_primary(config).unwrap();
    db.query_json_scoped("app_a", "CREATE TABLE t(v)", &[], guest())
        .await
        .unwrap();
    let lock = rusqlite::Connection::open(db.db_path("app_a").unwrap()).unwrap();
    lock.execute_batch("BEGIN IMMEDIATE").unwrap();
    let token = Arc::new(AtomicBool::new(false));
    let pending = {
        let t = token.clone();
        let db = db.clone();
        tokio::spawn(async move {
            db.query_json_scoped(
                "app-a",
                "INSERT INTO t VALUES(1)",
                &[],
                SqlRequest::guest(None, move || t.load(Ordering::Acquire)),
            )
            .await
        })
    };
    tokio::task::yield_now().await;
    let full = || db.query_json_scoped("app_a", "SELECT 1", &[], guest());
    assert!(matches!(full().await, Err(SqlError::Capacity)));
    token.store(true, Ordering::Release);
    assert!(matches!(pending.await.unwrap(), Err(SqlError::Cancelled)));
    assert!(matches!(full().await, Err(SqlError::Capacity)));
    db.query_json_scoped("app_b", "SELECT 1", &[], guest())
        .await
        .unwrap();
    db.query_json_scoped(
        "registry",
        "SELECT 1",
        &[],
        SqlRequest::system(None, || false),
    )
    .await
    .unwrap();
    lock.execute_batch("ROLLBACK").unwrap();
    db.query_json_scoped(
        "app_a",
        "INSERT INTO t VALUES(2)",
        &[],
        SqlRequest::system(None, || false),
    )
    .await
    .unwrap();
    assert_eq!(count(&db, "t").await, 1);
    let m = db.metrics_snapshot();
    assert_eq!(m.scoped_rejections, 2);
    assert_eq!(m.scoped_cancellations, 1);
    assert_eq!((m.scoped_active_requests, m.scoped_active_bytes), (0, 0));
    assert!(m.scoped_statements_us > 0 && m.scoped_queue_wait_us > 0);
}

#[tokio::test]
async fn expired_reads_release_the_single_slot_and_clear_progress_handler() {
    let dir = TempDir::new().unwrap();
    let db =
        SqlEngine::open_primary(SqlEngineConfig::new(dir.path()).with_readers_per_db(1)).unwrap();
    db.query_json_scoped("app_a", "SELECT 1", &[], guest())
        .await
        .unwrap();
    let query = "WITH RECURSIVE t(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM t WHERE i<50000000) SELECT sum(i) FROM t";
    for _ in 0..3 {
        let deadline = Instant::now() + Duration::from_millis(10);
        let req = SqlRequest::guest(Some(deadline), || false);
        assert!(matches!(
            db.query_json_scoped("app_a", query, &[], req).await,
            Err(SqlError::Cancelled)
        ));
        tokio::time::timeout(
            Duration::from_secs(1),
            db.query_json_scoped("app_a", "SELECT 1", &[], guest()),
        )
        .await
        .unwrap()
        .unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cold_opens_coalesce_and_recover_from_open_failure_and_busy_eviction() {
    let dir = TempDir::new().unwrap();
    let mut config = SqlEngineConfig::new(dir.path());
    config.max_open_dbs = 1;
    let db = SqlEngine::open_primary(config).unwrap();
    let path = db.db_path("app_a").unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(db.get_or_open("app_a").is_err());
    std::fs::remove_dir(path).unwrap();
    let mut tasks = tokio::task::JoinSet::new();
    for i in 0..32 {
        let db = db.clone();
        tasks.spawn_blocking(move || {
            db.get_or_open(if i % 2 == 0 { "app-a" } else { "app_a" })
                .unwrap()
        });
    }
    let first = tasks.join_next().await.unwrap().unwrap();
    while let Some(next) = tasks.join_next().await {
        assert!(Arc::ptr_eq(&first, &next.unwrap()));
    }
    assert!(matches!(db.get_or_open("app_b"), Err(SqlError::Capacity)));
    drop(first);
    db.get_or_open("app_b").unwrap();
}
