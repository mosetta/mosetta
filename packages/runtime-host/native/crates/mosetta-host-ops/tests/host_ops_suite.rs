use mosetta_host_api::{
    EngineError, GrantSpec, HostOpRequest, HostOpResponse, HostOps, HttpRequest, InvocationGrant,
    SqlMigration, SqlStatement,
};
use mosetta_host_ops::{RealHostOps, RealHostOpsConfig};
use mosetta_sql::{SqlEngine, SqlEngineConfig, SyncMode};
use mosetta_storage::{ObjectStore, ObjectStoreConfig, StorageLayout};
use serde_json::json;
use std::net::IpAddr;
use std::sync::Arc;
use tempfile::TempDir;

#[tokio::test]
async fn real_host_ops_sql_storage_secrets_and_ssrf_without_v8() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(
        SqlEngineConfig::new(dir.path().join("sql")).with_sync_mode(SyncMode::Normal),
    )
    .unwrap();
    let storage = ObjectStore::open(
        ObjectStoreConfig::new(dir.path().join("store")).with_layout(StorageLayout::Digest),
    )
    .unwrap();

    // Inject custom DNS lookup that resolves `rebind.example` to private IP `100.64.0.42` (CGNAT)
    let cfg = RealHostOpsConfig {
        custom_dns_lookup: Some(Arc::new(|host| {
            if host == "rebind.example" {
                Ok(vec!["100.64.0.42".parse::<IpAddr>().unwrap()])
            } else if host == "rebind-v6.example" {
                Ok(vec!["fe80::1".parse::<IpAddr>().unwrap()])
            } else {
                Ok(vec!["127.0.0.1".parse::<IpAddr>().unwrap()])
            }
        })),
        ..RealHostOpsConfig::default()
    };

    let host = RealHostOps::new(sql, storage, cfg).unwrap();
    host.set_secret("proj-a", "API_TOKEN", "secret-a");
    host.set_secret("proj-b", "API_TOKEN", "secret-b");

    let grant_a = InvocationGrant::for_project("proj-a", 10);
    let grant_b = InvocationGrant::for_project("proj-b", 10);

    // 1. Secrets isolation per project
    let sec_a = host
        .invoke(
            &grant_a,
            HostOpRequest::SecretGet {
                name: "API_TOKEN".into(),
            },
        )
        .await
        .unwrap();
    assert_eq!(sec_a, HostOpResponse::Json(json!("secret-a")));
    let sec_b = host
        .invoke(
            &grant_b,
            HostOpRequest::SecretGet {
                name: "API_TOKEN".into(),
            },
        )
        .await
        .unwrap();
    assert_eq!(sec_b, HostOpResponse::Json(json!("secret-b")));

    // 2. SQL migrate + batch + query on real SQLite
    let mig = host
        .invoke(
            &grant_a,
            HostOpRequest::DbMigrate {
                migrations: vec![SqlMigration {
                    name: "v1".into(),
                    sql: "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)".into(),
                }],
                namespace: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(mig, HostOpResponse::Json(json!(["v1"])));

    let batch = host
        .invoke(
            &grant_a,
            HostOpRequest::DbBatch {
                statements: vec![
                    SqlStatement {
                        sql: "INSERT INTO notes VALUES (?, ?)".into(),
                        params: vec![json!(1), json!("hello")],
                    },
                    SqlStatement {
                        sql: "INSERT INTO notes VALUES (?, ?)".into(),
                        params: vec![json!(2), json!("world")],
                    },
                ],
                namespace: None,
            },
        )
        .await
        .unwrap();
    assert!(matches!(batch, HostOpResponse::Json(v) if v.as_array().unwrap().len() == 2));

    let q = host
        .invoke(
            &grant_a,
            HostOpRequest::DbQuery {
                sql: "SELECT id, body FROM notes ORDER BY id".into(),
                params: vec![],
                namespace: None,
            },
        )
        .await
        .unwrap();
    match q {
        HostOpResponse::Json(v) => {
            assert_eq!(v["columns"], json!(["id", "body"]));
            assert_eq!(v["rows"], json!([[1, "hello"], [2, "world"]]));
        }
        other => panic!("unexpected query response: {other:?}"),
    }

    // 3. Object store put/head/get/list/delete
    let put = host
        .invoke(
            &grant_a,
            HostOpRequest::StorePut {
                bucket: None,
                key: "files/doc.txt".into(),
                body: b"mosetta-storage".to_vec(),
                content_type: Some("text/plain".into()),
                if_match: None,
                if_none_match: None,
                cache_control: None,
            },
        )
        .await
        .unwrap();
    assert!(matches!(put, HostOpResponse::Json(v) if v["ok"] == true && v["size"] == 15));

    let head = host
        .invoke(
            &grant_a,
            HostOpRequest::StoreHead {
                bucket: None,
                key: "files/doc.txt".into(),
            },
        )
        .await
        .unwrap();
    assert!(matches!(head, HostOpResponse::Json(v) if v["found"] == true && v["size"] == 15));

    let get = host
        .invoke(
            &grant_a,
            HostOpRequest::StoreGet {
                bucket: None,
                key: "files/doc.txt".into(),
            },
        )
        .await
        .unwrap();
    assert!(matches!(get, HostOpResponse::Json(v) if v["found"] == true && v["body"] == "mosetta-storage"));

    let list = host
        .invoke(
            &grant_a,
            HostOpRequest::StoreList {
                bucket: None,
                prefix: "files/".into(),
                limit: 10,
            },
        )
        .await
        .unwrap();
    assert!(matches!(list, HostOpResponse::Json(v) if v["items"].as_array().unwrap().len() == 1));

    let del = host
        .invoke(
            &grant_a,
            HostOpRequest::StoreDelete {
                bucket: None,
                key: "files/doc.txt".into(),
            },
        )
        .await
        .unwrap();
    assert_eq!(del, HostOpResponse::Json(json!({ "deleted": true })));

    // 4. SSRF protection: pre-DNS trailing dot & post-DNS CGNAT/IPv6 link-local rebinding blocked!
    let ssrf_literal = host
        .invoke(
            &grant_a,
            HostOpRequest::Fetch {
                request: HttpRequest::get("http://localhost./admin"),
                redirect_manual: true,
            },
        )
        .await;
    assert!(matches!(ssrf_literal, Err(EngineError::SsrfBlocked { .. })));

    let ssrf_dns_cgnat = host
        .invoke(
            &grant_a,
            HostOpRequest::Fetch {
                request: HttpRequest::get("http://rebind.example/secret"),
                redirect_manual: true,
            },
        )
        .await;
    assert!(
        matches!(ssrf_dns_cgnat, Err(EngineError::SsrfBlocked { .. })),
        "expected SsrfBlocked for DNS->CGNAT, got {ssrf_dns_cgnat:?}"
    );

    let ssrf_dns_fe80 = host
        .invoke(
            &grant_a,
            HostOpRequest::Fetch {
                request: HttpRequest::get("http://rebind-v6.example/secret"),
                redirect_manual: true,
            },
        )
        .await;
    assert!(
        matches!(ssrf_dns_fe80, Err(EngineError::SsrfBlocked { .. })),
        "expected SsrfBlocked for DNS->fe80::1, got {ssrf_dns_fe80:?}"
    );

    // 5. Revoked grant rejects all ops immediately
    let restricted = InvocationGrant::new(GrantSpec {
        allowed_bindings: vec!["SECRETS".into()],
        ..GrantSpec::default()
    });
    let denied = host
        .invoke(
            &restricted,
            HostOpRequest::DbQuery {
                sql: "SELECT 1".into(),
                params: vec![],
                namespace: None,
            },
        )
        .await;
    assert!(matches!(denied, Err(EngineError::CapabilityRevoked { .. })));
}

mod sql_scope {
    use super::*;
    use std::time::Duration;

    fn host() -> (TempDir, Arc<SqlEngine>, Arc<RealHostOps>) {
        let dir = TempDir::new().unwrap();
        let sql = SqlEngine::open_primary(
            SqlEngineConfig::new(dir.path().join("sql")).with_readers_per_db(1),
        )
        .unwrap();
        let store = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
        let host = RealHostOps::new(sql.clone(), store, RealHostOpsConfig::default()).unwrap();
        (dir, sql, host)
    }

    fn grant(binding: &str) -> Arc<InvocationGrant> {
        InvocationGrant::new(GrantSpec {
            project_id: "a".into(),
            db_namespace: "app-a".into(),
            allowed_bindings: vec![binding.into()],
            ..Default::default()
        })
    }
    fn query(sql: &str, ns: Option<&str>) -> HostOpRequest {
        HostOpRequest::DbQuery {
            sql: sql.into(),
            params: vec![],
            namespace: ns.map(String::from),
        }
    }
    fn batch(stmts: &[&str], ns: Option<&str>) -> HostOpRequest {
        HostOpRequest::DbBatch {
            statements: stmts
                .iter()
                .map(|sql| SqlStatement {
                    sql: (*sql).into(),
                    params: vec![],
                })
                .collect(),
            namespace: ns.map(String::from),
        }
    }
    fn migration(ns: Option<&str>) -> HostOpRequest {
        HostOpRequest::DbMigrate {
            migrations: vec![SqlMigration {
                name: "001".into(),
                sql: "CREATE TABLE records(value TEXT)".into(),
            }],
            namespace: ns.map(String::from),
        }
    }

    #[tokio::test]
    async fn roles_and_namespace_overrides_checked_before_open() {
        let (_dir, sql, host) = host();
        for guest in [
            InvocationGrant::for_project("sys:fake", 5),
            InvocationGrant::for_project("a", 5),
            grant("STORE"),
        ] {
            for ns in ["app-b", "registry", "default", "internal-a"] {
                for op in [
                    query("SELECT 1", Some(ns)),
                    batch(&["SELECT 1"], Some(ns)),
                    migration(Some(ns)),
                ] {
                    assert!(matches!(
                        host.invoke(&guest, op).await,
                        Err(EngineError::CapabilityRevoked { .. })
                    ));
                }
            }
        }
        let wrong = InvocationGrant::new(GrantSpec {
            project_id: "a".into(),
            db_namespace: "app_b".into(),
            ..Default::default()
        });
        assert!(host.invoke(&wrong, query("SELECT 1", None)).await.is_err());
        for op in [
            query("SELECT 1", None),
            batch(&["SELECT 1"], None),
            migration(None),
        ] {
            assert!(host.invoke(&grant("STORE"), op).await.is_err());
        }
        assert!(sql.open_namespaces().is_empty());
        let trusted = InvocationGrant::new_system(GrantSpec::default());
        host.invoke(&trusted, migration(Some("app-b")))
            .await
            .unwrap();
        host.invoke(
            &trusted,
            batch(&["INSERT INTO records VALUES('B')"], Some("app_b")),
        )
        .await
        .unwrap();
        let v = host
            .invoke(&trusted, query("SELECT * FROM records", Some("app-b")))
            .await
            .unwrap();
        assert!(matches!(v,HostOpResponse::Json(r) if r["rows"]==json!([["B"]])));
        assert_eq!(sql.open_namespaces(), vec!["app_b"]);
    }

    #[tokio::test]
    async fn read_write_and_migration_permissions_follow_the_current_grant() {
        let (_dir, sql, host) = host();
        let read = grant("DATABASE_READ");
        let write = grant("DATABASE_WRITE");
        let migrate = grant("DATABASE_MIGRATE");
        for g in [&read, &write] {
            assert!(host.invoke(g, migration(None)).await.is_err());
        }
        assert!(
            host.invoke(&migrate, query("SELECT 1", None))
                .await
                .is_err()
        );
        assert!(
            host.invoke(&migrate, batch(&["SELECT 1"], None))
                .await
                .is_err()
        );
        assert!(sql.open_namespaces().is_empty());
        assert_eq!(
            host.invoke(&migrate, migration(None)).await.unwrap(),
            HostOpResponse::Json(json!(["001"]))
        );
        let insert = "INSERT INTO records VALUES('A')";
        host.invoke(&write, query(insert, None)).await.unwrap();
        assert!(host.invoke(&read, query(insert, None)).await.is_err());
        assert!(
            host.invoke(&read, batch(&["SELECT 1", insert], None))
                .await
                .is_err()
        );
        assert!(
            host.invoke(
                &write,
                batch(&[insert, "DELETE FROM _mosetta_migrations", insert], None)
            )
            .await
            .is_err()
        );
        let read_all = "SELECT * FROM records";
        let q = host.invoke(&read, query(read_all, None)).await.unwrap();
        assert!(matches!(q,HostOpResponse::Json(r) if r["rows"]==json!([["A"]])));
        let q = host.invoke(&read, batch(&[read_all], None)).await.unwrap();
        assert!(matches!(q,HostOpResponse::Json(r) if r[0]["rows"]==json!([["A"]])));
        let err = host
            .invoke(
                &read,
                HostOpRequest::DbQuery {
                    sql: "SELECT ? FROM sensitive_table_name".into(),
                    params: vec![json!("sensitive_value")],
                    namespace: None,
                },
            )
            .await
            .unwrap_err();
        let err = format!("{err:?}");
        assert!(!err.contains("sensitive") && !err.contains("SELECT") && !err.contains(".sqlite"));
    }

    #[tokio::test]
    async fn revocation_cancels_in_flight_reader_and_next_grant_recovers() {
        let (_dir, sql, host) = host();
        let grant = InvocationGrant::for_project("a", 5);
        host.invoke(&grant, query("SELECT 1", None)).await.unwrap();
        let active = {
            let host = host.clone();
            let grant = grant.clone();
            tokio::spawn(async move {
                host.invoke(&grant,query("WITH RECURSIVE t(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM t WHERE i < 50000000) SELECT sum(i) FROM t",None)).await
            })
        };
        tokio::time::timeout(Duration::from_secs(2), async {
            while sql.metrics_snapshot().scoped_active_requests == 0 {
                tokio::task::yield_now().await;
            }
            grant.revoke("request ended");
            assert!(matches!(active.await.unwrap(), Err(EngineError::Cancelled)));
            assert!(host.invoke(&grant, query("SELECT 1", None)).await.is_err());
            let next = InvocationGrant::for_project("a", 5);
            host.invoke(&next, query("SELECT 1", None)).await.unwrap();
        })
        .await
        .unwrap();
        let m = sql.metrics_snapshot();
        assert_eq!(m.scoped_cancellations, 1);
        assert_eq!(m.scoped_active_bytes, 0);
        assert_eq!(m.scoped_active_requests, 0);
    }
}
