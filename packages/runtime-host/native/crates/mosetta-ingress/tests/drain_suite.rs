//! Exercise real sockets, HTTP/2 streams and SQLite. Only JS evaluation is
//! replaced with controllable work so no test relies on racing a timer.
use bytes::Bytes;
use http::{Request, StatusCode};
use http_body_util::{BodyExt, Empty};
use hyper_util::rt::{TokioExecutor, TokioIo};
use mosetta_host_api::{
    BodyStream, BoxFuture, EngineError, EngineStats, HostOps, HttpResponseHead, InvocationRequest,
    InvocationResponse, InvocationStats, JsEngine, MockHostOps, ModuleGraph, ResponseBody,
};
use mosetta_ingress::{
    AcmeConfig, AcmeManager, AcmeMode, BalancerConfig, ControlEventLog, ControlPlaneContext,
    DynamicModuleResolver, IngressConfig, IngressServer, IngressState, NodeRole, PeerNodeConfig,
    RunningIngress, StaticModuleResolver, SystemRole, bind_tls_listeners,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig, SqlValue};
use mosetta_storage::{ObjectStore, ObjectStoreConfig};
use rustls::pki_types::ServerName;
use std::io::Cursor;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tempfile::TempDir;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use tokio_util::sync::CancellationToken;

const HOST: &str = "mosetta.local";
const WAIT: Duration = Duration::from_secs(4);
fn bind() -> SocketAddr {
    "127.0.0.1:0".parse().unwrap()
}

#[derive(Default)]
struct Gates {
    writes_started: AtomicUsize,
    committed: CancellationToken,
    finish_write: CancellationToken,
    finish_stream: CancellationToken,
    stream_cancelled: CancellationToken,
    finish_background: CancellationToken,
    background_cancelled: CancellationToken,
}

struct Engine {
    gates: Arc<Gates>,
    sql: Arc<SqlEngine>,
    name: &'static str,
}

