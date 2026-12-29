//! PM-0184 rolling upgrade & rollback tests over real local HTTP on ephemeral ports.
//!
//! Scope & explicit boundaries:
//! - SQL durability on `primary` is real: `SqlEngine::open_primary` persists receipts to disk
//!   and is reopened on the same directory across `v1 -> v2 -> v1` restarts (strictly one writer
//!   at any instant).
//! - Physical WAL replication is outside `mosetta-ingress` (owned by `mosetta-sql`/`mosetta-rt`);
//!   setting `storage_ready`, `replication_synced`, `wal_lag_ms`, and `db_lsns` on worker nodes
//!   exercises ingress readiness/health gates and balancer routing policy, NOT live WAL shipping.

use mosetta_host_api::{
    BodyStream, BoxFuture, ContextPolicy, EngineError, EngineStats, HostOps, HttpResponseHead,
    InvocationRequest, InvocationResponse, InvocationStats, JsEngine, MockHostOps, ResponseBody,
};
use mosetta_ingress::{
    BalancerConfig, DynamicModuleResolver, HostRoute, IngressConfig, IngressServer, IngressState,
    NodeRole, PeerNodeConfig, ProjectRecord, RateLimitConfig, RunningIngress,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig, SqlValue};
use mosetta_storage::{ObjectStore, ObjectStoreConfig};
use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

const HOST: &str = "shop.test";
const WAIT: Duration = Duration::from_secs(5);

fn ephemeral() -> SocketAddr {
    "127.0.0.1:0".parse().unwrap()
}

#[derive(Default)]
struct NodeGates {
    reads: AtomicUsize,
    writes_started: AtomicUsize,
    inserted: AtomicUsize,
    dropped_keyed_ack: AtomicBool,
    long_write_started: CancellationToken,
    release_long_write: CancellationToken,
    committed: CancellationToken,
    release_stream: CancellationToken,
    release_background: CancellationToken,
}

struct VersionedEngine {
    node_name: &'static str,
    version_tag: &'static str,
    sql: Arc<SqlEngine>,
    gates: Arc<NodeGates>,
}

impl JsEngine for VersionedEngine {
    fn name(&self) -> &'static str {
        self.node_name
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        _host: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        let node_name = self.node_name;
        let version_tag = self.version_tag;
        let sql = self.sql.clone();
        let gates = self.gates.clone();

