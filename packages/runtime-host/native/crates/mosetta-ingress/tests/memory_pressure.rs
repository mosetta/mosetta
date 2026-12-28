//! Real HTTP integration tests for opt-in ingress memory pressure controls (PM-0180 Stage 2).
//!
//! Uses synthetic pressure signals, dynamic loopback ports (`127.0.0.1:0`), a controllable
//! `JsEngine` stub, real SQLite (`SqlEngine`), and real `ObjectStore` — zero actual host
//! memory pressure.

use bytes::Bytes;
use http::{Method, Request, StatusCode};
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use hyper_util::rt::TokioIo;
use mosetta_host_api::{
    BoxFuture, EngineError, EngineStats, ExecutionLimits, HostOps, HttpResponseHead,
    InvocationRequest, InvocationResponse, InvocationStats, JsEngine, MockHostOps, ModuleGraph,
    ResponseBody,
};
use mosetta_ingress::{
    IngressConfig, IngressServer, IngressState, RunningIngress, StaticModuleResolver, SystemRole,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig, SqlValue};
use mosetta_storage::{ObjectStore, ObjectStoreConfig, PutOptions};
use serde_json::Value as JsonValue;
use std::io::Cursor;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;
use tempfile::TempDir;
use tokio::net::TcpStream;
use tokio::sync::{Notify, oneshot};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

const PLATFORM_DOMAIN: &str = "mosetta.local";
const PROJECTS_DOMAIN: &str = "sites.mosetta.local";
const WAIT: Duration = Duration::from_secs(5);

fn dynamic_bind() -> SocketAddr {
    "127.0.0.1:0".parse().unwrap()
}

struct ControllableEngine {
    sql: Arc<SqlEngine>,
    invocations: AtomicUsize,
    tx_started: Notify,
    tx_release: CancellationToken,
}

impl ControllableEngine {
    fn new(sql: Arc<SqlEngine>) -> Arc<Self> {
        Arc::new(Self {
            sql,
            invocations: AtomicUsize::new(0),
            tx_started: Notify::new(),
            tx_release: CancellationToken::new(),
        })
    }
}

