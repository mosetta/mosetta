//! Control Plane API test suite for `mosetta-ingress` (strictly ZERO V8 dependency).

use mosetta_host_api::{HttpResponseData, MockEngine, MockHostOps};
use mosetta_ingress::{
    ControlEventLog, ControlPlaneContext, DynamicModuleResolver, IngressConfig, IngressServer,
    IngressState, RateLimitConfig,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{SqlEngine, SqlEngineConfig};
use mosetta_storage::{ObjectStore, ObjectStoreConfig};
use serde_json::{Value as JsonValue, json};
use std::net::SocketAddr;
use std::sync::Arc;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

async fn post_json(
    client: &reqwest::Client,
    url: String,
    token: &str,
    payload: JsonValue,
) -> (u16, JsonValue) {
    let resp = client
        .post(url)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&payload).unwrap())
        .send()
        .await
        .unwrap();
    let status = resp.status().as_u16();
    let bytes = resp.bytes().await.unwrap();
    let parsed: JsonValue = serde_json::from_slice(&bytes).unwrap_or(JsonValue::Null);
    (status, parsed)
}

async fn get_json(client: &reqwest::Client, url: String, host: Option<&str>, token: Option<&str>) -> (u16, JsonValue) {
    let mut builder = client.get(url);
    if let Some(h) = host {
        builder = builder.header("host", h);
    }
    if let Some(t) = token {
        builder = builder.header("authorization", format!("Bearer {t}"));
    }
    let resp = builder.send().await.unwrap();
    let status = resp.status().as_u16();
    let bytes = resp.bytes().await.unwrap();
    let parsed: JsonValue = serde_json::from_slice(&bytes).unwrap_or(JsonValue::Null);
    (status, parsed)
}