impl JsEngine for Engine {
    fn name(&self) -> &'static str {
        self.name
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        _host: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        Box::pin(async move {
            let gates = self.gates.clone();
            let (done, completion) = oneshot::channel();
            let head = HttpResponseHead {
                status: 200,
                headers: vec![("cache-control".into(), "no-store".into())],
            };
            let body = if req.request.url.ends_with("/events") {
                let (tx, rx) = mpsc::channel(2);
                let token = CancellationToken::new();
                let cancel = token.clone();
                tokio::spawn(async move {
                    tx.send(Ok(b"one".to_vec())).await.unwrap();
                    tokio::select! {
                        _ = gates.finish_stream.cancelled() => {
                            tx.send(Ok(b"two".to_vec())).await.unwrap();
                        }
                        _ = cancel.cancelled() => gates.stream_cancelled.cancel(),
                        _ = req.cancel.cancelled() => gates.stream_cancelled.cancel(),
                    }
                    let _ = done.send(Ok(InvocationStats::default()));
                });
                ResponseBody::Stream(BodyStream::new(rx, token))
            } else if req.request.url.ends_with("/background") {
                tokio::spawn(async move {
                    tokio::select! {
                        _ = gates.finish_background.cancelled() => {}
                        _ = req.cancel.cancelled() => gates.background_cancelled.cancel(),
                    }
                    let _ = done.send(Ok(InvocationStats::default()));
                });
                ResponseBody::Bytes(b"accepted".to_vec())
            } else {
                if req.request.method == "POST" {
                    let id = req
                        .request
                        .header("x-receipt")
                        .unwrap()
                        .parse::<i64>()
                        .unwrap();
                    gates.writes_started.fetch_add(1, Ordering::AcqRel);
                    gates.finish_write.cancelled().await;
                    self.sql
                        .query_prepared(
                            "registry",
                            PreparedSql::new(
                                "INSERT INTO receipts VALUES (?)",
                                vec![SqlValue::Integer(id)],
                            ),
                            QueryPriority::High,
                        )
                        .await
                        .unwrap();
                    gates.committed.cancel();
                    if req.request.url.ends_with("/lost-ack") {
                        std::future::pending::<()>().await;
                    }
                }
                let _ = done.send(Ok(InvocationStats::default()));
                ResponseBody::Bytes(self.name.as_bytes().to_vec())
            };
            Ok(InvocationResponse {
                head,
                body,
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

async fn start(
    dir: &TempDir,
    name: &'static str,
    role: NodeRole,
    worker: Option<&RunningIngress>,
) -> (RunningIngress, Arc<Gates>) {
    start_with_control(dir, name, role, worker, None).await
}

async fn start_with_control(
    dir: &TempDir,
    name: &'static str,
    role: NodeRole,
    worker: Option<&RunningIngress>,
    control: Option<Arc<ControlPlaneContext>>,
) -> (RunningIngress, Arc<Gates>) {
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join(name))).unwrap();
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "CREATE TABLE IF NOT EXISTS receipts(id INTEGER PRIMARY KEY)",
            vec![],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(
        dir.path().join("storage").join(name),
    ))
    .unwrap();
    let gates = Arc::new(Gates::default());
    let engine = Arc::new(Engine {
        gates: gates.clone(),
        sql: sql.clone(),
        name,
    });
    let orchestrator = Orchestrator::new(engine, MockHostOps::new(), OrchestratorConfig::default());
    let resolver = StaticModuleResolver::new();
    resolver.register_system(
        SystemRole::Platform,
        Arc::new(ModuleGraph::single_esm(
            "platform",
            1,
            "index.mjs",
            "export default {}",
        )),
        Default::default(),
    );
    let mut config = IngressConfig {
        node_role: role.as_str().into(),
        local_node_cap: Some(64),
        balancer: worker.map(|w| BalancerConfig {
            local_node_id: name.into(),
            local_raw_cap: Some(2),
            warm_affinity_max_load: 0.0,
            peers: vec![PeerNodeConfig {
                node_id: "worker".into(),
                role: NodeRole::Worker,
                proxy_url: format!("http://{}", w.public_addr),
                internal_url: format!("http://{}", w.internal_addr),
                effective_cap_hint: 64,
            }],
            ..Default::default()
        }),
        ..Default::default()
    };
    config.cluster.node_id = name.into();
    let state =
        IngressState::new_with_control_plane(config, sql, storage, orchestrator, resolver, control);
    (
        IngressServer::bind(bind(), bind(), state).await.unwrap(),
        gates,
    )
}

async fn health(client: &reqwest::Client, internal: SocketAddr) -> serde_json::Value {
    let data = client
        .get(format!("http://{internal}/__mosetta_vps_health__"))
        .send()
        .await
        .unwrap();
    serde_json::from_slice(&data.bytes().await.unwrap()).unwrap()
}

#[tokio::test]
async fn pending_write_survives_drain_and_wait_until_finishes_after_headers() {
    let dir = TempDir::new().unwrap();
    let (http, gates) = start(&dir, "primary", NodeRole::Primary, None).await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(WAIT)
        .build()
        .unwrap();
    let state = http.state.clone();
    let internal = http.internal_addr;
    let public = http.public_addr;
    assert_eq!(health(&client, internal).await["ready"], true);
    let response = client
        .get(format!("http://{public}/background"))
        .header("host", HOST)
        .send()
        .await
        .unwrap();
    assert_eq!(response.text().await.unwrap(), "accepted");
    let mut writes = Vec::new();
    for id in 1..=8 {
        let request = client
            .post(format!("http://{public}/write"))
            .header("host", HOST)
            .header("x-receipt", id);
        writes.push(tokio::spawn(request.send()));
    }
    timeout(WAIT, async {
        while gates.writes_started.load(Ordering::Acquire) != writes.len() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let shutdown = tokio::spawn(http.shutdown_with_tls(None, WAIT));
    timeout(WAIT, async {
        while !state.local_node.is_draining() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let now = health(&client, internal).await;
    assert_eq!(now["ready"], false);
    assert_eq!(now["nodeState"]["draining"], true);
    let denied = client
        .get(format!("http://{internal}/__mosetta_rt_control__/status"))
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 503);
    assert!(!shutdown.is_finished());
    gates.finish_write.cancel();
    for write in writes {
        assert_eq!(
            write.await.unwrap().unwrap().text().await.unwrap(),
            "primary"
        );
    }
    assert!(!shutdown.is_finished());
    gates.finish_background.cancel();
    assert!(shutdown.await.unwrap());
    assert_eq!(state.orchestrator.metrics().active_grants, 0);
    state.orchestrator.shutdown().await;
    state.sql.shutdown();
    drop(state);
    let expected: Vec<_> = (1..=8).map(|id| vec![SqlValue::Integer(id)]).collect();
    assert_eq!(receipts_after_restart(&dir).await, expected);
}

async fn receipts_after_restart(dir: &TempDir) -> Vec<Vec<SqlValue>> {
    let reopened =
        SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("primary"))).unwrap();
    let rows = reopened
        .query_prepared(
            "registry",
            PreparedSql::new("SELECT id FROM receipts ORDER BY id", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap()
        .rows;
    reopened.shutdown();
    rows
}

#[tokio::test]
async fn interrupted_acknowledgement_is_not_an_implicit_rollback_or_retry() {
    let dir = TempDir::new().unwrap();
    let (http, gates) = start(&dir, "primary", NodeRole::Primary, None).await;
    let state = http.state.clone();
    gates.finish_write.cancel();
    let write = tokio::spawn(
        reqwest::Client::builder()
            .no_proxy()
            .timeout(WAIT)
            .build()
            .unwrap()
            .post(format!("http://{}/lost-ack", http.public_addr))
            .header("host", HOST)
            .header("x-receipt", "42")
            .send(),
    );
    timeout(WAIT, gates.committed.cancelled()).await.unwrap();
    assert!(
        !timeout(
            WAIT,
            http.shutdown_with_tls(None, Duration::from_millis(100))
        )
        .await
        .unwrap()
    );
    assert!(write.await.unwrap().is_err());
    assert_eq!(gates.writes_started.load(Ordering::Acquire), 1);
    state.orchestrator.shutdown().await;
    assert_eq!(state.orchestrator.metrics().active_grants, 0);
    state.sql.shutdown();
    drop(state);
    assert_eq!(
        receipts_after_restart(&dir).await,
        vec![vec![SqlValue::Integer(42)]]
    );
}

#[tokio::test]
async fn draining_worker_finishes_proxied_sse_and_new_traffic_uses_primary() {
    let dir = TempDir::new().unwrap();
    let (worker, gates) = start(&dir, "worker", NodeRole::Worker, None).await;
    let (primary, _) = start(&dir, "primary", NodeRole::Primary, Some(&worker)).await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(WAIT)
        .build()
        .unwrap();
    let bal = primary.state.balancer.as_ref().unwrap();
    bal.poll_heartbeats_once().await;
    let read = |path: &str| {
        client
            .get(format!("http://{}{path}", primary.public_addr))
            .header("host", HOST)
            .send()
    };
    assert_eq!(read("/").await.unwrap().text().await.unwrap(), "worker");
    let mut events = read("/events").await.unwrap();
    assert_eq!(events.chunk().await.unwrap().unwrap(), "one");
    let state = worker.state.clone();
    state.local_node.begin_drain();
    // A primary can still have the old peer state. A refusal before dispatch
    // must be safe to redirect without exposing a failure to the client.
    assert_eq!(
        read("/race").await.unwrap().text().await.unwrap(),
        "primary"
    );
    let shutdown = tokio::spawn(worker.shutdown_with_tls(None, WAIT));
    bal.poll_heartbeats_once().await;
    let status = &bal.peer_statuses()[0];
    assert!(status.state.draining);
    assert!(!status.healthy);
    assert_eq!(
        read("/next").await.unwrap().text().await.unwrap(),
        "primary"
    );
    assert!(!shutdown.is_finished());
    gates.finish_stream.cancel();
    assert_eq!(events.bytes().await.unwrap(), "two");
    assert!(shutdown.await.unwrap());
    assert!(!gates.stream_cancelled.is_cancelled());
    primary.shutdown().await;
}

fn control(token: Option<&str>) -> Arc<ControlPlaneContext> {
    ControlPlaneContext::new(
        token.map(str::to_owned),
        DynamicModuleResolver::new(),
        Arc::new(ControlEventLog::new()),
        CancellationToken::new(),
    )
}

#[tokio::test]
async fn peer_routing_closes_without_interrupting_sse_and_reopens_only_to_ready_workers() {
    let dir = TempDir::new().unwrap();
    let (worker, gates) = start(&dir, "worker", NodeRole::Worker, None).await;
    let (primary, _) = start_with_control(
        &dir,
        "primary",
        NodeRole::Primary,
        Some(&worker),
        Some(control(Some("operator"))),
    )
    .await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(WAIT)
        .build()
        .unwrap();
    let bal = primary.state.balancer.as_ref().unwrap();
    let path = "/__mosetta_rt_control__/peer-routing";
    let endpoint = format!("http://{}{path}", primary.internal_addr);
    let read = |path: &str| {
        client
            .get(format!("http://{}{path}", primary.public_addr))
            .header("host", HOST)
    };
    let status = || client.get(&endpoint).bearer_auth("operator");
    let change = |enabled: bool| {
        client
            .post(&endpoint)
            .bearer_auth("operator")
            .body(format!(r#"{{"enabled":{enabled}}}"#))
    };
    let snapshot = |req: reqwest::RequestBuilder| async move {
        let res = req.send().await.unwrap();
        assert_eq!(res.status(), 200);
        serde_json::from_slice::<serde_json::Value>(&res.bytes().await.unwrap()).unwrap()
    };
    bal.poll_heartbeats_once().await;
    assert_eq!(
        read("/").send().await.unwrap().text().await.unwrap(),
        "worker"
    );
    let mut events = read("/events").send().await.unwrap();
    assert_eq!(events.chunk().await.unwrap().unwrap(), "one");
    assert_eq!(
        snapshot(status()).await,
        serde_json::json!({"ok":true,"enabled":true,"inflight":1})
    );
    let closed = serde_json::json!({"ok":true,"enabled":false,"inflight":1});
    assert_eq!(snapshot(change(false)).await, closed);
    bal.poll_heartbeats_once().await;
    assert_eq!(
        read("/closed").send().await.unwrap().text().await.unwrap(),
        "primary"
    );
    assert_eq!(snapshot(status()).await, closed);
    assert_eq!(snapshot(change(false)).await, closed);
    gates.finish_stream.cancel();
    assert_eq!(events.bytes().await.unwrap(), "two");
    assert!(!gates.stream_cancelled.is_cancelled());
    assert_eq!(
        snapshot(status()).await,
        serde_json::json!({"ok":true,"enabled":false,"inflight":0})
    );
    worker.state.local_node.set_storage_ready(false);
    bal.poll_heartbeats_once().await;
    assert_eq!(
        snapshot(change(true)).await,
        serde_json::json!({"ok":true,"enabled":true,"inflight":0})
    );
    assert_eq!(
        read("/unready").send().await.unwrap().text().await.unwrap(),
        "primary"
    );
    worker.state.local_node.set_storage_ready(true);
    bal.poll_heartbeats_once().await;
    assert_eq!(
        read("/resumed").send().await.unwrap().text().await.unwrap(),
        "worker"
    );
    primary.shutdown().await;
    worker.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn peer_routing_close_snapshot_includes_every_racing_reservation() {
    let dir = TempDir::new().unwrap();
    let (worker, remote) = start(&dir, "worker", NodeRole::Worker, None).await;
    let (primary, local) = start_with_control(
        &dir,
        "primary",
        NodeRole::Primary,
        Some(&worker),
        Some(control(Some("operator"))),
    )
    .await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(WAIT)
        .build()
        .unwrap();
    let bal = primary.state.balancer.as_ref().unwrap();
    bal.poll_heartbeats_once().await;
    let open = || {
        let req = client
            .get(format!("http://{}/events", primary.public_addr))
            .header("host", HOST);
        async move {
            let mut res = req.send().await.unwrap();
            assert_eq!(res.chunk().await.unwrap().unwrap(), "one");
            res
        }
    };

    // Hold one admitted stream, then race selection against close. No stream
    // can finish yet, so the snapshot must exactly account for remote bodies.
    let mut streams = vec![open().await];
    assert_eq!(bal.predicted_inflight_total(), 1);
    let mut racing = tokio::task::JoinSet::new();
    for _ in 0..8 {
        racing.spawn(open());
    }
    let at_close = bal.set_peer_routing(false);
    while let Some(result) = racing.join_next().await {
        streams.push(result.unwrap());
    }
    streams.push(open().await);
    assert!(at_close > 0);
    assert_eq!(bal.predicted_inflight_total(), at_close);
    assert_eq!(bal.peer_statuses()[0].routed_requests, u64::from(at_close));
    local.finish_stream.cancel();
    remote.finish_stream.cancel();
    for stream in streams {
        assert_eq!(stream.bytes().await.unwrap(), "two");
    }
    assert_eq!(bal.predicted_inflight_total(), 0);
    primary.shutdown().await;
    worker.shutdown().await;
}

#[tokio::test]
async fn peer_routing_requires_private_authenticated_primary_and_strict_input() {
    let dir = TempDir::new().unwrap();
    let (worker, _) = start_with_control(
        &dir,
        "worker",
        NodeRole::Worker,
        None,
        Some(control(Some("operator"))),
    )
    .await;
    let (primary, _) = start_with_control(
        &dir,
        "primary",
        NodeRole::Primary,
        Some(&worker),
        Some(control(Some("operator"))),
    )
    .await;
    let (tokenless, _) = start_with_control(
        &dir,
        "tokenless",
        NodeRole::Primary,
        Some(&worker),
        Some(control(None)),
    )
    .await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(WAIT)
        .build()
        .unwrap();
    let endpoint = |addr| format!("http://{addr}/__mosetta_rt_control__/peer-routing");
    let request = |addr| {
        client
            .post(endpoint(addr))
            .bearer_auth("operator")
            .body(r#"{"enabled":false}"#)
    };
    let addr = primary.internal_addr;
    assert_eq!(
        client.post(endpoint(addr)).send().await.unwrap().status(),
        401
    );
    assert_eq!(
        client
            .get(endpoint(addr))
            .bearer_auth("bad")
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        request(primary.public_addr)
            .header("host", HOST)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        request(addr)
            .header("forwarded", "host=example.org")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        request(tokenless.internal_addr)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        request(worker.internal_addr).send().await.unwrap().status(),
        409
    );
    for invalid in [
        r#"{}"#,
        r#"{"enabled":"false"}"#,
        r#"{"enabled":false,"peer":"other"}"#,
        r#"[false]"#,
        r#"{"enabled":true,"enabled":false}"#,
    ] {
        assert_eq!(
            request(addr).body(invalid).send().await.unwrap().status(),
            400,
            "{invalid}"
        );
    }
    assert_eq!(
        request(addr)
            .body(" ".repeat(4097))
            .send()
            .await
            .unwrap()
            .status(),
        413
    );
    // A controlled replica starts unavailable until its object store is verified.
    worker.state.local_node.set_storage_ready(true);
    let bal = primary.state.balancer.as_ref().unwrap();
    bal.poll_heartbeats_once().await;
    let res = client
        .get(format!("http://{}/", primary.public_addr))
        .header("host", HOST)
        .send()
        .await
        .unwrap();
    assert_eq!(res.text().await.unwrap(), "worker");
    primary.shutdown().await;
    tokenless.shutdown().await;
    worker.shutdown().await;
}

#[tokio::test]
async fn timeout_releases_sse_and_stuck_background_grants() {
    let dir = TempDir::new().unwrap();
    let (http, gates) = start(&dir, "primary", NodeRole::Primary, None).await;
    let state = http.state.clone();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(WAIT)
        .build()
        .unwrap();
    let get = |path: &str| {
        client
            .get(format!("http://{}{path}", http.public_addr))
            .header("host", HOST)
            .send()
    };
    let mut events = get("/events").await.unwrap();
    assert_eq!(events.chunk().await.unwrap().unwrap(), "one");
    assert_eq!(
        get("/background").await.unwrap().text().await.unwrap(),
        "accepted"
    );
    assert!(
        !timeout(
            WAIT,
            http.shutdown_with_tls(None, Duration::from_millis(100))
        )
        .await
        .unwrap()
    );
    state.orchestrator.shutdown().await;
    timeout(WAIT, gates.stream_cancelled.cancelled())
        .await
        .unwrap();
    timeout(WAIT, gates.background_cancelled.cancelled())
        .await
        .unwrap();
    assert_eq!(state.orchestrator.metrics().active_grants, 0);
    assert!(events.bytes().await.is_err());
}

#[tokio::test]
async fn tls_h2_drains_active_stream_and_closes_incomplete_handshakes() {
    exercise_tls_drain(false).await;
}

#[tokio::test]
async fn tls_h2_deadline_cancels_independent_stream_tasks() {
    exercise_tls_drain(true).await;
}

async fn exercise_tls_drain(force: bool) {
    let dir = TempDir::new().unwrap();
    let (http, gates) = start(&dir, "primary", NodeRole::Primary, None).await;
    let acme = AcmeManager::new(
        AcmeConfig {
            mode: AcmeMode::LocalCa,
            ..AcmeConfig::default()
        },
        Some(http.state.sql.clone()),
    )
    .unwrap();
    acme.init_storage().await.unwrap();
    let mut roots = rustls::RootCertStore::empty();
    for cert in rustls_pemfile::certs(&mut Cursor::new(acme.local_ca_cert_pem().unwrap())) {
        roots.add(cert.unwrap()).unwrap();
    }
    // Same explicitly selected provider as the ingress TLS listener.
    #[allow(deprecated)]
    let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_root_certificates(roots)
    .with_no_client_auth();
    config.alpn_protocols = vec![b"h2".to_vec()];
    let tls = bind_tls_listeners(bind(), Some(bind()), http.state.clone(), acme)
        .await
        .unwrap();
    let _idle = TcpStream::connect(tls.https_addr).await.unwrap();
    let tcp = TcpStream::connect(tls.https_addr).await.unwrap();
    let socket = TlsConnector::from(Arc::new(config))
        .connect(ServerName::try_from(HOST).unwrap(), tcp)
        .await
        .unwrap();
    let (mut sender, conn) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .handshake(TokioIo::new(socket))
        .await
        .unwrap();
    tokio::spawn(conn);
    let req = Request::builder()
        .uri(format!("https://{HOST}/events"))
        .body(Empty::<Bytes>::new())
        .unwrap();
    let response = sender.send_request(req).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut events = response.into_body();
    assert_eq!(
        events.frame().await.unwrap().unwrap().into_data().unwrap(),
        "one"
    );
    let state = http.state.clone();
    let grace = if force {
        Duration::from_millis(100)
    } else {
        WAIT
    };
    let shutdown = tokio::spawn(http.shutdown_with_tls(Some(tls), grace));
    timeout(WAIT, async {
        while !state.local_node.is_draining() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    if force {
        assert!(!timeout(WAIT, shutdown).await.unwrap().unwrap());
        // The stream must close even before the orchestrator is stopped.
        timeout(WAIT, gates.stream_cancelled.cancelled())
            .await
            .unwrap();
        assert!(timeout(WAIT, events.collect()).await.unwrap().is_err());
        state.orchestrator.shutdown().await;
        assert_eq!(state.orchestrator.metrics().active_grants, 0);
        return;
    }
    gates.finish_stream.cancel();
    assert_eq!(events.collect().await.unwrap().to_bytes(), "two");
    assert!(shutdown.await.unwrap());
    assert!(!gates.stream_cancelled.is_cancelled());
}