impl JsEngine for ControllableEngine {
    fn name(&self) -> &'static str {
        "memory-pressure-test-engine"
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        _host: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        Box::pin(async move {
            let count = self.invocations.fetch_add(1, Ordering::AcqRel) + 1;
            let (done, completion) = oneshot::channel();

            if req.request.url.contains("/slow-tx") {
                self.tx_started.notify_waiters();
                self.tx_release.cancelled().await;
                self.sql
                    .query_prepared(
                        "registry",
                        PreparedSql::new(
                            "INSERT INTO tx_log (note) VALUES (?)",
                            vec![SqlValue::Text("committed-during-shed".into())],
                        ),
                        QueryPriority::High,
                    )
                    .await
                    .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                let _ = done.send(Ok(InvocationStats::default()));
                return Ok(InvocationResponse {
                    head: HttpResponseHead {
                        status: 200,
                        headers: vec![
                            ("content-type".into(), "text/plain".into()),
                            ("cache-control".into(), "no-store".into()),
                        ],
                    },
                    body: ResponseBody::Bytes(b"tx-committed".to_vec()),
                    completion,
                });
            }

            let cache_control = if req.request.url.contains("/cached") {
                "public, max-age=60"
            } else {
                "no-store"
            };
            let body = format!("ok:{count}:{}", req.request.body.len()).into_bytes();
            let _ = done.send(Ok(InvocationStats::default()));
            Ok(InvocationResponse {
                head: HttpResponseHead {
                    status: 200,
                    headers: vec![
                        ("content-type".into(), "text/html; charset=utf-8".into()),
                        ("cache-control".into(), cache_control.into()),
                    ],
                },
                body: ResponseBody::Bytes(body),
                completion,
            })
        })
    }

    fn evict_module(&self, _: &str, _: Option<u64>) {}

    fn stats(&self) -> EngineStats {
        EngineStats::default()
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

struct TestHarness {
    _tmp: TempDir,
    sql: Arc<SqlEngine>,
    engine: Arc<ControllableEngine>,
    running: RunningIngress,
}

async fn start_harness() -> TestHarness {
    let tmp = tempfile::tempdir().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(tmp.path().join("sql"))).unwrap();
    for stmt in [
        "CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY,
            subdomain TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL,
            mode TEXT NOT NULL,
            ready INTEGER NOT NULL DEFAULT 1
        )",
        "INSERT INTO projects (id, subdomain, status, mode, ready) VALUES ('proj-alpha', 'alpha', 'active', 'live', 1)",
        "CREATE TABLE IF NOT EXISTS tx_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            note TEXT NOT NULL
        )",
    ] {
        sql.query_prepared("registry", PreparedSql::new(stmt, vec![]), QueryPriority::High)
            .await
            .unwrap();
    }

    let storage = ObjectStore::open(ObjectStoreConfig::new(tmp.path().join("storage"))).unwrap();
    // Seed a compressible immutable static asset (> 512 bytes) to populate compression cache.
    let asset = "console.log('mosetta-static-asset-payload');\n".repeat(40);
    storage
        .put_stream(
            "code",
            "app/bundle.js",
            Cursor::new(asset.into_bytes()),
            PutOptions {
                content_type: Some("application/javascript".into()),
                cache_control: Some("public, max-age=31536000, immutable".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();

    let engine = ControllableEngine::new(sql.clone());
    let orchestrator =
        Orchestrator::new(engine.clone(), MockHostOps::new(), OrchestratorConfig::default());

    let resolver = StaticModuleResolver::new();
    let graph = Arc::new(ModuleGraph::single_esm(
        "test-mod",
        1,
        "index.mjs",
        "export default {}",
    ));
    resolver.register_project("proj-alpha", "default", graph.clone(), ExecutionLimits::default());
    resolver.register_system(SystemRole::Api, graph.clone(), ExecutionLimits::default());
    resolver.register_system(SystemRole::Auth, graph, ExecutionLimits::default());

    let mut cfg = IngressConfig {
        platform_domain: PLATFORM_DOMAIN.to_string(),
        projects_domain: PROJECTS_DOMAIN.to_string(),
        ..IngressConfig::default()
    };
    cfg.rate_limit.enabled = false;
    cfg.edge_cache.enabled = true;
    cfg.compression.enabled = true;

    let state = IngressState::new(cfg, sql.clone(), storage, orchestrator, resolver);
    let running = IngressServer::bind(dynamic_bind(), dynamic_bind(), state)
        .await
        .unwrap();

    TestHarness {
        _tmp: tmp,
        sql,
        engine,
        running,
    }
}

async fn send_http(
    addr: SocketAddr,
    method: Method,
    host: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Bytes,
) -> (StatusCode, http::HeaderMap, Bytes) {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(http::header::HOST, host);
    for (k, v) in headers {
        builder = builder.header(*k, *v);
    }
    let req = builder.body(Full::new(body)).unwrap();
    let resp = timeout(WAIT, sender.send_request(req))
        .await
        .expect("http response timeout")
        .unwrap();
    let status = resp.status();
    let resp_headers = resp.headers().clone();
    let bytes = timeout(WAIT, resp.into_body().collect())
        .await
        .expect("http body timeout")
        .unwrap()
        .to_bytes();
    (status, resp_headers, bytes)
}

#[tokio::test]
async fn trim_clears_only_optional_edge_and_compression_caches_and_tracks_counters() {
    let h = start_harness().await;
    let pub_addr = h.running.public_addr;
    let state = h.running.state.clone();

    // 1. Populate Edge HTML cache on project site.
    let (st1, hdr1, _) = send_http(
        pub_addr,
        Method::GET,
        &format!("alpha.{PROJECTS_DOMAIN}"),
        "/cached",
        &[],
        Bytes::new(),
    )
    .await;
    assert_eq!(st1, StatusCode::OK);
    assert_eq!(hdr1.get("x-mosetta-edge-cache").unwrap(), "MISS");

    let (st2, hdr2, _) = send_http(
        pub_addr,
        Method::GET,
        &format!("alpha.{PROJECTS_DOMAIN}"),
        "/cached",
        &[],
        Bytes::new(),
    )
    .await;
    assert_eq!(st2, StatusCode::OK);
    assert_eq!(hdr2.get("x-mosetta-edge-cache").unwrap(), "HIT");
    assert_eq!(state.edge_cache.stats().entries, 1);

    // 2. Populate immutable compression cache via static asset request.
    let (st_asset, hdr_asset, _) = send_http(
        pub_addr,
        Method::GET,
        &format!("code.{PLATFORM_DOMAIN}"),
        "/app/bundle.js",
        &[("accept-encoding", "gzip")],
        Bytes::new(),
    )
    .await;
    assert_eq!(st_asset, StatusCode::OK);
    assert_eq!(hdr_asset.get(http::header::CONTENT_ENCODING).unwrap(), "gzip");
    assert_eq!(state.compressor.stats().cache_entries, 1);

    // 3. Trigger opt-in trim once: both optional pure caches are cleared, counters updated.
    let (trimmed_edge, trimmed_comp) = state.trim_optional_caches();
    assert_eq!((trimmed_edge, trimmed_comp), (1, 1));
    assert_eq!(state.edge_cache.stats().entries, 0);
    assert_eq!(state.compressor.stats().cache_entries, 0);

    let stats = state.memory_pressure_stats();
    assert!(!stats.shedding_project_load);
    assert_eq!(stats.trim_actions, 1);
    assert_eq!(stats.edge_cache_entries_trimmed, 1);
    assert_eq!(stats.compression_cache_entries_trimmed, 1);
    assert_eq!(stats.shed_rejections, 0);

    // 4. Traffic and static assets keep working normally after trim.
    let (st_after, hdr_after, _) = send_http(
        pub_addr,
        Method::GET,
        &format!("alpha.{PROJECTS_DOMAIN}"),
        "/cached",
        &[],
        Bytes::new(),
    )
    .await;
    assert_eq!(st_after, StatusCode::OK);
    assert_eq!(hdr_after.get("x-mosetta-edge-cache").unwrap(), "MISS");

    let (st_static_after, _, _) = send_http(
        pub_addr,
        Method::GET,
        &format!("code.{PLATFORM_DOMAIN}"),
        "/app/bundle.js",
        &[("accept-encoding", "gzip")],
        Bytes::new(),
    )
    .await;
    assert_eq!(st_static_after, StatusCode::OK);

    h.running.shutdown().await;
    h.sql.shutdown();
}

#[tokio::test]
async fn shed_rejects_new_project_load_before_body_read_and_v8_while_keeping_system_static_health_available() {
    let h = start_harness().await;
    let pub_addr = h.running.public_addr;
    let int_addr = h.running.internal_addr;
    let state = h.running.state.clone();

    // Activate opt-in shed (as on Normal -> Shed or Trim -> Shed).
    state.set_memory_shed_project_load(true);
    let invocations_before = h.engine.invocations.load(Ordering::Acquire);

    // 1. Streaming POST to project host with an unclosed body: must return 503 IMMEDIATELY
    //    without waiting for or consuming the request body and without entering the JS engine.
    let stream = TcpStream::connect(pub_addr).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let body_stream = StreamBody::new(futures::stream::pending::<Result<Frame<Bytes>, std::io::Error>>());
    let req = Request::builder()
        .method(Method::POST)
        .uri("/heavy")
        .header(http::header::HOST, format!("alpha.{PROJECTS_DOMAIN}"))
        .body(body_stream)
        .unwrap();

    // Never send body EOF while awaiting response -> proves 503 returned before reading request body.
    let resp = timeout(Duration::from_secs(2), sender.send_request(req))
        .await
        .expect("shed must reject before waiting on request body")
        .unwrap();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(resp.headers().get(http::header::RETRY_AFTER).unwrap(), "1");
    assert_eq!(
        resp.headers().get(http::header::CACHE_CONTROL).unwrap(),
        "no-store"
    );

    // Engine was NEVER entered!
    assert_eq!(h.engine.invocations.load(Ordering::Acquire), invocations_before);

    // 2. System roles (`api.*`, `auth.*`) stay 200 OK during shed.
    let (st_api, _, _) = send_http(
        pub_addr,
        Method::POST,
        &format!("api.{PLATFORM_DOMAIN}"),
        "/status",
        &[],
        Bytes::from_static(b"system-payload"),
    )
    .await;
    assert_eq!(st_api, StatusCode::OK);

    let (st_auth, _, _) = send_http(
        pub_addr,
        Method::GET,
        &format!("auth.{PLATFORM_DOMAIN}"),
        "/session",
        &[],
        Bytes::new(),
    )
    .await;
    assert_eq!(st_auth, StatusCode::OK);

    // 3. Static files (`code.*`) stay 200 OK during shed.
    let (st_static, _, _) = send_http(
        pub_addr,
        Method::GET,
        &format!("code.{PLATFORM_DOMAIN}"),
        "/app/bundle.js",
        &[],
        Bytes::new(),
    )
    .await;
    assert_eq!(st_static, StatusCode::OK);

    // 4. Internal health endpoint stays 200 OK and exposes path-free memory_pressure counters.
    let (st_health, _, health_bytes) = send_http(
        int_addr,
        Method::GET,
        "127.0.0.1",
        "/__mosetta_vps_health__",
        &[],
        Bytes::new(),
    )
    .await;
    assert_eq!(st_health, StatusCode::OK);
    let health_json: JsonValue = serde_json::from_slice(&health_bytes).unwrap();
    assert_eq!(health_json["ok"], true);
    assert_eq!(health_json["memory_pressure"]["shedding_project_load"], true);
    assert_eq!(health_json["memory_pressure"]["shed_rejections"], 1);

    // 5. Recovery lifts shedding and restores project HTTP traffic cleanly.
    state.set_memory_shed_project_load(false);
    let (st_recovered, _, body_recovered) = send_http(
        pub_addr,
        Method::POST,
        &format!("alpha.{PROJECTS_DOMAIN}"),
        "/after-recovery",
        &[],
        Bytes::from_static(b"hello"),
    )
    .await;
    assert_eq!(st_recovered, StatusCode::OK);
    assert!(std::str::from_utf8(&body_recovered).unwrap().ends_with(":5"));
    assert!(!state.memory_pressure_stats().shedding_project_load);
    assert_eq!(state.memory_pressure_stats().shed_rejections, 1);

    h.running.shutdown().await;
    h.sql.shutdown();
}

#[tokio::test]
async fn inflight_project_transaction_finishes_during_shed_while_new_project_request_gets_503() {
    let h = start_harness().await;
    let pub_addr = h.running.public_addr;
    let state = h.running.state.clone();
    let engine = h.engine.clone();

    // 1. Start a project request that enters the engine and holds a pending SQL transaction.
    let tx_started_fut = engine.tx_started.notified();
    let inflight_task = tokio::spawn(async move {
        send_http(
            pub_addr,
            Method::POST,
            &format!("alpha.{PROJECTS_DOMAIN}"),
            "/slow-tx",
            &[],
            Bytes::from_static(b"tx-body"),
        )
        .await
    });
    timeout(WAIT, tx_started_fut)
        .await
        .expect("in-flight request entered engine");

    // 2. Enable shed mid-flight (simulating Normal -> Shed while request is already accepted).
    let trimmed = state.trim_optional_caches();
    assert_eq!(trimmed, (0, 0));
    state.set_memory_shed_project_load(true);
    let invocations_while_shed = engine.invocations.load(Ordering::Acquire);

    // 3. A brand-new project request must be rejected with 503 without entering the engine.
    let (st_new, _, _) = send_http(
        pub_addr,
        Method::GET,
        &format!("alpha.{PROJECTS_DOMAIN}"),
        "/new-load",
        &[],
        Bytes::new(),
    )
    .await;
    assert_eq!(st_new, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(engine.invocations.load(Ordering::Acquire), invocations_while_shed);
    assert_eq!(state.memory_pressure_stats().shed_rejections, 1);

    // 4. Release the already-accepted request: it commits its SQL transaction and returns 200 OK.
    engine.tx_release.cancel();
    let (st_inflight, _, body_inflight) = timeout(WAIT, inflight_task)
        .await
        .expect("in-flight request completes")
        .unwrap();
    assert_eq!(st_inflight, StatusCode::OK);
    assert_eq!(&body_inflight[..], b"tx-committed");

    // Verify the committed SQL write is durable in SQLite.
    let rows = h
        .sql
        .query_prepared(
            "registry",
            PreparedSql::new("SELECT note FROM tx_log", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
    assert_eq!(rows.rows.len(), 1);
    assert_eq!(
        rows.rows[0][0],
        SqlValue::Text("committed-during-shed".into())
    );

    // 5. Recovery restores new project traffic and Weak<IngressState> leaves no reference cycle.
    state.set_memory_shed_project_load(false);
    let (st_ok, _, _) = send_http(
        pub_addr,
        Method::GET,
        &format!("alpha.{PROJECTS_DOMAIN}"),
        "/after",
        &[],
        Bytes::new(),
    )
    .await;
    assert_eq!(st_ok, StatusCode::OK);

    let weak_state = Arc::downgrade(&state);
    drop(state);
    h.running.shutdown().await;
    h.sql.shutdown();
    assert!(
        weak_state.upgrade().is_none(),
        "IngressState must drop cleanly without strong reference cycles"
    );
}

#[tokio::test]
async fn weak_callback_handles_metric_loss_fail_open_without_sticking_or_leaking_state() {
    let h = start_harness().await;
    let pub_addr = h.running.public_addr;
    let weak_state = Arc::downgrade(&h.running.state);

    // Simulated opt-in callback using Weak<IngressState> (same pattern as mosetta-rt/src/main.rs).
    let shedding = Arc::new(AtomicBool::new(false));
    let apply_level = |prev_shed: bool, next_shed: bool, enter_pressure: bool| {
        if let Some(ingress) = weak_state.upgrade() {
            if enter_pressure {
                ingress.trim_optional_caches();
            }
            if prev_shed != next_shed {
                ingress.set_memory_shed_project_load(next_shed);
            }
        }
        shedding.store(next_shed, Ordering::Relaxed);
    };

    // Direct Normal -> Shed transition: trims once and enables shed.
    apply_level(false, true, true);
    let (st_shed, _, _) = send_http(
        pub_addr,
        Method::GET,
        &format!("alpha.{PROJECTS_DOMAIN}"),
        "/check",
        &[],
        Bytes::new(),
    )
    .await;
    assert_eq!(st_shed, StatusCode::SERVICE_UNAVAILABLE);

    // Metric loss reset (Shed -> Normal): must lift shed without sticking and without re-trimming.
    apply_level(true, false, false);
    let (st_open, _, _) = send_http(
        pub_addr,
        Method::GET,
        &format!("alpha.{PROJECTS_DOMAIN}"),
        "/check",
        &[],
        Bytes::new(),
    )
    .await;
    assert_eq!(st_open, StatusCode::OK);
    assert_eq!(h.running.state.memory_pressure_stats().trim_actions, 1);
    assert_eq!(h.running.state.memory_pressure_stats().shed_rejections, 1);

    h.running.shutdown().await;
    h.sql.shutdown();
    assert!(weak_state.upgrade().is_none());

    // Invoking callback after drop is a safe no-op.
    apply_level(false, true, true);
}