#[tokio::test]
async fn control_plane_auth_perimeter_deploy_routes_cache_logs_and_shutdown() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("storage"))).unwrap();

    let engine = Arc::new(MockEngine::with_handler(Arc::new(|req, _host| {
        let module_id = req.module.id.clone();
        let version = req.module.version;
        let url = req.request.url.clone();
        Box::pin(async move {
            Ok(HttpResponseData {
                status: 200,
                headers: vec![("content-type".into(), "application/json".into())],
                body: serde_json::to_vec(&json!({
                    "moduleId": module_id,
                    "version": version,
                    "url": url,
                }))
                .unwrap(),
            })
        })
    })));

    let host_ops = MockHostOps::new();
    let orch = Orchestrator::new(
        engine,
        host_ops.clone(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let resolver = DynamicModuleResolver::new();
    let event_log = Arc::new(ControlEventLog::new());
    let shutdown_trigger = CancellationToken::new();
    let secret_ops = host_ops.clone();

    let ctrl_ctx = Arc::new(ControlPlaneContext {
        control_token: Some("top-secret-token".into()),
        resolver: resolver.clone(),
        event_log: event_log.clone(),
        shutdown_trigger: shutdown_trigger.clone(),
        public_addr: Default::default(),
        internal_addr: Default::default(),
        data_dir: Some(dir.path().display().to_string()),
        secret_setter: Some(Arc::new(move |project_id, name, value| {
            secret_ops.set_secret(project_id, name, value);
        })),
        backup_metrics: None,
        project_weight_setter: None,
    });

    let cfg = IngressConfig {
        platform_domain: "mosetta.local".into(),
        projects_domain: "sites.mosetta.local".into(),
        rate_limit: RateLimitConfig {
            enabled: false,
            ..RateLimitConfig::default()
        },
        ..IngressConfig::default()
    };
    let state = IngressState::new_with_control_plane(
        cfg,
        sql.clone(),
        storage,
        orch.clone(),
        resolver,
        Some(ctrl_ctx),
    );
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();
    let pub_base = format!("http://{}", server.public_addr);
    let int_base = format!("http://{}", server.internal_addr);
    let client = reqwest::Client::new();
    let token = "top-secret-token";

    // 1. Public perimeter strictly blocks `/__mosetta_rt_control__/*` with 403
    let pub_ctrl = client
        .get(format!("{pub_base}/__mosetta_rt_control__/status"))
        .header("host", "api.mosetta.local")
        .send()
        .await
        .unwrap();
    assert_eq!(pub_ctrl.status(), 403);

    // 2. Internal control listener rejects missing / wrong Bearer token and X-Forwarded-For
    let (s_unauth, _) = get_json(&client, format!("{int_base}/__mosetta_rt_control__/status"), None, None).await;
    assert_eq!(s_unauth, 401);

    let (s_wrong, _) = get_json(&client, format!("{int_base}/__mosetta_rt_control__/status"), None, Some("wrong")).await;
    assert_eq!(s_wrong, 401);

    let forwarded = client
        .get(format!("{int_base}/__mosetta_rt_control__/status"))
        .header("authorization", format!("Bearer {token}"))
        .header("x-forwarded-for", "1.2.3.4")
        .send()
        .await
        .unwrap();
    assert_eq!(forwarded.status(), 403);

    // 3. Authenticated GET /status returns bound listen(0) addrs and metrics
    let (st_code, status) = get_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/status"),
        None,
        Some(token),
    )
    .await;
    assert_eq!(st_code, 200);
    assert_eq!(status["ok"], true);
    assert_eq!(status["httpAddr"], server.public_addr.to_string());
    assert_eq!(status["internalAddr"], server.internal_addr.to_string());
    assert_eq!(status["engine"], "mock");

    // 4. Deploy multi-module ESM graph + register dynamic host route
    let (dep1_code, dep1) = post_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/modules/deploy"),
        token,
        json!({
            "tenantKey": "prj:dev-site:main",
            "entry": "index.mjs",
            "modules": {
                "index.mjs": "import { x } from './helper.mjs'; export default { fetch() { return Response.json({ x }); } };",
                "helper.mjs": { "format": "esm", "source": "export const x = 1;" }
            }
        }),
    )
    .await;
    assert_eq!(dep1_code, 200);
    assert_eq!(dep1["ok"], true);
    assert_eq!(dep1["version"], 1);
    assert_eq!(dep1["moduleCount"], 2);

    let (reg_code, _) = post_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/routes/register"),
        token,
        json!({
            "host": "localhost",
            "target": { "kind": "project", "projectId": "dev-site" }
        }),
    )
    .await;
    assert_eq!(reg_code, 200);

    // Public request hits deployed v1
    let (r1_code, r1) = get_json(&client, format!("{pub_base}/hello"), Some("localhost"), None).await;
    assert_eq!(r1_code, 200);
    assert_eq!(r1["moduleId"], "prj:dev-site:main");
    assert_eq!(r1["version"], 1);

    // 5. Hot reload: deploy v2 -> version bumps automatically and serves v2 immediately
    let (dep2_code, dep2) = post_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/modules/deploy"),
        token,
        json!({
            "tenantKey": "prj:dev-site:main",
            "entry": "index.mjs",
            "modules": {
                "index.mjs": "export default { fetch() { return Response.json({ x: 2 }); } };"
            }
        }),
    )
    .await;
    assert_eq!(dep2_code, 200);
    assert_eq!(dep2["version"], 2);

    let (r2_code, r2) = get_json(&client, format!("{pub_base}/hello"), Some("localhost"), None).await;
    assert_eq!(r2_code, 200);
    assert_eq!(r2["version"], 2);

    // 6. Secrets setter & SQL migrate & Storage put & Cache invalidate
    let (sec_code, _) = post_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/secrets/set"),
        token,
        json!({
            "projectId": "dev-site",
            "name": "API_KEY",
            "value": "super-secret-value-never-logged"
        }),
    )
    .await;
    assert_eq!(sec_code, 200);

    let (mig_code, mig) = post_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/sql/migrate"),
        token,
        json!({
            "namespace": "registry",
            "migrations": [{
                "name": "0001_test",
                "sql": "CREATE TABLE IF NOT EXISTS control_test (id INTEGER PRIMARY KEY);"
            }]
        }),
    )
    .await;
    assert_eq!(mig_code, 200);
    assert_eq!(mig["ok"], true);

    // Project attribution is only available on the authenticated control listener.
    let resources = format!("{int_base}/__mosetta_rt_control__/resources");
    let denied = client.get(&resources).send().await.unwrap();
    assert_eq!(denied.status(), 401);
    let public = client
        .get(format!("{pub_base}/__mosetta_rt_control__/resources"))
        .header("host", "localhost")
        .bearer_auth(token)
        .send().await.unwrap();
    assert_eq!(public.status(), 403);
    let (code, report) = get_json(&client, resources, None, Some(token)).await;
    assert_eq!(code, 200);
    assert_eq!(report["fairSchedulingEnabled"], false);
    assert_eq!(report["accounting"]["projects"][0]["project_id"], "dev-site");
    assert!(report["accounting"]["total"]["root_invocations_total"].as_u64().unwrap() >= 2);
    assert!(report["connections"]["bodyBytes"].is_u64());
    let encoded = report.to_string();
    for private in ["super-secret-value-never-logged", "control_test", "/hello", "index.mjs"] {
        assert!(!encoded.contains(private));
    }
    server
        .state
        .local_node
        .set_replication_positions_provider(std::sync::Arc::new(|| {
            (
                true,
                0,
                [("app_dev-site".to_string(), 1)].into(),
                Some([("app_dev-site".to_string(), 42)].into()),
            )
        }));
    let (health_code, health) = get_json(
        &client,
        format!("{int_base}/__mosetta_vps_health__"),
        None,
        None,
    )
    .await;
    assert_eq!(health_code, 200);
    assert!(health.get("accounting").is_none());
    assert!(health["storage"].get("root").is_none());
    assert_eq!(health["nodeState"]["warmTenants"], json!([]));
    assert_eq!(health["nodeState"]["dbLsns"], json!({}));
    assert!(health["nodeState"].get("dbGenerations").is_none());
    assert!(!health.to_string().contains("dev-site"));

    let (put_code, _) = post_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/storage/put"),
        token,
        json!({
            "bucket": "code",
            "key": "assets/app.js",
            "body": "console.log('hi');",
            "contentType": "application/javascript"
        }),
    )
    .await;
    assert_eq!(put_code, 200);

    let static_resp = client
        .get(format!("{pub_base}/assets/app.js"))
        .header("host", "code.mosetta.local")
        .send()
        .await
        .unwrap();
    assert_eq!(static_resp.status(), 200);
    assert_eq!(static_resp.text().await.unwrap(), "console.log('hi');");

    let (inv_code, _) = post_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/cache/invalidate"),
        token,
        json!({ "scope": "all" }),
    )
    .await;
    assert_eq!(inv_code, 200);

    // 7. Evict module -> public request returns 404
    let (ev_code, evict) = post_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/modules/evict"),
        token,
        json!({ "tenantKey": "prj:dev-site:main" }),
    )
    .await;
    assert_eq!(ev_code, 200);
    assert_eq!(evict["ok"], true);

    let r_after = client
        .get(format!("{pub_base}/hello"))
        .header("host", "localhost")
        .send()
        .await
        .unwrap();
    assert_eq!(r_after.status(), 404);

    // 8. Logs snapshot (NDJSON and SSE) must contain events and NEVER contain secret values
    let logs_ndjson = client
        .get(format!("{int_base}/__mosetta_rt_control__/logs?follow=0&format=ndjson"))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(logs_ndjson.contains("module.deployed"));
    assert!(logs_ndjson.contains("route.registered"));
    assert!(!logs_ndjson.contains("super-secret-value-never-logged"));

    let logs_sse = client
        .get(format!("{int_base}/__mosetta_rt_control__/logs?follow=0&format=sse"))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(logs_sse.contains("event: module.deployed"));
    assert!(logs_sse.contains("data: {"));

    // 9. POST /shutdown cancels shutdown_trigger cleanly
    let (sd_code, _) = post_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/shutdown"),
        token,
        json!({}),
    )
    .await;
    assert_eq!(sd_code, 200);
    tokio::time::timeout(std::time::Duration::from_secs(1), shutdown_trigger.cancelled())
        .await
        .expect("shutdown_trigger should be cancelled by POST /shutdown");

    // When fair scheduling is not enabled (default), POST /project-weight fails explicitly (no false success).
    let (unavail_code, unavail) = post_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/project-weight"),
        token,
        json!({ "projectId": "dev-site", "weight": 4 }),
    )
    .await;
    assert_eq!(unavail_code, 503);
    assert_eq!(unavail["ok"], false);

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn control_plane_project_weight_auth_validation_set_reset_and_resources_flag() {
    use std::collections::HashMap;
    use std::sync::Mutex;

    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("storage"))).unwrap();
    let orch = Orchestrator::new(
        Arc::new(MockEngine::new()),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let resolver = DynamicModuleResolver::new();
    let event_log = Arc::new(ControlEventLog::new());
    let shutdown_trigger = CancellationToken::new();

    // Process-local weight map backing the capability callback (zero V8 dependency).
    let weights = Arc::new(Mutex::new(HashMap::<String, u32>::new()));
    let weights_cb = weights.clone();
    let ctrl_ctx = Arc::new(ControlPlaneContext {
        control_token: Some("weight-secret-token".into()),
        resolver: resolver.clone(),
        event_log: event_log.clone(),
        shutdown_trigger: shutdown_trigger.clone(),
        public_addr: Default::default(),
        internal_addr: Default::default(),
        data_dir: None,
        secret_setter: None,
        backup_metrics: None,
        project_weight_setter: Some(Arc::new(move |project_id, weight| {
            let mut map = weights_cb.lock().unwrap();
            if weight == 1 {
                map.remove(project_id);
            } else {
                map.insert(project_id.to_string(), weight);
            }
            Ok(())
        })),
    });

    let state = IngressState::new_with_control_plane(
        IngressConfig {
            platform_domain: "mosetta.local".into(),
            projects_domain: "sites.mosetta.local".into(),
            rate_limit: RateLimitConfig {
                enabled: false,
                ..RateLimitConfig::default()
            },
            ..IngressConfig::default()
        },
        sql.clone(),
        storage,
        orch.clone(),
        resolver,
        Some(ctrl_ctx),
    );
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();
    let pub_base = format!("http://{}", server.public_addr);
    let int_base = format!("http://{}", server.internal_addr);
    let endpoint = format!("{int_base}/__mosetta_rt_control__/project-weight");
    let client = reqwest::Client::new();
    let token = "weight-secret-token";

    // 1. /resources reports fairSchedulingEnabled = true when capability is wired.
    let (res_code, resources) = get_json(
        &client,
        format!("{int_base}/__mosetta_rt_control__/resources"),
        None,
        Some(token),
    )
    .await;
    assert_eq!(res_code, 200);
    assert_eq!(resources["fairSchedulingEnabled"], true);

    // 2. Public perimeter blocks /project-weight; internal requires Bearer token and forbids forwarding.
    let valid_body = r#"{"projectId":"proj-a","weight":3}"#;
    let pub_resp = client
        .post(format!("{pub_base}/__mosetta_rt_control__/project-weight"))
        .header("host", "api.mosetta.local")
        .header("content-type", "application/json")
        .bearer_auth(token)
        .body(valid_body)
        .send()
        .await
        .unwrap();
    assert_eq!(pub_resp.status(), 403);

    let no_token = client
        .post(&endpoint)
        .header("content-type", "application/json")
        .body(valid_body)
        .send()
        .await
        .unwrap();
    assert_eq!(no_token.status(), 401);

    let (wrong_code, _) = post_json(
        &client,
        endpoint.clone(),
        "wrong-token",
        json!({ "projectId": "proj-a", "weight": 3 }),
    )
    .await;
    assert_eq!(wrong_code, 401);

    for fwd_hdr in ["x-forwarded-for", "x-real-ip", "forwarded"] {
        let fwd_resp = client
            .post(&endpoint)
            .bearer_auth(token)
            .header("content-type", "application/json")
            .header(fwd_hdr, "10.0.0.1")
            .body(valid_body)
            .send()
            .await
            .unwrap();
        assert_eq!(fwd_resp.status(), 403, "expected 403 for {fwd_hdr}");
    }

    // 3. Body size cap (4 KiB), unknown fields, non-canonical projectId, and invalid weight rejected.
    let oversized = format!(
        r#"{{"projectId":"proj-a","weight":2,"pad":"{}"}}"#,
        "a".repeat(4100)
    );
    let big_resp = client
        .post(&endpoint)
        .bearer_auth(token)
        .header("content-type", "application/json")
        .body(oversized)
        .send()
        .await
        .unwrap();
    assert_eq!(big_resp.status(), 413);

    for bad_payload in [
        json!({ "projectId": "proj-a", "weight": 2, "extra": true }),
        json!({ "projectId": "", "weight": 2 }),
        json!({ "projectId": " proj-a ", "weight": 2 }),
        json!({ "projectId": "*", "weight": 2 }),
        json!({ "projectId": "prj:proj-a:main", "weight": 2 }),
        json!({ "projectId": "sys:api", "weight": 2 }),
        json!({ "projectId": "alpha.mosetta.dev", "weight": 2 }),
        json!({ "projectId": "../escape", "weight": 2 }),
        json!({ "projectId": "a".repeat(129), "weight": 2 }),
        json!({ "projectId": "proj-a", "weight": 0 }),
        json!({ "projectId": "proj-a", "weight": 10001 }),
        json!({ "projectId": "proj-a", "weight": -1 }),
    ] {
        let (code, body) = post_json(&client, endpoint.clone(), token, bad_payload.clone()).await;
        assert_eq!(code, 400, "expected 400 for {bad_payload}: {body}");
        assert_eq!(body["ok"], false);
    }
    assert!(weights.lock().unwrap().is_empty());

    // 4. Valid set and reset (weight == 1).
    let (set_code, set_body) = post_json(
        &client,
        endpoint.clone(),
        token,
        json!({ "projectId": "proj_alpha-1", "weight": 4 }),
    )
    .await;
    assert_eq!(set_code, 200);
    assert_eq!(set_body["ok"], true);
    assert_eq!(set_body["projectId"], "proj_alpha-1");
    assert_eq!(set_body["weight"], 4);
    assert_eq!(set_body["reset"], false);
    assert_eq!(set_body["scope"], "process_local");
    assert_eq!(weights.lock().unwrap().get("proj_alpha-1"), Some(&4));

    let (reset_code, reset_body) = post_json(
        &client,
        endpoint,
        token,
        json!({ "projectId": "proj_alpha-1", "weight": 1 }),
    )
    .await;
    assert_eq!(reset_code, 200);
    assert_eq!(reset_body["ok"], true);
    assert_eq!(reset_body["weight"], 1);
    assert_eq!(reset_body["reset"], true);
    assert!(!weights.lock().unwrap().contains_key("proj_alpha-1"));

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}
