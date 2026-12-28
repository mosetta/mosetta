//! PM-0185 slow HTTP client isolation & resource-release test suite:
//!
//! - HTTP/1.1 slow upload idle timeouts (`408`), payload caps (`413`), slowloris header timeouts,
//!   per-project vs per-node buffer/upload limits (`429`/`503`) with trusted `project.id`
//!   attribution across subdomains & verified custom domains, and neighbor/system progress.
//! - HTTP/1.1 stalled response readers vs long-lived silent SSE streams (no false disconnects
//!   for absence of events) and neighbor latency comparison against baseline control.
//! - HTTP/2 multiplexed connection isolation: one stalled H2 stream gets cancelled (`RST_STREAM`)
//!   without breaking sibling requests or silent live SSE on the same H2 connection, plus H2
//!   slow upload & client `RST_STREAM` resource release.
//! - Cluster HTTP/2 (`h2c`) replica proxy: stalled client cancels upstream worker grant &
//!   `predicted_inflight`, silent live SSE survives through proxy, slow upload times out on entry.
//! - External HTTP/1.1 upstream proxy: slow upload timeout, client cancel/stall closes upstream
//!   stream, and silent live SSE survives.
//! - Mass simultaneous disconnect: cancels in-flight scoped SQL queries, frees grants/permits/
//!   buffers/connections, and never interrupts a concurrent neighbor project's SQL transaction.
//! - Node `max_connections` cap (leaving internal health reachable) and S3 streaming slow upload
//!   timeout leaving no partial/corrupt object on disk.

use bytes::Bytes;
use http::header::{HeaderName, HeaderValue};
use http::{Method, Request, Response, StatusCode, Version};
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::service::service_fn;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto;
use mosetta_host_api::{
    BodyStream, BoxFuture, EngineError, EngineStats, ExecutionLimits, HostOps, HttpResponseHead,
    InvocationRequest, InvocationResponse, InvocationStats, JsEngine, MockHostOps, ModuleGraph,
    ResponseBody, SqlStatement,
};
use mosetta_ingress::{
    BalancerConfig, IngressBody, IngressConfig, IngressServer, IngressState, NodeRole,
    PeerNodeConfig, RateLimitConfig, ResourceOwner, SlowClientConfig, StaticModuleResolver,
    SystemRole, parse_upstream_routes,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig, SqlRequest, SqlValue};
use mosetta_storage::sigv4::{SIGV4_DEFAULT_REGION, sha256_hex, sign_request};
use mosetta_storage::{
    ObjectStore, ObjectStoreConfig, PutOptions, S3Credentials, S3GatewayConfig,
};
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, mpsc, oneshot};
use tokio_util::sync::CancellationToken;

async fn init_registry(sql: &SqlEngine) {
    for stmt in [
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
        "INSERT OR REPLACE INTO projects VALUES ('p-alpha', 'alpha', 'active', 'shared', 1)",
        "INSERT OR REPLACE INTO projects VALUES ('p-beta', 'beta', 'active', 'shared', 1)",
        "INSERT OR REPLACE INTO project_domains VALUES ('dom-a', 'p-alpha', 'alpha.example.test', 'verified')",
    ] {
        sql.query_prepared("registry", PreparedSql::new(stmt, vec![]), QueryPriority::High)
            .await
            .unwrap();
    }
}

