use mosetta_host_api::{ContextPolicy, ExecutionLimits, HttpResponseData, MockEngine, MockHostOps};
use mosetta_ingress::{
    BalancerConfig, ClusterBalancer, DynamicModuleResolver, HostRoute, IngressConfig,
    IngressServer, IngressState, LocalNodeTracker, ModuleResolver, NodeRole, PeerNodeConfig,
    ProjectRecord, RequestIntent, RouteDecision, RunningIngress,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{SqlEngine, SqlEngineConfig};
use mosetta_storage::{ObjectStore, ObjectStoreConfig};
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;

fn peer() -> PeerNodeConfig {
    PeerNodeConfig {
        node_id: "replica".into(),
        role: NodeRole::Worker,
        internal_url: "http://127.0.0.1:0".into(),
        proxy_url: "http://127.0.0.1:0".into(),
        effective_cap_hint: 4,
    }
}

#[tokio::test]
async fn isolation_disables_affinity_and_old_versions_are_cold() {
    let local = LocalNodeTracker::new("primary", NodeRole::Primary, Some(16), 1.0);
    let worker = LocalNodeTracker::new("replica", NodeRole::Worker, Some(4), 1.0);
    let balancer = ClusterBalancer::new(
        BalancerConfig {
            peers: vec![peer()],
            ..Default::default()
        },
        local.clone(),
    );
    let keys = ["prj:shop:main@1", "sys:auth@2"];
    balancer.update_peer_state("replica", worker.snapshot(keys.map(String::from).to_vec()));
    for key in keys {
        let owner = key.starts_with("prj:").then_some("shop");
        let route = |policy, key| {
            balancer.choose_target(
                RequestIntent::Read,
                policy,
                key,
                owner,
                &local.snapshot(vec![]),
                &[],
            )
        };
        assert_eq!(
            route(ContextPolicy::Reusable, key),
            RouteDecision::Peer("replica".into())
        );
        assert_eq!(route(ContextPolicy::Isolated, key), RouteDecision::Local);
        assert_eq!(
            route(ContextPolicy::Reusable, "prj:shop:main@2"),
            RouteDecision::Local
        );
    }
}

#[tokio::test]
async fn edge_fails_closed_on_expired_or_wrong_peer_state_and_never_promotes_a_replica() {
    let edge = LocalNodeTracker::new("edge", NodeRole::Edge, None, 1.0);
    let worker = LocalNodeTracker::new("replica", NodeRole::Worker, Some(4), 1.0);
    let balancer = ClusterBalancer::new(
        BalancerConfig {
            local_role: NodeRole::Edge,
            peers: vec![peer()],
            heartbeat_interval: Duration::from_millis(10),
            heartbeat_timeout: Duration::from_millis(20),
            ..Default::default()
        },
        edge.clone(),
    );
    let route = |intent| {
        balancer.choose_target(
            intent,
            ContextPolicy::Reusable,
            "sys:api@1",
            None,
            &edge.snapshot(vec![]),
            &[],
        )
    };
    assert_eq!(route(RequestIntent::Read), RouteDecision::Unavailable);
    let mut bad = worker.snapshot(vec![]);
    bad.role = NodeRole::Primary;
    balancer.update_peer_state("replica", bad);
    assert_eq!(route(RequestIntent::Write), RouteDecision::Unavailable);
    let mut bad = worker.snapshot(vec![]);
    bad.node_id = "another".into();
    balancer.update_peer_state("replica", bad);
    assert_eq!(route(RequestIntent::Read), RouteDecision::Unavailable);
    balancer.update_peer_state("replica", worker.snapshot(vec![]));
    assert_eq!(
        route(RequestIntent::Read),
        RouteDecision::Peer("replica".into())
    );
    assert_eq!(route(RequestIntent::Write), RouteDecision::Unavailable);
    tokio::time::sleep(Duration::from_millis(75)).await;
    assert_eq!(route(RequestIntent::Read), RouteDecision::Unavailable);
    worker.set_replication_synced(false);
    balancer.update_peer_state("replica", worker.snapshot(vec![]));
    assert_eq!(route(RequestIntent::Read), RouteDecision::Unavailable);
}

fn deploy(resolver: &DynamicModuleResolver, policy: ContextPolicy, code: &str) {
    resolver
        .deploy(
            serde_json::from_value(serde_json::json!({
                "tenantKey":"prj:shop:main",
                "contextPolicy":policy,
                "modules":{"index.mjs":code},
            }))
            .unwrap(),
        )
        .unwrap();
}

#[test]
fn revision_covers_code_grants_and_implicit_policy_not_just_version() {
    let a = DynamicModuleResolver::new();
    let b = DynamicModuleResolver::new();
    let c = DynamicModuleResolver::with_context_policies(
        ExecutionLimits::default(),
        ExecutionLimits::default(),
        false,
        ["shop".to_string()].into(),
    );
    let d = DynamicModuleResolver::new();
    deploy(&a, ContextPolicy::Reusable, "export default 1");
    deploy(&b, ContextPolicy::Reusable, "export default 2");
    deploy(&c, ContextPolicy::Reusable, "export default 1");
    deploy(&d, ContextPolicy::Isolated, "export default 1");
    assert!(c.requires_project_isolation("shop"));
    assert!(!c.requires_project_isolation("other"));
    for other in [&b, &c, &d] {
        assert_ne!(a.routing_revision(), other.routing_revision());
    }
    b.evict(Some("prj:shop:main"), None);
    deploy(&b, ContextPolicy::Reusable, "export default 1");
    assert_eq!(a.routing_revision(), b.routing_revision());
    b.evict(Some("prj:shop:main"), None);
    b.deploy(
        serde_json::from_value(serde_json::json!({
            "tenantKey":"prj:shop:main","dbNamespace":"custom",
            "modules":{"index.mjs":"export default 1"}
        }))
        .unwrap(),
    )
    .unwrap();
    assert_ne!(a.routing_revision(), b.routing_revision());
}

async fn node(
    temp: &TempDir,
    resolver: Arc<DynamicModuleResolver>,
    replica: Option<&RunningIngress>,
) -> RunningIngress {
    let (name, role, cap) = if replica.is_some() {
        ("primary", NodeRole::Primary, 2)
    } else {
        ("replica", NodeRole::Worker, 64)
    };
    let dir = temp.path().join(name);
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.join("storage"))).unwrap();
    let mut config = IngressConfig {
        node_role: role.as_str().into(),
        local_node_cap: Some(cap),
        balancer: replica.map(|peer_node| BalancerConfig {
            local_role: role,
            local_raw_cap: Some(cap),
            warm_affinity_max_load: 0.0,
            heartbeat_interval: Duration::from_secs(60),
            peers: vec![PeerNodeConfig {
                internal_url: format!("http://{}", peer_node.internal_addr),
                proxy_url: format!("http://{}", peer_node.public_addr),
                ..peer()
            }],
            ..Default::default()
        }),
        ..Default::default()
    };
    config.cluster.node_id = name.into();
    let engine = MockEngine::with_handler(Arc::new(move |req, _| {
        assert!(!req.request.headers.iter().any(|(k, _)| matches!(
            k.as_str(),
            "x-mosetta-route-revision" | "x-mosetta-node-state" | "x-mosetta-proxy-hop"
        )));
        let body = format!(
            "{}:{:?}:{}",
            name, req.limits.context_policy, req.module.version
        );
        Box::pin(async move {
            Ok(HttpResponseData {
                status: 200,
                headers: vec![("cache-control".into(), "no-store".into())],
                body: body.into_bytes(),
            })
        })
    }));
    let orch = Orchestrator::new(
        Arc::new(engine),
        MockHostOps::new(),
        OrchestratorConfig::default(),
    );
    let state = IngressState::new(config, sql, storage, orch, resolver);
    state.registry.register_route(
        "shop.test",
        HostRoute::Project(ProjectRecord {
            id: "shop".into(),
            subdomain: "shop".into(),
            status: "active".into(),
            mode: "shared".into(),
            ready: true,
        }),
    );
    let addr = "127.0.0.1:0".parse().unwrap();
    IngressServer::bind(addr, addr, state).await.unwrap()
}

