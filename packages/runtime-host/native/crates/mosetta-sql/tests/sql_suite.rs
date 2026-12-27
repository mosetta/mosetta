use mosetta_host_api::SqlMigration;
use mosetta_sql::{
    HranaBatch, HranaBatchCond, HranaBatchStep, HranaPipelineRequest, HranaStmt,
    HranaStreamRequest, HranaStreamResponse, HranaStreamResult, HranaValue, MtlsPemBundle,
    PreparedSql, QueryPriority, ReadConsistency, ReplicaFollower, ReplicationServer, SqlEngine,
    SqlEngineConfig, SqlError, SqlValue, SyncMode,
};
use rcgen::{BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair};
use std::net::SocketAddr;
use std::time::Duration;
use tempfile::TempDir;

#[tokio::test]
async fn group_commit_isolates_failing_batches_via_savepoint() {
    let dir = TempDir::new().unwrap();
    let engine = SqlEngine::open_primary(
        SqlEngineConfig::new(dir.path())
            .with_sync_mode(SyncMode::FullFsync)
            .with_group_linger_us(2_000),
    )
    .unwrap();

    engine
        .query_prepared(
            "app_gc_iso",
            PreparedSql::new(
                "CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL CHECK(balance >= 0));
                 CREATE TABLE ledger (id INTEGER PRIMARY KEY, acct INTEGER NOT NULL, delta INTEGER NOT NULL);
                 INSERT INTO accounts VALUES (1, 100), (2, 100);",
                vec![],
            ),
            QueryPriority::Normal,
        )
        .await
        .unwrap();

    // Launch 16 concurrent batches: even indices are valid (+10 on acct 1),
    // odd indices insert a ledger row first and then violate CHECK(balance >= 0) on acct 2!
    let mut handles = Vec::new();
    for i in 0..16i64 {
        let eng = engine.clone();
        handles.push(tokio::spawn(async move {
            let stmts = if i % 2 == 0 {
                vec![
                    PreparedSql::new(
                        "INSERT INTO ledger VALUES (?, 1, 10)",
                        vec![SqlValue::Integer(i)],
                    ),
                    PreparedSql::new("UPDATE accounts SET balance = balance + 10 WHERE id = 1", vec![]),
                ]
            } else {
                vec![
                    PreparedSql::new(
                        "INSERT INTO ledger VALUES (?, 2, -99999)",
                        vec![SqlValue::Integer(i)],
                    ),
                    // Must fail CHECK(balance >= 0) and roll back the ledger insert above too!
                    PreparedSql::new(
                        "UPDATE accounts SET balance = balance - 99999 WHERE id = 2",
                        vec![],
                    ),
                ]
            };
            (i, eng.batch_prepared("app_gc_iso", stmts).await)
        }));
    }

    let mut ok_count = 0;
    let mut err_count = 0;
    for h in handles {
        let (i, res) = h.await.unwrap();
        if i % 2 == 0 {
            assert!(res.is_ok(), "valid batch {i} should succeed: {res:?}");
            ok_count += 1;
        } else {
            let err = res.expect_err("invalid CHECK batch must fail");
            assert_eq!(err.sqlite_code(), Some("SQLITE_CONSTRAINT"));
            err_count += 1;
        }
    }
    assert_eq!(ok_count, 8);
    assert_eq!(err_count, 8);

    // Verify ONLY the 8 valid batches committed and ZERO partial ledger rows from failing batches exist
    let acct1 = engine
        .query_prepared(
            "app_gc_iso",
            PreparedSql::new("SELECT balance FROM accounts WHERE id = 1", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(acct1.rows[0][0], SqlValue::Integer(180));

    let acct2 = engine
        .query_prepared(
            "app_gc_iso",
            PreparedSql::new("SELECT balance FROM accounts WHERE id = 2", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(acct2.rows[0][0], SqlValue::Integer(100));

    let ledger_count = engine
        .query_prepared(
            "app_gc_iso",
            PreparedSql::new("SELECT COUNT(*) FROM ledger", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(ledger_count.rows[0][0], SqlValue::Integer(8));

    let metrics = engine.metrics_snapshot();
    assert!(
        metrics.max_group_size > 1,
        "expected concurrent writers to coalesce into group commit, max_group_size={}",
        metrics.max_group_size
    );

    let integrity = engine
        .query_prepared(
            "app_gc_iso",
            PreparedSql::new("PRAGMA integrity_check", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(integrity.rows[0][0], SqlValue::Text("ok".into()));
}

#[tokio::test]
async fn concurrent_16_threads_stock_plus_sold_invariant() {
    let dir = TempDir::new().unwrap();
    let engine = SqlEngine::open_primary(
        SqlEngineConfig::new(dir.path())
            .with_sync_mode(SyncMode::Full)
            .with_readers_per_db(8),
    )
    .unwrap();

    let ns = "app_stress";
    engine
        .migrate(
            ns,
            vec![SqlMigration {
                name: "stress-v1".into(),
                sql: r#"
                    CREATE TABLE products(id INTEGER PRIMARY KEY, stock INTEGER NOT NULL CHECK(stock >= 0));
                    CREATE TABLE orders(id INTEGER PRIMARY KEY, customer INTEGER NOT NULL);
                    CREATE TABLE lines(order_id INTEGER REFERENCES orders(id), product INTEGER REFERENCES products(id), qty INTEGER NOT NULL, PRIMARY KEY(order_id, product));
                    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 64)
                      INSERT INTO products SELECT n, 999999 FROM seq;
                    INSERT INTO orders SELECT -id, id FROM products;
                    INSERT INTO lines SELECT -id, id, 1 FROM products;
                "#
                .into(),
            }],
        )
        .await
        .unwrap();

    let threads = 16usize;
    let per_thread = 35usize;
    let mut handles = Vec::with_capacity(threads);
    for t in 0..threads {
        let eng = engine.clone();
        handles.push(tokio::spawn(async move {
            for k in 0..per_thread {
                let order_id = (t * per_thread + k + 1) as i64;
                // Mix hot contention on product 1 and spread across 64 products
                let first = if k % 4 == 0 {
                    1
                } else {
                    1 + (order_id % 64)
                };
                let second = (first % 64) + 1;
                eng.batch_prepared(
                    ns,
                    vec![
                        PreparedSql::new(
                            "INSERT INTO orders VALUES (?, ?)",
                            vec![SqlValue::Integer(order_id), SqlValue::Integer(t as i64)],
                        ),
                        PreparedSql::new(
                            "INSERT INTO lines VALUES (?, ?, 1), (?, ?, 2)",
                            vec![
                                SqlValue::Integer(order_id),
                                SqlValue::Integer(first),
                                SqlValue::Integer(order_id),
                                SqlValue::Integer(second),
                            ],
                        ),
                        PreparedSql::new(
                            "UPDATE products SET stock = stock - CASE WHEN id = ? THEN 1 ELSE 2 END WHERE id IN (?, ?)",
                            vec![
                                SqlValue::Integer(first),
                                SqlValue::Integer(first),
                                SqlValue::Integer(second),
                            ],
                        ),
                    ],
                )
                .await
                .unwrap();

                // Interleaved WAL read verifying committed snapshot immediately
                let check = eng
                    .query_prepared(
                        ns,
                        PreparedSql::new(
                            "SELECT p.stock + (SELECT SUM(l.qty) FROM lines l WHERE l.product = p.id) FROM products p WHERE p.id = ?",
                            vec![SqlValue::Integer(first)],
                        ),
                        QueryPriority::Normal,
                    )
                    .await
                    .unwrap();
                assert_eq!(check.rows[0][0], SqlValue::Integer(1_000_000));
            }
        }));
    }
    for h in handles {
        h.await.unwrap();
    }

    let broken = engine
        .query_prepared(
            ns,
            PreparedSql::new(
                "SELECT COUNT(*) FROM products p WHERE p.stock + (SELECT SUM(l.qty) FROM lines l WHERE l.product = p.id) != 1000000",
                vec![],
            ),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(broken.rows[0][0], SqlValue::Integer(0));

    let total_orders = engine
        .query_prepared(
            ns,
            PreparedSql::new("SELECT COUNT(*) FROM orders WHERE id > 0", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(
        total_orders.rows[0][0],
        SqlValue::Integer((threads * per_thread) as i64)
    );

    let m = engine.metrics_snapshot();
    assert!(m.total_writes >= (threads * per_thread) as u64);
    assert!(m.total_reads >= (threads * per_thread) as u64);
    assert!(m.max_group_size > 1);
}

#[tokio::test]
async fn multi_namespace_lru_eviction_and_priority_reads() {
    let dir = TempDir::new().unwrap();
    let engine = SqlEngine::open_primary(
        SqlEngineConfig::new(dir.path())
            .with_sync_mode(SyncMode::Normal)
            .with_max_open_dbs(2),
    )
    .unwrap();

    // Registry is pinned and uses High priority
    engine
        .query_prepared(
            "registry",
            PreparedSql::new(
                "CREATE TABLE domains (host TEXT PRIMARY KEY); INSERT INTO domains VALUES ('site.mosetta.dev');",
                vec![],
            ),
            QueryPriority::High,
        )
        .await
        .unwrap();

    // Open 3 non-pinned namespaces (app_1, app_2, pal_deadbeef) with max_open_dbs = 2
    for ns in ["app_one", "app_two", "pal_deadbeef"] {
        engine
            .batch_prepared(
                ns,
                vec![
                    PreparedSql::new("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)", vec![]),
                    PreparedSql::new(
                        "INSERT INTO kv VALUES ('ns', ?)",
                        vec![SqlValue::Text(ns.to_string())],
                    ),
                ],
            )
            .await
            .unwrap();
        // Ensure distinct timestamps for deterministic LRU ordering
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    let snap = engine.metrics_snapshot();
    assert!(snap.total_evictions >= 1, "expected at least 1 LRU eviction");
    // Registry must remain open (pinned) + 2 non-pinned = 3 total open DBs
    assert!(engine.open_namespaces().contains(&"registry".to_string()));
    assert_eq!(snap.open_dbs, 3);

    // Re-opening evicted `app_one` reads persisted data cleanly
    let r = engine
        .query_prepared(
            "app_one",
            PreparedSql::new("SELECT v FROM kv WHERE k = 'ns'", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(r.rows[0][0], SqlValue::Text("app_one".into()));

    // High priority read on registry
    let reg = engine
        .query_json("registry", "SELECT host FROM domains", &[])
        .await
        .unwrap();
    assert_eq!(reg.rows[0][0], SqlValue::Text("site.mosetta.dev".into()));
    assert!(engine.metrics_snapshot().total_high_priority_reads >= 1);
}

#[tokio::test]
async fn migrations_idempotency_triggers_and_hrana_v2_pipeline() {
    let dir = TempDir::new().unwrap();
    let engine = SqlEngine::open_primary(
        SqlEngineConfig::new(dir.path()).with_sync_mode(SyncMode::Normal),
    )
    .unwrap();

    let migrations = vec![
        SqlMigration {
            name: "001_init".into(),
            sql: r#"
                CREATE TABLE items (
                    id INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    price REAL NOT NULL,
                    raw BLOB,
                    audit_tag TEXT
                );
                CREATE TRIGGER trg_items_audit AFTER INSERT ON items
                BEGIN
                    UPDATE items
                    SET audit_tag = CASE WHEN new.price > 10.0 THEN 'high;tier' ELSE 'std' END
                    WHERE id = new.id;
                END;
            "#
            .into(),
        },
        SqlMigration {
            name: "001_init".into(), // duplicate name must be deduped
            sql: "INVALID SQL THAT MUST NEVER RUN".into(),
        },
    ];

    let applied1 = engine.migrate("app_hrana", migrations.clone()).await.unwrap();
    assert_eq!(applied1, vec!["001_init".to_string()]);

    let applied2 = engine.migrate("app_hrana", migrations).await.unwrap();
    assert!(applied2.is_empty(), "second migrate must be idempotent no-op");

    // Reject migration attempting explicit transaction control
    let bad = engine
        .migrate(
            "app_hrana",
            vec![SqlMigration {
                name: "002_bad".into(),
                sql: "BEGIN IMMEDIATE; CREATE TABLE x(id INT); COMMIT;".into(),
            }],
        )
        .await;
    assert!(matches!(bad, Err(SqlError::Migration { .. })));

    // Execute Hrana v2 pipeline: execute + batch + conditional batch + sequence + blob/float/int/text/null types
    let req = HranaPipelineRequest {
        baton: None,
        requests: vec![
            HranaStreamRequest::Execute {
                stmt: HranaStmt {
                    sql: "INSERT INTO items(id, name, price, raw) VALUES (?, ?, ?, ?)".into(),
                    args: vec![
                        HranaValue::Integer { value: "1".into() },
                        HranaValue::Text {
                            value: "Widget".into(),
                        },
                        HranaValue::Float { value: 42.5 },
                        HranaValue::Blob {
                            base64: "AQIDBA==".into(), // [1,2,3,4]
                        },
                    ],
                    want_rows: false,
                },
            },
            HranaStreamRequest::Execute {
                stmt: HranaStmt {
                    sql: "SELECT id, name, price, raw, audit_tag, NULL AS nil_col FROM items WHERE id = ?"
                        .into(),
                    args: vec![HranaValue::Integer { value: "1".into() }],
                    want_rows: true,
                },
            },
            HranaStreamRequest::Batch {
                batch: HranaBatch {
                    steps: vec![
                        HranaBatchStep {
                            condition: None,
                            stmt: HranaStmt {
                                sql: "INSERT INTO items(id, name, price) VALUES (1, 'dup', 1.0)".into(),
                                args: vec![],
                                want_rows: false,
                            },
                        },
                        HranaBatchStep {
                            condition: Some(HranaBatchCond::Error { step: 0 }),
                            stmt: HranaStmt {
                                sql: "INSERT INTO items(id, name, price) VALUES (2, 'Fallback', 5.0)".into(),
                                args: vec![],
                                want_rows: false,
                            },
                        },
                        HranaBatchStep {
                            condition: Some(HranaBatchCond::Ok { step: 0 }),
                            stmt: HranaStmt {
                                sql: "INSERT INTO items(id, name, price) VALUES (3, 'Skipped', 1.0)".into(),
                                args: vec![],
                                want_rows: false,
                            },
                        },
                    ],
                },
            },
            HranaStreamRequest::Sequence {
                sql: "CREATE TABLE seq_test(v INT); INSERT INTO seq_test VALUES (99);".into(),
            },
            HranaStreamRequest::Close,
        ],
    };

    let resp = engine.hrana_pipeline("app_hrana", req).await;
    assert_eq!(resp.results.len(), 5);

    // Check SELECT row types & trigger result
    match &resp.results[1] {
        HranaStreamResult::Ok {
            response: HranaStreamResponse::Execute { result },
        } => {
            assert_eq!(result.rows.len(), 1);
            let row = &result.rows[0];
            assert_eq!(row[0], HranaValue::Integer { value: "1".into() });
            assert_eq!(
                row[1],
                HranaValue::Text {
                    value: "Widget".into()
                }
            );
            assert_eq!(row[2], HranaValue::Float { value: 42.5 });
            assert_eq!(
                row[3],
                HranaValue::Blob {
                    base64: "AQIDBA==".into()
                }
            );
            assert_eq!(
                row[4],
                HranaValue::Text {
                    value: "high;tier".into()
                }
            );
            assert_eq!(row[5], HranaValue::Null);
        }
        other => panic!("unexpected execute result: {other:?}"),
    }

    // Check conditional batch: step 0 errored (PK dup), step 1 ran on Error(0), step 2 skipped!
    match &resp.results[2] {
        HranaStreamResult::Ok {
            response: HranaStreamResponse::Batch { result },
        } => {
            assert!(result.step_errors[0].is_some());
            assert!(result.step_results[1].is_some());
            assert!(result.step_results[2].is_none() && result.step_errors[2].is_none());
        }
        other => panic!("unexpected batch result: {other:?}"),
    }

    // Verify row 2 exists and row 3 was skipped
    let check = engine
        .query_prepared(
            "app_hrana",
            PreparedSql::new("SELECT id, audit_tag FROM items ORDER BY id", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(check.rows.len(), 2);
    assert_eq!(check.rows[1][0], SqlValue::Integer(2));
    assert_eq!(check.rows[1][1], SqlValue::Text("std".into()));
}

fn generate_mtls_test_bundles() -> (MtlsPemBundle, MtlsPemBundle, MtlsPemBundle) {
    // 1. CA certificate
    let mut ca_params = CertificateParams::default();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Mosetta Test CA");
    let ca_key = KeyPair::generate().unwrap();
    let ca_cert = ca_params.self_signed(&ca_key).unwrap();
    let ca_pem = ca_cert.pem().into_bytes();

    // 2. Server certificate signed by CA with SAN = localhost, 127.0.0.1
    let mut srv_params = CertificateParams::new(vec!["localhost".into()]).unwrap();
    srv_params
        .extended_key_usages
        .push(ExtendedKeyUsagePurpose::ServerAuth);
    let srv_key = KeyPair::generate().unwrap();
    let srv_cert = srv_params.signed_by(&srv_key, &ca_cert, &ca_key).unwrap();

    // 3. Valid client certificate signed by CA
    let mut cli_params = CertificateParams::new(vec!["replica-1.mosetta.internal".into()]).unwrap();
    cli_params
        .extended_key_usages
        .push(ExtendedKeyUsagePurpose::ClientAuth);
    let cli_key = KeyPair::generate().unwrap();
    let cli_cert = cli_params.signed_by(&cli_key, &ca_cert, &ca_key).unwrap();

    // 4. Rogue client certificate signed by a DIFFERENT untrusted CA
    let mut rogue_ca_params = CertificateParams::default();
    rogue_ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let rogue_ca_key = KeyPair::generate().unwrap();
    let rogue_ca_cert = rogue_ca_params.self_signed(&rogue_ca_key).unwrap();
    let mut rogue_cli_params = CertificateParams::new(vec!["rogue".into()]).unwrap();
    rogue_cli_params
        .extended_key_usages
        .push(ExtendedKeyUsagePurpose::ClientAuth);
    let rogue_cli_key = KeyPair::generate().unwrap();
    let rogue_cli_cert = rogue_cli_params
        .signed_by(&rogue_cli_key, &rogue_ca_cert, &rogue_ca_key)
        .unwrap();

    let server_bundle = MtlsPemBundle {
        ca_cert_pem: ca_pem.clone(),
        cert_chain_pem: srv_cert.pem().into_bytes(),
        private_key_pem: srv_key.serialize_pem().into_bytes(),
    };
    let client_bundle = MtlsPemBundle {
        ca_cert_pem: ca_pem.clone(),
        cert_chain_pem: cli_cert.pem().into_bytes(),
        private_key_pem: cli_key.serialize_pem().into_bytes(),
    };
    let rogue_bundle = MtlsPemBundle {
        ca_cert_pem: ca_pem,
        cert_chain_pem: rogue_cli_cert.pem().into_bytes(),
        private_key_pem: rogue_cli_key.serialize_pem().into_bytes(),
    };
    (server_bundle, client_bundle, rogue_bundle)
}

#[tokio::test]
async fn wal_frame_mtls_replication_strong_reads_and_managed_handoff() {
    let primary_dir = TempDir::new().unwrap();
    let replica_dir = TempDir::new().unwrap();
    let (server_mtls, client_mtls, rogue_mtls) = generate_mtls_test_bundles();

    let primary = SqlEngine::open_primary(
        SqlEngineConfig::new(primary_dir.path())
            .with_sync_mode(SyncMode::Full)
            .with_wal_capture(true),
    )
    .unwrap();

    let replica = SqlEngine::open_replica(
        SqlEngineConfig::new(replica_dir.path())
            .with_sync_mode(SyncMode::Full)
            .with_wal_capture(true),
    )
    .unwrap();

    let ns = "registry";
    // Seed initial rows BEFORE replica connects (exercises Snapshot Bootstrap!)
    primary
        .query_prepared(
            ns,
            PreparedSql::new(
                "CREATE TABLE sites (id INTEGER PRIMARY KEY, domain TEXT NOT NULL, payload TEXT NOT NULL);
                 INSERT INTO sites VALUES (1, 'seed-1.mosetta.link', 'bootstrap-data');",
                vec![],
            ),
            QueryPriority::High,
        )
        .await
        .unwrap();

    let bind_addr: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = ReplicationServer::bind(bind_addr, primary.clone(), &server_mtls)
        .await
        .unwrap();
    let addr = server.local_addr();

    // 1. Rogue client with untrusted certificate MUST be rejected by mTLS server!
    let rogue_dir = TempDir::new().unwrap();
    let rogue_engine = SqlEngine::open_replica(SqlEngineConfig::new(rogue_dir.path())).unwrap();
    let rogue_res = ReplicaFollower::start(addr, "localhost", ns, rogue_engine, rogue_mtls).await;
    assert!(
        rogue_res.is_err(),
        "untrusted mTLS client certificate must be rejected"
    );

    // 2. Valid replica connects -> receives Snapshot Bootstrap with seed row
    let follower = ReplicaFollower::start(addr, "localhost", ns, replica.clone(), client_mtls)
        .await
        .unwrap();

    let seed_read = replica
        .query_with_consistency(
            ns,
            PreparedSql::new("SELECT domain FROM sites WHERE id = 1", vec![]),
            QueryPriority::High,
            ReadConsistency::Eventual,
        )
        .await
        .unwrap();
    assert_eq!(
        seed_read.rows[0][0],
        SqlValue::Text("seed-1.mosetta.link".into())
    );

    // 3. Write 40 live transactions (spanning multiple SQLite pages!) on primary -> stream WAL frames over mTLS
    let pad = "Z".repeat(400);
    for i in 2..=41i64 {
        primary
            .batch_prepared(
                ns,
                vec![PreparedSql::new(
                    "INSERT INTO sites VALUES (?, ?, ?)",
                    vec![
                        SqlValue::Integer(i),
                        SqlValue::Text(format!("live-{i}.mosetta.link")),
                        SqlValue::Text(format!("{i}-{pad}")),
                    ],
                )],
            )
            .await
            .unwrap();
    }
    let primary_lsn = primary.get_or_open(ns).unwrap().current_lsn();
    assert!(primary_lsn >= 40, "expected >= 40 WAL LSNs, got {primary_lsn}");

    // 4. Strong consistency read on replica waits for primary_lsn and sees ALL 41 rows!
    let count_qr = replica
        .query_with_consistency(
            ns,
            PreparedSql::new("SELECT COUNT(*) FROM sites", vec![]),
            QueryPriority::High,
            ReadConsistency::Strong {
                min_lsn: primary_lsn,
                timeout_ms: 5_000,
            },
        )
        .await
        .unwrap();
    assert_eq!(count_qr.rows[0][0], SqlValue::Integer(41));

    let integrity = replica
        .query_with_consistency(
            ns,
            PreparedSql::new("PRAGMA integrity_check", vec![]),
            QueryPriority::High,
            ReadConsistency::Eventual,
        )
        .await
        .unwrap();
    assert_eq!(integrity.rows[0][0], SqlValue::Text("ok".into()));

    // Replica refuses writes before promotion
    let write_on_replica = replica
        .query_prepared(
            ns,
            PreparedSql::new("INSERT INTO sites VALUES (999, 'fail', 'fail')", vec![]),
            QueryPriority::High,
        )
        .await;
    assert!(matches!(write_on_replica, Err(SqlError::ReadOnlyOrFrozen)));

    // 5. Managed zero-data-loss handoff: freeze primary -> catch up LSN -> promote replica
    let (new_gen, handoff_lsn) = follower
        .handoff_to_primary(Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(new_gen, 2);
    assert_eq!(handoff_lsn, primary_lsn);

    // Old primary is frozen and rejects new writes
    let write_on_old = primary
        .query_prepared(
            ns,
            PreparedSql::new("INSERT INTO sites VALUES (998, 'frozen', 'x')", vec![]),
            QueryPriority::High,
        )
        .await;
    assert!(matches!(write_on_old, Err(SqlError::ReadOnlyOrFrozen)));

    // Promoted replica accepts writes cleanly without losing any pre-handoff rows!
    replica
        .batch_prepared(
            ns,
            vec![PreparedSql::new(
                "INSERT INTO sites VALUES (100, 'post-handoff.mosetta.link', 'ok')",
                vec![],
            )],
        )
        .await
        .unwrap();

    let final_count = replica
        .query_prepared(
            ns,
            PreparedSql::new("SELECT COUNT(*) FROM sites", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
    assert_eq!(final_count.rows[0][0], SqlValue::Integer(42));

    let post_integrity = replica
        .query_prepared(
            ns,
            PreparedSql::new("PRAGMA integrity_check", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
    assert_eq!(post_integrity.rows[0][0], SqlValue::Text("ok".into()));

    server.shutdown().await;
}

#[tokio::test]
async fn sql_priority_p0_beats_p1_p2_storm_without_starving_p2() {
    let dir = TempDir::new().unwrap();
    let engine = SqlEngine::open_primary(
        SqlEngineConfig::new(dir.path())
            .with_sync_mode(SyncMode::Normal)
            .with_max_group_size(1)
            .with_readers_per_db(1)
            .with_aging(mosetta_sql::AgingConfig {
                promote_normal_after: Duration::from_millis(60),
                promote_background_after: Duration::from_millis(120),
            }),
    )
    .unwrap();

    engine
        .query_prepared(
            "app_prio",
            PreparedSql::new(
                "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL)",
                vec![],
            ),
            QueryPriority::High,
        )
        .await
        .unwrap();

    // Launch a storm of 24 P2 background writes + 12 P1 normal writes concurrently,
    // and inject P0 critical writes mid-storm: P0 writes must complete with low latency,
    // while every single P2 write still completes (no starvation).
    let mut bg_handles = Vec::new();
    for i in 0..24 {
        let eng = engine.clone();
        bg_handles.push(tokio::spawn(async move {
            let started = std::time::Instant::now();
            eng.query_prepared(
                "app_prio",
                PreparedSql::new(
                    "INSERT INTO events(tag) VALUES (?)",
                    vec![SqlValue::Text(format!("p2-{i}"))],
                ),
                QueryPriority::Background,
            )
            .await
            .unwrap();
            started.elapsed()
        }));
    }

    let mut norm_handles = Vec::new();
    for i in 0..12 {
        let eng = engine.clone();
        norm_handles.push(tokio::spawn(async move {
            eng.query_prepared(
                "app_prio",
                PreparedSql::new(
                    "INSERT INTO events(tag) VALUES (?)",
                    vec![SqlValue::Text(format!("p1-{i}"))],
                ),
                QueryPriority::Normal,
            )
            .await
            .unwrap();
        }));
    }

    // Inject P0 critical writes and P0 reads under the P1/P2 storm
    let mut crit_latencies = Vec::new();
    for i in 0..6 {
        let started = std::time::Instant::now();
        engine
            .query_prepared(
                "app_prio",
                PreparedSql::new(
                    "INSERT INTO events(tag) VALUES (?)",
                    vec![SqlValue::Text(format!("p0-{i}"))],
                ),
                QueryPriority::High,
            )
            .await
            .unwrap();
        let read_res = engine
            .query_prepared(
                "app_prio",
                PreparedSql::new("SELECT COUNT(*) FROM events", vec![]),
                QueryPriority::High,
            )
            .await
            .unwrap();
        assert!(!read_res.rows.is_empty());
        crit_latencies.push(started.elapsed());
    }

    for h in norm_handles {
        h.await.unwrap();
    }
    let mut bg_completed = 0usize;
    for h in bg_handles {
        let _ = h.await.unwrap();
        bg_completed += 1;
    }

    assert_eq!(bg_completed, 24, "P2 background writes must never starve");
    let max_p0_ms = crit_latencies
        .iter()
        .map(|d| d.as_millis())
        .max()
        .unwrap_or(0);
    assert!(
        max_p0_ms < 500,
        "expected P0 SQL write+read latency < 500ms under P1/P2 storm, got {max_p0_ms}ms"
    );

    let total = engine
        .query_prepared(
            "app_prio",
            PreparedSql::new("SELECT COUNT(*) FROM events", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
    assert_eq!(total.rows[0][0], SqlValue::Integer(42));
}

#[tokio::test]
async fn namespace_normalization_unifies_legacy_hyphen_and_canonical_underscore() {
    use mosetta_sql::{NamespaceKind, normalize_namespace};

    assert_eq!(normalize_namespace("default").unwrap(), "registry");
    assert_eq!(normalize_namespace("registry").unwrap(), "registry");
    assert_eq!(
        normalize_namespace("app-01d870c5-3a52-4978-b836-6702f9ac3a36").unwrap(),
        "app_01d870c5-3a52-4978-b836-6702f9ac3a36"
    );
    assert_eq!(
        normalize_namespace("app_01d870c5-3a52-4978-b836-6702f9ac3a36").unwrap(),
        "app_01d870c5-3a52-4978-b836-6702f9ac3a36"
    );
    assert_eq!(
        normalize_namespace("app-palette-0765ae2a04d4cdd1544e45a851e6f99715e08caa").unwrap(),
        "app_palette-0765ae2a04d4cdd1544e45a851e6f99715e08caa"
    );
    assert_eq!(
        normalize_namespace("internal-01d870c5-3a52-4978-b836-6702f9ac3a36").unwrap(),
        "internal_01d870c5-3a52-4978-b836-6702f9ac3a36"
    );
    assert!(normalize_namespace("app-").is_err());
    assert!(normalize_namespace("internal-").is_err());
    assert!(normalize_namespace("../escape").is_err());

    assert_eq!(NamespaceKind::classify("default").unwrap(), NamespaceKind::Registry);
    assert_eq!(
        NamespaceKind::classify("app-palette-abc123").unwrap(),
        NamespaceKind::Palette("abc123".into())
    );
    assert_eq!(
        NamespaceKind::classify("internal-proj1").unwrap(),
        NamespaceKind::Internal("proj1".into())
    );

    let dir = tempfile::tempdir().unwrap();
    let engine = SqlEngine::open_primary(
        SqlEngineConfig::new(dir.path()).with_sync_mode(SyncMode::Normal),
    )
    .unwrap();

    // Writes via legacy `app-<id>` and reads via canonical `app_<id>` share one `.sqlite` file & cache slot
    engine
        .query_prepared(
            "app-palette-deadbeef",
            PreparedSql::new("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    engine
        .query_prepared(
            "app-palette-deadbeef",
            PreparedSql::new(
                "INSERT INTO kv (k, v) VALUES (?, ?)",
                vec![SqlValue::Text("a".into()), SqlValue::Text("from-hyphen".into())],
            ),
            QueryPriority::Normal,
        )
        .await
        .unwrap();

    let res = engine
        .query_prepared(
            "app_palette-deadbeef",
            PreparedSql::new("SELECT v FROM kv WHERE k = ?", vec![SqlValue::Text("a".into())]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(res.rows, vec![vec![SqlValue::Text("from-hyphen".into())]]);
    assert_eq!(engine.open_namespaces(), vec!["app_palette-deadbeef".to_string()]);
    assert!(dir.path().join("app_palette-deadbeef.sqlite").exists());
    assert!(!dir.path().join("app-palette-deadbeef.sqlite").exists());

    // Same for `default` <-> `registry` and `internal-<id>` <-> `internal_<id>`
    engine
        .query_prepared(
            "default",
            PreparedSql::new("CREATE TABLE meta (x INT)", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
    engine
        .query_prepared(
            "registry",
            PreparedSql::new("INSERT INTO meta (x) VALUES (7)", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
    let meta = engine
        .query_prepared("default", PreparedSql::new("SELECT x FROM meta", vec![]), QueryPriority::High)
        .await
        .unwrap();
    assert_eq!(meta.rows, vec![vec![SqlValue::Integer(7)]]);
}

#[tokio::test]
async fn streaming_wal_replication_preserves_all_batches_across_periodic_passive_checkpoints() {
    let primary_dir = tempfile::tempdir().unwrap();
    let replica_dir = tempfile::tempdir().unwrap();

    // Small threshold (16 KiB) forces multiple passive checkpoints + WAL resets during the test
    let primary = SqlEngine::open_primary(
        SqlEngineConfig::new(primary_dir.path())
            .with_sync_mode(SyncMode::Normal)
            .with_wal_capture(true)
            .with_wal_checkpoint_threshold_bytes(16 * 1024),
    )
    .unwrap();
    let replica = SqlEngine::open_replica(
        SqlEngineConfig::new(replica_dir.path()).with_sync_mode(SyncMode::Normal),
    )
    .unwrap();

    primary
        .query_prepared(
            "registry",
            PreparedSql::new("CREATE TABLE items (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
    primary
        .query_prepared(
            "registry",
            PreparedSql::new(
                "INSERT INTO items (id, payload) VALUES (1, ?)",
                vec![SqlValue::Text("seed-row".into())],
            ),
            QueryPriority::High,
        )
        .await
        .unwrap();

    let (srv_mtls, cli_mtls, _rogue) = generate_mtls_test_bundles();
    let server = ReplicationServer::bind(
        "127.0.0.1:0".parse::<SocketAddr>().unwrap(),
        primary.clone(),
        &srv_mtls,
    )
    .await
    .unwrap();

    let mut follower = ReplicaFollower::start(
        server.local_addr(),
        "localhost",
        "registry",
        replica.clone(),
        cli_mtls,
    )
    .await
    .unwrap();

    // Write 60 distinct transactions (~2 KiB payload each -> ~120 KiB > 16 KiB threshold -> multiple WAL resets)
    let blob = "x".repeat(2048);
    for id in 2..=61i64 {
        primary
            .query_prepared(
                "registry",
                PreparedSql::new(
                    "INSERT INTO items (id, payload) VALUES (?, ?)",
                    vec![SqlValue::Integer(id), SqlValue::Text(format!("{id}:{blob}"))],
                ),
                QueryPriority::High,
            )
            .await
            .unwrap();
    }

    let primary_lsn = primary.get_or_open("registry").unwrap().current_lsn();
    let replica_db = replica.get_or_open("registry").unwrap();
    replica_db
        .wait_for_lsn(primary_lsn, Duration::from_secs(5))
        .await
        .unwrap();

    let count = replica
        .query_prepared(
            "registry",
            PreparedSql::new("SELECT COUNT(*), MIN(id), MAX(id) FROM items", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
    assert_eq!(count.rows[0][0], SqlValue::Integer(61));
    assert_eq!(count.rows[0][1], SqlValue::Integer(1));
    assert_eq!(count.rows[0][2], SqlValue::Integer(61));

    // Confirm `-wal` stayed bounded instead of growing linearly to >120 KiB
    let wal_len = std::fs::metadata(primary_dir.path().join("registry.sqlite-wal"))
        .map(|m| m.len())
        .unwrap_or(0);
    assert!(
        wal_len < 96 * 1024,
        "expected periodic passive checkpoint to keep WAL bounded, got {wal_len} bytes"
    );

    follower.stop().await;
    server.shutdown().await;
}
