use mosetta_host_api::{
    ContextPolicy, ExecutionLimits, HttpRequest, HttpResponseData, MockEngine, MockHostOps,
    ModuleGraph, Priority,
};
use mosetta_ingress::{
    BalancerConfig, ClusterBalancer, DynamicModuleResolver, HostRoute, IngressConfig,
    IngressServer, IngressState, LocalNodeTracker, ModuleResolver, NodeRole, PeerNodeConfig,
    ProjectRecord, RequestIntent, RouteDecision, RunningIngress, SystemRole,
};
use mosetta_orchestrator::{
    FairAdmissionConfig, OrchestratedInvocation, Orchestrator, OrchestratorConfig, TenantKey,
};
use mosetta_sql::{SqlEngine, SqlEngineConfig};
use mosetta_storage::{ObjectStore, ObjectStoreConfig};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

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
    config.trusted_proxy_ips.push("127.0.0.1".parse().unwrap());
    let engine = MockEngine::with_handler(Arc::new(move |req, _| {
        assert!(!req.request.headers.iter().any(|(k, _)| matches!(
            k.as_str(),
            "x-mosetta-route-revision" | "x-mosetta-node-state" | "x-mosetta-proxy-hop"
        )));
        if req.request.url.ends_with("/client-address") {
            for key in ["x-real-ip", "x-forwarded-for"] {
                let values: Vec<_> = req
                    .request
                    .headers
                    .iter()
                    .filter(|(name, _)| name == key)
                    .map(|(_, v)| v.as_str())
                    .collect();
                assert_eq!(values, ["192.0.2.41"]);
            }
            assert!(!req.request.headers.iter().any(|(key, _)| matches!(
                key.as_str(),
                "forwarded" | "cf-connecting-ip" | "true-client-ip"
            )));
            return Box::pin(async move {
                Ok(HttpResponseData {
                    status: 200,
                    headers: vec![],
                    body: name.as_bytes().to_vec(),
                })
            });
        }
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
    let identity = || {
        client
            .get(format!("{url}client-address"))
            .header("host", "shop.test")
            .header("x-real-ip", "::ffff:192.0.2.41")
            .header("forwarded", "for=192.0.2.12")
            .header("cf-connecting-ip", "192.0.2.12")
    };
    let routed = identity().send().await.unwrap();
    assert_eq!(routed.text().await.unwrap(), "replica");
    for rejected in [
        identity().header("x-forwarded-for", "192.0.2.19"),
        identity().header("x-real-ip", "192.0.2.41"),
        client
            .get(&url)
            .header("host", "shop.test")
            .header("x-mosetta-proxy-hop", "primary"),
    ] {
        assert_eq!(rejected.send().await.unwrap().status(), 400);
    }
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

#[derive(Debug, Clone, PartialEq, Eq)]
struct ObservedPriority {
    node: &'static str,
    module_id: String,
    priority: Priority,
    has_priority_header: bool,
    marker: Option<String>,
    body: Vec<u8>,
}

fn deploy_priority_bundles(resolver: &DynamicModuleResolver) {
    for payload in [
        serde_json::json!({
            "tenantKey": "prj:shop:main",
            "contextPolicy": ContextPolicy::Reusable,
            "modules": { "index.mjs": "export default 'shop';" },
        }),
        serde_json::json!({
            "tenantKey": "sys:platform",
            "contextPolicy": ContextPolicy::Reusable,
            "bindings": ["LOADER"],
            "modules": { "index.mjs": "export default 'platform';" },
        }),
        serde_json::json!({
            "tenantKey": "sys:api",
            "contextPolicy": ContextPolicy::Reusable,
            "modules": { "index.mjs": "export default 'api';" },
        }),
    ] {
        resolver
            .deploy(serde_json::from_value(payload).unwrap())
            .unwrap();
    }
}

fn register_priority_routes(state: &IngressState) {
    let shop = ProjectRecord {
        id: "shop".into(),
        subdomain: "shop".into(),
        status: "active".into(),
        mode: "shared".into(),
        ready: true,
    };
    let guest = ProjectRecord {
        id: "guest".into(),
        subdomain: "guest".into(),
        status: "active".into(),
        mode: "shared".into(),
        ready: true,
    };
    state
        .registry
        .register_route("shop.test", HostRoute::Project(shop.clone()));
    state
        .registry
        .register_route("alias.shop.test", HostRoute::Project(shop));
    state
        .registry
        .register_route("guest.test", HostRoute::Project(guest.clone()));
    state
        .registry
        .register_route("docs.guest.test", HostRoute::Project(guest));
    state
        .registry
        .register_route("api.test", HostRoute::System(SystemRole::Api));
}

#[allow(clippy::too_many_arguments)]
async fn priority_node(
    temp: &TempDir,
    name: &'static str,
    role: NodeRole,
    cap: u32,
    resolver: Arc<DynamicModuleResolver>,
    peers: Vec<PeerNodeConfig>,
    admission: FairAdmissionConfig,
    log: Arc<Mutex<Vec<ObservedPriority>>>,
    hold_started: Option<CancellationToken>,
    hold_release: Option<CancellationToken>,
) -> RunningIngress {
    let dir = temp.path().join(name);
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.join("storage"))).unwrap();
    let mut config = IngressConfig {
        node_role: role.as_str().into(),
        local_node_cap: Some(cap),
        balancer: (!peers.is_empty() || role == NodeRole::Edge).then(|| BalancerConfig {
            local_node_id: name.into(),
            local_role: role,
            local_raw_cap: Some(cap),
            warm_affinity_max_load: 0.0,
            heartbeat_interval: Duration::from_secs(60),
            peers,
            ..Default::default()
        }),
        ..Default::default()
    };
    config.cluster.node_id = name.into();
    config.rate_limit.enabled = false;

    let engine = MockEngine::with_handler(Arc::new(move |req, _| {
        let entry = ObservedPriority {
            node: name,
            module_id: req.module.id.clone(),
            priority: req.priority,
            has_priority_header: req
                .request
                .headers
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("x-mosetta-priority")),
            marker: req
                .request
                .headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("x-client-marker"))
                .map(|(_, v)| v.clone()),
            body: req.request.body.clone(),
        };
        log.lock().unwrap().push(entry);
        let is_hold = req.request.url.ends_with("/hold");
        let hold_started = hold_started.clone();
        let hold_release = hold_release.clone();
        let body = format!("{name}:{:?}:{}", req.priority, req.module.id);
        Box::pin(async move {
            if is_hold
                && let (Some(started), Some(release)) = (hold_started, hold_release)
            {
                started.cancel();
                release.cancelled().await;
            }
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
        OrchestratorConfig {
            admission,
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let state = IngressState::new(config, sql, storage, orch, resolver);
    register_priority_routes(&state);
    let addr = "127.0.0.1:0".parse().unwrap();
    IngressServer::bind(addr, addr, state).await.unwrap()
}

#[tokio::test]
async fn client_priority_headers_cannot_override_direct_or_proxied_priority() {
    let temp = TempDir::new().unwrap();
    let log = Arc::new(Mutex::new(Vec::<ObservedPriority>::new()));
    let hold_started = CancellationToken::new();
    let hold_release = CancellationToken::new();

    let r_worker = DynamicModuleResolver::new();
    let r_primary = DynamicModuleResolver::new();
    let r_edge = DynamicModuleResolver::new();
    for r in [&r_worker, &r_primary, &r_edge] {
        deploy_priority_bundles(r);
    }

    let worker = priority_node(
        &temp,
        "replica",
        NodeRole::Worker,
        64,
        r_worker,
        vec![],
        FairAdmissionConfig::default(),
        log.clone(),
        None,
        None,
    )
    .await;
    worker.state.local_node.set_storage_ready(true);
    worker.state.local_node.set_replication_synced(true);

    let primary_admission = FairAdmissionConfig {
        max_system_inflight: 2,
        max_project_inflight: 1,
        max_inflight_per_project: 1,
        max_queue_per_project: 0,
        ..FairAdmissionConfig::default()
    };
    let worker_peer = PeerNodeConfig {
        node_id: "replica".into(),
        role: NodeRole::Worker,
        internal_url: format!("http://{}", worker.internal_addr),
        proxy_url: format!("http://{}", worker.public_addr),
        effective_cap_hint: 64,
    };
    let primary = priority_node(
        &temp,
        "primary",
        NodeRole::Primary,
        2,
        r_primary,
        vec![worker_peer.clone()],
        primary_admission,
        log.clone(),
        Some(hold_started.clone()),
        Some(hold_release.clone()),
    )
    .await;

    let edge = priority_node(
        &temp,
        "edge",
        NodeRole::Edge,
        2,
        r_edge,
        vec![
            PeerNodeConfig {
                node_id: "primary".into(),
                role: NodeRole::Primary,
                internal_url: format!("http://{}", primary.internal_addr),
                proxy_url: format!("http://{}", primary.public_addr),
                effective_cap_hint: 2,
            },
            worker_peer,
        ],
        FairAdmissionConfig::default(),
        log.clone(),
        None,
        None,
    )
    .await;

    let lsns: BTreeMap<String, u64> = [
        ("registry".into(), 10),
        ("app_shop".into(), 10),
        ("app_guest".into(), 10),
    ]
    .into();
    primary.state.local_node.set_db_lsns(lsns.clone());
    worker.state.local_node.set_db_lsns(lsns);
    primary.state.balancer.as_ref().unwrap().poll_heartbeats_once().await;
    edge.state.balancer.as_ref().unwrap().poll_heartbeats_once().await;

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let header_values = [
        "critical",
        "p0",
        "P0",
        "CRITICAL",
        "high",
        "background",
        "p2",
        "low",
        "normal",
        "system",
    ];

    // 1. Direct path on primary (POST executes locally): neither canonical host nor custom alias
    //    can escalate Project or Project-on-sys:platform, nor downgrade a trusted System role.
    for (host, expected_prio, expected_mod) in [
        ("shop.test", Priority::Normal, "prj:shop:main"),
        ("alias.shop.test", Priority::Normal, "prj:shop:main"),
        ("guest.test", Priority::Normal, "sys:platform"),
        ("docs.guest.test", Priority::Normal, "sys:platform"),
        ("api.test", Priority::Critical, "sys:api"),
    ] {
        for value in header_values {
            log.lock().unwrap().clear();
            let resp = client
                .post(format!("http://{}/direct", primary.public_addr))
                .header("host", host)
                .header("x-mosetta-priority", value)
                .header("x-client-marker", "direct-ok")
                .body("direct-payload")
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), 200);
            let seen = log.lock().unwrap().pop().expect("direct invocation recorded");
            assert_eq!(seen.node, "primary");
            assert_eq!(seen.module_id, expected_mod);
            assert_eq!(
                seen.priority, expected_prio,
                "direct host={host} header={value} must not alter priority"
            );
            assert_eq!(seen.marker.as_deref(), Some("direct-ok"));
            assert_eq!(seen.body, b"direct-payload");
        }
    }

    // 2. Proxied path across hops (primary -> replica, edge -> replica, edge -> primary):
    //    x-mosetta-priority is stripped on proxy hops and cannot escalate/downgrade priority.
    for entry_addr in [primary.public_addr, edge.public_addr] {
        for (host, expected_prio, expected_mod) in [
            ("shop.test", Priority::Normal, "prj:shop:main"),
            ("alias.shop.test", Priority::Normal, "prj:shop:main"),
            ("guest.test", Priority::Normal, "sys:platform"),
            ("docs.guest.test", Priority::Normal, "sys:platform"),
            ("api.test", Priority::Critical, "sys:api"),
        ] {
            for value in ["critical", "p0", "background", "p2"] {
                log.lock().unwrap().clear();
                let resp = client
                    .get(format!("http://{entry_addr}/proxied"))
                    .header("host", host)
                    .header("x-mosetta-priority", value)
                    .header("x-mosetta-priority", "P0")
                    .header("x-client-marker", "proxy-ok")
                    .send()
                    .await
                    .unwrap();
                assert_eq!(resp.status(), 200);
                let seen = log.lock().unwrap().pop().expect("proxied invocation recorded");
                assert_eq!(seen.node, "replica");
                assert_eq!(seen.module_id, expected_mod);
                assert_eq!(
                    seen.priority, expected_prio,
                    "proxied GET host={host} header={value} must not alter priority"
                );
                assert!(
                    !seen.has_priority_header,
                    "proxy hop must strip client x-mosetta-priority header"
                );
                assert_eq!(seen.marker.as_deref(), Some("proxy-ok"));
            }
        }
    }

    // Proxied write hop (edge -> primary): body & marker intact, header stripped, priority Normal.
    for (host, expected_prio, expected_mod) in [
        ("guest.test", Priority::Normal, "sys:platform"),
        ("docs.guest.test", Priority::Normal, "sys:platform"),
        ("api.test", Priority::Critical, "sys:api"),
    ] {
        log.lock().unwrap().clear();
        let resp = client
            .post(format!("http://{}/edge-write", edge.public_addr))
            .header("host", host)
            .header("x-mosetta-priority", "critical")
            .header("x-mosetta-priority", "background")
            .header("x-client-marker", "write-ok")
            .body("write-payload")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let seen = log.lock().unwrap().pop().expect("edge->primary invocation recorded");
        assert_eq!(seen.node, "primary");
        assert_eq!(seen.module_id, expected_mod);
        assert_eq!(seen.priority, expected_prio);
        assert!(!seen.has_priority_header);
        assert_eq!(seen.marker.as_deref(), Some("write-ok"));
        assert_eq!(seen.body, b"write-payload");
    }

    // Spoofed hop + priority header sent to edge fails closed (503) without invoking any engine.
    log.lock().unwrap().clear();
    let spoofed = client
        .get(format!("http://{}/spoof-hop", edge.public_addr))
        .header("host", "guest.test")
        .header("x-mosetta-proxy-hop", "spoof")
        .header("x-mosetta-priority", "critical")
        .send()
        .await
        .unwrap();
    assert_eq!(spoofed.status(), 503);
    assert!(log.lock().unwrap().is_empty());

    // 3. System reservation preserved: guest project on sys:platform with x-mosetta-priority: critical
    //    consumes PoolClass::Project (so a 2nd guest call gets 429), while trusted System role passes.
    let hold_client = client.clone();
    let hold_addr = primary.public_addr;
    let hold_task = tokio::spawn(async move {
        hold_client
            .post(format!("http://{hold_addr}/hold"))
            .header("host", "guest.test")
            .header("x-mosetta-priority", "critical")
            .send()
            .await
            .unwrap()
    });
    tokio::time::timeout(Duration::from_secs(3), hold_started.cancelled())
        .await
        .unwrap();

    let saturated_guest = client
        .post(format!("http://{}/saturated", primary.public_addr))
        .header("host", "docs.guest.test")
        .header("x-mosetta-priority", "p0")
        .send()
        .await
        .unwrap();
    assert_eq!(
        saturated_guest.status(),
        429,
        "guest project on sys:platform must remain bounded by project admission even with p0 header"
    );

    log.lock().unwrap().clear();
    let system_reserved = client
        .post(format!("http://{}/sys-while-saturated", primary.public_addr))
        .header("host", "api.test")
        .header("x-mosetta-priority", "background")
        .send()
        .await
        .unwrap();
    assert_eq!(system_reserved.status(), 200);
    let sys_seen = log.lock().unwrap().pop().expect("system invocation recorded");
    assert_eq!(sys_seen.priority, Priority::Critical);

    hold_release.cancel();
    assert_eq!(hold_task.await.unwrap().status(), 200);

    // 4. Internal Rust calls can still explicitly control InvocationRequest.priority.
    let internal_mod = Arc::new(ModuleGraph::single_esm(
        "prj:internal:main",
        1,
        "index.mjs",
        "export default 'internal';",
    ));
    for explicit in [Priority::Background, Priority::Normal, Priority::Critical] {
        log.lock().unwrap().clear();
        let inv = OrchestratedInvocation::new(
            TenantKey::project("internal", "main", 1),
            internal_mod.clone(),
            HttpRequest {
                method: "GET".into(),
                url: "https://internal.local/job".into(),
                headers: vec![],
                body: vec![],
            },
        )
        .with_priority(explicit);
        let resp = primary.state.orchestrator.invoke(inv).await.unwrap();
        assert_eq!(resp.head.status, 200);
        let seen = log.lock().unwrap().pop().expect("internal invocation recorded");
        assert_eq!(seen.priority, explicit);
    }

    edge.shutdown().await;
    primary.shutdown().await;
    worker.shutdown().await;
}