#[tokio::test]
async fn rolling_publication_lag_and_write_hints_are_checked_on_two_live_nodes() {
    let temp = TempDir::new().unwrap();
    let a = DynamicModuleResolver::new();
    let b = DynamicModuleResolver::new();
    for r in [&a, &b] {
        deploy(r, ContextPolicy::Reusable, "export default 1");
    }
    let worker = node(&temp, b.clone(), None).await;
    assert!(!worker.state.local_node_state().storage_ready);
    worker.state.local_node.set_storage_ready(true);
    let primary = node(&temp, a.clone(), Some(&worker)).await;
    let bal = primary.state.balancer.as_ref().unwrap();
    let client = reqwest::Client::new();
    let url = format!("http://{}/", primary.public_addr);
    let get = || {
        client
            .get(&url)
            .header("host", "shop.test")
            .header("x-mosetta-route-revision", "spoof")
            .send()
    };
    let lsns = |reg, app| [("registry".to_string(), reg), ("app_shop".to_string(), app)].into();
    primary.state.local_node.set_db_lsns(lsns(10, 8));
    for (reg, app) in [(9, 8), (10, 7)] {
        worker.state.local_node.set_db_lsns(lsns(reg, app));
        bal.poll_heartbeats_once().await;
        assert_eq!(
            get().await.unwrap().text().await.unwrap(),
            "primary:Reusable:1"
        );
    }
    worker.state.local_node.set_db_lsns(lsns(10, 8));
    bal.poll_heartbeats_once().await;
    assert_eq!(
        get().await.unwrap().text().await.unwrap(),
        "replica:Reusable:1"
    );
    let write = client
        .post(&url)
        .header("host", "shop.test")
        .header("x-mosetta-action-intent", "read")
        .send()
        .await
        .unwrap();
    assert_eq!(write.text().await.unwrap(), "primary:Reusable:1");
    // Deployment after selection but before the next heartbeat. The worker
    // declines the old route instead of executing a different application.
    deploy(&b, ContextPolicy::Isolated, "export default 2");
    assert_eq!(
        get().await.unwrap().text().await.unwrap(),
        "primary:Reusable:1"
    );
    assert_eq!(bal.failover_count(), 1);
    bal.poll_heartbeats_once().await;
    assert_eq!(
        get().await.unwrap().text().await.unwrap(),
        "primary:Reusable:1"
    );
    deploy(&a, ContextPolicy::Isolated, "export default 2");
    assert_eq!(
        get().await.unwrap().text().await.unwrap(),
        "replica:Isolated:2"
    );
    worker.state.local_node.set_storage_ready(false);
    assert_eq!(
        get().await.unwrap().text().await.unwrap(),
        "primary:Isolated:2"
    );
    assert_eq!(bal.failover_count(), 2);
    bal.poll_heartbeats_once().await;
    assert_eq!(
        get().await.unwrap().text().await.unwrap(),
        "primary:Isolated:2"
    );
    assert_eq!(bal.failover_count(), 2);
    worker.state.local_node.set_storage_ready(true);
    bal.poll_heartbeats_once().await;
    worker.state.local_node.set_replication_synced(false);
    assert_eq!(
        get().await.unwrap().text().await.unwrap(),
        "primary:Isolated:2"
    );
    assert_eq!(bal.failover_count(), 3);
    primary.shutdown().await;
    worker.shutdown().await;
}
