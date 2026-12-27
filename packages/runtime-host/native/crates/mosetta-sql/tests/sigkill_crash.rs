use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig, SqlValue, SyncMode};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use tempfile::TempDir;

/// Real OS-level `SIGKILL` crash durability test:
/// Spawns a child process executing concurrent Group Commit transactions under `F_FULLFSYNC` and
/// POSIX `FULL`. The child prints `COMMITTED:<order_id>` strictly AFTER `batch_prepared` returns
/// `Ok`. While the child is actively writing, the parent sends `SIGKILL` (`kill -9`), then opens
/// a fresh `SqlEngine` on the crashed directory and asserts:
/// 1. `PRAGMA integrity_check === "ok"`
/// 2. 100% of every acknowledged `<order_id>` survived on disk
/// 3. Global invariant `stock + sold === 1_000_000` holds across all products.
#[test]
fn real_sigkill_preserves_100_percent_committed_transactions_fullfsync_and_full() {
    if std::env::var("MOSETTA_SIGKILL_CHILD").is_ok() {
        run_child_writer();
        return;
    }

    run_sigkill_scenario("fullfsync", 40);
    run_sigkill_scenario("full", 80);
}

fn run_sigkill_scenario(mode_str: &str, kill_after_acks: usize) {
    let dir = TempDir::new().unwrap();
    let exe = std::env::current_exe().unwrap();

    let mut child = Command::new(exe)
        .arg("--exact")
        .arg("real_sigkill_preserves_100_percent_committed_transactions_fullfsync_and_full")
        .arg("--nocapture")
        .env("MOSETTA_SIGKILL_CHILD", "1")
        .env("MOSETTA_SIGKILL_DIR", dir.path())
        .env("MOSETTA_SIGKILL_MODE", mode_str)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn sigkill child");

    let stdout = child.stdout.take().unwrap();
    let reader = BufReader::new(stdout);
    let mut acked_ids: Vec<i64> = Vec::new();

    for line in reader.lines() {
        let line = line.expect("read child stdout");
        if let Some(rest) = line.strip_prefix("COMMITTED:")
            && let Ok(id) = rest.trim().parse::<i64>()
        {
            acked_ids.push(id);
            if acked_ids.len() >= kill_after_acks {
                // Send immediate OS SIGKILL (`kill -9`) mid-flight!
                child.kill().expect("SIGKILL child process");
                break;
            }
        }
    }

    let status = child.wait().expect("wait for killed child");
    assert!(
        !status.success(),
        "expected child to be terminated by SIGKILL, got {status:?}"
    );
    assert!(
        acked_ids.len() >= kill_after_acks,
        "expected at least {kill_after_acks} acked commits before SIGKILL, got {}",
        acked_ids.len()
    );

    // Recover with a brand-new SqlEngine on the crashed directory
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async move {
        let engine = SqlEngine::open_primary(
            SqlEngineConfig::new(dir.path()).with_sync_mode(SyncMode::FullFsync),
        )
        .unwrap();

        let integrity = engine
            .query_prepared(
                "app_crash",
                PreparedSql::new("PRAGMA integrity_check", vec![]),
                QueryPriority::Normal,
            )
            .await
            .unwrap();
        assert_eq!(
            integrity.rows[0][0],
            SqlValue::Text("ok".into()),
            "SQLite database corrupted after SIGKILL ({mode_str})!"
        );

        // Verify 100% of acknowledged transactions survived SIGKILL
        let rows = engine
            .query_prepared(
                "app_crash",
                PreparedSql::new("SELECT id FROM orders WHERE id > 0", vec![]),
                QueryPriority::Normal,
            )
            .await
            .unwrap();
        let on_disk: std::collections::HashSet<i64> = rows
            .rows
            .iter()
            .filter_map(|r| match r.first() {
                Some(SqlValue::Integer(n)) => Some(*n),
                _ => None,
            })
            .collect();

        for id in &acked_ids {
            assert!(
                on_disk.contains(id),
                "DURABILITY VIOLATION ({mode_str}): acknowledged order {id} missing after SIGKILL!"
            );
        }

        // Verify global invariant stock + sold === 1_000_000 after crash recovery
        let broken = engine
            .query_prepared(
                "app_crash",
                PreparedSql::new(
                    "SELECT COUNT(*) FROM products p WHERE p.stock + (SELECT SUM(l.qty) FROM lines l WHERE l.product = p.id) != 1000000",
                    vec![],
                ),
                QueryPriority::Normal,
            )
            .await
            .unwrap();
        assert_eq!(
            broken.rows[0][0],
            SqlValue::Integer(0),
            "INVARIANT BROKEN after SIGKILL ({mode_str})"
        );
    });
}

fn run_child_writer() {
    let dir = PathBuf::from(std::env::var("MOSETTA_SIGKILL_DIR").unwrap());
    let mode = match std::env::var("MOSETTA_SIGKILL_MODE").as_deref() {
        Ok("full") => SyncMode::Full,
        _ => SyncMode::FullFsync,
    };

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async move {
        let engine = SqlEngine::open_primary(
            SqlEngineConfig::new(&dir).with_sync_mode(mode),
        )
        .unwrap();

        engine
            .query_prepared(
                "app_crash",
                PreparedSql::new(
                    "CREATE TABLE products(id INTEGER PRIMARY KEY, stock INTEGER NOT NULL CHECK(stock >= 0));
                     CREATE TABLE orders(id INTEGER PRIMARY KEY, customer INTEGER NOT NULL);
                     CREATE TABLE lines(order_id INTEGER REFERENCES orders(id), product INTEGER REFERENCES products(id), qty INTEGER NOT NULL, PRIMARY KEY(order_id, product));
                     WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 32)
                       INSERT INTO products SELECT n, 999999 FROM seq;
                     INSERT INTO orders SELECT -id, id FROM products;
                     INSERT INTO lines SELECT -id, id, 1 FROM products;",
                    vec![],
                ),
                QueryPriority::Normal,
            )
            .await
            .unwrap();

        let stdout_lock = std::sync::Arc::new(parking_lot::Mutex::new(std::io::stdout()));
        let mut handles = Vec::new();
        for worker in 0..8i64 {
            let eng = engine.clone();
            let out = stdout_lock.clone();
            handles.push(tokio::spawn(async move {
                for step in 0..2000i64 {
                    let order_id = worker * 10_000 + step + 1;
                    let prod = 1 + (order_id % 32);
                    eng.batch_prepared(
                        "app_crash",
                        vec![
                            PreparedSql::new(
                                "INSERT INTO orders VALUES (?, ?)",
                                vec![SqlValue::Integer(order_id), SqlValue::Integer(worker)],
                            ),
                            PreparedSql::new(
                                "INSERT INTO lines VALUES (?, ?, 1)",
                                vec![SqlValue::Integer(order_id), SqlValue::Integer(prod)],
                            ),
                            PreparedSql::new(
                                "UPDATE products SET stock = stock - 1 WHERE id = ?",
                                vec![SqlValue::Integer(prod)],
                            ),
                        ],
                    )
                    .await
                    .unwrap();

                    let mut lock = out.lock();
                    let _ = writeln!(lock, "COMMITTED:{order_id}");
                    let _ = lock.flush();
                }
            }));
        }
        for h in handles {
            let _ = h.await;
        }
    });
}
