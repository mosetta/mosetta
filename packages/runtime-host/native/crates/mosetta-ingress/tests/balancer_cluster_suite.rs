use mosetta_host_api::{
    BodyStream, BoxFuture, EngineError, EngineStats, ExecutionLimits, HostOps, HttpResponseData,
    HttpResponseHead, InvocationRequest, InvocationResponse, InvocationStats, JsEngine, MockEngine,
    MockHostOps, ModuleGraph, ResponseBody,
};
use mosetta_ingress::{
    BalancerConfig, IngressConfig, IngressServer, IngressState, NodeRole, PeerNodeConfig,
    RunningIngress, StaticModuleResolver,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig};
use mosetta_storage::{ObjectStore, ObjectStoreConfig, PutOptions};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

struct NodeCounters {
    reads: AtomicU64,
    writes: AtomicU64,
}

impl NodeCounters {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            reads: AtomicU64::new(0),
            writes: AtomicU64::new(0),
        })
    }
}

async fn seed_registry(sql: &SqlEngine) {
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "CREATE TABLE projects (id TEXT PRIMARY KEY, subdomain TEXT NOT NULL, status TEXT NOT NULL, mode TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 1);
             INSERT INTO projects VALUES ('p-shop', 'shop', 'active', 'shared', 1);
             INSERT INTO projects VALUES ('p-blog', 'blog', 'active', 'shared', 1);",
            vec![],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
}