        Box::pin(async move {
            let parsed = url::Url::parse(&req.request.url).unwrap();
            let path = parsed.path().to_string();
            let (done, completion) = oneshot::channel();
            let head = HttpResponseHead {
                status: 200,
                headers: vec![
                    ("content-type".into(), "text/plain".into()),
                    ("cache-control".into(), "no-store".into()),
                    ("x-node".into(), node_name.into()),
                    ("x-version".into(), version_tag.into()),
                ],
            };

            if path == "/events" {
                gates.reads.fetch_add(1, Ordering::AcqRel);
                let (tx, rx) = mpsc::channel(4);
                let token = CancellationToken::new();
                let cancel = token.clone();
                tokio::spawn(async move {
                    let _ = tx.send(Ok(format!("{node_name}:{version_tag}:1").into_bytes())).await;
                    tokio::select! {
                        _ = gates.release_stream.cancelled() => {
                            let _ = tx.send(Ok(format!(":{node_name}:{version_tag}:2").into_bytes())).await;
                        }
                        _ = cancel.cancelled() => {}
                        _ = req.cancel.cancelled() => {}
                    }
                    let _ = done.send(Ok(InvocationStats::default()));
                });
                return Ok(InvocationResponse {
                    head,
                    body: ResponseBody::Stream(BodyStream::new(rx, token)),
                    completion,
                });
            }

            if path == "/background" {
                gates.reads.fetch_add(1, Ordering::AcqRel);
                tokio::spawn(async move {
                    tokio::select! {
                        _ = gates.release_background.cancelled() => {}
                        _ = req.cancel.cancelled() => {}
                    }
                    let _ = done.send(Ok(InvocationStats::default()));
                });
                return Ok(InvocationResponse {
                    head,
                    body: ResponseBody::Bytes(format!("bg:{node_name}:{version_tag}").into_bytes()),
                    completion,
                });
            }

            if req.request.method == "POST" {
                gates.writes_started.fetch_add(1, Ordering::AcqRel);
                let key = req
                    .request
                    .header("idempotency-key")
                    .or_else(|| req.request.header("x-receipt"))
                    .unwrap_or("anon")
                    .to_string();

                if path == "/long-write" {
                    gates.long_write_started.cancel();
                    gates.release_long_write.cancelled().await;
                }

                // Idempotent key uses INSERT OR IGNORE; regular receipts use INSERT.
                let stmt = if req.request.header("idempotency-key").is_some() {
                    "INSERT OR IGNORE INTO receipts (key, ver) VALUES (?, ?)"
                } else {
                    "INSERT INTO receipts (key, ver) VALUES (?, ?)"
                };
                let result = sql
                    .query_prepared(
                        "registry",
                        PreparedSql::new(
                            stmt,
                            vec![
                                SqlValue::Text(key.clone()),
                                SqlValue::Text(version_tag.into()),
                            ],
                        ),
                        QueryPriority::High,
                    )
                    .await
                    .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                gates
                    .inserted
                    .fetch_add(result.changes as usize, Ordering::AcqRel);
                gates.committed.cancel();

                if path == "/lost-ack"
                    || (path == "/drop-first-ack"
                        && !gates.dropped_keyed_ack.swap(true, Ordering::AcqRel))
                {
                    // Simulate response ack stall/drop AFTER SQLite commit.
                    std::future::pending::<()>().await;
                }

                let _ = done.send(Ok(InvocationStats::default()));
                return Ok(InvocationResponse {
                    head,
                    body: ResponseBody::Bytes(format!("ok:{node_name}:{version_tag}:{key}").into_bytes()),
                    completion,
                });
            }

            gates.reads.fetch_add(1, Ordering::AcqRel);
            let _ = done.send(Ok(InvocationStats::default()));
            Ok(InvocationResponse {
                head,
                body: ResponseBody::Bytes(format!("{node_name}:{version_tag}").into_bytes()),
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

fn deploy_version(version_tag: &str) -> Arc<DynamicModuleResolver> {
    let resolver = DynamicModuleResolver::new();
    resolver
        .deploy(
            serde_json::from_value(serde_json::json!({
                "tenantKey": "prj:shop:main",
                "contextPolicy": ContextPolicy::Reusable,
                "modules": { "index.mjs": format!("export default '{version_tag}';") },
            }))
            .unwrap(),
        )
        .unwrap();
    resolver
}

#[allow(clippy::too_many_arguments)]
async fn start_node(
    dir: &TempDir,
    sql_subdir: &str,
    node_name: &'static str,
    role: NodeRole,
    version_tag: &'static str,
    local_cap: u32,
    peers: Vec<PeerNodeConfig>,
    proxy_timeout: Duration,
    pub_bind: SocketAddr,
    int_bind: SocketAddr,
) -> (RunningIngress, Arc<NodeGates>) {
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join(sql_subdir))).unwrap();
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, ver TEXT NOT NULL)",
            vec![],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
    let storage =
        ObjectStore::open(ObjectStoreConfig::new(dir.path().join("storage").join(sql_subdir)))
            .unwrap();
    let gates = Arc::new(NodeGates::default());
    let engine = Arc::new(VersionedEngine {
        node_name,
        version_tag,
        sql: sql.clone(),
        gates: gates.clone(),
    });
    let orch = Orchestrator::new(
        engine,
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let resolver = deploy_version(version_tag);
    let balancer = (!peers.is_empty() || role == NodeRole::Edge).then(|| BalancerConfig {
        local_node_id: node_name.into(),
        local_role: role,
        local_raw_cap: Some(local_cap),
        primary_headroom: 1.0,
        warm_affinity_max_load: 0.0,
        heartbeat_interval: Duration::from_millis(60),
        heartbeat_timeout: Duration::from_millis(300),
        proxy_timeout,
        cb_failure_threshold: 1,
        cb_open_duration: Duration::from_millis(150),
        slow_start_duration: Duration::ZERO,
        peers,
        ..BalancerConfig::default()
    });
    let mut cfg = IngressConfig {
        node_role: role.as_str().into(),
        local_node_cap: Some(local_cap),
        primary_headroom: 1.0,
        rate_limit: RateLimitConfig {
            enabled: false,
            ..RateLimitConfig::default()
        },
        balancer,
        ..IngressConfig::default()
    };
    cfg.cluster.node_id = node_name.into();
    let state = IngressState::new(cfg, sql, storage, orch, resolver);
    state.registry.register_route(
        HOST,
        HostRoute::Project(ProjectRecord {
            id: "shop".into(),
            subdomain: "shop".into(),
            status: "active".into(),
            mode: "shared".into(),
            ready: true,
        }),
    );

    // Retry bind briefly when rebinding an ephemeral port immediately after graceful drain.
    let mut last_err = None;
    for _ in 0..20 {
        match IngressServer::bind(pub_bind, int_bind, state.clone()).await {
            Ok(running) => return (running, gates),
            Err(e) => {
                last_err = Some(e);
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        }
    }
    panic!("failed to bind {node_name}: {:?}", last_err);
}

async fn stop_node_clean(node: RunningIngress, grace: Duration) -> bool {
    let state = node.state.clone();
    let drained = node.shutdown_with_tls(None, grace).await;
    state.orchestrator.shutdown().await;
    state.sql.shutdown();
    drained
}

async fn health_json(client: &reqwest::Client, internal: SocketAddr) -> serde_json::Value {
    let resp = client
        .get(format!("http://{internal}/__mosetta_vps_health__"))
        .send()
        .await
        .unwrap();
    serde_json::from_slice(&resp.bytes().await.unwrap()).unwrap()
}

fn synced_lsns() -> BTreeMap<String, u64> {
    BTreeMap::from([("registry".into(), 10), ("app_shop".into(), 5)])
}

async fn read_receipts(dir: &TempDir, sql_subdir: &str) -> Vec<(String, String)> {
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join(sql_subdir))).unwrap();
    let rows = sql
        .query_prepared(
            "registry",
            PreparedSql::new("SELECT key, ver FROM receipts ORDER BY key", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap()
        .rows;
    sql.shutdown();
    rows.into_iter()
        .map(|r| match (&r[0], &r[1]) {
            (SqlValue::Text(k), SqlValue::Text(v)) => (k.clone(), v.clone()),
            other => panic!("unexpected receipt row: {other:?}"),
        })
        .collect()
}

#[derive(Default)]
struct OutageSummary {
    ok_count: usize,
    err_count: usize,
    max_outage: Duration,
    acked_keys: BTreeSet<String>,
}

/// Measure outage window for continuous real HTTP reads or writes without brittle CI assertions.
fn spawn_probe(
    target: SocketAddr,
    is_write: bool,
    stop: Arc<AtomicBool>,
) -> tokio::task::JoinHandle<OutageSummary> {
    tokio::spawn(async move {
        let client = reqwest::Client::builder()
            .http1_only()
            .no_proxy()
            .timeout(Duration::from_millis(400))
            .build()
            .unwrap();
        let mut summary = OutageSummary::default();
        let mut outage_start: Option<Instant> = None;
        let mut seq = 0usize;

        while !stop.load(Ordering::Acquire) {
            seq += 1;
            let key = format!("probe-{seq:05}");
            let res = if is_write {
                client
                    .post(format!("http://{target}/probe-write"))
                    .header("host", HOST)
                    .header("x-receipt", &key)
                    .send()
                    .await
            } else {
                client
                    .get(format!("http://{target}/probe-read"))
                    .header("host", HOST)
                    .send()
                    .await
            };
            let ok = match res {
                Ok(r) if r.status().is_success() => r.text().await.is_ok(),
                _ => false,
            };
            if ok {
                summary.ok_count += 1;
                if is_write {
                    summary.acked_keys.insert(key);
                }
                if let Some(start) = outage_start.take() {
                    summary.max_outage = summary.max_outage.max(start.elapsed());
                }
            } else {
                summary.err_count += 1;
                outage_start.get_or_insert_with(Instant::now);
            }
            tokio::time::sleep(Duration::from_millis(12)).await;
        }
        if let Some(start) = outage_start {
            summary.max_outage = summary.max_outage.max(start.elapsed());
        }
        summary
    })
}

#[tokio::test]
async fn unready_or_incompatible_replacement_halts_switchover_and_keeps_v1_available() {
    let dir = TempDir::new().unwrap();
    let client = reqwest::Client::builder()
        .http1_only()
        .no_proxy()
        .timeout(WAIT)
        .build()
        .unwrap();

    // Active v1 worker (ready) and candidate v2 replacement (starts unready by default).
    let (worker_v1, w1_gates) = start_node(
        &dir,
        "worker-v1",
        "worker-v1",
        NodeRole::Worker,
        "v1",
        32,
        vec![],
        Duration::from_secs(2),
        ephemeral(),
        ephemeral(),
    )
    .await;
    worker_v1.state.local_node.set_storage_ready(true);
    worker_v1.state.local_node.set_replication_synced(true);
    worker_v1.state.local_node.set_db_lsns(synced_lsns());

    let (worker_v2, w2_gates) = start_node(
        &dir,
        "worker-v2",
        "worker-v2",
        NodeRole::Worker,
        "v2",
        64,
        vec![],
        Duration::from_secs(2),
        ephemeral(),
        ephemeral(),
    )
    .await;
    // Cold replacement starts with storage_ready = false -> health reports ready: false.
    assert_eq!(health_json(&client, worker_v2.internal_addr).await["ready"], false);

    let peers = vec![
        PeerNodeConfig {
            node_id: "worker-v1".into(),
            role: NodeRole::Worker,
            proxy_url: format!("http://{}", worker_v1.public_addr),
            internal_url: format!("http://{}", worker_v1.internal_addr),
            effective_cap_hint: 32,
        },
        PeerNodeConfig {
            node_id: "worker-v2".into(),
            role: NodeRole::Worker,
            proxy_url: format!("http://{}", worker_v2.public_addr),
            internal_url: format!("http://{}", worker_v2.internal_addr),
            effective_cap_hint: 64,
        },
    ];
    let (primary_v1, _) = start_node(
        &dir,
        "primary-v1",
        "primary-v1",
        NodeRole::Primary,
        "v1",
        2,
        peers,
        Duration::from_secs(2),
        ephemeral(),
        ephemeral(),
    )
    .await;
    primary_v1.state.local_node.set_db_lsns(synced_lsns());
    let bal = primary_v1.state.balancer.as_ref().unwrap();

    // 1. Replacement with storage_ready = false receives 0 traffic; v1 remains live.
    bal.poll_heartbeats_once().await;
    for _ in 0..5 {
        let r = client
            .get(format!("http://{}/read", primary_v1.public_addr))
            .header("host", HOST)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        assert_eq!(r.text().await.unwrap(), "worker-v1:v1");
    }
    assert_eq!(w2_gates.reads.load(Ordering::Acquire), 0);

    // 2. Replacement with storage_ready = true but replication_synced = false still reports ready: false.
    worker_v2.state.local_node.set_storage_ready(true);
    worker_v2.state.local_node.set_replication_synced(false);
    assert_eq!(health_json(&client, worker_v2.internal_addr).await["ready"], false);
    bal.poll_heartbeats_once().await;
    let r = client
        .get(format!("http://{}/read", primary_v1.public_addr))
        .header("host", HOST)
        .send()
        .await
        .unwrap();
    assert_eq!(r.text().await.unwrap(), "worker-v1:v1");
    assert_eq!(w2_gates.reads.load(Ordering::Acquire), 0);

    // 3. Even once replacement is synced & storage_ready, incompatible routing_revision (v2 != v1)
    //    halts switchover and keeps v1 reads + writes serving normally.
    worker_v2.state.local_node.set_replication_synced(true);
    worker_v2.state.local_node.set_db_lsns(synced_lsns());
    assert_eq!(health_json(&client, worker_v2.internal_addr).await["ready"], true);
    bal.poll_heartbeats_once().await;
    let read_still_v1 = client
        .get(format!("http://{}/read", primary_v1.public_addr))
        .header("host", HOST)
        .send()
        .await
        .unwrap();
    assert_eq!(read_still_v1.text().await.unwrap(), "worker-v1:v1");
    assert_eq!(w2_gates.reads.load(Ordering::Acquire), 0);
    assert!(w1_gates.reads.load(Ordering::Acquire) >= 7);

    let write_still_v1 = client
        .post(format!("http://{}/write", primary_v1.public_addr))
        .header("host", HOST)
        .header("x-receipt", "v1-preserved")
        .send()
        .await
        .unwrap();
    assert_eq!(write_still_v1.status(), 200);
    assert_eq!(write_still_v1.text().await.unwrap(), "ok:primary-v1:v1:v1-preserved");
    assert_eq!(w1_gates.writes_started.load(Ordering::Acquire), 0);
    assert_eq!(w2_gates.writes_started.load(Ordering::Acquire), 0);

    assert!(stop_node_clean(primary_v1, WAIT).await);
    assert!(stop_node_clean(worker_v1, WAIT).await);
    assert!(stop_node_clean(worker_v2, WAIT).await);
}

#[tokio::test]
async fn rolling_upgrade_and_rollback_two_nodes_preserves_sql_receipts_and_measures_outage_windows()
{
    let dir = TempDir::new().unwrap();
    let client = reqwest::Client::builder()
        .http1_only()
        .no_proxy()
        .timeout(WAIT)
        .build()
        .unwrap();

    // Start v1 pair: worker + primary.
    let (worker_v1, w1_gates) = start_node(
        &dir,
        "worker-v1",
        "worker",
        NodeRole::Worker,
        "v1",
        32,
        vec![],
        Duration::from_secs(2),
        ephemeral(),
        ephemeral(),
    )
    .await;
    let worker_pub = worker_v1.public_addr;
    let worker_int = worker_v1.internal_addr;
    worker_v1.state.local_node.set_storage_ready(true);
    worker_v1.state.local_node.set_replication_synced(true);
    worker_v1.state.local_node.set_db_lsns(synced_lsns());

    let peer_cfg = vec![PeerNodeConfig {
        node_id: "worker".into(),
        role: NodeRole::Worker,
        proxy_url: format!("http://{worker_pub}"),
        internal_url: format!("http://{worker_int}"),
        effective_cap_hint: 32,
    }];
    let (primary_v1, p1_gates) = start_node(
        &dir,
        "primary-shared-sql",
        "primary",
        NodeRole::Primary,
        "v1",
        2,
        peer_cfg.clone(),
        Duration::from_secs(2),
        ephemeral(),
        ephemeral(),
    )
    .await;
    let primary_pub = primary_v1.public_addr;
    let primary_int = primary_v1.internal_addr;
    primary_v1.state.local_node.set_db_lsns(synced_lsns());
    primary_v1.state.balancer.as_ref().unwrap().poll_heartbeats_once().await;

    // 1. Baseline normal traffic on v1: reads go to worker, writes go to primary.
    assert_eq!(
        client
            .get(format!("http://{primary_pub}/read"))
            .header("host", HOST)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "worker:v1"
    );
    let mut expected_receipts: BTreeSet<String> = BTreeSet::new();
    let base_write = client
        .post(format!("http://{primary_pub}/write"))
        .header("host", HOST)
        .header("x-receipt", "base-v1")
        .send()
        .await
        .unwrap();
    assert_eq!(base_write.text().await.unwrap(), "ok:primary:v1:base-v1");
    expected_receipts.insert("base-v1".into());

    // Start continuous real HTTP probes measuring read & write outage windows separately.
    let stop_probes = Arc::new(AtomicBool::new(false));
    let read_probe = spawn_probe(primary_pub, false, stop_probes.clone());
    let write_probe = spawn_probe(primary_pub, true, stop_probes.clone());

    // 2. Rolling upgrade v1 -> v2 under active SSE, long write, and background work.
    //    2a. Open proxied SSE on worker-v1, then drain worker-v1 -> reads stay live on primary-v1.
    let mut sse_up = client
        .get(format!("http://{primary_pub}/events"))
        .header("host", HOST)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_up.chunk().await.unwrap().unwrap(), "worker:v1:1");

    let w1_drain = tokio::spawn(stop_node_clean(worker_v1, WAIT));
    tokio::time::sleep(Duration::from_millis(40)).await;
    w1_gates.release_stream.cancel();
    assert_eq!(sse_up.bytes().await.unwrap(), ":worker:v1:2");
    assert!(w1_drain.await.unwrap());
    assert_eq!(w1_gates.writes_started.load(Ordering::Acquire), 0);

    //    Start replacement worker-v2 on same ports: unready until storage_ready + matching revision.
    let (worker_v2, w2_gates) = start_node(
        &dir,
        "worker-v2",
        "worker",
        NodeRole::Worker,
        "v2",
        32,
        vec![],
        Duration::from_secs(2),
        worker_pub,
        worker_int,
    )
    .await;
    assert_eq!(health_json(&client, worker_int).await["ready"], false);
    worker_v2.state.local_node.set_storage_ready(true);
    worker_v2.state.local_node.set_replication_synced(true);
    worker_v2.state.local_node.set_db_lsns(synced_lsns());
    primary_v1.state.balancer.as_ref().unwrap().poll_heartbeats_once().await;
    // Incompatible revision (v2 != v1): worker-v2 must not serve traffic yet!
    assert_eq!(w2_gates.reads.load(Ordering::Acquire), 0);

    //    2b. Upgrade primary-v1 -> primary-v2 while holding a long write + background work.
    assert_eq!(
        client
            .get(format!("http://{primary_pub}/background"))
            .header("host", HOST)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "bg:primary:v1"
    );
    let long_w1 = tokio::spawn(
        client
            .post(format!("http://{primary_pub}/long-write"))
            .header("host", HOST)
            .header("x-receipt", "long-upgrade-v1")
            .send(),
    );
    timeout(WAIT, p1_gates.long_write_started.cancelled())
        .await
        .unwrap();

    let p1_drain = tokio::spawn(stop_node_clean(primary_v1, WAIT));
    tokio::time::sleep(Duration::from_millis(40)).await;
    p1_gates.release_long_write.cancel();
    p1_gates.release_background.cancel();
    assert_eq!(
        long_w1.await.unwrap().unwrap().text().await.unwrap(),
        "ok:primary:v1:long-upgrade-v1"
    );
    expected_receipts.insert("long-upgrade-v1".into());
    assert!(p1_drain.await.unwrap());
    // Single-writer invariant: worker-v2 never handled any writes during primary restart!
    assert_eq!(w2_gates.writes_started.load(Ordering::Acquire), 0);

    //    Bring up primary-v2 on the SAME SQLite directory & ports.
    let (primary_v2, p2_gates) = start_node(
        &dir,
        "primary-shared-sql",
        "primary",
        NodeRole::Primary,
        "v2",
        2,
        peer_cfg.clone(),
        Duration::from_secs(2),
        primary_pub,
        primary_int,
    )
    .await;
    primary_v2.state.local_node.set_db_lsns(synced_lsns());
    primary_v2.state.balancer.as_ref().unwrap().poll_heartbeats_once().await;
    assert_eq!(health_json(&client, primary_int).await["ready"], true);
    assert_eq!(health_json(&client, worker_int).await["ready"], true);

    // Normal traffic period on v2: worker-v2 serves reads, primary-v2 serves writes.
    assert_eq!(
        client
            .get(format!("http://{primary_pub}/read"))
            .header("host", HOST)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "worker:v2"
    );
    let w_v2 = client
        .post(format!("http://{primary_pub}/write"))
        .header("host", HOST)
        .header("x-receipt", "steady-v2")
        .send()
        .await
        .unwrap();
    assert_eq!(w_v2.text().await.unwrap(), "ok:primary:v2:steady-v2");
    expected_receipts.insert("steady-v2".into());
    tokio::time::sleep(Duration::from_millis(60)).await;

    // 3. Rolling rollback v2 -> v1 under active SSE, long write, and background work.
    let mut sse_rb = client
        .get(format!("http://{primary_pub}/events"))
        .header("host", HOST)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_rb.chunk().await.unwrap().unwrap(), "worker:v2:1");

    let w2_drain = tokio::spawn(stop_node_clean(worker_v2, WAIT));
    tokio::time::sleep(Duration::from_millis(40)).await;
    w2_gates.release_stream.cancel();
    assert_eq!(sse_rb.bytes().await.unwrap(), ":worker:v2:2");
    assert!(w2_drain.await.unwrap());
    assert_eq!(w2_gates.writes_started.load(Ordering::Acquire), 0);

    let (worker_rb, wrb_gates) = start_node(
        &dir,
        "worker-v1-rb",
        "worker",
        NodeRole::Worker,
        "v1",
        32,
        vec![],
        Duration::from_secs(2),
        worker_pub,
        worker_int,
    )
    .await;
    worker_rb.state.local_node.set_storage_ready(true);
    worker_rb.state.local_node.set_replication_synced(true);
    worker_rb.state.local_node.set_db_lsns(synced_lsns());
    primary_v2.state.balancer.as_ref().unwrap().poll_heartbeats_once().await;
    assert_eq!(wrb_gates.reads.load(Ordering::Acquire), 0);

    assert_eq!(
        client
            .get(format!("http://{primary_pub}/background"))
            .header("host", HOST)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "bg:primary:v2"
    );
    let long_w2 = tokio::spawn(
        client
            .post(format!("http://{primary_pub}/long-write"))
            .header("host", HOST)
            .header("x-receipt", "long-rollback-v2")
            .send(),
    );
    timeout(WAIT, p2_gates.long_write_started.cancelled())
        .await
        .unwrap();

    let p2_drain = tokio::spawn(stop_node_clean(primary_v2, WAIT));
    tokio::time::sleep(Duration::from_millis(40)).await;
    p2_gates.release_long_write.cancel();
    p2_gates.release_background.cancel();
    assert_eq!(
        long_w2.await.unwrap().unwrap().text().await.unwrap(),
        "ok:primary:v2:long-rollback-v2"
    );
    expected_receipts.insert("long-rollback-v2".into());
    assert!(p2_drain.await.unwrap());
    assert_eq!(wrb_gates.writes_started.load(Ordering::Acquire), 0);

    let (primary_rb, _) = start_node(
        &dir,
        "primary-shared-sql",
        "primary",
        NodeRole::Primary,
        "v1",
        2,
        peer_cfg,
        Duration::from_secs(2),
        primary_pub,
        primary_int,
    )
    .await;
    primary_rb.state.local_node.set_db_lsns(synced_lsns());
    primary_rb.state.balancer.as_ref().unwrap().poll_heartbeats_once().await;

    // Verify rollback back to v1 on both nodes.
    assert_eq!(
        client
            .get(format!("http://{primary_pub}/read"))
            .header("host", HOST)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "worker:v1"
    );
    let w_rb = client
        .post(format!("http://{primary_pub}/write"))
        .header("host", HOST)
        .header("x-receipt", "after-rollback-v1")
        .send()
        .await
        .unwrap();
    assert_eq!(w_rb.text().await.unwrap(), "ok:primary:v1:after-rollback-v1");
    expected_receipts.insert("after-rollback-v1".into());
    tokio::time::sleep(Duration::from_millis(60)).await;

    // 4. Stop probes, report measured outage windows separately, and verify SQL receipt integrity.
    stop_probes.store(true, Ordering::Release);
    let r_summary = read_probe.await.unwrap();
    let w_summary = write_probe.await.unwrap();
    eprintln!(
        "[PM-0184 rolling_update] reads: ok={}, err={}, max_outage={:?} | writes: ok={}, err={}, max_outage={:?}",
        r_summary.ok_count,
        r_summary.err_count,
        r_summary.max_outage,
        w_summary.ok_count,
        w_summary.err_count,
        w_summary.max_outage,
    );
    assert!(r_summary.ok_count > 0 && w_summary.ok_count > 0);
    assert_eq!(wrb_gates.writes_started.load(Ordering::Acquire), 0);

    for k in w_summary.acked_keys {
        expected_receipts.insert(k);
    }

    assert!(stop_node_clean(primary_rb, WAIT).await);
    assert!(stop_node_clean(worker_rb, WAIT).await);

    // Every acknowledged write MUST exist in SQLite on disk with zero duplicates!
    let persisted = read_receipts(&dir, "primary-shared-sql").await;
    let persisted_keys: BTreeSet<String> = persisted.iter().map(|(k, _)| k.clone()).collect();
    assert_eq!(
        persisted.len(),
        persisted_keys.len(),
        "duplicate receipt rows detected in SQLite"
    );
    for key in &expected_receipts {
        assert!(
            persisted_keys.contains(key),
            "acknowledged receipt '{key}' missing after rolling upgrade & rollback"
        );
    }
}

#[tokio::test]
async fn single_writer_and_interrupted_write_no_blind_retry_or_duplicate_on_idempotent_retry() {
    let dir = TempDir::new().unwrap();
    let client = reqwest::Client::builder()
        .http1_only()
        .no_proxy()
        .timeout(WAIT)
        .build()
        .unwrap();

    // Cluster: edge -> primary (sole writer) + worker (read-only replica).
    let (primary, p_gates) = start_node(
        &dir,
        "primary-writer",
        "primary",
        NodeRole::Primary,
        "v1",
        8,
        vec![],
        Duration::from_secs(2),
        ephemeral(),
        ephemeral(),
    )
    .await;
    let primary_pub = primary.public_addr;
    let primary_int = primary.internal_addr;
    primary.state.local_node.set_db_lsns(synced_lsns());

    let (worker, w_gates) = start_node(
        &dir,
        "worker-reader",
        "worker",
        NodeRole::Worker,
        "v1",
        16,
        vec![],
        Duration::from_secs(2),
        ephemeral(),
        ephemeral(),
    )
    .await;
    worker.state.local_node.set_storage_ready(true);
    worker.state.local_node.set_replication_synced(true);
    worker.state.local_node.set_db_lsns(synced_lsns());

    let edge_peers = vec![
        PeerNodeConfig {
            node_id: "primary".into(),
            role: NodeRole::Primary,
            proxy_url: format!("http://{primary_pub}"),
            internal_url: format!("http://{primary_int}"),
            effective_cap_hint: 8,
        },
        PeerNodeConfig {
            node_id: "worker".into(),
            role: NodeRole::Worker,
            proxy_url: format!("http://{}", worker.public_addr),
            internal_url: format!("http://{}", worker.internal_addr),
            effective_cap_hint: 16,
        },
    ];
    let (edge, _) = start_node(
        &dir,
        "edge-entry",
        "edge",
        NodeRole::Edge,
        "v1",
        4,
        edge_peers,
        // Match the peer deadline. Timeout is forced by a pending post-commit
        // acknowledgement, never by requiring a cold disk to finish in 200 ms.
        Duration::from_secs(2),
        ephemeral(),
        ephemeral(),
    )
    .await;
    let edge_bal = edge.state.balancer.as_ref().unwrap();
    edge_bal.poll_heartbeats_once().await;

    // 1. Non-idempotent POST with lost acknowledgement after SQLite commit -> 504, NO blind retry!
    let lost = client
        .post(format!("http://{}/lost-ack", edge.public_addr))
        .header("host", HOST)
        .header("x-receipt", "lost-ack-1")
        .send()
        .await
        .unwrap();
    assert_eq!(lost.status(), 504);
    timeout(WAIT, p_gates.committed.cancelled()).await.unwrap();
    assert_eq!(
        p_gates.writes_started.load(Ordering::Acquire),
        1,
        "non-idempotent write with indeterminate outcome must NOT be retried blindly"
    );
    assert_eq!(w_gates.writes_started.load(Ordering::Acquire), 0);

    // 2. Single-writer invariant: while primary is down, edge rejects writes (502) and NEVER
    // promotes worker; reads through edge also fail closed (502) because edge cannot validate
    // worker LSN against an unreachable primary.
    assert!(stop_node_clean(primary, WAIT).await);
    assert_eq!(p_gates.inserted.load(Ordering::Acquire), 1);
    edge_bal.poll_heartbeats_once().await;
    let no_writer = client
        .post(format!("http://{}/write", edge.public_addr))
        .header("host", HOST)
        .header("x-receipt", "must-not-hit-worker")
        .send()
        .await
        .unwrap();
    assert_eq!(no_writer.status(), 502);
    assert_eq!(
        w_gates.writes_started.load(Ordering::Acquire),
        0,
        "worker must never become a writer when primary is unavailable"
    );
    let read_while_primary_down = client
        .get(format!("http://{}/read", edge.public_addr))
        .header("host", HOST)
        .send()
        .await
        .unwrap();
    assert_eq!(
        read_while_primary_down.status(),
        502,
        "edge must fail closed on reads when primary is unavailable to validate LSN"
    );

    // 3. Restart primary on same SQLite directory & ports; verify idempotent retry of both the
    // interrupted write (lost-ack-1) and a repeated idempotent write (idem-order-99) produces 0 duplicates!
    let (primary2, p2_gates) = start_node(
        &dir,
        "primary-writer",
        "primary",
        NodeRole::Primary,
        "v1",
        8,
        vec![],
        Duration::from_secs(2),
        primary_pub,
        primary_int,
    )
    .await;
    primary2.state.local_node.set_db_lsns(synced_lsns());
    tokio::time::sleep(Duration::from_millis(180)).await;
    edge_bal.poll_heartbeats_once().await;

    // The first request warms the HTTP/2 connection. Stall the next acknowledgement
    // after the insert to force a retry with the same key on a fresh connection.
    for (key, path, inserted) in [
        ("lost-ack-1", "write", 0),
        ("idem-order-99", "drop-first-ack", 1),
        ("idem-order-99", "write", 1),
    ] {
        let before = p2_gates.writes_started.load(Ordering::Acquire);
        let idem = client
            .post(format!("http://{}/{path}", edge.public_addr))
            .header("host", HOST)
            .header("idempotency-key", key)
            .send()
            .await
            .unwrap();
        assert_eq!(idem.status(), 200);
        assert_eq!(idem.text().await.unwrap(), format!("ok:primary:v1:{key}"));
        let attempts = p2_gates.writes_started.load(Ordering::Acquire) - before;
        // A cached sender can retry once after a transport failure for a keyed
        // request. Count actual SQLite changes separately from dispatch attempts.
        let drop_ack = path == "drop-first-ack";
        assert_eq!(attempts, if drop_ack { 2 } else { 1 }, "{path}");
        if drop_ack {
            assert!(p2_gates.dropped_keyed_ack.load(Ordering::Acquire));
        }
        assert_eq!(p2_gates.inserted.load(Ordering::Acquire), inserted, "{path}");
    }
    assert_eq!(w_gates.writes_started.load(Ordering::Acquire), 0);

    assert!(stop_node_clean(edge, WAIT).await);
    assert!(stop_node_clean(primary2, WAIT).await);
    assert!(stop_node_clean(worker, WAIT).await);

    // SQLite holds both the committed lost-ack receipt and exactly 1 row for the retried idempotent key.
    let rows = read_receipts(&dir, "primary-writer").await;
    assert_eq!(
        rows,
        vec![
            ("idem-order-99".to_string(), "v1".to_string()),
            ("lost-ack-1".to_string(), "v1".to_string()),
        ]
    );
}