async fn wait_until(timeout: Duration, mut cond: impl FnMut() -> bool, msg: &str) {
    let deadline = Instant::now() + timeout;
    while !cond() {
        assert!(Instant::now() < deadline, "timed out waiting for: {msg}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Multi-mode test engine supporting:
/// - `/fast` -> instant 200 OK
/// - `/echo` -> echoes request body length
/// - `/flood-stream` -> continuously pushes 32 KiB chunks until cancelled
/// - `/live-sse` -> sends `data: event-1\n\n`, waits for `sse_release`, then sends `data: event-2\n\n`
/// - `/slow-sql` -> runs a cancellable heavy SQLite query in `app_p-alpha`
/// - `/neighbor-tx` -> runs a multi-statement SQLite transaction in `app_p-beta`
struct SlowClientTestEngine {
    invocations: Arc<AtomicUsize>,
    active_streams: Arc<AtomicUsize>,
    sql: Arc<SqlEngine>,
    sse_release: Arc<Notify>,
    sql_started: Arc<AtomicUsize>,
    sql_cancelled: Arc<AtomicUsize>,
    committed_writes: Arc<AtomicUsize>,
}

impl SlowClientTestEngine {
    fn new(sql: Arc<SqlEngine>) -> Arc<Self> {
        Arc::new(Self {
            invocations: Arc::new(AtomicUsize::new(0)),
            active_streams: Arc::new(AtomicUsize::new(0)),
            sql,
            sse_release: Arc::new(Notify::new()),
            sql_started: Arc::new(AtomicUsize::new(0)),
            sql_cancelled: Arc::new(AtomicUsize::new(0)),
            committed_writes: Arc::new(AtomicUsize::new(0)),
        })
    }
}

impl JsEngine for SlowClientTestEngine {
    fn name(&self) -> &'static str {
        "slow-client-test-engine"
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        _host_ops: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        let invocations = self.invocations.clone();
        let active_streams = self.active_streams.clone();
        let sql = self.sql.clone();
        let sse_release = self.sse_release.clone();
        let sql_started = self.sql_started.clone();
        let sql_cancelled = self.sql_cancelled.clone();
        let committed_writes = self.committed_writes.clone();

        Box::pin(async move {
            invocations.fetch_add(1, Ordering::Relaxed);
            let parsed = url::Url::parse(&req.request.url).unwrap();
            let path = parsed.path().to_string();

            if path == "/flood-stream" {
                let (tx, rx) = mpsc::channel(8);
                let (comp_tx, comp_rx) = oneshot::channel();
                let stream_cancel = CancellationToken::new();
                let bg_cancel = stream_cancel.clone();
                let req_cancel = req.cancel.clone();
                active_streams.fetch_add(1, Ordering::AcqRel);
                let active_bg = active_streams.clone();

                tokio::spawn(async move {
                    let chunk = vec![b'X'; 32 * 1024];
                    loop {
                        let send = tokio::select! {
                            biased;
                            _ = bg_cancel.cancelled() => break,
                            _ = req_cancel.cancelled() => break,
                            res = tx.send(Ok(chunk.clone())) => res,
                        };
                        if send.is_err() {
                            break;
                        }
                        tokio::task::yield_now().await;
                    }
                    active_bg.fetch_sub(1, Ordering::AcqRel);
                    let _ = comp_tx.send(Ok(InvocationStats::default()));
                });

                return Ok(InvocationResponse {
                    head: HttpResponseHead {
                        status: 200,
                        headers: vec![
                            ("content-type".into(), "application/octet-stream".into()),
                            ("cache-control".into(), "no-store".into()),
                        ],
                    },
                    body: ResponseBody::Stream(BodyStream::new(rx, stream_cancel)),
                    completion: comp_rx,
                });
            }

            if path == "/live-sse" || path == "/commit-and-stream" {
                if path == "/commit-and-stream" {
                    committed_writes.fetch_add(1, Ordering::AcqRel);
                }
                let (tx, rx) = mpsc::channel(8);
                let (comp_tx, comp_rx) = oneshot::channel();
                let stream_cancel = CancellationToken::new();
                let bg_cancel = stream_cancel.clone();
                let req_cancel = req.cancel.clone();
                active_streams.fetch_add(1, Ordering::AcqRel);
                let active_bg = active_streams.clone();

                tokio::spawn(async move {
                    let notified = sse_release.notified();
                    tokio::pin!(notified);
                    // Register waiter BEFORE emitting event-1 so no release signal is missed.
                    notified.as_mut().enable();
                    if tx.send(Ok(b"data: event-1\n\n".to_vec())).await.is_ok() {
                        tokio::select! {
                            biased;
                            _ = bg_cancel.cancelled() => {}
                            _ = req_cancel.cancelled() => {}
                            _ = notified => {
                                let _ = tx.send(Ok(b"data: event-2\n\n".to_vec())).await;
                            }
                        }
                    }
                    active_bg.fetch_sub(1, Ordering::AcqRel);
                    let _ = comp_tx.send(Ok(InvocationStats::default()));
                });

                return Ok(InvocationResponse {
                    head: HttpResponseHead {
                        status: 200,
                        headers: vec![
                            ("content-type".into(), "text/event-stream".into()),
                            ("cache-control".into(), "no-store".into()),
                        ],
                    },
                    body: ResponseBody::Stream(BodyStream::new(rx, stream_cancel)),
                    completion: comp_rx,
                });
            }

            if path == "/slow-sql" {
                sql_started.fetch_add(1, Ordering::AcqRel);
                let cancel = req.grant.scope().cancel.clone();
                let deadline = req.grant.scope().deadline;
                let sql_req = SqlRequest::guest(deadline, move || cancel.is_cancelled());
                let res = sql
                    .query_json_scoped(
                        "app_p-alpha",
                        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 50000000) SELECT COUNT(*) FROM cnt",
                        &[],
                        sql_req,
                    )
                    .await;
                if res.is_err() {
                    sql_cancelled.fetch_add(1, Ordering::AcqRel);
                    return Err(EngineError::Cancelled);
                }
                let (comp_tx, comp_rx) = oneshot::channel();
                let _ = comp_tx.send(Ok(InvocationStats::default()));
                return Ok(InvocationResponse {
                    head: HttpResponseHead {
                        status: 200,
                        headers: vec![("cache-control".into(), "no-store".into())],
                    },
                    body: ResponseBody::Bytes(b"sql-done".to_vec()),
                    completion: comp_rx,
                });
            }

            if path == "/neighbor-tx" {
                let cancel = req.grant.scope().cancel.clone();
                let deadline = req.grant.scope().deadline;
                let sql_req = SqlRequest::guest(deadline, move || cancel.is_cancelled());
                let mut stmts = vec![SqlStatement {
                    sql: "CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY, label TEXT NOT NULL)".into(),
                    params: vec![],
                }];
                for i in 1..=25 {
                    stmts.push(SqlStatement {
                        sql: "INSERT INTO ledger (id, label) VALUES (?, ?)".into(),
                        params: vec![serde_json::json!(i), serde_json::json!(format!("row-{i}"))],
                    });
                }
                sql.batch_json_scoped("app_p-beta", &stmts, sql_req)
                    .await
                    .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                let (comp_tx, comp_rx) = oneshot::channel();
                let _ = comp_tx.send(Ok(InvocationStats::default()));
                return Ok(InvocationResponse {
                    head: HttpResponseHead {
                        status: 200,
                        headers: vec![("cache-control".into(), "no-store".into())],
                    },
                    body: ResponseBody::Bytes(b"tx-committed".to_vec()),
                    completion: comp_rx,
                });
            }

            let body = if path == "/echo" {
                format!("len={}", req.request.body.len()).into_bytes()
            } else {
                b"ok".to_vec()
            };
            let (comp_tx, comp_rx) = oneshot::channel();
            let _ = comp_tx.send(Ok(InvocationStats::default()));
            Ok(InvocationResponse {
                head: HttpResponseHead {
                    status: 200,
                    headers: vec![
                        ("content-type".into(), "text/plain".into()),
                        ("cache-control".into(), "no-store".into()),
                    ],
                },
                body: ResponseBody::Bytes(body),
                completion: comp_rx,
            })
        })
    }

    fn evict_module(&self, _module_id: &str, _version: Option<u64>) {}
    fn stats(&self) -> EngineStats {
        EngineStats {
            total_invocations: self.invocations.load(Ordering::Relaxed) as u64,
            ..EngineStats::default()
        }
    }
    fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

fn build_resolver() -> Arc<StaticModuleResolver> {
    let resolver = StaticModuleResolver::new();
    resolver.register_project(
        "p-alpha",
        "main",
        Arc::new(ModuleGraph::single_esm("prj:p-alpha:main", 1, "index.mjs", "export default {}")),
        ExecutionLimits::default(),
    );
    resolver.register_project(
        "p-beta",
        "main",
        Arc::new(ModuleGraph::single_esm("prj:p-beta:main", 1, "index.mjs", "export default {}")),
        ExecutionLimits::default(),
    );
    resolver.register_system(
        SystemRole::Api,
        Arc::new(ModuleGraph::single_esm("sys:api", 1, "index.mjs", "export default {}")),
        ExecutionLimits::default(),
    );
    resolver.register_system(
        SystemRole::Auth,
        Arc::new(ModuleGraph::single_esm("sys:auth", 1, "index.mjs", "export default {}")),
        ExecutionLimits::default(),
    );
    resolver.register_system(
        SystemRole::Platform,
        Arc::new(ModuleGraph::single_esm("sys:platform", 1, "index.mjs", "export default {}")),
        ExecutionLimits::default(),
    );
    resolver
}

fn test_config(slow_client: SlowClientConfig) -> IngressConfig {
    IngressConfig {
        platform_domain: "mosetta.link".into(),
        projects_domain: "sites.mosetta.link".into(),
        rate_limit: RateLimitConfig {
            enabled: false,
            ..RateLimitConfig::default()
        },
        slow_client,
        ..IngressConfig::default()
    }
}

/// Read the HTTP status code from a raw HTTP/1.1 TCP response (e.g. `HTTP/1.1 408 Request Timeout`).
async fn read_raw_http1_status(stream: &mut TcpStream) -> u16 {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 512];
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        let n = tokio::time::timeout(Duration::from_secs(2), stream.read(&mut tmp))
            .await
            .expect("timed out reading HTTP/1.1 response")
            .unwrap();
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
            let line = String::from_utf8_lossy(&buf[..pos]);
            let code_str = line.split_whitespace().nth(1).expect("malformed status line");
            return code_str.parse::<u16>().unwrap();
        }
    }
    panic!(
        "did not receive HTTP/1.1 status line (got {} bytes: {:?})",
        buf.len(),
        String::from_utf8_lossy(&buf)
    );
}

