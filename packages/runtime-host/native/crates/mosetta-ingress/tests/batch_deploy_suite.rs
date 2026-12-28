use mosetta_host_api::{ContextPolicy, ExecutionLimits, HttpResponseData, MockEngine, MockHostOps};
use mosetta_ingress::{
    DeployModuleEntryInput, DeployModuleRequest, DynamicModuleResolver, HostRoute, IngressConfig,
    IngressServer, IngressState, ModuleResolver, ProjectRecord, SystemRole,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{SqlEngine, SqlEngineConfig};
use mosetta_storage::{ObjectStore, ObjectStoreConfig};
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::Instant;
use tempfile::TempDir;

fn synthetic_request(i: usize) -> DeployModuleRequest {
    let tenant_key = match i {
        0 => "sys:platform".to_string(),
        1 => "sys:api".to_string(),
        2 => "sys:auth".to_string(),
        _ => format!("prj:p{i:05}:main"),
    };
    let mut modules = BTreeMap::new();
    modules.insert(
        "index.mjs".to_string(),
        DeployModuleEntryInput::Source(format!(
            "export default {{ fetch() {{ return new Response(\"ok-{i}\"); }} }};\n"
        )),
    );
    DeployModuleRequest {
        context_policy: if i.is_multiple_of(17) && i >= 3 {
            ContextPolicy::Isolated
        } else {
            ContextPolicy::Reusable
        },
        tenant_key,
        entry: "index.mjs".to_string(),
        modules,
        bindings: None,
        version: Some(1),
        db_namespace: None,
        default_bucket: None,
        limits: None,
    }
}

fn project_record(id: &str) -> ProjectRecord {
    ProjectRecord {
        id: id.to_string(),
        subdomain: id.to_string(),
        status: "active".to_string(),
        mode: "shared".to_string(),
        ready: true,
    }
}

#[test]
fn batch_deploy_matches_sequential_revision_and_scales_10_1000_10000() {
    let isolated: HashSet<String> = ["p00005".to_string()].into();

    for count in [10usize, 1000] {
        let seq = DynamicModuleResolver::with_context_policies(
            ExecutionLimits::default(),
            ExecutionLimits::default(),
            false,
            isolated.clone(),
        );
        let t_seq = Instant::now();
        for i in 0..count {
            seq.deploy(synthetic_request(i)).unwrap();
        }
        let seq_ms = t_seq.elapsed().as_secs_f64() * 1000.0;

        let batched = DynamicModuleResolver::with_context_policies(
            ExecutionLimits::default(),
            ExecutionLimits::default(),
            false,
            isolated.clone(),
        );
        let t_batch = Instant::now();
        let mut batch = batched.begin_deploy_batch();
        for i in 0..count {
            batch.deploy(synthetic_request(i)).unwrap();
        }
        batch.commit().unwrap();
        let batch_ms = t_batch.elapsed().as_secs_f64() * 1000.0;

        assert_eq!(batched.list().len(), count);
        assert_eq!(batched.list().len(), seq.list().len());
        let rev_seq = seq.routing_revision().unwrap();
        let rev_batch = batched.routing_revision().unwrap();
        assert_eq!(
            rev_batch, rev_seq,
            "routing_revision mismatch for count={count}"
        );

        let p5 = project_record("p00005");
        assert_eq!(
            batched.resolve_project(&p5).unwrap().limits.context_policy,
            ContextPolicy::Isolated
        );
        let last = project_record(&format!("p{:05}", count - 1));
        assert_eq!(
            batched.resolve_project(&last).unwrap().tenant.canonical_key(),
            seq.resolve_project(&last).unwrap().tenant.canonical_key()
        );
        assert!(batched.resolve_system(SystemRole::Platform).is_some());
        assert!(batched.resolve_system(SystemRole::Api).is_some());
        assert!(batched.resolve_system(SystemRole::Auth).is_some());

        eprintln!(
            "[RESOLVER] count={count} before_seq_ms={seq_ms:.3} after_batch_ms={batch_ms:.3} speedup={:.2}x revision={rev_batch}",
            seq_ms / batch_ms.max(0.001)
        );
    }

    // 10_000 only via batch (post-fix)
    let count = 10_000usize;
    let batched_10k = DynamicModuleResolver::with_context_policies(
        ExecutionLimits::default(),
        ExecutionLimits::default(),
        false,
        isolated,
    );
    let t_10k = Instant::now();
    let mut batch = batched_10k.begin_deploy_batch();
    for i in 0..count {
        batch.deploy(synthetic_request(i)).unwrap();
    }
    batch.commit().unwrap();
    let batch_10k_ms = t_10k.elapsed().as_secs_f64() * 1000.0;

    assert_eq!(batched_10k.list().len(), count);
    let rev_10k = batched_10k.routing_revision().unwrap();
    assert_eq!(rev_10k.len(), 64);
    assert!(
        batched_10k
            .resolve_project(&project_record("p09999"))
            .is_some()
    );
    eprintln!(
        "[RESOLVER] count={count} after_batch_ms={batch_10k_ms:.3} revision={rev_10k}"
    );
}

#[test]
fn batch_preserves_order_versions_palettes_aliases_and_existing_state() {
    let make_req = |tenant_key: &str, version: Option<u64>, code: &str| DeployModuleRequest {
        context_policy: ContextPolicy::Reusable,
        tenant_key: tenant_key.to_string(),
        entry: "index.mjs".to_string(),
        modules: BTreeMap::from([(
            "index.mjs".to_string(),
            DeployModuleEntryInput::Source(code.to_string()),
        )]),
        bindings: None,
        version,
        db_namespace: None,
        default_bucket: None,
        limits: None,
    };

    let seq = DynamicModuleResolver::new();
    let batched = DynamicModuleResolver::new();

    // Seed identical initial state on both resolvers before running a batch on top.
    seq.deploy(make_req("prj:dup:main", Some(1), "export default 'init';"))
        .unwrap();
    batched
        .deploy(make_req("prj:dup:main", Some(1), "export default 'init';"))
        .unwrap();
    assert_eq!(seq.routing_revision(), batched.routing_revision());

    let steps = [
        ("prj:dup:main", Some(1), "export default 'v2-bump';"),
        ("prj:dup:main", Some(7), "export default 'v7-explicit';"),
        ("prj:dup:main", None, "export default 'v8-auto';"),
        ("prj:shop:p1", Some(1), "export default 'palette-1';"),
        ("prj:shop:p2", Some(1), "export default 'palette-2';"),
        ("prj:*:v1", Some(1), "export default 'default-1';"),
        ("prj:*:v2", Some(1), "export default 'default-2';"),
        ("sys:platform", Some(1), "export default 'platform';"),
        ("sys:cabinet", Some(1), "export default 'cabinet-alias';"),
    ];

    let mut seq_results = Vec::new();
    for (tk, ver, code) in steps {
        let (summary, prev) = seq.deploy(make_req(tk, ver, code)).unwrap();
        seq_results.push((summary.tenant_key, summary.version, prev));
    }

    let mut batch = batched.begin_deploy_batch();
    let mut batch_results = Vec::new();
    for (tk, ver, code) in steps {
        let (summary, prev) = batch.deploy(make_req(tk, ver, code)).unwrap();
        batch_results.push((summary.tenant_key, summary.version, prev));
    }
    assert!(batch.has_worker("sys:platform"));
    assert!(batch.has_worker("prj:*:v2"));
    assert!(batch.has_worker("prj:shop:p1"));
    batch.commit().unwrap();

    assert_eq!(batch_results, seq_results);
    assert_eq!(batched.routing_revision(), seq.routing_revision());
    assert_eq!(
        batched
            .resolve_project(&project_record("dup"))
            .unwrap()
            .module
            .version,
        8
    );
    assert_eq!(
        batched
            .resolve_project(&project_record("shop"))
            .unwrap()
            .module
            .id,
        "prj:shop:p2"
    );
    assert_eq!(
        batched
            .resolve_system(SystemRole::Platform)
            .unwrap()
            .module
            .id,
        "sys:cabinet"
    );
    assert_eq!(
        batched
            .resolve_project(&project_record("unregistered"))
            .unwrap()
            .module
            .id,
        "prj:*:v2"
    );
}

#[test]
fn batch_fails_closed_during_staging_on_error_and_on_drop() {
    let resolver = DynamicModuleResolver::new();

    // Empty batch commit is a no-op and preserves None revision.
    resolver.begin_deploy_batch().commit().unwrap();
    assert_eq!(resolver.routing_revision(), None);
    assert!(resolver.list().is_empty());

    // Staging without commit leaves resolver completely empty (fail-closed during changes & drop).
    {
        let mut batch = resolver.begin_deploy_batch();
        for i in 0..5 {
            batch.deploy(synthetic_request(i)).unwrap();
        }
        assert!(batch.has_worker("sys:platform"));
        assert!(batch.has_worker("prj:p00004:main"));
        assert_eq!(resolver.routing_revision(), None);
        assert!(resolver.list().is_empty());
        assert!(resolver.resolve_system(SystemRole::Platform).is_none());
        assert!(resolver.resolve_project(&project_record("p00004")).is_none());
        assert!(resolver.resolve_by_worker_name("sys:platform").is_none());
    }
    assert_eq!(resolver.routing_revision(), None);
    assert!(resolver.list().is_empty());

    // Error mid-batch invalidates the batch and refuses subsequent deploy/commit.
    let mut batch = resolver.begin_deploy_batch();
    batch.deploy(synthetic_request(0)).unwrap();
    batch.deploy(synthetic_request(3)).unwrap();
    let bad_req = DeployModuleRequest {
        context_policy: ContextPolicy::Reusable,
        tenant_key: "prj:broken:main".to_string(),
        entry: "missing.mjs".to_string(),
        modules: BTreeMap::from([(
            "index.mjs".to_string(),
            DeployModuleEntryInput::Source("export default 1;".to_string()),
        )]),
        bindings: None,
        version: Some(1),
        db_namespace: None,
        default_bucket: None,
        limits: None,
    };
    assert!(batch.deploy(bad_req).is_err());
    assert!(!batch.has_worker("sys:platform"));
    assert!(batch.deploy(synthetic_request(4)).is_err());
    assert!(batch.commit().is_err());
    assert_eq!(resolver.routing_revision(), None);
    assert!(resolver.list().is_empty());
}

#[tokio::test]
async fn batch_interoperates_safely_with_live_traffic_deploy_and_evict() {
    let temp = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(temp.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(temp.path().join("storage"))).unwrap();
    let resolver = DynamicModuleResolver::new();

    let make_req = |tk: &str, code: &str| DeployModuleRequest {
        context_policy: ContextPolicy::Reusable,
        tenant_key: tk.to_string(),
        entry: "index.mjs".to_string(),
        modules: BTreeMap::from([(
            "index.mjs".to_string(),
            DeployModuleEntryInput::Source(code.to_string()),
        )]),
        bindings: None,
        version: None,
        db_namespace: None,
        default_bucket: None,
        limits: None,
    };

    resolver.deploy(make_req("prj:shop:main", "v1")).unwrap();
    let rev_v1 = resolver.routing_revision().unwrap();

    let engine = MockEngine::with_handler(Arc::new(|req, _| {
        let body = format!("{}:v{}", req.module.id, req.module.version);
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
    let state = IngressState::new(
        IngressConfig::default(),
        sql,
        storage,
        orch,
        resolver.clone(),
    );
    for (host, id) in [
        ("shop.test", "shop"),
        ("new.test", "new"),
        ("other.test", "other"),
    ] {
        state
            .registry
            .register_route(host, HostRoute::Project(project_record(id)));
    }

    let addr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(addr, addr, state).await.unwrap();
    let client = reqwest::Client::new();
    let base_url = format!("http://{}/", server.public_addr);

    // 1. Live traffic sees v1.
    let resp = client
        .get(&base_url)
        .header("host", "shop.test")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.text().await.unwrap(), "prj:shop:main:v1");

    // 2. While a batch is staged, live traffic still sees consistent v1 and NOT staged new.test.
    let mut batch = resolver.begin_deploy_batch();
    batch.deploy(make_req("prj:shop:main", "v2")).unwrap();
    batch.deploy(make_req("prj:new:main", "v1")).unwrap();
    assert_eq!(resolver.routing_revision().as_deref(), Some(rev_v1.as_str()));

    let r_shop = client
        .get(&base_url)
        .header("host", "shop.test")
        .send()
        .await
        .unwrap();
    assert_eq!(r_shop.text().await.unwrap(), "prj:shop:main:v1");
    let r_new = client
        .get(&base_url)
        .header("host", "new.test")
        .send()
        .await
        .unwrap();
    assert_eq!(r_new.status(), 404);

    // 3. Normal live deploy during open batch succeeds and invalidates the stale batch fail-closed.
    resolver.deploy(make_req("prj:other:main", "v1")).unwrap();
    assert!(batch.commit().is_err());

    let r_other = client
        .get(&base_url)
        .header("host", "other.test")
        .send()
        .await
        .unwrap();
    assert_eq!(r_other.text().await.unwrap(), "prj:other:main:v1");
    let r_new_still_missing = client
        .get(&base_url)
        .header("host", "new.test")
        .send()
        .await
        .unwrap();
    assert_eq!(r_new_still_missing.status(), 404);

    // 4. Normal evict also invalidates an open batch fail-closed.
    let mut batch_vs_evict = resolver.begin_deploy_batch();
    batch_vs_evict
        .deploy(make_req("prj:new:main", "v1"))
        .unwrap();
    let evicted = resolver.evict(Some("prj:other:main"), None);
    assert_eq!(evicted, vec!["prj:other:main".to_string()]);
    assert!(batch_vs_evict.commit().is_err());
    assert!(resolver.resolve_project(&project_record("new")).is_none());

    // 5. Clean batch commit publishes shop v2 and new v1 atomically.
    let mut clean_batch = resolver.begin_deploy_batch();
    clean_batch
        .deploy(make_req("prj:shop:main", "v2"))
        .unwrap();
    clean_batch
        .deploy(make_req("prj:new:main", "v1"))
        .unwrap();
    clean_batch.commit().unwrap();

    assert_eq!(
        client
            .get(&base_url)
            .header("host", "shop.test")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "prj:shop:main:v2"
    );
    assert_eq!(
        client
            .get(&base_url)
            .header("host", "new.test")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "prj:new:main:v1"
    );

    // 6. Subsequent normal deploy and evict continue working cleanly on live traffic.
    resolver.deploy(make_req("prj:shop:main", "v3")).unwrap();
    assert_eq!(
        client
            .get(&base_url)
            .header("host", "shop.test")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "prj:shop:main:v3"
    );
    resolver.evict(Some("prj:new:main"), None);
    assert_eq!(
        client
            .get(&base_url)
            .header("host", "new.test")
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    server.shutdown().await;
}
