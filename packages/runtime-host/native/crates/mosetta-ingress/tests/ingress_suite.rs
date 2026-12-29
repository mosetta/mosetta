use mosetta_host_api::{
    ExecutionLimits, HostOps, HttpResponseData, InvocationRequest, JsEngine, MockEngine,
    MockHostOps, ModuleGraph,
};
use mosetta_ingress::{
    CLUSTER_EVENTS_PATH, ClusterBusConfig, ClusterEvent, ClusterEventBus, EdgeCacheConfig,
    HEADER_CLUSTER_NODE, HEADER_CLUSTER_NONCE, HEADER_CLUSTER_SIG, HEADER_CLUSTER_TS,
    IngressConfig, IngressServer, IngressState, RateLimitConfig, RouteRateLimit,
    StaticModuleResolver, SystemRole,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig, SqlValue};
use mosetta_storage::sigv4::{SIGV4_DEFAULT_REGION, sha256_hex, sign_request};
use mosetta_storage::{
    ObjectStore, ObjectStoreConfig, PutOptions, S3Credentials, S3GatewayConfig, SqlMutableObjects,
    WriteMutableObject,
};
use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tempfile::TempDir;

const TEST_ACCESS_KEY: &str = "AKIASTAGE3TESTKEY";
const TEST_SECRET_KEY: &str = "super-secret-stage3-s3-signing-key";
const TEST_CLUSTER_SECRET: &str = "cluster-shared-secret-at-least-32-chars-long";

async fn init_registry_schema(sql: &SqlEngine) {
    let stmts = [
        "CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            subdomain TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL,
            mode TEXT NOT NULL,
            ready INTEGER NOT NULL DEFAULT 1
        )",
        "CREATE TABLE IF NOT EXISTS project_domains (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            domain TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL
        )",
    ];
    for s in stmts {
        sql.query_prepared("registry", PreparedSql::new(s, vec![]), QueryPriority::High)
            .await
            .unwrap();
    }
}

async fn insert_project(
    sql: &SqlEngine,
    id: &str,
    subdomain: &str,
    status: &str,
    mode: &str,
    ready: i64,
) {
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "INSERT OR REPLACE INTO projects (id, subdomain, status, mode, ready) VALUES (?, ?, ?, ?, ?)",
            vec![
                SqlValue::Text(id.into()),
                SqlValue::Text(subdomain.into()),
                SqlValue::Text(status.into()),
                SqlValue::Text(mode.into()),
                SqlValue::Integer(ready),
            ],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
}

async fn insert_custom_domain(sql: &SqlEngine, id: &str, project_id: &str, domain: &str, status: &str) {
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "INSERT OR REPLACE INTO project_domains (id, project_id, domain, status) VALUES (?, ?, ?, ?)",
            vec![
                SqlValue::Text(id.into()),
                SqlValue::Text(project_id.into()),
                SqlValue::Text(domain.into()),
                SqlValue::Text(status.into()),
            ],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
}

fn test_ingress_config() -> IngressConfig {
    IngressConfig {
        platform_domain: "mosetta.link".into(),
        projects_domain: "sites.mosetta.link".into(),
        s3_gateway: Some(S3GatewayConfig::new(S3Credentials {
            access_key_id: TEST_ACCESS_KEY.into(),
            secret_access_key: TEST_SECRET_KEY.into(),
        })),
        rate_limit: RateLimitConfig {
            enabled: false,
            ..RateLimitConfig::default()
        },
        ..IngressConfig::default()
    }
}

