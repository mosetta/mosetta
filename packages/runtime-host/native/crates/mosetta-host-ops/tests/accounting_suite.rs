use mosetta_host_api::{
    CacheOpUsage, CallScope, CpuTurnKind, EngineError, ExecutorKind, FetchOpUsage, GrantSpec,
    HostOpRequest, HostOpResponse, HostOps, HttpRequest, HttpResponseData, InvocationGrant,
    ResourceUsageSink, SqlMigration, SqlOpOutcome, SqlOpUsage, SqlStatement, StorageOpUsage,
};
use mosetta_host_ops::{RealHostOps, RealHostOpsConfig};
use mosetta_sql::{SqlEngine, SqlEngineConfig, SyncMode};
use mosetta_storage::{ObjectStore, ObjectStoreConfig, StorageLayout};
use parking_lot::Mutex;
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Debug, Default)]
struct RecordingSink {
    sql: Mutex<Vec<(ExecutorKind, SqlOpUsage)>>,
    storage: Mutex<Vec<(ExecutorKind, StorageOpUsage)>>,
    fetch: Mutex<Vec<(ExecutorKind, FetchOpUsage)>>,
    cache: Mutex<Vec<(ExecutorKind, CacheOpUsage)>>,
}

impl ResourceUsageSink for RecordingSink {
    fn record_cpu_turn(&self, _executor: ExecutorKind, _kind: CpuTurnKind, _cpu_us: u64) {}

    fn record_sql_op(&self, executor: ExecutorKind, usage: SqlOpUsage) {
        self.sql.lock().push((executor, usage));
    }

    fn record_storage_op(&self, executor: ExecutorKind, usage: StorageOpUsage) {
        self.storage.lock().push((executor, usage));
    }

    fn record_fetch_op(&self, executor: ExecutorKind, usage: FetchOpUsage) {
        self.fetch.lock().push((executor, usage));
    }

    fn record_cache_op(&self, executor: ExecutorKind, usage: CacheOpUsage) {
        self.cache.lock().push((executor, usage));
    }

    fn record_buffer_bytes(&self, _bytes: u64) {}
}