#[tokio::test]
async fn http1_slow_upload_timeout_and_per_project_buffer_isolation_with_trusted_aliases() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    init_registry(&sql).await;
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let engine = SlowClientTestEngine::new(sql.clone());
    let orch = Orchestrator::new(
        engine.clone(),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let mut cfg = test_config(SlowClientConfig {
        header_read_timeout: Duration::from_millis(200),
        body_read_idle_timeout: Duration::from_millis(220),
        max_project_inflight_uploads: 2,
        max_node_inflight_uploads: 16,
        max_project_body_buffer_bytes: 64 * 1024,
        max_node_body_buffer_bytes: 512 * 1024,
        ..SlowClientConfig::default()
    });
    cfg.max_request_body_bytes = 128 * 1024;

    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), build_resolver());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let addr = server.public_addr;
    let client = reqwest::Client::builder().http1_only().build().unwrap();

    // 1. Open 2 stalled HTTP/1.1 uploads for project `p-alpha` across TWO DIFFERENT hosts
    //    (subdomain + verified custom domain) with spoofed client headers: both MUST charge
    //    the same trusted `ResourceOwner::Project("p-alpha")`.
    let mut slow1 = TcpStream::connect(addr).await.unwrap();
    let mut slow2 = TcpStream::connect(addr).await.unwrap();
    let part = vec![b'a'; 20 * 1024];
    let head1 = format!(
        "POST /echo HTTP/1.1\r\nHost: alpha.sites.mosetta.link\r\nX-Project-Id: p-beta\r\nContent-Length: {}\r\n\r\n",
        40 * 1024
    );
    let head2 = format!(
        "POST /echo HTTP/1.1\r\nHost: alpha.example.test\r\nX-Project-Id: p-beta\r\nContent-Length: {}\r\n\r\n",
        40 * 1024
    );
    slow1.write_all(head1.as_bytes()).await.unwrap();
    slow1.write_all(&part).await.unwrap();
    slow2.write_all(head2.as_bytes()).await.unwrap();
    slow2.write_all(&part).await.unwrap();

    let alpha_owner = ResourceOwner::Project("p-alpha".into());
    wait_until(
        Duration::from_secs(2),
        || {
            let u = state.slow_client.owner_usage(&alpha_owner);
            u.inflight_uploads == 2 && u.body_buffer_bytes == 40 * 1024
        },
        "two stalled uploads for p-alpha (subdomain + custom domain) reserved",
    )
    .await;

    // 2. A 3rd upload for p-alpha is rejected immediately with 429 BEFORE touching V8!
    let inv_before = engine.invocations.load(Ordering::Relaxed);
    let third = client
        .post(format!("http://{addr}/echo"))
        .header("host", "alpha.sites.mosetta.link")
        .body(vec![b'z'; 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(third.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        engine.invocations.load(Ordering::Relaxed),
        inv_before,
        "429 upload quota rejection must happen before V8 invocation"
    );

    // 3. Neighbor project `p-beta` AND trusted system `api.*` continue making immediate progress!
    let beta_resp = client
        .post(format!("http://{addr}/echo"))
        .header("host", "beta.sites.mosetta.link")
        .body(vec![b'b'; 8 * 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(beta_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(beta_resp.text().await.unwrap(), "len=8192");

    let sys_resp = client
        .post(format!("http://{addr}/echo"))
        .header("host", "api.mosetta.link")
        .body(vec![b's'; 4 * 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(sys_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(sys_resp.text().await.unwrap(), "len=4096");

    // 4. Oversized payload -> 413 Payload Too Large without buffering or invoking V8.
    let too_big = client
        .post(format!("http://{addr}/echo"))
        .header("host", "beta.sites.mosetta.link")
        .body(vec![b'L'; 140 * 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(too_big.status(), reqwest::StatusCode::PAYLOAD_TOO_LARGE);

    // 5. Both stalled uploads time out with 408 Request Timeout and release all buffers & slots.
    assert_eq!(read_raw_http1_status(&mut slow1).await, 408);
    assert_eq!(read_raw_http1_status(&mut slow2).await, 408);
    drop(slow1);
    drop(slow2);

    wait_until(
        Duration::from_secs(2),
        || {
            let m = state.slow_client.metrics();
            m.active_uploads == 0 && m.reserved_body_bytes == 0 && m.tracked_owners == 0
        },
        "upload buffers and owner slots released after 408 timeouts",
    )
    .await;
    assert!(state.slow_client.metrics().body_read_timeouts >= 2);

    // 6. Slowloris incomplete headers -> closed by header_read_timeout and connection released.
    let mut slowloris = TcpStream::connect(addr).await.unwrap();
    slowloris
        .write_all(b"GET /fast HTTP/1.1\r\nHost: alpha.sites.mosetta.link\r\nX-Incomplete: ")
        .await
        .unwrap();
    let mut eof_buf = [0u8; 64];
    let n = tokio::time::timeout(Duration::from_secs(2), slowloris.read(&mut eof_buf))
        .await
        .expect("slowloris connection must be closed by header_read_timeout")
        .unwrap_or(0);
    assert_eq!(n, 0, "expected server to close stalled header connection");
    drop(slowloris);

    drop(client);
    wait_until(
        Duration::from_secs(2),
        || state.slow_client.metrics().active_connections == 0,
        "all HTTP/1.1 connections closed",
    )
    .await;

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn http1_stalled_reader_vs_live_idle_sse_and_neighbor_latency() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    init_registry(&sql).await;
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let engine = SlowClientTestEngine::new(sql.clone());
    let orch = Orchestrator::new(
        engine.clone(),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let cfg = test_config(SlowClientConfig {
        response_write_idle_timeout: Duration::from_millis(220),
        max_project_streaming_responses: 2,
        max_node_streaming_responses: 16,
        ..SlowClientConfig::default()
    });
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), build_resolver());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let addr = server.public_addr;
    let client = reqwest::Client::builder().http1_only().build().unwrap();

    // 1. Measure baseline control latency for neighbor project `p-beta`.
    let baseline_start = Instant::now();
    for _ in 0..10 {
        let r = client
            .get(format!("http://{addr}/fast"))
            .header("host", "beta.sites.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), reqwest::StatusCode::OK);
        assert_eq!(r.text().await.unwrap(), "ok");
    }
    let baseline = baseline_start.elapsed();

    // 2. Start a LIVE SSE stream on `p-beta`: receives event-1, then sits SILENT for >2.5x
    //    `response_write_idle_timeout` without dropping!
    let mut live_sse = client
        .get(format!("http://{addr}/live-sse"))
        .header("host", "beta.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(live_sse.status(), reqwest::StatusCode::OK);
    let ev1 = tokio::time::timeout(Duration::from_secs(2), live_sse.chunk())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(ev1.as_ref(), b"data: event-1\n\n");
    let sse_silent_since = Instant::now();

    // 3. Open 2 stalled HTTP/1.1 readers on `p-alpha` that NEVER read response bytes.
    let mut stalled = Vec::new();
    for _ in 0..2 {
        let mut s = TcpStream::connect(addr).await.unwrap();
        s.write_all(b"GET /flood-stream HTTP/1.1\r\nHost: alpha.sites.mosetta.link\r\n\r\n")
            .await
            .unwrap();
        stalled.push(s);
    }

    let alpha_owner = ResourceOwner::Project("p-alpha".into());
    wait_until(
        Duration::from_secs(2),
        || state.slow_client.owner_usage(&alpha_owner).streaming_responses == 2,
        "2 stalled streams active for p-alpha",
    )
    .await;

    // 4. A 3rd streaming response on `p-alpha` is immediately rejected with 429 (and its grant revoked).
    let capped = client
        .get(format!("http://{addr}/flood-stream"))
        .header("host", "alpha.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(capped.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);

    // 5. Measure neighbor `p-beta` latency UNDER slow-client attack -> must remain fast!
    let under_load_start = Instant::now();
    for _ in 0..10 {
        let r = client
            .get(format!("http://{addr}/fast"))
            .header("host", "beta.sites.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), reqwest::StatusCode::OK);
        assert_eq!(r.text().await.unwrap(), "ok");
    }
    let under_load = under_load_start.elapsed();
    let max_allowed = (baseline * 8).max(Duration::from_millis(500));
    assert!(
        under_load <= max_allowed,
        "neighbor latency degraded excessively: baseline={baseline:?}, under_load={under_load:?}"
    );

    // 6. Wait for both stalled `p-alpha` streams to be timed out and cleaned up.
    wait_until(
        Duration::from_secs(3),
        || {
            state.slow_client.owner_usage(&alpha_owner).streaming_responses == 0
                && state.slow_client.metrics().response_write_timeouts >= 2
        },
        "stalled p-alpha HTTP/1.1 readers timed out and released",
    )
    .await;
    drop(stalled);

    // 7. Ensure live SSE has been silent > 520ms (> 2.3x response_write_idle_timeout),
    //    then emit event-2 and verify it arrives intact!
    let min_silence = Duration::from_millis(520);
    if let Some(rem) = min_silence.checked_sub(sse_silent_since.elapsed()) {
        tokio::time::sleep(rem).await;
    }
    engine.sse_release.notify_waiters();
    let ev2 = tokio::time::timeout(Duration::from_secs(2), live_sse.chunk())
        .await
        .expect("live silent SSE must NOT be dropped for lack of events")
        .unwrap()
        .expect("expected event-2");
    assert_eq!(ev2.as_ref(), b"data: event-2\n\n");
    assert!(live_sse.chunk().await.unwrap().is_none());

    wait_until(
        Duration::from_secs(2),
        || {
            orch.metrics().active_grants == 0
                && engine.active_streams.load(Ordering::Acquire) == 0
                && state.slow_client.metrics().active_streaming_responses == 0
                && state.slow_client.metrics().tracked_owners == 0
        },
        "all grants, producer tasks, and stream guards released",
    )
    .await;

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn http2_single_stalled_stream_cancels_without_breaking_sibling_stream_or_live_sse() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    init_registry(&sql).await;
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let engine = SlowClientTestEngine::new(sql.clone());
    let orch = Orchestrator::new(
        engine.clone(),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let cfg = test_config(SlowClientConfig {
        body_read_idle_timeout: Duration::from_millis(200),
        response_write_idle_timeout: Duration::from_millis(220),
        h2_initial_stream_window_size: 64 * 1024,
        h2_initial_connection_window_size: 256 * 1024,
        ..SlowClientConfig::default()
    });
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), build_resolver());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let addr = server.public_addr;

    // Open ONE single HTTP/2 (`h2c`) multiplexed connection with a 64 KiB stream receive window.
    let tcp = TcpStream::connect(addr).await.unwrap();
    let (mut h2_sender, h2_conn) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .initial_stream_window_size(64 * 1024)
        .handshake(TokioIo::new(tcp))
        .await
        .unwrap();
    let h2_driver = tokio::spawn(async move {
        let _ = h2_conn.await;
    });

    // Stream 1 (p-alpha): opens `/flood-stream` and NEVER reads its body -> exhausts Stream 1's H2 window!
    let stalled_req = Request::builder()
        .method(Method::GET)
        .version(Version::HTTP_2)
        .uri("http://alpha.sites.mosetta.link/flood-stream")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let stalled_resp = h2_sender.send_request(stalled_req).await.unwrap();
    assert_eq!(stalled_resp.status(), StatusCode::OK);

    // Stream 2 (p-beta, SAME H2 connection): live silent SSE stream!
    let sse_req = Request::builder()
        .method(Method::GET)
        .version(Version::HTTP_2)
        .uri("http://beta.sites.mosetta.link/live-sse")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let sse_resp = h2_sender.send_request(sse_req).await.unwrap();
    assert_eq!(sse_resp.status(), StatusCode::OK);
    let mut sse_body = sse_resp.into_body();
    let first = tokio::time::timeout(Duration::from_secs(2), sse_body.frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .into_data()
        .unwrap();
    assert_eq!(first.as_ref(), b"data: event-1\n\n");
    let sse_silent_since = Instant::now();

    // Stream 3..12 (p-beta, SAME H2 connection): fast neighbor requests keep succeeding while Stream 1 stalls!
    for i in 0..10 {
        let req = Request::builder()
            .method(Method::GET)
            .version(Version::HTTP_2)
            .uri(format!("http://beta.sites.mosetta.link/fast?i={i}"))
            .body(Full::new(Bytes::new()))
            .unwrap();
        let resp = h2_sender.send_request(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let b = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(b.as_ref(), b"ok");
    }

    // Stream 1 MUST be aborted by server watchdog (`RST_STREAM`) releasing p-alpha's grant & stream slot
    // while Stream 2 (SSE) stays alive on the SAME H2 connection!
    let alpha_owner = ResourceOwner::Project("p-alpha".into());
    wait_until(
        Duration::from_secs(3),
        || {
            state.slow_client.owner_usage(&alpha_owner).streaming_responses == 0
                && state.slow_client.metrics().response_write_timeouts >= 1
        },
        "stalled H2 stream 1 cancelled by server watchdog",
    )
    .await;

    // Reading the remainder of Stream 1 sees a stream reset/error (NOT a clean full stream) and never hangs.
    let mut stalled_body = stalled_resp.into_body();
    let mut saw_err = false;
    while let Some(res) = tokio::time::timeout(Duration::from_secs(2), stalled_body.frame())
        .await
        .expect("draining cancelled H2 stream must not hang")
    {
        if res.is_err() {
            saw_err = true;
            break;
        }
    }
    assert!(saw_err, "stalled HTTP/2 stream must receive RST_STREAM error");
    drop(stalled_body);

    // Stream 2 (live silent SSE on the SAME H2 connection) survives > 520ms silence and receives event-2!
    let min_silence = Duration::from_millis(520);
    if let Some(rem) = min_silence.checked_sub(sse_silent_since.elapsed()) {
        tokio::time::sleep(rem).await;
    }
    engine.sse_release.notify_waiters();
    let second = tokio::time::timeout(Duration::from_secs(2), sse_body.frame())
        .await
        .expect("live H2 SSE must survive silence on same connection as cancelled stalled stream")
        .unwrap()
        .unwrap()
        .into_data()
        .unwrap();
    assert_eq!(second.as_ref(), b"data: event-2\n\n");
    assert!(
        sse_body.collect().await.unwrap().to_bytes().is_empty(),
        "expected clean EOF with no extra bytes after event-2"
    );

    // Also verify HTTP/2 client-initiated RST_STREAM mid-stream revokes grant & stream slot immediately!
    let cancel_req = Request::builder()
        .method(Method::GET)
        .version(Version::HTTP_2)
        .uri("http://alpha.sites.mosetta.link/flood-stream")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let cancel_resp = h2_sender.send_request(cancel_req).await.unwrap();
    assert_eq!(cancel_resp.status(), StatusCode::OK);
    wait_until(
        Duration::from_secs(2),
        || state.slow_client.owner_usage(&alpha_owner).streaming_responses == 1,
        "H2 stream active before client RST_STREAM",
    )
    .await;
    drop(cancel_resp);
    wait_until(
        Duration::from_secs(2),
        || {
            state.slow_client.owner_usage(&alpha_owner).streaming_responses == 0
                && orch.metrics().active_grants == 0
        },
        "client-initiated H2 RST_STREAM released grant and stream slot",
    )
    .await;

    // Also verify HTTP/2 slow streaming upload -> 408 Request Timeout & buffer release!
    let tcp_up = TcpStream::connect(addr).await.unwrap();
    let (mut up_sender, up_conn) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .handshake(TokioIo::new(tcp_up))
        .await
        .unwrap();
    let up_driver = tokio::spawn(async move {
        let _ = up_conn.await;
    });
    let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, Infallible>>(4);
    tx.send(Ok(Frame::data(Bytes::from(vec![b'u'; 16 * 1024]))))
        .await
        .unwrap();
    let stream_body = StreamBody::new(tokio_stream_from_mpsc(rx));
    let up_req = Request::builder()
        .method(Method::POST)
        .version(Version::HTTP_2)
        .uri("http://alpha.sites.mosetta.link/echo")
        .body(stream_body)
        .unwrap();
    // Hold `tx` open without sending more frames -> server returns 408 Request Timeout!
    let up_resp = tokio::time::timeout(Duration::from_secs(2), up_sender.send_request(up_req))
        .await
        .expect("H2 slow upload must time out")
        .unwrap();
    assert_eq!(up_resp.status(), StatusCode::REQUEST_TIMEOUT);
    let _ = up_resp.into_body().collect().await;
    drop(tx);
    drop(up_sender);
    let _ = up_driver.await;

    drop(h2_sender);
    let _ = h2_driver.await;

    wait_until(
        Duration::from_secs(2),
        || {
            let m = state.slow_client.metrics();
            orch.metrics().active_grants == 0
                && engine.active_streams.load(Ordering::Acquire) == 0
                && m.active_connections == 0
                && m.active_uploads == 0
                && m.reserved_body_bytes == 0
                && m.active_streaming_responses == 0
                && m.tracked_owners == 0
        },
        "all H2 connections, grants, buffers, and stream slots released",
    )
    .await;

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn cluster_h2c_replica_proxy_stalled_reader_cancels_upstream_and_preserves_live_sse() {
    let dir = TempDir::new().unwrap();

    // Start worker node
    let w_sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("w-sql"))).unwrap();
    init_registry(&w_sql).await;
    let w_storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("w-store"))).unwrap();
    let w_engine = SlowClientTestEngine::new(w_sql.clone());
    let w_orch = Orchestrator::new(
        w_engine.clone(),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let mut w_cfg = test_config(SlowClientConfig {
        body_read_idle_timeout: Duration::from_millis(220),
        response_write_idle_timeout: Duration::from_millis(250),
        ..SlowClientConfig::default()
    });
    w_cfg.node_role = "worker".into();
    w_cfg.cluster.node_id = "worker-1".into();
    w_cfg.local_node_cap = Some(16);
    let worker_state = IngressState::new(w_cfg, w_sql.clone(), w_storage, w_orch.clone(), build_resolver());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let worker = IngressServer::bind(bind, bind, worker_state.clone()).await.unwrap();

    // Start edge node proxying over HTTP/2 (`h2c`) to worker
    let e_sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("e-sql"))).unwrap();
    init_registry(&e_sql).await;
    let e_storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("e-store"))).unwrap();
    let e_orch = Orchestrator::new(
        SlowClientTestEngine::new(e_sql.clone()),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let mut e_cfg = test_config(SlowClientConfig {
        body_read_idle_timeout: Duration::from_millis(200),
        response_write_idle_timeout: Duration::from_millis(220),
        ..SlowClientConfig::default()
    });
    e_cfg.node_role = "edge".into();
    e_cfg.cluster.node_id = "edge-1".into();
    e_cfg.balancer = Some(BalancerConfig {
        local_node_id: "edge-1".into(),
        local_role: NodeRole::Edge,
        local_raw_cap: Some(4),
        peers: vec![PeerNodeConfig {
            node_id: "worker-1".into(),
            role: NodeRole::Worker,
            proxy_url: format!("http://{}", worker.public_addr),
            internal_url: format!("http://{}", worker.internal_addr),
            effective_cap_hint: 16,
        }],
        ..BalancerConfig::default()
    });
    let edge_state = IngressState::new(e_cfg, e_sql.clone(), e_storage, e_orch.clone(), build_resolver());
    let edge = IngressServer::bind(bind, bind, edge_state.clone()).await.unwrap();
    let edge_bal = edge_state.balancer.as_ref().unwrap().clone();

    // 1. Stalled HTTP/2 client reading a proxied `/flood-stream` via edge -> worker.
    let tcp = TcpStream::connect(edge.public_addr).await.unwrap();
    let (mut h2_sender, h2_conn) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .initial_stream_window_size(64 * 1024)
        .handshake(TokioIo::new(tcp))
        .await
        .unwrap();
    let h2_driver = tokio::spawn(async move {
        let _ = h2_conn.await;
    });

    let stalled_req = Request::builder()
        .method(Method::GET)
        .version(Version::HTTP_2)
        .uri("http://alpha.sites.mosetta.link/flood-stream")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let stalled_resp = h2_sender.send_request(stalled_req).await.unwrap();
    assert_eq!(stalled_resp.status(), StatusCode::OK);

    // 2. Concurrent LIVE silent SSE through the SAME edge -> worker `h2c` proxy!
    let sse_req = Request::builder()
        .method(Method::GET)
        .version(Version::HTTP_2)
        .uri("http://beta.sites.mosetta.link/live-sse")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let sse_resp = h2_sender.send_request(sse_req).await.unwrap();
    assert_eq!(sse_resp.status(), StatusCode::OK);
    let mut sse_body = sse_resp.into_body();
    let ev1 = tokio::time::timeout(Duration::from_secs(2), sse_body.frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .into_data()
        .unwrap();
    assert_eq!(ev1.as_ref(), b"data: event-1\n\n");
    let sse_silent_since = Instant::now();

    // 3. Neighbor fast reads through edge -> worker succeed while stalled stream is active.
    for _ in 0..5 {
        let req = Request::builder()
            .method(Method::GET)
            .version(Version::HTTP_2)
            .uri("http://beta.sites.mosetta.link/fast")
            .body(Full::new(Bytes::new()))
            .unwrap();
        let r = h2_sender.send_request(req).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.into_body().collect().await.unwrap().to_bytes().as_ref(), b"ok");
    }

    // 4. Stalled proxied stream times out on edge -> RST_STREAM to worker -> worker revokes p-alpha grant!
    let alpha_owner = ResourceOwner::Project("p-alpha".into());
    wait_until(
        Duration::from_secs(3),
        || {
            edge_state.slow_client.owner_usage(&alpha_owner).streaming_responses == 0
                && worker_state.slow_client.owner_usage(&alpha_owner).streaming_responses == 0
                && w_orch.metrics().active_grants == 1 // only p-beta's live SSE remains!
        },
        "stalled proxied stream cancelled on both edge and worker",
    )
    .await;
    drop(stalled_resp);

    // 5. Live silent SSE through edge -> worker survives > 520ms silence and delivers event-2!
    let min_silence = Duration::from_millis(520);
    if let Some(rem) = min_silence.checked_sub(sse_silent_since.elapsed()) {
        tokio::time::sleep(rem).await;
    }
    w_engine.sse_release.notify_waiters();
    let ev2 = tokio::time::timeout(Duration::from_secs(2), sse_body.frame())
        .await
        .expect("proxied live silent SSE must survive without false timeout")
        .unwrap()
        .unwrap()
        .into_data()
        .unwrap();
    assert_eq!(ev2.as_ref(), b"data: event-2\n\n");
    assert!(
        sse_body.collect().await.unwrap().to_bytes().is_empty(),
        "expected clean EOF with no extra bytes after event-2"
    );

    // 6. Slow upload on cluster entry node times out (408) BEFORE forwarding to worker!
    let w_inv_before = w_engine.invocations.load(Ordering::Relaxed);
    let mut slow_up = TcpStream::connect(edge.public_addr).await.unwrap();
    slow_up
        .write_all(b"POST /echo HTTP/1.1\r\nHost: alpha.sites.mosetta.link\r\nContent-Length: 4096\r\n\r\npartial")
        .await
        .unwrap();
    assert_eq!(read_raw_http1_status(&mut slow_up).await, 408);
    drop(slow_up);
    assert_eq!(
        w_engine.invocations.load(Ordering::Relaxed),
        w_inv_before,
        "stalled upload must fail on entry node without invoking worker"
    );

    drop(h2_sender);
    let _ = h2_driver.await;

    wait_until(
        Duration::from_secs(2),
        || {
            edge_bal.predicted_inflight_total() == 0
                && w_orch.metrics().active_grants == 0
                && edge_state.slow_client.metrics().active_streaming_responses == 0
                && edge_state.slow_client.metrics().reserved_body_bytes == 0
                && worker_state.slow_client.metrics().active_streaming_responses == 0
        },
        "all cluster proxy predicted_inflight, worker grants, and stream guards released",
    )
    .await;

    edge.shutdown().await;
    worker.shutdown().await;
    e_orch.shutdown().await;
    w_orch.shutdown().await;
    e_sql.shutdown();
    w_sql.shutdown();
}

#[tokio::test]
async fn external_upstream_proxy_slow_upload_stalled_reader_and_live_sse() {
    // Mock external HTTP/1.1 upstream with active-stream tracking.
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();
    let upstream_shutdown = CancellationToken::new();
    let upstream_active = Arc::new(AtomicUsize::new(0));
    let upstream_sse_release = Arc::new(Notify::new());

    {
        let shutdown = upstream_shutdown.clone();
        let active = upstream_active.clone();
        let sse_rel = upstream_sse_release.clone();
        tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    _ = shutdown.cancelled() => break,
                    r = upstream_listener.accept() => r,
                };
                let Ok((stream, _)) = accepted else { continue };
                let active = active.clone();
                let sse_rel = sse_rel.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let active = active.clone();
                        let sse_rel = sse_rel.clone();
                        async move {
                            let path = req.uri().path().to_string();
                            if path == "/upstream-flood" {
                                let (tx, rx) = mpsc::channel(4);
                                let cancel = CancellationToken::new();
                                let bg_cancel = cancel.clone();
                                active.fetch_add(1, Ordering::AcqRel);
                                let a = active.clone();
                                tokio::spawn(async move {
                                    let chunk = vec![b'U'; 32 * 1024];
                                    loop {
                                        let sent = tokio::select! {
                                            biased;
                                            _ = bg_cancel.cancelled() => break,
                                            r = tx.send(Ok(chunk.clone())) => r,
                                        };
                                        if sent.is_err() {
                                            break;
                                        }
                                        tokio::task::yield_now().await;
                                    }
                                    a.fetch_sub(1, Ordering::AcqRel);
                                });
                                return Ok::<Response<IngressBody>, Infallible>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header("content-type", "application/octet-stream")
                                        .body(IngressBody::from_engine_stream(BodyStream::new(
                                            rx, cancel,
                                        )))
                                        .unwrap(),
                                );
                            }
                            if path == "/upstream-sse" {
                                let (tx, rx) = mpsc::channel(4);
                                let cancel = CancellationToken::new();
                                let bg_cancel = cancel.clone();
                                active.fetch_add(1, Ordering::AcqRel);
                                let a = active.clone();
                                tokio::spawn(async move {
                                    let wait = sse_rel.notified();
                                    tokio::pin!(wait);
                                    wait.as_mut().enable();
                                    if tx.send(Ok(b"data: up-1\n\n".to_vec())).await.is_ok() {
                                        tokio::select! {
                                            biased;
                                            _ = bg_cancel.cancelled() => {}
                                            _ = wait => {
                                                let _ = tx.send(Ok(b"data: up-2\n\n".to_vec())).await;
                                            }
                                        }
                                    }
                                    a.fetch_sub(1, Ordering::AcqRel);
                                });
                                return Ok(Response::builder()
                                    .status(StatusCode::OK)
                                    .header(
                                        HeaderName::from_static("content-type"),
                                        HeaderValue::from_static("text/event-stream"),
                                    )
                                    .body(IngressBody::from_engine_stream(BodyStream::new(
                                        rx, cancel,
                                    )))
                                    .unwrap());
                            }
                            let bytes = req
                                .into_body()
                                .collect()
                                .await
                                .map(|c| c.to_bytes().len())
                                .unwrap_or(0);
                            Ok(Response::builder()
                                .status(StatusCode::OK)
                                .body(IngressBody::from_bytes(format!("up-len={bytes}")))
                                .unwrap())
                        }
                    });
                    let mut b = auto::Builder::new(TokioExecutor::new());
                    b.http1().keep_alive(true);
                    let _ = b.serve_connection(io, svc).await;
                });
            }
        });
    }

    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    init_registry(&sql).await;
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let orch = Orchestrator::new(
        SlowClientTestEngine::new(sql.clone()),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let mut cfg = test_config(SlowClientConfig {
        body_read_idle_timeout: Duration::from_millis(200),
        response_write_idle_timeout: Duration::from_millis(220),
        ..SlowClientConfig::default()
    });
    cfg.upstream_routes =
        parse_upstream_routes(&format!("idp.mosetta.link=http://{upstream_addr}")).unwrap();
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), build_resolver());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let addr = server.public_addr;

    // 1. Slow upload to external upstream -> 408 Request Timeout & upload slot released.
    let mut slow_up = TcpStream::connect(addr).await.unwrap();
    slow_up
        .write_all(b"POST /upload HTTP/1.1\r\nHost: idp.mosetta.link\r\nContent-Length: 8192\r\n\r\nhello")
        .await
        .unwrap();
    assert_eq!(read_raw_http1_status(&mut slow_up).await, 408);
    drop(slow_up);

    // 2. Stalled HTTP/2 reader on external upstream `/upstream-flood` -> times out & closes upstream!
    let tcp = TcpStream::connect(addr).await.unwrap();
    let (mut h2_sender, h2_conn) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .initial_stream_window_size(64 * 1024)
        .handshake(TokioIo::new(tcp))
        .await
        .unwrap();
    let h2_driver = tokio::spawn(async move {
        let _ = h2_conn.await;
    });

    let flood_req = Request::builder()
        .method(Method::GET)
        .version(Version::HTTP_2)
        .uri("http://idp.mosetta.link/upstream-flood")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let flood_resp = h2_sender.send_request(flood_req).await.unwrap();
    assert_eq!(flood_resp.status(), StatusCode::OK);

    // 3. Live silent SSE on external upstream survives > 520ms silence on the SAME H2 connection!
    let sse_req = Request::builder()
        .method(Method::GET)
        .version(Version::HTTP_2)
        .uri("http://idp.mosetta.link/upstream-sse")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let sse_resp = h2_sender.send_request(sse_req).await.unwrap();
    assert_eq!(sse_resp.status(), StatusCode::OK);
    let mut sse_body = sse_resp.into_body();
    let up1 = tokio::time::timeout(Duration::from_secs(2), sse_body.frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .into_data()
        .unwrap();
    assert_eq!(up1.as_ref(), b"data: up-1\n\n");
    let sse_silent_since = Instant::now();

    // Stalled upstream flood stream cancels and tears down upstream TCP connection (leaving only SSE active).
    wait_until(
        Duration::from_secs(3),
        || {
            state.slow_client.metrics().active_streaming_responses == 1
                && upstream_active.load(Ordering::Acquire) == 1
        },
        "stalled upstream proxy stream aborted and upstream TCP closed",
    )
    .await;
    drop(flood_resp);

    // Silent upstream SSE receives up-2 cleanly after > 520ms silence.
    let min_silence = Duration::from_millis(520);
    if let Some(rem) = min_silence.checked_sub(sse_silent_since.elapsed()) {
        tokio::time::sleep(rem).await;
    }
    upstream_sse_release.notify_waiters();
    let up2 = tokio::time::timeout(Duration::from_secs(2), sse_body.frame())
        .await
        .expect("external upstream live silent SSE must survive")
        .unwrap()
        .unwrap()
        .into_data()
        .unwrap();
    assert_eq!(up2.as_ref(), b"data: up-2\n\n");
    assert!(
        sse_body.collect().await.unwrap().to_bytes().is_empty(),
        "expected clean EOF with no extra bytes after event-2"
    );

    drop(h2_sender);
    let _ = h2_driver.await;

    wait_until(
        Duration::from_secs(2),
        || {
            let m = state.slow_client.metrics();
            upstream_active.load(Ordering::Acquire) == 0
                && m.active_uploads == 0
                && m.active_streaming_responses == 0
                && m.reserved_body_bytes == 0
        },
        "all external upstream proxy resources released",
    )
    .await;

    upstream_shutdown.cancel();
    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn mass_simultaneous_disconnect_cancels_sql_releases_permits_without_interrupting_neighbor_tx()
{
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    init_registry(&sql).await;
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let engine = SlowClientTestEngine::new(sql.clone());
    let orch = Orchestrator::new(
        engine.clone(),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let cfg = test_config(SlowClientConfig::default());
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), build_resolver());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let addr = server.public_addr;

    // 1. Open 12 simultaneous slow SQL requests for `p-alpha` (occupying permits + scoped SQL).
    let mut sockets = Vec::with_capacity(12);
    for _ in 0..12 {
        let mut s = TcpStream::connect(addr).await.unwrap();
        s.write_all(b"GET /slow-sql HTTP/1.1\r\nHost: alpha.sites.mosetta.link\r\n\r\n")
            .await
            .unwrap();
        sockets.push(s);
    }

    wait_until(
        Duration::from_secs(3),
        || engine.sql_started.load(Ordering::Acquire) >= 6,
        "multiple p-alpha scoped SQL queries running",
    )
    .await;

    // 2. Simultaneously launch neighbor `p-beta`'s multi-statement SQL transaction AND abruptly drop
    //    ALL 12 `p-alpha` sockets at once!
    let client = reqwest::Client::builder().http1_only().build().unwrap();
    let neighbor_tx = tokio::spawn(async move {
        let r = client
            .post(format!("http://{addr}/neighbor-tx"))
            .header("host", "beta.sites.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), reqwest::StatusCode::OK);
        assert_eq!(r.text().await.unwrap(), "tx-committed");
    });

    // Mass simultaneous disconnect of all 12 `p-alpha` clients!
    drop(sockets);

    neighbor_tx.await.unwrap();

    // 3. Verify `p-alpha` SQL queries received cancellation signals and all permits/grants/connections freed.
    wait_until(
        Duration::from_secs(4),
        || {
            let sm = sql.metrics_snapshot();
            let scm = state.slow_client.metrics();
            orch.metrics().active_grants == 0
                && sm.scoped_active_requests == 0
                && scm.active_connections == 0
                && scm.active_uploads == 0
                && scm.reserved_body_bytes == 0
                && scm.active_streaming_responses == 0
                && scm.tracked_owners == 0
        },
        "all grants, scoped SQL requests, and ingress guards released after mass disconnect",
    )
    .await;

    let sql_metrics = sql.metrics_snapshot();
    assert!(
        sql_metrics.scoped_cancellations > 0 || engine.sql_cancelled.load(Ordering::Acquire) > 0,
        "mass disconnect must cancel in-flight scoped SQL queries (scoped_cancellations={}, engine_cancelled={})",
        sql_metrics.scoped_cancellations,
        engine.sql_cancelled.load(Ordering::Acquire),
    );

    // 4. Independent read confirms neighbor `p-beta`'s committed transaction was NOT interrupted!
    let check = sql
        .query_prepared(
            "app_p-beta",
            PreparedSql::new("SELECT COUNT(*) FROM ledger", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
    assert_eq!(check.rows[0][0], SqlValue::Integer(25));

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn node_connection_cap_and_s3_slow_upload_timeout_leaves_no_partial_object() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    init_registry(&sql).await;
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let orch = Orchestrator::new(
        SlowClientTestEngine::new(sql.clone()),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let creds = S3Credentials {
        access_key_id: "AKIASLOWCLIENTTEST".into(),
        secret_access_key: "super-secret-slow-client-s3-key".into(),
    };
    let mut cfg = test_config(SlowClientConfig {
        max_connections: 3,
        header_read_timeout: Duration::from_secs(5),
        body_read_idle_timeout: Duration::from_millis(200),
        response_write_idle_timeout: Duration::from_millis(220),
        ..SlowClientConfig::default()
    });
    cfg.s3_gateway = Some(S3GatewayConfig::new(creds.clone()));

    let state = IngressState::new(cfg, sql.clone(), storage.clone(), orch.clone(), build_resolver());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let addr = server.public_addr;

    // 1. Saturate public `max_connections = 3`; a 4th public connection is rejected immediately.
    let mut held = Vec::new();
    for _ in 0..3 {
        held.push(TcpStream::connect(addr).await.unwrap());
    }
    wait_until(
        Duration::from_secs(2),
        || state.slow_client.metrics().active_connections == 3,
        "3 public connections accepted",
    )
    .await;

    let mut fourth = TcpStream::connect(addr).await.unwrap();
    let _ = fourth.write_all(b"GET /fast HTTP/1.1\r\nHost: beta.sites.mosetta.link\r\n\r\n").await;
    let mut buf = [0u8; 32];
    let n = tokio::time::timeout(Duration::from_secs(2), fourth.read(&mut buf))
        .await
        .expect("excess connection must be closed promptly")
        .unwrap_or(0);
    assert_eq!(n, 0, "4th connection exceeding max_connections must be closed");
    assert!(state.slow_client.metrics().rejected_connections >= 1);

    // Internal health endpoint MUST remain reachable even when public max_connections is saturated!
    let int_client = reqwest::Client::builder().http1_only().build().unwrap();
    let health = int_client
        .get(format!("http://{}/__mosetta_vps_health__", server.internal_addr))
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), reqwest::StatusCode::OK);

    drop(fourth);
    drop(held);
    wait_until(
        Duration::from_secs(2),
        || state.slow_client.metrics().active_connections == 0,
        "public connections released",
    )
    .await;

    // 2. S3 SigV4 PUT that stalls mid-upload -> 408 Request Timeout and NO partial object stored!
    let full_payload = vec![b'S'; 16 * 1024];
    let payload_sha = sha256_hex(&full_payload);
    let signed = sign_request(
        "PUT",
        "http://s3.mosetta.link/assets/stalled.bin",
        &creds,
        SIGV4_DEFAULT_REGION,
        &payload_sha,
        &BTreeMap::new(),
        SystemTime::now(),
    )
    .unwrap();

    let mut s3_sock = TcpStream::connect(addr).await.unwrap();
    let s3_head = format!(
        "PUT /assets/stalled.bin HTTP/1.1\r\nHost: s3.mosetta.link\r\nAuthorization: {}\r\nx-amz-date: {}\r\nx-amz-content-sha256: {}\r\nContent-Length: {}\r\n\r\n",
        signed.authorization,
        signed.x_amz_date,
        signed.x_amz_content_sha256,
        full_payload.len()
    );
    s3_sock.write_all(s3_head.as_bytes()).await.unwrap();
    s3_sock.write_all(&full_payload[..2048]).await.unwrap();

    assert_eq!(read_raw_http1_status(&mut s3_sock).await, 408);
    drop(s3_sock);

    // Verify no partial/corrupt object was committed to ObjectStore.
    assert!(
        storage
            .head("assets", "stalled.bin", Default::default())
            .await
            .is_err(),
        "stalled S3 upload must NOT commit a partial object"
    );

    // Also verify a normal static file download (`StorageStream`) releases buffer & stream guard cleanly.
    storage
        .put_bytes(
            "cdn",
            "files/blob.bin",
            &vec![b'D'; 96 * 1024],
            PutOptions {
                content_type: Some("application/octet-stream".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();
    let ok_static = int_client
        .get(format!("http://{addr}/files/blob.bin"))
        .header("host", "cdn.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(ok_static.status(), reqwest::StatusCode::OK);
    assert_eq!(ok_static.bytes().await.unwrap().len(), 96 * 1024);

    // Also verify static `StorageStream` with stalled HTTP/2 client (initial window = 0) times out & frees guard!
    let tcp_st = TcpStream::connect(addr).await.unwrap();
    let (mut st_sender, st_conn) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .initial_stream_window_size(0)
        .handshake(TokioIo::new(tcp_st))
        .await
        .unwrap();
    let st_driver = tokio::spawn(async move {
        let _ = st_conn.await;
    });
    let st_req = Request::builder()
        .method(Method::GET)
        .version(Version::HTTP_2)
        .uri("http://cdn.mosetta.link/files/blob.bin")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let st_resp = st_sender.send_request(st_req).await.unwrap();
    assert_eq!(st_resp.status(), StatusCode::OK);
    wait_until(
        Duration::from_secs(3),
        || {
            state.slow_client.metrics().active_streaming_responses == 0
                && state.slow_client.metrics().response_write_timeouts >= 1
        },
        "stalled StorageStream with H2 initial_window_size=0 timed out and freed buffer/guard",
    )
    .await;
    drop(st_resp);
    drop(st_sender);
    let _ = st_driver.await;

    drop(int_client);
    wait_until(
        Duration::from_secs(2),
        || {
            let m = state.slow_client.metrics();
            m.active_connections == 0
                && m.active_uploads == 0
                && m.reserved_body_bytes == 0
                && m.active_streaming_responses == 0
                && m.tracked_owners == 0
        },
        "all S3 and static resources released",
    )
    .await;

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

/// Minimal `futures::Stream` adapter over `tokio::sync::mpsc::Receiver` for HTTP/2 streaming request bodies.
fn tokio_stream_from_mpsc<T>(
    rx: mpsc::Receiver<T>,
) -> impl futures::Stream<Item = T> + Unpin {
    struct MpscStream<T>(mpsc::Receiver<T>);
    impl<T> futures::Stream for MpscStream<T> {
        type Item = T;
        fn poll_next(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            self.0.poll_recv(cx)
        }
    }
    MpscStream(rx)
}

#[tokio::test]
async fn system_routes_respect_finite_owner_and_node_caps_while_neighbor_progresses() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    init_registry(&sql).await;
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let engine = SlowClientTestEngine::new(sql.clone());
    let orch = Orchestrator::new(
        engine.clone(),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let cfg = test_config(SlowClientConfig {
        body_read_idle_timeout: Duration::from_millis(220),
        response_write_idle_timeout: Duration::from_millis(220),
        max_project_inflight_uploads: 2,
        max_node_inflight_uploads: 3,
        max_project_body_buffer_bytes: 32 * 1024,
        max_node_body_buffer_bytes: 48 * 1024,
        max_project_streaming_responses: 2,
        max_node_streaming_responses: 3,
        ..SlowClientConfig::default()
    });
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), build_resolver());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let addr = server.public_addr;
    let client = reqwest::Client::builder().http1_only().build().unwrap();

    // 1. Saturate public System(Api) with 2 stalled uploads (16 KiB each = 32 KiB owner cap).
    let mut api_up1 = TcpStream::connect(addr).await.unwrap();
    let mut api_up2 = TcpStream::connect(addr).await.unwrap();
    let part = vec![b'a'; 16 * 1024];
    let head = "POST /echo HTTP/1.1\r\nHost: api.mosetta.link\r\nContent-Length: 32768\r\n\r\n";
    api_up1.write_all(head.as_bytes()).await.unwrap();
    api_up1.write_all(&part).await.unwrap();
    api_up2.write_all(head.as_bytes()).await.unwrap();
    api_up2.write_all(&part).await.unwrap();

    let api_owner = ResourceOwner::System(SystemRole::Api);
    wait_until(
        Duration::from_secs(2),
        || {
            let u = state.slow_client.owner_usage(&api_owner);
            u.inflight_uploads == 2 && u.body_buffer_bytes == 32 * 1024
        },
        "System(Api) holds 2 uploads and 32 KiB",
    )
    .await;

    // 3rd upload to System(Api) hits finite per-owner cap -> 429!
    let api_3rd = client
        .post(format!("http://{addr}/echo"))
        .header("host", "api.mosetta.link")
        .body(vec![b'x'; 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(api_3rd.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);

    // Neighbor project `p-beta` STILL makes progress while System(Api) is saturated!
    let beta_ok = client
        .post(format!("http://{addr}/echo"))
        .header("host", "beta.sites.mosetta.link")
        .body(vec![b'b'; 8 * 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(beta_ok.status(), reqwest::StatusCode::OK);
    assert_eq!(beta_ok.text().await.unwrap(), "len=8192");

    // 3rd node-wide upload on System(Auth) fills absolute node ceiling (3/3 uploads, 48/48 KiB).
    let mut auth_up = TcpStream::connect(addr).await.unwrap();
    auth_up
        .write_all(b"POST /echo HTTP/1.1\r\nHost: auth.mosetta.link\r\nContent-Length: 32768\r\n\r\n")
        .await
        .unwrap();
    auth_up.write_all(&part).await.unwrap();
    wait_until(
        Duration::from_secs(2),
        || {
            let m = state.slow_client.metrics();
            m.active_uploads == 3 && m.reserved_body_bytes == 48 * 1024
        },
        "node upload ceiling 3/3 reached across System roles",
    )
    .await;

    // Another System route (`platform`) MUST hit absolute node ceiling -> 503!
    let plat_over = client
        .post(format!("http://{addr}/echo"))
        .header("host", "platform.mosetta.link")
        .body(vec![b'p'; 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(plat_over.status(), reqwest::StatusCode::SERVICE_UNAVAILABLE);

    // All stalled uploads time out with 408 and release every byte and slot.
    assert_eq!(read_raw_http1_status(&mut api_up1).await, 408);
    assert_eq!(read_raw_http1_status(&mut api_up2).await, 408);
    assert_eq!(read_raw_http1_status(&mut auth_up).await, 408);
    drop((api_up1, api_up2, auth_up));

    wait_until(
        Duration::from_secs(2),
        || {
            let m = state.slow_client.metrics();
            m.active_uploads == 0 && m.reserved_body_bytes == 0 && m.active_streaming_responses == 0
        },
        "upload and pre-reserved stream slots released after 408",
    )
    .await;

    // 2. Saturate System(Api) with 2 live SSE streams -> 3rd System(Api) stream gets 429,
    //    neighbor `p-beta` gets 200 (slot 3/3), and System(Auth) hits absolute node cap -> 503!
    let mut s1 = client
        .get(format!("http://{addr}/live-sse"))
        .header("host", "api.mosetta.link")
        .send()
        .await
        .unwrap();
    let mut s2 = client
        .get(format!("http://{addr}/live-sse"))
        .header("host", "api.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(s1.chunk().await.unwrap().unwrap().as_ref(), b"data: event-1\n\n");
    assert_eq!(s2.chunk().await.unwrap().unwrap().as_ref(), b"data: event-1\n\n");

    let api_s3 = client
        .get(format!("http://{addr}/live-sse"))
        .header("host", "api.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(api_s3.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);

    let mut beta_sse = client
        .get(format!("http://{addr}/live-sse"))
        .header("host", "beta.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(beta_sse.status(), reqwest::StatusCode::OK);
    assert_eq!(beta_sse.chunk().await.unwrap().unwrap().as_ref(), b"data: event-1\n\n");

    let auth_over = client
        .get(format!("http://{addr}/live-sse"))
        .header("host", "auth.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(auth_over.status(), reqwest::StatusCode::SERVICE_UNAVAILABLE);

    drop((s1, s2, beta_sse, client));
    wait_until(
        Duration::from_secs(2),
        || {
            let m = state.slow_client.metrics();
            orch.metrics().active_grants == 0
                && m.active_streaming_responses == 0
                && m.active_connections == 0
                && m.tracked_owners == 0
        },
        "all System and neighbor resources released",
    )
    .await;

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn unsafe_post_does_not_mask_committed_write_under_stream_saturation_and_sse_releases_input_buffer()
{
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    init_registry(&sql).await;
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let engine = SlowClientTestEngine::new(sql.clone());
    let orch = Orchestrator::new(
        engine.clone(),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let cfg = test_config(SlowClientConfig {
        response_write_idle_timeout: Duration::from_millis(220),
        max_project_streaming_responses: 2,
        max_node_streaming_responses: 8,
        ..SlowClientConfig::default()
    });
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), build_resolver());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let addr = server.public_addr;
    let client = reqwest::Client::builder().http1_only().build().unwrap();

    // 1. Saturate `p-alpha` stream slots (2/2).
    let mut sse1 = client
        .get(format!("http://{addr}/live-sse"))
        .header("host", "alpha.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    let mut sse2 = client
        .get(format!("http://{addr}/live-sse"))
        .header("host", "alpha.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(sse1.chunk().await.unwrap().unwrap().as_ref(), b"data: event-1\n\n");
    assert_eq!(sse2.chunk().await.unwrap().unwrap().as_ref(), b"data: event-1\n\n");

    // Unsafe POST under stream saturation MUST fail BEFORE handler execution -> 429 and ZERO writes!
    let rejected = client
        .post(format!("http://{addr}/commit-and-stream"))
        .header("host", "alpha.sites.mosetta.link")
        .body(vec![b'w'; 8 * 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        engine.committed_writes.load(Ordering::Acquire),
        0,
        "saturated POST must be rejected before executing side effects"
    );

    // 2. Free 1 stream slot -> POST /commit-and-stream with 32 KiB body pre-reserves slot 2/2,
    //    commits once, returns 200 OK (never masked!), AND releases its 32 KiB input buffer while SSE stays open!
    drop(sse2);
    let alpha_owner = ResourceOwner::Project("p-alpha".into());
    wait_until(
        Duration::from_secs(2),
        || state.slow_client.owner_usage(&alpha_owner).streaming_responses == 1,
        "slot freed after dropping sse2",
    )
    .await;

    let mut post_sse = client
        .post(format!("http://{addr}/commit-and-stream"))
        .header("host", "alpha.sites.mosetta.link")
        .body(vec![b'P'; 32 * 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(post_sse.status(), reqwest::StatusCode::OK);
    assert_eq!(post_sse.chunk().await.unwrap().unwrap().as_ref(), b"data: event-1\n\n");
    assert_eq!(engine.committed_writes.load(Ordering::Acquire), 1);

    // While the long POST SSE is open: stream slots are 2/2, yet input buffer & upload slots are 0!
    let m_during = state.slow_client.metrics();
    assert_eq!(m_during.active_streaming_responses, 2);
    assert_eq!(
        m_during.reserved_body_bytes, 0,
        "long SSE stream must not retain request body buffer reservation"
    );
    assert_eq!(m_during.active_uploads, 0);

    // Finish both SSE streams, then verify a non-streaming POST returns its pre-reserved slot immediately.
    engine.sse_release.notify_waiters();
    assert_eq!(sse1.chunk().await.unwrap().unwrap().as_ref(), b"data: event-2\n\n");
    assert_eq!(post_sse.chunk().await.unwrap().unwrap().as_ref(), b"data: event-2\n\n");
    drop((sse1, post_sse));

    wait_until(
        Duration::from_secs(2),
        || state.slow_client.metrics().active_streaming_responses == 0,
        "SSE stream slots released",
    )
    .await;

    let echo = client
        .post(format!("http://{addr}/echo"))
        .header("host", "alpha.sites.mosetta.link")
        .body(vec![b'E'; 4096])
        .send()
        .await
        .unwrap();
    assert_eq!(echo.status(), reqwest::StatusCode::OK);
    assert_eq!(echo.text().await.unwrap(), "len=4096");
    assert_eq!(state.slow_client.metrics().active_streaming_responses, 0);
    assert_eq!(state.slow_client.metrics().reserved_body_bytes, 0);

    drop(client);
    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn upstream_compression_stall_and_truncation_never_return_partial_200() {
    // Raw TCP mock upstream that advertises Content-Length: 4096, sends 1024 bytes,
    // and either stalls indefinitely (`/compress-stall`) or closes early (`/compress-truncate`).
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up_addr = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let stop_bg = stop.clone();

    tokio::spawn(async move {
        loop {
            let accepted = tokio::select! {
                _ = stop_bg.cancelled() => break,
                r = listener.accept() => r,
            };
            let Ok((mut sock, _)) = accepted else { continue };
            let conn_stop = stop_bg.clone();
            tokio::spawn(async move {
                let mut req_buf = [0u8; 1024];
                let Ok(n) = sock.read(&mut req_buf).await else { return };
                let req_str = String::from_utf8_lossy(&req_buf[..n]);
                let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 4096\r\nConnection: close\r\n\r\n";
                let partial = vec![b'a'; 1024];
                let _ = sock.write_all(head.as_bytes()).await;
                let _ = sock.write_all(&partial).await;
                let _ = sock.flush().await;
                if req_str.contains("/compress-stall") {
                    // Hold socket open without sending remaining 3072 bytes until test ends.
                    let _ = tokio::time::timeout(Duration::from_secs(5), conn_stop.cancelled()).await;
                }
                // For `/compress-truncate`, drop socket immediately after 1024/4096 bytes.
            });
        }
    });

    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    init_registry(&sql).await;
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let orch = Orchestrator::new(
        SlowClientTestEngine::new(sql.clone()),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let mut cfg = test_config(SlowClientConfig {
        body_read_idle_timeout: Duration::from_millis(200),
        ..SlowClientConfig::default()
    });
    cfg.upstream_routes =
        parse_upstream_routes(&format!("idp.mosetta.link=http://{up_addr}")).unwrap();
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), build_resolver());
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state.clone()).await.unwrap();
    let addr = server.public_addr;
    let client = reqwest::Client::builder().http1_only().build().unwrap();

    // 1. Stalled upstream during Content-Length compression -> 504 Gateway Timeout (NEVER partial 200!).
    let stalled = client
        .get(format!("http://{addr}/compress-stall"))
        .header("host", "idp.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(stalled.status(), reqwest::StatusCode::GATEWAY_TIMEOUT);

    // 2. Truncated upstream EOF during Content-Length compression -> 502 Bad Gateway (NEVER partial 200!).
    let truncated = client
        .get(format!("http://{addr}/compress-truncate"))
        .header("host", "idp.mosetta.link")
        .header("accept-encoding", "zstd, br, gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(truncated.status(), reqwest::StatusCode::BAD_GATEWAY);

    assert_eq!(state.slow_client.metrics().reserved_body_bytes, 0);
    assert_eq!(state.slow_client.metrics().tracked_owners, 0);

    drop(client);
    stop.cancel();
    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}
