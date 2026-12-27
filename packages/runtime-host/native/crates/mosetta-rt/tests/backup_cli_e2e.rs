use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig, SqlValue};
use mosetta_storage::{ObjectStore, ObjectStoreConfig, PutOptions, ReadOptions, StorageLayout};
use serde_json::Value as JsonValue;
use std::process::Command;
use tempfile::TempDir;

#[tokio::test]
async fn mosetta_rt_cli_backup_verify_restore_and_prune_via_env() {
    let tmp = TempDir::new().unwrap();
    let src_data = tmp.path().join("node-src");
    let src_sql = src_data.join("sql");
    let src_storage = src_data.join("storage");
    let backup_fs = tmp.path().join("backup-bucket");
    let dst_data = tmp.path().join("node-restored");

    // Seed node data
    {
        let sql = SqlEngine::open_primary(SqlEngineConfig::new(&src_sql)).unwrap();
        sql.query_prepared(
            "registry",
            PreparedSql::new(
                "CREATE TABLE sites (id TEXT PRIMARY KEY); INSERT INTO sites VALUES ('landing');",
                vec![],
            ),
            QueryPriority::High,
        )
        .await
        .unwrap();
        sql.query_prepared(
            "app_cli_test",
            PreparedSql::new(
                "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'alpha');",
                vec![],
            ),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
        sql.shutdown();

        let storage = ObjectStore::open(
            ObjectStoreConfig::new(&src_storage).with_layout(StorageLayout::Digest),
        )
        .unwrap();
        storage
            .put_bytes(
                "code",
                "site/index.html",
                b"<h1>Restored via mosetta-rt CLI</h1>",
                PutOptions {
                    content_type: Some("text/html".into()),
                    ..PutOptions::default()
                },
            )
            .await
            .unwrap();
    }

    let bin = env!("CARGO_BIN_EXE_mosetta-rt");
    let key_hex = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

    // 1. `mosetta-rt backup --data-dir <src>`
    let out_b1 = Command::new(bin)
        .args(["backup", "--data-dir", src_data.to_str().unwrap(), "--layout", "digest"])
        .env("BACKUP_FS_DIR", &backup_fs)
        .env("BACKUP_ENCRYPTION_KEY", key_hex)
        .env("BACKUP_NODE_ID", "cli-test-node")
        .output()
        .unwrap();
    assert!(
        out_b1.status.success(),
        "backup failed: {}",
        String::from_utf8_lossy(&out_b1.stderr)
    );
    let b1_stdout = String::from_utf8(out_b1.stdout).unwrap();
    assert!(
        !b1_stdout.contains(key_hex),
        "encryption key MUST NEVER appear in CLI stdout"
    );
    let b1_json: JsonValue = serde_json::from_str(&b1_stdout).unwrap();
    assert_eq!(b1_json["encrypted"], true);
    assert_eq!(b1_json["databases_backed_up"], 2);
    assert_eq!(b1_json["objects_uploaded"], 1);

    // 2. `mosetta-rt backup` again -> dedup skips unchanged object
    let out_b2 = Command::new(bin)
        .args(["backup", "--data-dir", src_data.to_str().unwrap(), "--layout", "digest"])
        .env("BACKUP_FS_DIR", &backup_fs)
        .env("BACKUP_ENCRYPTION_KEY", key_hex)
        .output()
        .unwrap();
    assert!(out_b2.status.success());
    let b2_json: JsonValue = serde_json::from_slice(&out_b2.stdout).unwrap();
    assert_eq!(b2_json["objects_uploaded"], 0);
    assert_eq!(b2_json["objects_skipped"], 1);

    // 3. `mosetta-rt verify --snapshot latest`
    let out_verify = Command::new(bin)
        .args(["verify", "--snapshot", "latest"])
        .env("BACKUP_FS_DIR", &backup_fs)
        .env("BACKUP_ENCRYPTION_KEY", key_hex)
        .output()
        .unwrap();
    assert!(
        out_verify.status.success(),
        "verify failed: {}",
        String::from_utf8_lossy(&out_verify.stderr)
    );
    let v_json: JsonValue = serde_json::from_slice(&out_verify.stdout).unwrap();
    assert_eq!(v_json["databases_verified"], 2);
    assert_eq!(v_json["blobs_verified"], 1);

    // 4. `mosetta-rt verify` with WRONG encryption key MUST fail closed
    let out_bad_verify = Command::new(bin)
        .args(["verify", "--snapshot", "latest"])
        .env("BACKUP_FS_DIR", &backup_fs)
        .env(
            "BACKUP_ENCRYPTION_KEY",
            "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        )
        .output()
        .unwrap();
    assert!(!out_bad_verify.status.success());
    let bad_stderr = String::from_utf8_lossy(&out_bad_verify.stderr);
    assert!(
        !bad_stderr.contains("ffffffffffffffff"),
        "encryption key MUST NEVER leak in stderr"
    );

    // 5. `mosetta-rt backup-prune --keep 1`
    let out_prune = Command::new(bin)
        .args(["backup-prune", "--keep", "1"])
        .env("BACKUP_FS_DIR", &backup_fs)
        .env("BACKUP_ENCRYPTION_KEY", key_hex)
        .output()
        .unwrap();
    assert!(
        out_prune.status.success(),
        "backup-prune failed: {}",
        String::from_utf8_lossy(&out_prune.stderr)
    );
    let p_json: JsonValue = serde_json::from_slice(&out_prune.stdout).unwrap();
    assert_eq!(p_json["snapshots_kept"], 1);
    assert_eq!(p_json["snapshots_deleted"], 1);

    // 6. `mosetta-rt restore --snapshot latest --data-dir <dst>`
    let out_restore = Command::new(bin)
        .args([
            "restore",
            "--snapshot",
            "latest",
            "--data-dir",
            dst_data.to_str().unwrap(),
        ])
        .env("BACKUP_FS_DIR", &backup_fs)
        .env("BACKUP_ENCRYPTION_KEY", key_hex)
        .output()
        .unwrap();
    assert!(
        out_restore.status.success(),
        "restore failed: {}",
        String::from_utf8_lossy(&out_restore.stderr)
    );
    let r_json: JsonValue = serde_json::from_slice(&out_restore.stdout).unwrap();
    assert_eq!(r_json["databases_restored"], 2);
    assert_eq!(r_json["objects_restored"], 1);

    // Confirm restored SQL and Storage read cleanly!
    let restored_sql = SqlEngine::open_primary(SqlEngineConfig::new(dst_data.join("sql"))).unwrap();
    let qr = restored_sql
        .query_prepared(
            "app_cli_test",
            PreparedSql::new("SELECT name FROM items WHERE id = 1", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(qr.rows[0][0], SqlValue::Text("alpha".into()));
    restored_sql.shutdown();

    let restored_storage = ObjectStore::open(
        ObjectStoreConfig::new(dst_data.join("storage")).with_layout(StorageLayout::Digest),
    )
    .unwrap();
    let html = restored_storage
        .get_stream("code", "site/index.html", ReadOptions::default())
        .await
        .unwrap()
        .collect_bytes()
        .await
        .unwrap();
    assert_eq!(html, b"<h1>Restored via mosetta-rt CLI</h1>");
}