#[tokio::test]
async fn host_ops_attributes_sql_storage_cache_and_fetch_without_double_counting_invoke() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(
        SqlEngineConfig::new(dir.path().join("sql")).with_sync_mode(SyncMode::Normal),
    )
    .unwrap();
    let storage = ObjectStore::open(
        ObjectStoreConfig::new(dir.path().join("store")).with_layout(StorageLayout::Digest),
    )
    .unwrap();

    // Local HTTP server on an ephemeral dynamic port for trusted internal fetch accounting
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = sock.read(&mut buf).await;
        let body = b"hello-upstream";
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
        sock.write_all(body).await.unwrap();
    });

    let cfg = RealHostOpsConfig {
        trusted_internal_origins: vec![format!("http://{addr}")],
        trusted_internal_rewrites: BTreeMap::new(),
        ..RealHostOpsConfig::default()
    };
    let host = RealHostOps::new(sql.clone(), storage, cfg).unwrap();

    let sink = Arc::new(RecordingSink::default());
    // System executor acting on behalf of project initiator `proj-alpha`
    let grant = InvocationGrant::scoped(
        GrantSpec {
            invocation_id: "inv-sys-alpha".into(),
            project_id: "sys:platform".into(),
            db_namespace: "app_proj-alpha".into(),
            default_bucket: "code".into(),
            max_subrequests: 10,
            allow_outbound_fetch: true,
            allowed_bindings: vec![
                "DATABASE".into(),
                "STORE".into(),
                "CACHE".into(),
                "INVOKE".into(),
            ],
        },
        CallScope {
            system: true,
            initiator_project_id: Some(Arc::from("proj-alpha")),
            usage_sink: Some(sink.clone()),
            cache_scope: Some(Arc::from("scope-alpha")),
            ..Default::default()
        },
    );

    // 1. SQL migrate + batch + query + error
    host.invoke(
        &grant,
        HostOpRequest::DbMigrate {
            migrations: vec![SqlMigration {
                name: "001_init".into(),
                sql: "CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT)".into(),
            }],
            namespace: None,
        },
    )
    .await
    .unwrap();

    host.invoke(
        &grant,
        HostOpRequest::DbBatch {
            statements: vec![
                SqlStatement {
                    sql: "INSERT INTO items VALUES (?, ?)".into(),
                    params: vec![json!(1), json!("alpha")],
                },
                SqlStatement {
                    sql: "INSERT INTO items VALUES (?, ?)".into(),
                    params: vec![json!(2), json!("beta")],
                },
            ],
            namespace: None,
        },
    )
    .await
    .unwrap();

    host.invoke(
        &grant,
        HostOpRequest::DbQuery {
            sql: "SELECT id, label FROM items ORDER BY id".into(),
            params: vec![],
            namespace: None,
        },
    )
    .await
    .unwrap();

    // SQL syntax error still records duration & Error outcome
    assert!(
        host.invoke(
            &grant,
            HostOpRequest::DbQuery {
                sql: "SELECT * FROM nonexistent_table_xyz".into(),
                params: vec![],
                namespace: None,
            },
        )
        .await
        .is_err()
    );

    // 2. Guest denied cross-namespace SQL records Denied outcome
    let guest_grant = InvocationGrant::scoped(
        GrantSpec {
            project_id: "proj-alpha".into(),
            db_namespace: "app_proj-alpha".into(),
            allowed_bindings: vec!["DATABASE".into()],
            ..Default::default()
        },
        CallScope {
            system: false,
            initiator_project_id: Some(Arc::from("proj-alpha")),
            usage_sink: Some(sink.clone()),
            ..Default::default()
        },
    );
    assert!(matches!(
        host.invoke(
            &guest_grant,
            HostOpRequest::DbQuery {
                sql: "SELECT 1".into(),
                params: vec![],
                namespace: Some("registry".into()),
            },
        )
        .await,
        Err(EngineError::CapabilityRevoked { .. })
    ));

    // 3. Storage put + get + delete
    let payload = b"0123456789abcdef".to_vec();
    host.invoke(
        &grant,
        HostOpRequest::StorePut {
            bucket: None,
            key: "docs/a.bin".into(),
            body: payload.clone(),
            content_type: Some("application/octet-stream".into()),
            if_match: None,
            if_none_match: None,
            cache_control: None,
        },
    )
    .await
    .unwrap();
    host.invoke(
        &grant,
        HostOpRequest::StoreGet {
            bucket: None,
            key: "docs/a.bin".into(),
        },
    )
    .await
    .unwrap();
    host.invoke(
        &grant,
        HostOpRequest::StoreDelete {
            bucket: None,
            key: "docs/a.bin".into(),
        },
    )
    .await
    .unwrap();

    // 4. Cache miss -> fill -> hit
    host.invoke(
        &grant,
        HostOpRequest::Cache {
            operation: "acquire".into(),
            url: "https://site.local/page".into(),
            response: None,
        },
    )
    .await
    .unwrap();
    host.invoke(
        &grant,
        HostOpRequest::Cache {
            operation: "fill".into(),
            url: "https://site.local/page".into(),
            response: Some(HttpResponseData {
                status: 200,
                headers: vec![("cache-control".into(), "public, max-age=60".into())],
                body: b"cached-html".to_vec(),
            }),
        },
    )
    .await
    .unwrap();
    host.invoke(
        &grant,
        HostOpRequest::Cache {
            operation: "match".into(),
            url: "https://site.local/page".into(),
            response: None,
        },
    )
    .await
    .unwrap();

    // 5. Outbound Fetch to local dynamic port
    host.invoke(
        &grant,
        HostOpRequest::Fetch {
            request: HttpRequest::post(format!("http://{addr}/upload"), b"req-body!".to_vec()),
            redirect_manual: true,
        },
    )
    .await
    .unwrap();
    server.await.unwrap();

    // 6. InvokeWorker forwards CallScope with initiator_project_id and does NOT double-charge in HostOps
    host.set_invoke_handler(Arc::new(|_target, _ver, _req, parent| {
        assert_eq!(parent.initiator_project_id.as_deref(), Some("proj-alpha"));
        Box::pin(async move {
            Ok(HttpResponseData {
                status: 200,
                headers: vec![],
                body: b"child-ok".to_vec(),
            })
        })
    }));
    let invoke_resp = host
        .invoke(
            &grant,
            HostOpRequest::InvokeWorker {
                target_worker: "sys:auth".into(),
                target_version: 1,
                request: HttpRequest::get("https://auth.internal/"),
            },
        )
        .await
        .unwrap();
    assert!(matches!(invoke_resp, HostOpResponse::Http(_)));

    // Verify SQL accounting
    let sql_ops = sink.sql.lock().clone();
    assert_eq!(sql_ops.len(), 5);
    assert_eq!(sql_ops[0].0, ExecutorKind::System);
    assert_eq!(sql_ops[0].1.outcome, SqlOpOutcome::Ok);
    assert_eq!(sql_ops[0].1.statements, 1);
    assert_eq!(sql_ops[1].1.statements, 2);
    assert_eq!(sql_ops[1].1.outcome, SqlOpOutcome::Ok);
    assert!(sql_ops[1].1.rows_written >= 2);
    assert_eq!(sql_ops[2].1.outcome, SqlOpOutcome::Ok);
    assert!(sql_ops[2].1.rows_read >= 2);
    assert!(sql_ops[2].1.output_bytes > 0);
    assert_eq!(sql_ops[3].1.outcome, SqlOpOutcome::Error);
    assert_eq!(sql_ops[4].0, ExecutorKind::Project);
    assert_eq!(sql_ops[4].1.outcome, SqlOpOutcome::Denied);

    // Verify Storage accounting
    let st_ops = sink.storage.lock().clone();
    assert_eq!(st_ops.len(), 3);
    assert_eq!(st_ops[0].1.write_bytes, 16);
    assert!(st_ops[0].1.ok);
    assert_eq!(st_ops[1].1.read_bytes, 16);
    assert!(st_ops[1].1.ok);
    assert_eq!(st_ops[2].1.read_bytes, 0);
    assert_eq!(st_ops[2].1.write_bytes, 0);
    assert!(st_ops[2].1.ok);

    // Verify Cache accounting
    let cache_ops = sink.cache.lock().clone();
    assert_eq!(cache_ops.len(), 3);
    assert!(cache_ops[0].1.miss);
    assert!(cache_ops[1].1.write_bytes > 0);
    assert!(cache_ops[2].1.hit);

    // Verify Fetch accounting
    let fetch_ops = sink.fetch.lock().clone();
    assert_eq!(fetch_ops.len(), 1);
    assert_eq!(fetch_ops[0].0, ExecutorKind::System);
    assert_eq!(fetch_ops[0].1.tx_bytes, 9); // "req-body!"
    assert_eq!(fetch_ops[0].1.rx_bytes, 14); // "hello-upstream"
    assert!(fetch_ops[0].1.ok);

    // 7. Cancelled in-flight SQL still accounts duration & Cancelled outcome
    let cancel_sink = Arc::new(RecordingSink::default());
    let cancel_grant = InvocationGrant::scoped(
        GrantSpec {
            project_id: "proj-cancel".into(),
            db_namespace: "app_proj-cancel".into(),
            allowed_bindings: vec!["DATABASE".into()],
            ..Default::default()
        },
        CallScope {
            initiator_project_id: Some(Arc::from("proj-cancel")),
            usage_sink: Some(cancel_sink.clone()),
            ..Default::default()
        },
    );
    host.invoke(
        &cancel_grant,
        HostOpRequest::DbQuery {
            sql: "SELECT 1".into(),
            params: vec![],
            namespace: None,
        },
    )
    .await
    .unwrap();
    let h = {
        let host = host.clone();
        let g = cancel_grant.clone();
        tokio::spawn(async move {
            host.invoke(
                &g,
                HostOpRequest::DbQuery {
                    sql: "WITH RECURSIVE t(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM t WHERE i < 50000000) SELECT sum(i) FROM t".into(),
                    params: vec![],
                    namespace: None,
                },
            )
            .await
        })
    };
    tokio::time::timeout(Duration::from_secs(2), async {
        while sql.metrics_snapshot().scoped_active_requests == 0 {
            tokio::task::yield_now().await;
        }
        cancel_grant.revoke("client cancelled");
        assert!(matches!(h.await.unwrap(), Err(EngineError::Cancelled)));
    })
    .await
    .unwrap();
    let cancel_ops = cancel_sink.sql.lock().clone();
    assert_eq!(cancel_ops.len(), 2);
    assert_eq!(cancel_ops[1].1.outcome, SqlOpOutcome::Cancelled);

    // 8. SSRF-blocked outbound fetch records fetch error without leaking URL
    let ssrf_sink = Arc::new(RecordingSink::default());
    let ssrf_grant = InvocationGrant::scoped(
        GrantSpec {
            project_id: "proj-ssrf".into(),
            allow_outbound_fetch: true,
            max_subrequests: 5,
            ..Default::default()
        },
        CallScope {
            initiator_project_id: Some(Arc::from("proj-ssrf")),
            usage_sink: Some(ssrf_sink.clone()),
            ..Default::default()
        },
    );
    assert!(matches!(
        host.invoke(
            &ssrf_grant,
            HostOpRequest::Fetch {
                request: HttpRequest::get("http://127.0.0.1/secret-metadata"),
                redirect_manual: true,
            },
        )
        .await,
        Err(EngineError::SsrfBlocked { .. })
    ));
    let ssrf_fetch = ssrf_sink.fetch.lock().clone();
    assert_eq!(ssrf_fetch.len(), 1);
    assert!(!ssrf_fetch[0].1.ok);

    // 9. Wide SQL response (2,000 rows + BLOB column) accounts rows and output bytes cleanly
    let wide_sink = Arc::new(RecordingSink::default());
    let wide_grant = InvocationGrant::scoped(
        GrantSpec {
            project_id: "proj-wide".into(),
            db_namespace: "app_proj-wide".into(),
            allowed_bindings: vec!["DATABASE".into()],
            ..Default::default()
        },
        CallScope {
            initiator_project_id: Some(Arc::from("proj-wide")),
            usage_sink: Some(wide_sink.clone()),
            ..Default::default()
        },
    );
    host.invoke(
        &wide_grant,
        HostOpRequest::DbQuery {
            sql: "WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x < 2000) \
                  SELECT x, 'col-a-' || x, 'col-b-' || x, zeroblob(64) FROM seq"
                .into(),
            params: vec![],
            namespace: None,
        },
    )
    .await
    .unwrap();
    let wide_ops = wide_sink.sql.lock().clone();
    assert_eq!(wide_ops.len(), 1);
    assert_eq!(wide_ops[0].1.outcome, SqlOpOutcome::Ok);
    assert_eq!(wide_ops[0].1.rows_read, 2_000);
    assert!(
        wide_ops[0].1.output_bytes >= 2_000 * 64,
        "wide SQL output_bytes too small: {}",
        wide_ops[0].1.output_bytes
    );
}