#[tokio::test]
async fn public_static_code_cdn_and_s3_bypass_v8_completely() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    init_registry_schema(&sql).await;

    // Seed mutable pointer in `vps_mutable_objects` AND a stale shadow copy on disk to prove
    // SQL takes strict precedence and stale shadows are never exposed!
    let mutables = SqlMutableObjects::new(sql.clone(), "registry");
    let written = mutables
        .write(
            "code",
            "projects/demo/index.json",
            WriteMutableObject {
                body: Some(br#"{"version":"sql-fresh"}"#.to_vec()),
                content_type: Some("application/json".into()),
                cache_control: Some("no-cache".into()),
                ..WriteMutableObject::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
    let sql_etag = written.etag.unwrap();
    storage
        .put_bytes(
            "code",
            "projects/demo/index.json",
            br#"{"version":"disk-stale"}"#,
            PutOptions::default(),
        )
        .await
        .unwrap();

    // Seed immutable JS artifact in `code` and media asset in `cdn`
    let js_bytes = b"export const answer = 42; // immutable bundle artifact";
    let js_meta = storage
        .put_bytes(
            "code",
            "projects/demo/assets/app.v1.js",
            js_bytes,
            PutOptions {
                content_type: Some("application/javascript".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();
    storage
        .put_bytes(
            "cdn",
            "media/logo.txt",
            b"mosetta-cdn-logo",
            PutOptions {
                content_type: Some("text/plain".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();

    let mock_engine = Arc::new(MockEngine::new());
    let orch = Orchestrator::new(
        mock_engine.clone(),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let resolver = StaticModuleResolver::new();
    let state = IngressState::new(
        test_ingress_config(),
        sql.clone(),
        storage.clone(),
        orch.clone(),
        resolver,
    );
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();
    let base = format!("http://{}", server.public_addr);
    let client = reqwest::Client::new();

    // 1. OPTIONS preflight on code.*, cdn.*, s3.* -> instant 204 + CORS
    for host in ["code.mosetta.link", "cdn.mosetta.link", "s3.mosetta.link"] {
        let resp = client
            .request(reqwest::Method::OPTIONS, format!("{base}/projects/demo/index.json"))
            .header("host", host)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 204, "OPTIONS failed for {host}");
        assert_eq!(
            resp.headers().get("access-control-allow-origin").unwrap(),
            "*"
        );
    }

    // 2. GET mutable `code.*/projects/demo/index.json` -> served from SQL (`sql-fresh`) + ETag
    let resp = client
        .get(format!("{base}/projects/demo/index.json"))
        .header("host", "code.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers().get("etag").unwrap(), sql_etag.as_str());
    assert_eq!(resp.headers().get("cache-control").unwrap(), "no-cache");
    assert_eq!(resp.text().await.unwrap(), r#"{"version":"sql-fresh"}"#);

    // Conditional `If-None-Match` -> 304 Not Modified
    let resp_304 = client
        .get(format!("{base}/projects/demo/index.json"))
        .header("host", "code.mosetta.link")
        .header("if-none-match", &sql_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_304.status(), 304);

    // 3. GET immutable `.js` artifact on `code.*` -> 200 + immutable Cache-Control + Range/206 + 416 + 304
    let resp_js = client
        .get(format!("{base}/projects/demo/assets/app.v1.js"))
        .header("host", "code.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_js.status(), 200);
    assert_eq!(
        resp_js.headers().get("cache-control").unwrap(),
        "public, max-age=31536000, immutable"
    );
    assert_eq!(resp_js.headers().get("etag").unwrap(), js_meta.etag.as_str());
    assert_eq!(resp_js.bytes().await.unwrap().as_ref(), js_bytes);

    let resp_range = client
        .get(format!("{base}/projects/demo/assets/app.v1.js"))
        .header("host", "code.mosetta.link")
        .header("range", "bytes=0-11")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_range.status(), 206);
    assert!(resp_range.headers().contains_key("content-range"));
    assert_eq!(resp_range.bytes().await.unwrap().as_ref(), &js_bytes[0..12]);

    let resp_416 = client
        .get(format!("{base}/projects/demo/assets/app.v1.js"))
        .header("host", "code.mosetta.link")
        .header("range", "bytes=9999-10000")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_416.status(), 416);

    let resp_js_304 = client
        .get(format!("{base}/projects/demo/assets/app.v1.js"))
        .header("host", "code.mosetta.link")
        .header("if-none-match", &js_meta.etag)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_js_304.status(), 304);

    // 4. GET `cdn.*` -> 200 + immutable Cache-Control + CORS
    let resp_cdn = client
        .get(format!("{base}/media/logo.txt"))
        .header("host", "cdn.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_cdn.status(), 200);
    assert_eq!(resp_cdn.text().await.unwrap(), "mosetta-cdn-logo");

    // 5. SigV4 PUT & GET on `s3.*` (normal object + mutable SQL pointer CAS coherence)
    let creds = S3Credentials {
        access_key_id: TEST_ACCESS_KEY.into(),
        secret_access_key: TEST_SECRET_KEY.into(),
    };
    let now = SystemTime::now();
    let payload = b"hello-from-s3-sigv4";
    let payload_sha = sha256_hex(payload);
    let s3_url = "http://s3.mosetta.link/assets/hello.txt";
    let signed_put = sign_request(
        "PUT",
        s3_url,
        &creds,
        SIGV4_DEFAULT_REGION,
        &payload_sha,
        &BTreeMap::new(),
        now,
    )
    .unwrap();
    let put_resp = client
        .put(format!("{base}/assets/hello.txt"))
        .header("host", "s3.mosetta.link")
        .header("authorization", &signed_put.authorization)
        .header("x-amz-date", &signed_put.x_amz_date)
        .header("x-amz-content-sha256", &signed_put.x_amz_content_sha256)
        .body(payload.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(put_resp.status(), 200);

    let empty_sha = sha256_hex(b"");
    let signed_get = sign_request(
        "GET",
        s3_url,
        &creds,
        SIGV4_DEFAULT_REGION,
        &empty_sha,
        &BTreeMap::new(),
        now,
    )
    .unwrap();
    let get_resp = client
        .get(format!("{base}/assets/hello.txt"))
        .header("host", "s3.mosetta.link")
        .header("authorization", &signed_get.authorization)
        .header("x-amz-date", &signed_get.x_amz_date)
        .header("x-amz-content-sha256", &signed_get.x_amz_content_sha256)
        .send()
        .await
        .unwrap();
    assert_eq!(get_resp.status(), 200);
    assert_eq!(get_resp.bytes().await.unwrap().as_ref(), payload);

    // SigV4 PUT to mutable pointer `code/projects/demo/index.json` with wrong If-Match -> 412,
    // then right If-Match -> 200 and immediately visible on `code.*`!
    let mut_url = "http://s3.mosetta.link/code/projects/demo/index.json";
    let next_body = br#"{"version":"sql-v2"}"#;
    let next_sha = sha256_hex(next_body);
    let mut bad_extra = BTreeMap::new();
    bad_extra.insert("if-match".into(), "\"wrong-etag\"".into());
    let signed_bad = sign_request(
        "PUT",
        mut_url,
        &creds,
        SIGV4_DEFAULT_REGION,
        &next_sha,
        &bad_extra,
        now,
    )
    .unwrap();
    let bad_resp = client
        .put(format!("{base}/code/projects/demo/index.json"))
        .header("host", "s3.mosetta.link")
        .header("if-match", "\"wrong-etag\"")
        .header("authorization", &signed_bad.authorization)
        .header("x-amz-date", &signed_bad.x_amz_date)
        .header("x-amz-content-sha256", &signed_bad.x_amz_content_sha256)
        .body(next_body.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), 412);

    let mut ok_extra = BTreeMap::new();
    ok_extra.insert("if-match".into(), sql_etag.clone());
    let signed_ok = sign_request(
        "PUT",
        mut_url,
        &creds,
        SIGV4_DEFAULT_REGION,
        &next_sha,
        &ok_extra,
        now,
    )
    .unwrap();
    let ok_resp = client
        .put(format!("{base}/code/projects/demo/index.json"))
        .header("host", "s3.mosetta.link")
        .header("if-match", &sql_etag)
        .header("authorization", &signed_ok.authorization)
        .header("x-amz-date", &signed_ok.x_amz_date)
        .header("x-amz-content-sha256", &signed_ok.x_amz_content_sha256)
        .body(next_body.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(ok_resp.status(), 200);

    let after_update = client
        .get(format!("{base}/projects/demo/index.json"))
        .header("host", "code.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(after_update.status(), 200);
    assert_eq!(after_update.text().await.unwrap(), r#"{"version":"sql-v2"}"#);

    // CRITICAL INVARIANT: ZERO JS engine / V8 invocations occurred across all static/CDN/S3 traffic!
    assert_eq!(
        mock_engine.stats().total_invocations,
        0,
        "static/CDN/S3 requests must NEVER invoke the JS engine"
    );

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn perimeter_blocks_internal_paths_and_sets_security_headers() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    init_registry_schema(&sql).await;

    let orch = Orchestrator::new(
        Arc::new(MockEngine::new()),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let resolver = StaticModuleResolver::new();
    resolver.register_system(
        SystemRole::Platform,
        Arc::new(ModuleGraph::single_esm("sys:platform", 1, "index.mjs", "export default {}")),
        ExecutionLimits::default(),
    );

    let state = IngressState::new(
        test_ingress_config(),
        sql.clone(),
        storage,
        orch.clone(),
        resolver,
    );
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();
    let base = format!("http://{}", server.public_addr);
    let client = reqwest::Client::new();

    for blocked_403 in [
        "/__mosetta_vps_tls_ask__?domain=mosetta.link",
        "/__mosetta_vps_tls_ask__/probe",
        "/__mosetta_vps_cap__/db",
        "/__mosetta_vps_cluster__/events",
        "/internal/metrics",
        "/bootstrap/owner",
    ] {
        let resp = client
            .get(format!("{base}{blocked_403}"))
            .header("host", "platform.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 403, "expected 403 on {blocked_403}");
        assert_eq!(resp.headers().get("x-content-type-options").unwrap(), "nosniff");
        assert!(resp.headers().get("x-frame-options").is_none());
        assert!(resp.headers().get("server").is_none());
    }

    for gone_410 in ["/setup", "/setup/wizard"] {
        let resp = client
            .get(format!("{base}{gone_410}"))
            .header("host", "platform.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 410, "expected 410 on {gone_410}");
    }

    // Normal platform route receives baseline security headers WITHOUT X-Frame-Options: DENY
    let ok = client
        .get(format!("{base}/dashboard"))
        .header("host", "platform.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(ok.status(), 200);
    assert_eq!(ok.headers().get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(
        ok.headers().get("referrer-policy").unwrap(),
        "strict-origin-when-cross-origin"
    );
    assert!(ok.headers().get("server").is_none());
    assert!(
        ok.headers().get("x-frame-options").is_none(),
        "X-Frame-Options must not be set (breaks visual editor iframe)"
    );

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn tls_ask_internal_listener_is_fail_closed() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    init_registry_schema(&sql).await;

    insert_project(&sql, "p-active", "shop", "active", "shared", 1).await;
    insert_project(&sql, "p-suspended", "paused", "suspended", "shared", 1).await;
    insert_project(&sql, "p-unready", "booting", "active", "shared", 0).await;
    insert_custom_domain(&sql, "d1", "p-active", "shop.example.com", "verified").await;
    insert_custom_domain(&sql, "d2", "p-active", "pending.example.com", "pending").await;

    let orch = Orchestrator::new(
        Arc::new(MockEngine::new()),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let state = IngressState::new(
        test_ingress_config(),
        sql.clone(),
        storage,
        orch.clone(),
        StaticModuleResolver::new(),
    );
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();
    let internal = format!("http://{}", server.internal_addr);
    let client = reqwest::Client::new();

    // Approved system hosts + active project subdomain + verified custom domain -> 200 + no-store
    for allowed in [
        "mosetta.link",
        "platform.mosetta.link",
        "auth.mosetta.link",
        "api.mosetta.link",
        "code.mosetta.link",
        "cdn.mosetta.link",
        "s3.mosetta.link",
        "shop.sites.mosetta.link",
        "shop.example.com",
    ] {
        let resp = client
            .get(format!("{internal}/__mosetta_vps_tls_ask__?domain={allowed}"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "expected 200 for {allowed}");
        assert_eq!(resp.headers().get("cache-control").unwrap(), "no-store");
    }

    // Fail-closed denials -> 403
    for denied in [
        "unknown.sites.mosetta.link",
        "paused.sites.mosetta.link",
        "booting.sites.mosetta.link",
        "pending.example.com",
        "evil.attacker.com",
    ] {
        let resp = client
            .get(format!("{internal}/__mosetta_vps_tls_ask__?domain={denied}"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 403, "expected 403 for {denied}");
        assert_eq!(resp.headers().get("cache-control").unwrap(), "no-store");
    }

    // Defense-in-depth: proxy headers on internal tls_ask must always be rejected (403)
    let spoofed = client
        .get(format!("{internal}/__mosetta_vps_tls_ask__?domain=mosetta.link"))
        .header("x-forwarded-for", "1.2.3.4")
        .send()
        .await
        .unwrap();
    assert_eq!(spoofed.status(), 403);

    // Health endpoint returns structured JSON
    let health = client
        .get(format!("{internal}/__mosetta_vps_health__"))
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), 200);
    let health_bytes = health.bytes().await.unwrap();
    let health_json: serde_json::Value = serde_json::from_slice(&health_bytes).unwrap();
    assert_eq!(health_json["ok"], true);
    assert!(health_json["orchestrator"].is_object());
    assert!(health_json["sql"].is_object());

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn edge_html_cache_hits_bypasses_and_invalidates_via_cluster_bus() {
    let dir = TempDir::new().unwrap();
    // Shared SQL registry backing both nodes (simulating primary + replicated registry)
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    init_registry_schema(&sql).await;
    insert_project(&sql, "p-blog", "blog", "active", "shared", 1).await;

    let store1 = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store1"))).unwrap();
    let store2 = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store2"))).unwrap();

    let node2_counter = Arc::new(AtomicUsize::new(0));
    let c2 = node2_counter.clone();
    let engine2 = Arc::new(MockEngine::with_handler(Arc::new(
        move |req: &InvocationRequest, _host: &Arc<dyn HostOps>| {
            let count = c2.fetch_add(1, Ordering::SeqCst) + 1;
            let req_url = req.request.url.clone();
            Box::pin(async move {
                let path = url::Url::parse(&req_url)
                    .map(|u| u.path().to_string())
                    .unwrap_or_else(|_| "/".into());

                let (status, headers, body) = match path.as_str() {
                    "/private" => (
                        200,
                        vec![
                            ("content-type".into(), "text/html".into()),
                            ("cache-control".into(), "private, max-age=60".into()),
                        ],
                        format!("<h1>private-{count}</h1>"),
                    ),
                    "/no-store" => (
                        200,
                        vec![
                            ("content-type".into(), "text/html".into()),
                            ("cache-control".into(), "no-store".into()),
                        ],
                        format!("<h1>nostore-{count}</h1>"),
                    ),
                    "/set-cookie" => (
                        200,
                        vec![
                            ("content-type".into(), "text/html".into()),
                            ("set-cookie".into(), "sid=abc; HttpOnly".into()),
                            ("cache-control".into(), "public, max-age=60".into()),
                        ],
                        format!("<h1>cookie-{count}</h1>"),
                    ),
                    "/redirect" => (
                        302,
                        vec![
                            ("location".into(), "/elsewhere".into()),
                            ("content-type".into(), "text/html".into()),
                        ],
                        String::new(),
                    ),
                    "/degraded" => (
                        200,
                        vec![
                            ("content-type".into(), "text/html".into()),
                            ("x-mosetta-degraded".into(), "1".into()),
                        ],
                        format!("<h1>degraded-{count}</h1>"),
                    ),
                    "/vary-star" => (
                        200,
                        vec![
                            ("content-type".into(), "text/html".into()),
                            ("vary".into(), "*".into()),
                        ],
                        format!("<h1>vary-{count}</h1>"),
                    ),
                    _ => (
                        200,
                        vec![
                            ("content-type".into(), "text/html; charset=utf-8".into()),
                            ("cache-control".into(), "public, max-age=120".into()),
                        ],
                        format!("<h1>hello-render-{count}</h1>"),
                    ),
                };

                Ok(HttpResponseData {
                    status,
                    headers,
                    body: body.into_bytes(),
                })
            })
        },
    )));

    let orch1 = Orchestrator::new(
        Arc::new(MockEngine::new()),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let orch2 = Orchestrator::new(
        engine2,
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let resolver2 = StaticModuleResolver::new();
    resolver2.register_project(
        "p-blog",
        "blog",
        Arc::new(ModuleGraph::single_esm("prj:p-blog:blog", 1, "index.mjs", "export default {}")),
        ExecutionLimits::default(),
    );

    // Start node-2 first so node-1 knows node-2's internal address
    let mut cfg2 = test_ingress_config();
    cfg2.edge_cache = EdgeCacheConfig {
        enabled: true,
        ..EdgeCacheConfig::default()
    };
    cfg2.cluster = ClusterBusConfig {
        node_id: "node-2".into(),
        shared_secret: Some(TEST_CLUSTER_SECRET.into()),
        peers: vec![],
        ..ClusterBusConfig::default()
    };
    let state2 = IngressState::new(cfg2, sql.clone(), store2, orch2.clone(), resolver2);
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let node2 = IngressServer::bind(bind, bind, state2).await.unwrap();

    // Start node-1 pointing to node-2 as its cluster peer
    let mut cfg1 = test_ingress_config();
    cfg1.cluster = ClusterBusConfig {
        node_id: "node-1".into(),
        shared_secret: Some(TEST_CLUSTER_SECRET.into()),
        peers: vec![format!("http://{}", node2.internal_addr)],
        ..ClusterBusConfig::default()
    };
    let state1 = IngressState::new(
        cfg1,
        sql.clone(),
        store1,
        orch1.clone(),
        StaticModuleResolver::new(),
    );
    let node1 = IngressServer::bind(bind, bind, state1).await.unwrap();

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let pub2 = format!("http://{}", node2.public_addr);
    let int2 = format!("http://{}", node2.internal_addr);

    // 1. Public GET -> MISS -> HIT (zero second render) -> conditional 304
    let r1 = client
        .get(format!("{pub2}/post-1"))
        .header("host", "blog.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 200);
    assert_eq!(r1.headers().get("x-mosetta-edge-cache").unwrap(), "MISS");
    let body1 = r1.text().await.unwrap();
    assert_eq!(body1, "<h1>hello-render-1</h1>");

    let r2 = client
        .get(format!("{pub2}/post-1"))
        .header("host", "blog.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 200);
    assert_eq!(r2.headers().get("x-mosetta-edge-cache").unwrap(), "HIT");
    assert!(r2.headers().contains_key("age"));
    let cached_etag = r2.headers().get("etag").unwrap().to_str().unwrap().to_string();
    assert_eq!(r2.text().await.unwrap(), body1);
    assert_eq!(node2_counter.load(Ordering::SeqCst), 1);

    let r304 = client
        .get(format!("{pub2}/post-1"))
        .header("host", "blog.sites.mosetta.link")
        .header("if-none-match", &cached_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(r304.status(), 304);
    assert_eq!(r304.headers().get("x-mosetta-edge-cache").unwrap(), "HIT");

    // 2. Strict bypass cases (Cookie, Authorization, private, no-store, Set-Cookie, 302, degraded, Vary: *)
    let r_cookie = client
        .get(format!("{pub2}/post-1"))
        .header("host", "blog.sites.mosetta.link")
        .header("cookie", "session=xyz")
        .send()
        .await
        .unwrap();
    assert_eq!(r_cookie.headers().get("x-mosetta-edge-cache").unwrap(), "BYPASS");

    for (path, expected_status) in [
        ("/private", 200),
        ("/no-store", 200),
        ("/set-cookie", 200),
        ("/redirect", 302),
        ("/degraded", 200),
        ("/vary-star", 200),
    ] {
        let a = client
            .get(format!("{pub2}{path}"))
            .header("host", "blog.sites.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(a.status(), expected_status);
        assert_eq!(
            a.headers().get("x-mosetta-edge-cache").unwrap(),
            "BYPASS",
            "path {path} must bypass edge cache"
        );
    }

    // 3. Forged HMAC signature on cluster event -> 403 Forbidden
    let evt_body = serde_json::to_vec(&ClusterEvent::InvalidateProject {
        project_id: "p-blog".into(),
    })
    .unwrap();
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let forged = client
        .post(format!("{int2}{CLUSTER_EVENTS_PATH}"))
        .header(HEADER_CLUSTER_NODE, "attacker")
        .header(HEADER_CLUSTER_TS, now_secs.to_string())
        .header(HEADER_CLUSTER_NONCE, "nonce-forged-1")
        .header(HEADER_CLUSTER_SIG, "deadbeef".repeat(8))
        .body(evt_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(forged.status(), 403);

    // Valid signature accepted once (204), replayed nonce rejected (403)
    let valid_sig = ClusterEventBus::sign_payload(
        TEST_CLUSTER_SECRET,
        "node-1",
        now_secs,
        "nonce-replay-test",
        &evt_body,
    );
    let ok_evt = client
        .post(format!("{int2}{CLUSTER_EVENTS_PATH}"))
        .header(HEADER_CLUSTER_NODE, "node-1")
        .header(HEADER_CLUSTER_TS, now_secs.to_string())
        .header(HEADER_CLUSTER_NONCE, "nonce-replay-test")
        .header(HEADER_CLUSTER_SIG, &valid_sig)
        .body(evt_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(ok_evt.status(), 204);

    let replayed = client
        .post(format!("{int2}{CLUSTER_EVENTS_PATH}"))
        .header(HEADER_CLUSTER_NODE, "node-1")
        .header(HEADER_CLUSTER_TS, now_secs.to_string())
        .header(HEADER_CLUSTER_NONCE, "nonce-replay-test")
        .header(HEADER_CLUSTER_SIG, &valid_sig)
        .body(evt_body)
        .send()
        .await
        .unwrap();
    assert_eq!(replayed.status(), 403, "replayed nonce must be rejected");

    // 4. Broadcast invalidation from node-1 -> node-2 drops edge cache & registry cache immediately!
    // Re-warm cache on node-2 first
    let warm1 = client
        .get(format!("{pub2}/post-1"))
        .header("host", "blog.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(warm1.headers().get("x-mosetta-edge-cache").unwrap(), "MISS");
    let warm2 = client
        .get(format!("{pub2}/post-1"))
        .header("host", "blog.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(warm2.headers().get("x-mosetta-edge-cache").unwrap(), "HIT");

    // Suspend project in SQL and broadcast invalidation from node-1
    insert_project(&sql, "p-blog", "blog", "suspended", "shared", 1).await;
    let delivered = node1
        .state
        .broadcast_and_apply(&ClusterEvent::InvalidateProject {
            project_id: "p-blog".into(),
        })
        .await
        .unwrap();
    assert_eq!(delivered, 1);

    // Node-2 must have cleared BOTH its EdgeHtmlCache and HostRegistry cache -> now returns 404!
    let after_suspend = client
        .get(format!("{pub2}/post-1"))
        .header("host", "blog.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(
        after_suspend.status(),
        404,
        "node-2 must invalidate registry & edge cache immediately on cluster event"
    );

    node1.shutdown().await;
    node2.shutdown().await;
    orch1.shutdown().await;
    orch2.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn direct_clients_and_dynamic_handlers_share_one_socket_identity() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    init_registry_schema(&sql).await;
    let engine = MockEngine::with_handler(Arc::new(
        |req: &InvocationRequest, _host: &Arc<dyn HostOps>| {
            let headers = req.request.headers.clone();
            Box::pin(async move {
                let mut addresses = headers
                    .iter()
                    .filter(|(name, _)| {
                        matches!(
                            name.as_str(),
                            "x-real-ip" | "x-forwarded-for" | "forwarded" | "cf-connecting-ip"
                        )
                    })
                    .collect::<Vec<_>>();
                addresses.sort();
                Ok(HttpResponseData {
                    status: 200,
                    headers: vec![],
                    body: serde_json::to_vec(&addresses).unwrap(),
                })
            })
        },
    ));
    let orch = Orchestrator::new(
        Arc::new(engine),
        MockHostOps::new(),
        OrchestratorConfig::default(),
    );
    let resolver = StaticModuleResolver::new();
    resolver.register_system(
        SystemRole::Api,
        Arc::new(ModuleGraph::single_esm(
            "sys:api",
            1,
            "index.mjs",
            "export default {}",
        )),
        ExecutionLimits::default(),
    );
    let mut cfg = test_ingress_config();
    cfg.rate_limit.enabled = true;
    cfg.rate_limit.default_limit.max_requests = 1;
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), resolver);
    let bind = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();
    let client = reqwest::Client::new();
    let api = || {
        client
            .get(format!("http://{}/v1/ping", server.public_addr))
            .header("host", "api.mosetta.link")
    };
    let first = api()
        .header("x-real-ip", "192.0.2.1")
        .header("x-forwarded-for", "192.0.2.2")
        .header("cf-connecting-ip", "192.0.2.3")
        .header("forwarded", "for=192.0.2.4")
        .send()
        .await
        .unwrap();
    assert_eq!(first.status(), 200);
    let addresses: Vec<(String, String)> =
        serde_json::from_slice(&first.bytes().await.unwrap()).unwrap();
    let next = api().send().await.unwrap();
    assert_eq!(next.status(), 429);
    assert_eq!(
        addresses,
        [
            ("x-forwarded-for".into(), "127.0.0.1".into()),
            ("x-real-ip".into(), "127.0.0.1".into())
        ]
    );
    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn rate_limiter_enforces_429_with_retry_after() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    init_registry_schema(&sql).await;

    let orch = Orchestrator::new(
        Arc::new(MockEngine::new()),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let resolver = StaticModuleResolver::new();
    resolver.register_system(
        SystemRole::Api,
        Arc::new(ModuleGraph::single_esm("sys:api", 1, "index.mjs", "export default {}")),
        ExecutionLimits::default(),
    );

    let mut route_limits = HashMap::new();
    route_limits.insert(
        "api".to_string(),
        RouteRateLimit {
            max_requests: 3,
            window: Duration::from_secs(30),
        },
    );

    let mut cfg = test_ingress_config();
    cfg.trusted_proxy_ips.push("127.0.0.1".parse().unwrap());
    cfg.rate_limit = RateLimitConfig {
        enabled: true,
        default_limit: RouteRateLimit {
            max_requests: 100,
            window: Duration::from_secs(60),
        },
        route_limits,
        max_keys: 64,
        shards: 4,
    };

    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), resolver);
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let base = format!("http://{}", server.public_addr);
    let client = reqwest::Client::new();

    // First 3 requests from IP A succeed
    for _ in 0..3 {
        let r = client
            .get(format!("{base}/v1/ping"))
            .header("host", "api.mosetta.link")
            .header("x-real-ip", "203.0.113.10")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }

    // 4th request from IP A is rate limited with 429 + Retry-After
    let limited = client
        .get(format!("{base}/v1/ping"))
        .header("host", "api.mosetta.link")
        .header("x-real-ip", "203.0.113.10")
        .send()
        .await
        .unwrap();
    assert_eq!(limited.status(), 429);
    let retry_after: u64 = limited
        .headers()
        .get("retry-after")
        .expect("missing Retry-After header")
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(retry_after >= 1);

    // Distinct IP B is completely unaffected
    let other_ip = client
        .get(format!("{base}/v1/ping"))
        .header("host", "api.mosetta.link")
        .header("x-real-ip", "203.0.113.11")
        .send()
        .await
        .unwrap();
    assert_eq!(other_ip.status(), 200);

    // OOM bound check under IP flood: 200 distinct IPs must remain capped by max_keys
    for idx in 0..200 {
        let _ = state
            .rate_limiter
            .check("api", &format!("198.51.100.{idx}"));
    }
    assert!(
        state.rate_limiter.tracked_keys() <= 64,
        "rate limiter exceeded max_keys cap: {}",
        state.rate_limiter.tracked_keys()
    );

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn replica_objects_are_signed_read_only_bounded_and_separate_from_control() {
    use mosetta_storage::{presign_url, EMPTY_SHA256_HEX};
    const HOST: &str = "rt-objects.internal";
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let cfg = test_ingress_config();
    let creds = cfg.s3_gateway.as_ref().unwrap().credentials.clone();
    let orch = Orchestrator::new(
        Arc::new(MockEngine::new()),
        MockHostOps::new(),
        OrchestratorConfig::default(),
    );
    let state = IngressState::new(
        cfg,
        sql.clone(),
        storage.clone(),
        orch,
        StaticModuleResolver::new(),
    );
    let bind = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();
    let base = format!("http://{}", server.internal_addr);
    let client = reqwest::Client::builder()
        .http1_only()
        .no_proxy()
        .build()
        .unwrap();
    let req = |method: &str, path: &str| {
        let auth = sign_request(
            method,
            &format!("http://{HOST}{path}"),
            &creds,
            SIGV4_DEFAULT_REGION,
            EMPTY_SHA256_HEX,
            &Default::default(),
            SystemTime::now(),
        )
        .unwrap();
        client
            .request(method.parse().unwrap(), format!("{base}{path}"))
            .header("host", HOST)
            .header("authorization", auth.authorization)
            .header("x-amz-date", auth.x_amz_date)
            .header("x-amz-content-sha256", auth.x_amz_content_sha256)
    };
    for bucket in ["code", "code-private", "cdn", "projects", "other"] {
        storage
            .put_bytes(bucket, "pkg/a b.js", b"module", PutOptions::default())
            .await
            .unwrap();
    }
    storage
        .put_bytes("code", "pkg/other", b"other", PutOptions::default())
        .await
        .unwrap();
    for bucket in ["code", "code-private", "cdn", "projects"] {
        let path = format!("/{bucket}/pkg/a%20b.js");
        let head = req("HEAD", &path).send().await.unwrap();
        assert_eq!(head.status(), 200);
        assert_eq!(head.headers()["content-length"], "6");
        assert!(head.bytes().await.unwrap().is_empty());
        let get = req("GET", &path).send().await.unwrap();
        assert_eq!(get.status(), 200);
        assert_eq!(get.bytes().await.unwrap().as_ref(), b"module");
    }
    let path = "/code/pkg/a%20b.js";
    for method in ["POST", "PUT", "DELETE", "OPTIONS"] {
        assert_eq!(req(method, path).send().await.unwrap().status(), 403);
    }
    for denied in [
        "/other/pkg/a%20b.js",
        "/__mosetta_vps_health__",
        "/__mosetta_rt_control__/status",
        "/code?list-type=2&prefix=&max-keys=1001",
        "/code?list-type=2&prefix=&max-keys=1&max-keys=99",
        "/code?list-type=2&prefix=&max-keys=1&X-Amz-Signature=test",
    ] {
        assert_eq!(
            req("GET", denied).send().await.unwrap().status(),
            403,
            "{denied}"
        );
    }
    assert_eq!(
        client
            .get(format!("{base}{path}"))
            .header("host", HOST)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        req("GET", path)
            .header("authorization", "bad")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        client
            .get(format!("{base}/__mosetta_vps_health__"))
            .header("host", "rt-objects.internal:9091")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let url = presign_url(
        "GET",
        &format!("http://{HOST}{path}"),
        &creds,
        SIGV4_DEFAULT_REGION,
        &Default::default(),
        30,
        SystemTime::now(),
    )
    .unwrap();
    let url = url.replacen(&format!("http://{HOST}"), &base, 1);
    assert_eq!(
        client
            .get(url)
            .header("host", HOST)
            .header("authorization", "placeholder")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        req("GET", "/code/missing").send().await.unwrap().status(),
        404
    );
    let list = req("GET", "/code?list-type=2&prefix=pkg%2F&max-keys=1")
        .send()
        .await
        .unwrap();
    assert_eq!(list.status(), 200);
    assert_eq!(list.headers()["content-type"], "application/json");
    let page: serde_json::Value = serde_json::from_slice(&list.bytes().await.unwrap()).unwrap();
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert_eq!(page["items"][0]["key"], "pkg/a b.js");
    assert_eq!(page["items"][0]["size"], 6);
    assert_eq!(page["isTruncated"], true);
    assert!(page["nextContinuationToken"].is_string());
    assert_eq!(
        req("GET", "/code?list-type=2&prefix=&max-keys=1")
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let mutable = SqlMutableObjects::new(sql, "registry");
    mutable
        .write(
            "code",
            "projects/demo/index.json",
            WriteMutableObject {
                body: Some(b"mutable".to_vec()),
                ..WriteMutableObject::default()
            },
        )
        .await
        .unwrap();
    let path = "/code/projects/demo/index.json";
    let get = req("GET", path).send().await.unwrap();
    assert_eq!(get.bytes().await.unwrap().as_ref(), b"mutable");
    let head = req("HEAD", path).send().await.unwrap();
    assert_eq!(head.headers()["content-length"], "7");
    server.shutdown().await;
}
