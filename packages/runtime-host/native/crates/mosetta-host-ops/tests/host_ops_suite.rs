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