#[allow(clippy::too_many_arguments)]
async fn start_node(
    tmp: &TempDir,
    subdir: &str,
    node_id: &str,
    role: NodeRole,
    raw_cap: u32,
    delay_ms: u64,
    balancer: Option<BalancerConfig>,
    counters: Arc<NodeCounters>,
    public_bind: Option<SocketAddr>,
    internal_bind: Option<SocketAddr>,
) -> RunningIngress {
    let dir = tmp.path().join(subdir);
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.join("sql"))).unwrap();
    seed_registry(&sql).await;
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.join("storage"))).unwrap();
    storage
        .put_bytes(
            "code",
            "assets/app.js",
            b"console.log('static');",
            PutOptions::default(),
        )
        .await
        .unwrap();

    let nid = node_id.to_string();
    let cnt = counters.clone();
    let engine = MockEngine::with_handler(Arc::new(
        move |req: &InvocationRequest, _host: &Arc<dyn HostOps>| {
            let nid = nid.clone();
            let cnt = cnt.clone();
            let method = req.request.method.clone();
            let url = req.request.url.clone();
            Box::pin(async move {
                if method == "POST" {
                    cnt.writes.fetch_add(1, Ordering::Relaxed);
                } else {
                    cnt.reads.fetch_add(1, Ordering::Relaxed);
                }
                if delay_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                }
                let mut headers = vec![
                    ("content-type".into(), "text/html; charset=utf-8".into()),
                    ("x-handled-by".into(), nid.clone()),
                ];
                if url.contains("/cached") {
                    headers.push(("cache-control".into(), "public, max-age=60".into()));
                } else {
                    headers.push(("cache-control".into(), "no-store".into()));
                }
                Ok(HttpResponseData {
                    status: 200,
                    headers,
                    body: format!("node={nid};method={method};url={url}").into_bytes(),
                })
            })
        },
    ));

    let orch = Orchestrator::new(
        Arc::new(engine),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let resolver = StaticModuleResolver::new();
    let prj_mod = Arc::new(ModuleGraph::single_esm("prj:shop:main", 1, "index.mjs", "export default {}"));
    resolver.register_project("p-shop", "main", prj_mod.clone(), ExecutionLimits::default());
    resolver.set_default_project_module(prj_mod);

    let mut cfg = IngressConfig {
        platform_domain: "mosetta.link".to_string(),
        projects_domain: "sites.mosetta.link".to_string(),
        node_role: role.as_str().to_string(),
        local_node_cap: Some(raw_cap),
        primary_headroom: 0.8,
        balancer,
        ..IngressConfig::default()
    };
    cfg.cluster.node_id = node_id.to_string();
    cfg.rate_limit.enabled = false;

    let state = IngressState::new(cfg, sql, storage, orch, resolver);
    IngressServer::bind(
        public_bind.unwrap_or_else(|| "127.0.0.1:0".parse().unwrap()),
        internal_bind.unwrap_or_else(|| "127.0.0.1:0".parse().unwrap()),
        state,
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn cluster_balancer_proportional_capacity_and_zero_hop_static_and_edge_cache() {
    let tmp = TempDir::new().unwrap();
    let primary_cnt = NodeCounters::new();
    let worker_cnt = NodeCounters::new();

    // Small worker (effective_cap = 4)
    let worker = start_node(
        &tmp,
        "worker",
        "worker-1",
        NodeRole::Worker,
        4,
        25,
        None,
        worker_cnt.clone(),
        None,
        None,
    )
    .await;

    // Larger primary (raw_cap = 10 * 0.8 headroom -> effective_cap = 8)
    let bal_cfg = BalancerConfig {
        local_node_id: "primary-1".to_string(),
        local_role: NodeRole::Primary,
        local_raw_cap: Some(10),
        primary_headroom: 0.8,
        peers: vec![PeerNodeConfig {
            node_id: "worker-1".to_string(),
            role: NodeRole::Worker,
            proxy_url: format!("http://{}", worker.public_addr),
            internal_url: format!("http://{}", worker.internal_addr),
            effective_cap_hint: 4,
        }],
        heartbeat_interval: Duration::from_millis(80),
        // Disable warm affinity temporarily by keeping high load threshold test focused on capacity split
        warm_affinity_max_load: 0.0,
        ..BalancerConfig::default()
    };
    let primary = start_node(
        &tmp,
        "primary",
        "primary-1",
        NodeRole::Primary,
        10,
        25,
        Some(bal_cfg),
        primary_cnt.clone(),
        None,
        None,
    )
    .await;

    // Wait for initial heartbeat
    primary.state.balancer.as_ref().unwrap().poll_heartbeats_once().await;

    let client = reqwest::Client::new();

    // 1. Static `code.*` bypasses V8 AND never hops to worker!
    let st_resp = client
        .get(format!("http://{}/assets/app.js", primary.public_addr))
        .header("host", "code.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(st_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(st_resp.text().await.unwrap(), "console.log('static');");
    assert_eq!(primary_cnt.reads.load(Ordering::Relaxed), 0);
    assert_eq!(worker_cnt.reads.load(Ordering::Relaxed), 0);

    // 2. Send 24 concurrent SSR reads through primary -> proportionally distributed across primary (cap 8) and worker (cap 4)!
    let mut handles = Vec::new();
    for i in 0..24 {
        let cli = client.clone();
        let addr = primary.public_addr;
        handles.push(tokio::spawn(async move {
            let r = cli
                .get(format!("http://{addr}/item/{i}"))
                .header("host", "shop.sites.mosetta.link")
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), reqwest::StatusCode::OK);
            r.headers()
                .get("x-handled-by")
                .unwrap()
                .to_str()
                .unwrap()
                .to_string()
        }));
    }
    let mut on_primary = 0usize;
    let mut on_worker = 0usize;
    for h in handles {
        match h.await.unwrap().as_str() {
            "primary-1" => on_primary += 1,
            "worker-1" => on_worker += 1,
            other => panic!("unexpected node: {other}"),
        }
    }
    assert!(
        on_primary >= 10 && on_worker >= 4 && on_primary > on_worker,
        "expected proportional split (cap 8 vs 4), got primary={on_primary}, worker={on_worker}"
    );

    // 3. Edge HTML cache HIT served directly from primary with 0 V8 & 0 worker hops!
    let miss = client
        .get(format!("http://{}/cached", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(miss.status(), reqwest::StatusCode::OK);
    // Warm local edge cache if first request was routed locally; ensure local cache has entry
    primary.state.edge_cache.store(
        mosetta_ingress::EdgeHtmlCache::cache_key("shop.sites.mosetta.link", "/cached-hit", None),
        Some("p-shop".into()),
        "shop.sites.mosetta.link".into(),
        "/cached-hit".into(),
        200,
        vec![("content-type".into(), "text/html".into())],
        bytes::Bytes::from_static(b"<h1>edge-cached</h1>"),
        Duration::from_secs(60),
    );
    let p_before = primary_cnt.reads.load(Ordering::Relaxed);
    let w_before = worker_cnt.reads.load(Ordering::Relaxed);
    let hit = client
        .get(format!("http://{}/cached-hit", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(hit.status(), reqwest::StatusCode::OK);
    assert_eq!(
        hit.headers().get("x-mosetta-edge-cache").unwrap(),
        "HIT"
    );
    assert_eq!(primary_cnt.reads.load(Ordering::Relaxed), p_before);
    assert_eq!(worker_cnt.reads.load(Ordering::Relaxed), w_before);

    primary.shutdown().await;
    worker.shutdown().await;
}

#[tokio::test]
async fn cluster_balancer_spills_reads_to_worker_under_primary_write_wave_while_writes_stay_on_primary() {
    let tmp = TempDir::new().unwrap();
    let primary_cnt = NodeCounters::new();
    let worker_cnt = NodeCounters::new();

    let worker = start_node(
        &tmp,
        "worker",
        "worker-1",
        NodeRole::Worker,
        8,
        2,
        None,
        worker_cnt.clone(),
        None,
        None,
    )
    .await;

    let bal_cfg = BalancerConfig {
        local_node_id: "primary-1".to_string(),
        local_role: NodeRole::Primary,
        local_raw_cap: Some(10),
        primary_headroom: 0.8,
        peers: vec![PeerNodeConfig {
            node_id: "worker-1".to_string(),
            role: NodeRole::Worker,
            proxy_url: format!("http://{}", worker.public_addr),
            internal_url: format!("http://{}", worker.internal_addr),
            effective_cap_hint: 8,
        }],
        heartbeat_interval: Duration::from_millis(80),
        ..BalancerConfig::default()
    };
    let primary = start_node(
        &tmp,
        "primary",
        "primary-1",
        NodeRole::Primary,
        10,
        2,
        Some(bal_cfg),
        primary_cnt.clone(),
        None,
        None,
    )
    .await;

    primary.state.balancer.as_ref().unwrap().poll_heartbeats_once().await;

    // Simulate a SQL write wave / backup pressure on primary (elevated queue wait + p95 latency)
    primary.state.local_node.set_queue_wait_ms(60.0);
    for _ in 0..16 {
        primary.state.local_node.record_latency_ms(95.0);
    }

    let client = reqwest::Client::new();

    // 1. Send 15 SQL-writing `POST /v1/orders` requests -> 100% MUST stay on primary!
    for i in 0..15 {
        let r = client
            .post(format!("http://{}/v1/orders", primary.public_addr))
            .header("host", "shop.sites.mosetta.link")
            .body(format!("{{\"order\":{i}}}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), reqwest::StatusCode::OK);
        assert_eq!(
            r.headers().get("x-handled-by").unwrap(),
            "primary-1",
            "SQL write must stay on primary without round-tripping through worker"
        );
    }
    assert_eq!(primary_cnt.writes.load(Ordering::Relaxed), 15);
    assert_eq!(worker_cnt.writes.load(Ordering::Relaxed), 0);

    // 2. Send 25 SSR reads (`GET /catalog`) while primary is under write pressure -> >= 80% spill to worker!
    let mut worker_reads = 0usize;
    for i in 0..25 {
        let r = client
            .get(format!("http://{}/catalog?p={i}", primary.public_addr))
            .header("host", "shop.sites.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), reqwest::StatusCode::OK);
        if r.headers().get("x-handled-by").unwrap() == "worker-1" {
            worker_reads += 1;
        }
    }
    assert!(
        worker_reads >= 20,
        "expected >= 80% (20/25) of reads to spill to worker under primary write storm, got {worker_reads}/25"
    );

    primary.shutdown().await;
    worker.shutdown().await;
}

#[tokio::test]
async fn cluster_balancer_worker_kill_zero_error_failover_and_recovery_slow_start() {
    let tmp = TempDir::new().unwrap();
    let primary_cnt = NodeCounters::new();
    let worker_cnt = NodeCounters::new();

    let worker = start_node(
        &tmp,
        "worker",
        "worker-1",
        NodeRole::Worker,
        8,
        1,
        None,
        worker_cnt.clone(),
        None,
        None,
    )
    .await;
    let worker_pub = worker.public_addr;
    let worker_int = worker.internal_addr;

    let bal_cfg = BalancerConfig {
        local_node_id: "primary-1".to_string(),
        local_role: NodeRole::Primary,
        local_raw_cap: Some(4),
        primary_headroom: 0.75,
        peers: vec![PeerNodeConfig {
            node_id: "worker-1".to_string(),
            role: NodeRole::Worker,
            proxy_url: format!("http://{worker_pub}"),
            internal_url: format!("http://{worker_int}"),
            effective_cap_hint: 8,
        }],
        heartbeat_interval: Duration::from_millis(60),
        cb_failure_threshold: 1,
        cb_open_duration: Duration::from_millis(200),
        slow_start_duration: Duration::from_millis(300),
        ..BalancerConfig::default()
    };
    let primary = start_node(
        &tmp,
        "primary",
        "primary-1",
        NodeRole::Primary,
        4,
        1,
        Some(bal_cfg),
        primary_cnt.clone(),
        None,
        None,
    )
    .await;

    let balancer = primary.state.balancer.as_ref().unwrap().clone();
    balancer.poll_heartbeats_once().await;

    let client = reqwest::Client::new();

    // 1. Before worker kill: traffic flows to higher-capacity worker
    let r1 = client
        .get(format!("http://{}/before-kill", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), reqwest::StatusCode::OK);
    assert_eq!(r1.headers().get("x-handled-by").unwrap(), "worker-1");

    // 2. Kill worker abruptly -> next 15 requests MUST ALL return 200 OK via automatic failover!
    worker.shutdown().await;
    for i in 0..15 {
        let r = client
            .get(format!("http://{}/during-outage/{i}", primary.public_addr))
            .header("host", "shop.sites.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(
            r.status(),
            reqwest::StatusCode::OK,
            "failover request {i} must return 200 OK with 0 errors"
        );
        assert_eq!(r.headers().get("x-handled-by").unwrap(), "primary-1");
    }
    assert!(
        balancer.failover_count() >= 1,
        "expected circuit-breaker failover count >= 1"
    );

    // 3. Restart worker on same ports -> heartbeat recovers it and slow-start reintroduces traffic!
    let worker2_cnt = NodeCounters::new();
    let worker2 = start_node(
        &tmp,
        "worker2",
        "worker-1",
        NodeRole::Worker,
        8,
        1,
        None,
        worker2_cnt.clone(),
        Some(worker_pub),
        Some(worker_int),
    )
    .await;

    // Wait for circuit open duration + slow-start ramp, then poll heartbeat
    tokio::time::sleep(Duration::from_millis(350)).await;
    balancer.poll_heartbeats_once().await;
    let statuses = balancer.peer_statuses();
    assert!(statuses[0].healthy, "worker must be marked healthy after recovery");

    // Pressure primary slightly so recovered worker gets picked cleanly
    primary.state.local_node.set_queue_wait_ms(40.0);
    let r_after = client
        .get(format!("http://{}/after-recovery", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(r_after.status(), reqwest::StatusCode::OK);
    assert_eq!(r_after.headers().get("x-handled-by").unwrap(), "worker-1");

    primary.shutdown().await;
    worker2.shutdown().await;
}

/// Mock streaming SSE engine that emits `frame-1` immediately and waits 3000ms before `frame-2`.
struct SlowSseEngine;

impl JsEngine for SlowSseEngine {
    fn name(&self) -> &'static str {
        "slow-sse-mock"
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        _host_ops: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        Box::pin(async move {
            let (tx, rx) = mpsc::channel(8);
            let (comp_tx, comp_rx) = oneshot::channel();
            let cancel = CancellationToken::new();
            let cancel_bg = cancel.clone();
            let req_cancel = req.cancel.clone();

            tokio::spawn(async move {
                let _ = tx.send(Ok(b"data: frame-1\n\n".to_vec())).await;
                tokio::select! {
                    _ = cancel_bg.cancelled() => {}
                    _ = req_cancel.cancelled() => {}
                    _ = tokio::time::sleep(Duration::from_secs(3)) => {
                        let _ = tx.send(Ok(b"data: frame-2\n\n".to_vec())).await;
                    }
                }
                let _ = comp_tx.send(Ok(InvocationStats::default()));
            });

            Ok(InvocationResponse {
                head: HttpResponseHead {
                    status: 200,
                    headers: vec![
                        ("content-type".into(), "text/event-stream".into()),
                        ("cache-control".into(), "no-store".into()),
                    ],
                },
                body: ResponseBody::Stream(BodyStream::new(rx, cancel)),
                completion: comp_rx,
            })
        })
    }

    fn evict_module(&self, _module_id: &str, _version: Option<u64>) {}
    fn stats(&self) -> EngineStats {
        EngineStats::default()
    }
    fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

#[tokio::test]
async fn cluster_balancer_h2c_proxy_streams_sse_zero_buffer_and_propagates_cancel() {
    let tmp = TempDir::new().unwrap();

    // Start worker running the SlowSseEngine
    let w_dir = tmp.path().join("sse-worker");
    let w_sql = SqlEngine::open_primary(SqlEngineConfig::new(w_dir.join("sql"))).unwrap();
    seed_registry(&w_sql).await;
    let w_storage = ObjectStore::open(ObjectStoreConfig::new(w_dir.join("storage"))).unwrap();
    let w_orch = Orchestrator::new(
        Arc::new(SlowSseEngine),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let w_res = StaticModuleResolver::new();
    w_res.set_default_project_module(Arc::new(ModuleGraph::single_esm(
        "prj:sse",
        1,
        "index.mjs",
        "export default {}",
    )));
    let mut w_cfg = IngressConfig {
        platform_domain: "mosetta.link".to_string(),
        projects_domain: "sites.mosetta.link".to_string(),
        node_role: "worker".to_string(),
        local_node_cap: Some(16),
        ..IngressConfig::default()
    };
    w_cfg.cluster.node_id = "worker-sse".to_string();
    w_cfg.rate_limit.enabled = false;
    let worker_state = IngressState::new(w_cfg, w_sql, w_storage, w_orch.clone(), w_res);
    let worker = IngressServer::bind(
        "127.0.0.1:0".parse().unwrap(),
        "127.0.0.1:0".parse().unwrap(),
        worker_state,
    )
    .await
    .unwrap();

    // Start primary (Edge role so reads always proxy over HTTP/2 h2c to worker-sse!)
    let p_cnt = NodeCounters::new();
    let bal_cfg = BalancerConfig {
        local_node_id: "edge-1".to_string(),
        local_role: NodeRole::Edge,
        local_raw_cap: Some(4),
        peers: vec![PeerNodeConfig {
            node_id: "worker-sse".to_string(),
            role: NodeRole::Worker,
            proxy_url: format!("http://{}", worker.public_addr),
            internal_url: format!("http://{}", worker.internal_addr),
            effective_cap_hint: 16,
        }],
        ..BalancerConfig::default()
    };
    let primary = start_node(
        &tmp,
        "sse-edge",
        "edge-1",
        NodeRole::Edge,
        4,
        0,
        Some(bal_cfg),
        p_cnt,
        None,
        None,
    )
    .await;

    // Connect to edge/primary and read first SSE chunk BEFORE the 3000ms second chunk!
    let client = reqwest::Client::new();
    let started = Instant::now();
    let mut resp = client
        .get(format!("http://{}/events", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), reqwest::StatusCode::OK);

    let first_chunk = resp
        .chunk()
        .await
        .unwrap()
        .expect("expected immediate first SSE chunk");
    let first_ms = started.elapsed().as_millis();
    assert_eq!(first_chunk.as_ref(), b"data: frame-1\n\n");
    assert!(
        first_ms < 700,
        "SSE frame-1 must stream zero-buffer through HTTP/2 proxy (<700ms), got {first_ms}ms"
    );
    assert_eq!(w_orch.metrics().active_grants, 1, "grant must be active on worker while streaming");

    // Client disconnects early -> HTTP/2 RST_STREAM propagates cancel to worker and revokes grant!
    drop(resp);
    tokio::time::timeout(Duration::from_millis(800), async {
        while w_orch.metrics().active_grants > 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("worker InvocationGrant was not revoked promptly after proxied SSE client disconnect");

    assert_eq!(w_orch.metrics().active_grants, 0);

    primary.shutdown().await;
    worker.shutdown().await;
}

#[tokio::test]
async fn cluster_balancer_warm_affinity_and_wal_lag_guard() {
    let tmp = TempDir::new().unwrap();
    let primary_cnt = NodeCounters::new();
    let worker_cnt = NodeCounters::new();

    // Worker has SMALLER capacity than primary (4 vs 8), so without warm affinity primary wins!
    let worker = start_node(
        &tmp,
        "warm-worker",
        "worker-warm",
        NodeRole::Worker,
        4,
        1,
        None,
        worker_cnt.clone(),
        None,
        None,
    )
    .await;

    let bal_cfg = BalancerConfig {
        local_node_id: "primary-warm".to_string(),
        local_role: NodeRole::Primary,
        local_raw_cap: Some(10),
        primary_headroom: 0.8,
        peers: vec![PeerNodeConfig {
            node_id: "worker-warm".to_string(),
            role: NodeRole::Worker,
            proxy_url: format!("http://{}", worker.public_addr),
            internal_url: format!("http://{}", worker.internal_addr),
            effective_cap_hint: 4,
        }],
        max_wal_lag_ms: 500,
        ..BalancerConfig::default()
    };
    let primary = start_node(
        &tmp,
        "warm-primary",
        "primary-warm",
        NodeRole::Primary,
        10,
        1,
        Some(bal_cfg),
        primary_cnt.clone(),
        None,
        None,
    )
    .await;

    let client = reqwest::Client::new();

    // 1. Warm `p-shop` ONLY on `worker-warm` directly, then sync heartbeat to primary
    let warm_resp = client
        .get(format!("http://{}/warm", worker.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(warm_resp.status(), reqwest::StatusCode::OK);
    let balancer = primary.state.balancer.as_ref().unwrap().clone();
    balancer.poll_heartbeats_once().await;

    // 2. Request through primary MUST stick to `worker-warm` via warm-isolate affinity (load < 75%, wal_lag = 0)!
    let sticky = client
        .get(format!("http://{}/sticky", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(sticky.status(), reqwest::StatusCode::OK);
    assert_eq!(
        sticky.headers().get("x-handled-by").unwrap(),
        "worker-warm",
        "warm-isolate sticky affinity must prefer warm worker over cold primary"
    );

    // 3. Simulate replica WAL lag exceeding `max_wal_lag_ms` (500ms) -> warm affinity bypassed, routes to primary!
    worker.state.local_node.set_wal_lag_ms(2_500);
    balancer.poll_heartbeats_once().await;

    let lagged = client
        .get(format!("http://{}/after-lag", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(lagged.status(), reqwest::StatusCode::OK);
    assert_eq!(
        lagged.headers().get("x-handled-by").unwrap(),
        "primary-warm",
        "lagged replica must lose warm affinity and route to healthy primary"
    );

    primary.shutdown().await;
    worker.shutdown().await;
}

#[tokio::test]
async fn h2_pool_does_not_hold_mutex_across_slow_response_headers() {
    let tmp = TempDir::new().unwrap();

    // Worker: `/slow` sleeps 750ms before returning headers; `/fast` responds immediately.
    let w_dir = tmp.path().join("h2-worker");
    let w_sql = SqlEngine::open_primary(SqlEngineConfig::new(w_dir.join("sql"))).unwrap();
    seed_registry(&w_sql).await;
    let w_storage = ObjectStore::open(ObjectStoreConfig::new(w_dir.join("storage"))).unwrap();
    let w_engine = MockEngine::with_handler(Arc::new(
        |req: &InvocationRequest, _host: &Arc<dyn HostOps>| {
            let url = req.request.url.clone();
            Box::pin(async move {
                if url.contains("/slow") {
                    tokio::time::sleep(Duration::from_millis(750)).await;
                }
                Ok(HttpResponseData {
                    status: 200,
                    headers: vec![
                        ("content-type".into(), "text/plain".into()),
                        ("cache-control".into(), "no-store".into()),
                        ("x-handled-by".into(), "worker-h2".into()),
                    ],
                    body: format!("ok:{url}").into_bytes(),
                })
            })
        },
    ));
    let w_orch = Orchestrator::new(
        Arc::new(w_engine),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let w_res = StaticModuleResolver::new();
    w_res.set_default_project_module(Arc::new(ModuleGraph::single_esm(
        "prj:h2",
        1,
        "index.mjs",
        "export default {}",
    )));
    let mut w_cfg = IngressConfig {
        platform_domain: "mosetta.link".to_string(),
        projects_domain: "sites.mosetta.link".to_string(),
        node_role: "worker".to_string(),
        local_node_cap: Some(32),
        ..IngressConfig::default()
    };
    w_cfg.cluster.node_id = "worker-h2".to_string();
    w_cfg.rate_limit.enabled = false;
    let worker = IngressServer::bind(
        "127.0.0.1:0".parse().unwrap(),
        "127.0.0.1:0".parse().unwrap(),
        IngressState::new(w_cfg, w_sql, w_storage, w_orch, w_res),
    )
    .await
    .unwrap();

    let bal_cfg = BalancerConfig {
        local_node_id: "edge-h2".to_string(),
        local_role: NodeRole::Edge,
        local_raw_cap: Some(4),
        peers: vec![PeerNodeConfig {
            node_id: "worker-h2".to_string(),
            role: NodeRole::Worker,
            proxy_url: format!("http://{}", worker.public_addr),
            internal_url: format!("http://{}", worker.internal_addr),
            effective_cap_hint: 32,
        }],
        ..BalancerConfig::default()
    };
    let edge = start_node(
        &tmp,
        "h2-edge",
        "edge-h2",
        NodeRole::Edge,
        4,
        0,
        Some(bal_cfg),
        NodeCounters::new(),
        None,
        None,
    )
    .await;
    edge.state.balancer.as_ref().unwrap().poll_heartbeats_once().await;

    let client = reqwest::Client::new();
    let warm = client
        .get(format!("http://{}/fast-warm", edge.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(warm.status(), reqwest::StatusCode::OK);

    let slow_client = client.clone();
    let edge_addr = edge.public_addr;
    let slow_handle = tokio::spawn(async move {
        let r = slow_client
            .get(format!("http://{edge_addr}/slow"))
            .header("host", "shop.sites.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), reqwest::StatusCode::OK);
        r.text().await.unwrap()
    });

    tokio::time::sleep(Duration::from_millis(40)).await;

    let fast_started = Instant::now();
    let mut fast_handles = Vec::new();
    for i in 0..5 {
        let cli = client.clone();
        fast_handles.push(tokio::spawn(async move {
            let r = cli
                .get(format!("http://{edge_addr}/fast/{i}"))
                .header("host", "shop.sites.mosetta.link")
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), reqwest::StatusCode::OK);
            assert_eq!(r.headers().get("x-handled-by").unwrap(), "worker-h2");
        }));
    }
    for h in fast_handles {
        h.await.unwrap();
    }
    let fast_elapsed = fast_started.elapsed();
    assert!(
        fast_elapsed < Duration::from_millis(350),
        "fast parallel HTTP/2 requests must not block behind a 750ms slow response, took {fast_elapsed:?}"
    );

    let slow_body = slow_handle.await.unwrap();
    assert!(slow_body.contains("/slow"));

    edge.shutdown().await;
    worker.shutdown().await;
}

#[tokio::test]
async fn indeterminate_timeout_retries_only_safe_or_idempotent_requests() {
    let tmp = TempDir::new().unwrap();

    let slow_cnt = NodeCounters::new();
    let slow_peer = start_node(
        &tmp,
        "retry-slow",
        "peer-slow",
        NodeRole::Primary,
        16,
        450,
        None,
        slow_cnt.clone(),
        None,
        None,
    )
    .await;

    let fast_cnt = NodeCounters::new();
    let fast_peer = start_node(
        &tmp,
        "retry-fast",
        "peer-fast",
        NodeRole::Primary,
        4,
        1,
        None,
        fast_cnt.clone(),
        None,
        None,
    )
    .await;

    let bal_cfg = BalancerConfig {
        local_node_id: "edge-retry".to_string(),
        local_role: NodeRole::Edge,
        local_raw_cap: Some(4),
        proxy_timeout: Duration::from_millis(150),
        cb_failure_threshold: 10,
        peers: vec![
            PeerNodeConfig {
                node_id: "peer-slow".to_string(),
                role: NodeRole::Primary,
                proxy_url: format!("http://{}", slow_peer.public_addr),
                internal_url: format!("http://{}", slow_peer.internal_addr),
                effective_cap_hint: 16,
            },
            PeerNodeConfig {
                node_id: "peer-fast".to_string(),
                role: NodeRole::Primary,
                proxy_url: format!("http://{}", fast_peer.public_addr),
                internal_url: format!("http://{}", fast_peer.internal_addr),
                effective_cap_hint: 4,
            },
        ],
        ..BalancerConfig::default()
    };
    let edge = start_node(
        &tmp,
        "retry-edge",
        "edge-retry",
        NodeRole::Edge,
        4,
        0,
        Some(bal_cfg),
        NodeCounters::new(),
        None,
        None,
    )
    .await;
    edge.state.balancer.as_ref().unwrap().poll_heartbeats_once().await;

    let client = reqwest::Client::new();

    // 1. Unsafe POST WITHOUT Idempotency-Key -> indeterminate timeout MUST NOT retry on peer-fast!
    let r_unsafe = client
        .post(format!("http://{}/v1/charge", edge.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .body("{\"amount\":100}")
        .send()
        .await
        .unwrap();
    assert_eq!(
        r_unsafe.status(),
        reqwest::StatusCode::GATEWAY_TIMEOUT,
        "non-idempotent POST must return 504 on indeterminate timeout instead of re-executing"
    );
    assert_eq!(
        fast_cnt.writes.load(Ordering::Relaxed),
        0,
        "non-idempotent POST must NEVER be retried onto fallback peer"
    );

    // 2. POST WITH Idempotency-Key -> safe to fail over to peer-fast and succeed!
    let r_idem = client
        .post(format!("http://{}/v1/charge", edge.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .header("idempotency-key", "charge-idem-001")
        .body("{\"amount\":100}")
        .send()
        .await
        .unwrap();
    assert_eq!(r_idem.status(), reqwest::StatusCode::OK);
    assert_eq!(r_idem.headers().get("x-handled-by").unwrap(), "peer-fast");
    assert_eq!(fast_cnt.writes.load(Ordering::Relaxed), 1);

    // 3. Safe GET -> fails over cleanly to peer-fast and succeeds!
    let r_get = client
        .get(format!("http://{}/catalog", edge.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(r_get.status(), reqwest::StatusCode::OK);
    assert_eq!(r_get.headers().get("x-handled-by").unwrap(), "peer-fast");

    edge.shutdown().await;
    slow_peer.shutdown().await;
    fast_peer.shutdown().await;
}

#[tokio::test]
async fn unknown_or_unsynced_replica_db_routes_reads_fail_safe_to_primary() {
    use std::collections::BTreeMap;

    let tmp = TempDir::new().unwrap();
    let primary_cnt = NodeCounters::new();
    let worker_cnt = NodeCounters::new();

    let worker = start_node(
        &tmp,
        "sync-worker",
        "worker-sync",
        NodeRole::Worker,
        16,
        1,
        None,
        worker_cnt.clone(),
        None,
        None,
    )
    .await;

    let bal_cfg = BalancerConfig {
        local_node_id: "primary-sync".to_string(),
        local_role: NodeRole::Primary,
        local_raw_cap: Some(4),
        primary_headroom: 0.75,
        peers: vec![PeerNodeConfig {
            node_id: "worker-sync".to_string(),
            role: NodeRole::Worker,
            proxy_url: format!("http://{}", worker.public_addr),
            internal_url: format!("http://{}", worker.internal_addr),
            effective_cap_hint: 16,
        }],
        max_wal_lag_ms: 500,
        warm_affinity_max_load: 0.0,
        ..BalancerConfig::default()
    };
    let primary = start_node(
        &tmp,
        "sync-primary",
        "primary-sync",
        NodeRole::Primary,
        4,
        1,
        Some(bal_cfg),
        primary_cnt.clone(),
        None,
        None,
    )
    .await;

    primary.state.local_node.set_db_lsns(BTreeMap::from([
        ("registry".to_string(), 10),
        ("app_p-shop".to_string(), 5),
    ]));

    let client = reqwest::Client::new();
    let balancer = primary.state.balancer.as_ref().unwrap().clone();

    // 1. Before any heartbeat (unknown peer state!): MUST stay on primary!
    let r_unknown = client
        .get(format!("http://{}/before-hb", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(r_unknown.status(), reqwest::StatusCode::OK);
    assert_eq!(
        r_unknown.headers().get("x-handled-by").unwrap(),
        "primary-sync",
        "unknown replica state before heartbeat must route reads to primary"
    );

    // 2. Heartbeat arrives, but worker is unsynced (`replication_synced = false`): MUST stay on primary!
    worker.state.local_node.set_replication_synced(false);
    balancer.poll_heartbeats_once().await;
    let r_unsynced = client
        .get(format!("http://{}/unsynced", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(r_unsynced.headers().get("x-handled-by").unwrap(), "primary-sync");

    // 3. Worker synced ONLY `registry`, NOT `app_p-shop`: reads for `p-shop` MUST stay on primary!
    worker.state.local_node.set_replication_synced(true);
    worker.state.local_node.set_wal_lag_ms(0);
    worker
        .state
        .local_node
        .set_db_lsns(BTreeMap::from([("registry".to_string(), 10)]));
    balancer.poll_heartbeats_once().await;
    let r_missing_app = client
        .get(format!("http://{}/missing-app-db", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(
        r_missing_app.headers().get("x-handled-by").unwrap(),
        "primary-sync",
        "replica missing app_p-shop journal position must route reads to primary"
    );

    // A newly opened database can have data at LSN zero. Missing and zero differ.
    for missing in ["registry", "app_p-shop"] {
        let positions =
            BTreeMap::from([("registry".to_string(), 0), ("app_p-shop".to_string(), 0)]);
        primary.state.local_node.set_db_lsns(positions.clone());
        let mut incomplete = positions;
        incomplete.remove(missing);
        worker.state.local_node.set_db_lsns(incomplete);
        balancer.poll_heartbeats_once().await;
        let response = client
            .get(format!("http://{}/zero-lsn", primary.public_addr))
            .header("host", "shop.sites.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.headers().get("x-handled-by").unwrap(),
            "primary-sync",
            "{missing}"
        );
    }
    primary.state.local_node.set_db_lsns(BTreeMap::from([
        ("registry".to_string(), 10),
        ("app_p-shop".to_string(), 5),
    ]));

    // 4. Once worker syncs BOTH `registry` and `app_p-shop` with 0 lag -> eligible and receives reads!
    worker.state.local_node.set_db_lsns(BTreeMap::from([
        ("registry".to_string(), 10),
        ("app_p-shop".to_string(), 5),
    ]));
    balancer.poll_heartbeats_once().await;
    let r_synced = client
        .get(format!("http://{}/synced-ok", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(
        r_synced.headers().get("x-handled-by").unwrap(),
        "worker-sync",
        "synced replica with up-to-date registry and app_p-shop LSNs should serve reads"
    );

    // A recent heartbeat can still refer to the writer before a restart.
    let install = |node: &mosetta_ingress::LocalNodeTracker, reg: u64, app: u64, count: usize| {
        node.set_replication_positions_provider(std::sync::Arc::new(move || {
            let mut positions =
                BTreeMap::from([("registry".to_string(), 0), ("app_p-shop".to_string(), 0)]);
            let mut generations = BTreeMap::from([
                ("registry".to_string(), reg),
                ("app_p-shop".to_string(), app),
            ]);
            for i in 0..count {
                positions.insert(format!("app_other_{i}"), 0);
                generations.insert(format!("app_other_{i}"), 42);
            }
            generations.retain(|_, generation| *generation != 0);
            (true, 0, positions, Some(generations))
        }));
    };
    install(&primary.state.local_node, 42, 43, 0);
    for (reg, app, count, expected) in [
        (0, 0, 0, "primary-sync"), // Existing unversioned worker with larger LSNs.
        (41, 43, 0, "primary-sync"),
        (42, 44, 0, "primary-sync"),
        (42, 0, 0, "primary-sync"),
        (42, 43, 0, "worker-sync"),
        (42, 43, 1500, "worker-sync"),
    ] {
        if reg != 0 {
            install(&worker.state.local_node, reg, app, count);
        }
        balancer.poll_heartbeats_once().await;
        let response = client
            .get(format!("http://{}/versioned", primary.public_addr))
            .header("host", "shop.sites.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.headers().get("x-handled-by").unwrap(),
            expected,
            "{reg}/{app}"
        );
        assert!(!response.headers().contains_key("x-mosetta-node-state"));
        assert_eq!(
            worker
                .state
                .local_node
                .snapshot(Vec::new())
                .encode_header()
                .is_none(),
            count > 0
        );
    }

    // In a sparse report, an unopened writer and a missing generation on
    // the replica cannot prove compatibility, even if both LSNs are zero.
    install(&primary.state.local_node, 42, 0, 0);
    install(&worker.state.local_node, 42, 0, 0);
    balancer.poll_heartbeats_once().await;
    let response = client
        .get(format!("http://{}/unopened", primary.public_addr))
        .header("host", "shop.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.headers().get("x-handled-by").unwrap(),
        "primary-sync"
    );

    primary.shutdown().await;
    worker.shutdown().await;
}
