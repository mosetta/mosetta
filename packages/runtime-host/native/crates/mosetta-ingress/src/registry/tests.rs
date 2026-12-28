use super::*;
use mosetta_sql::SqlEngineConfig;
use std::time::Duration;
use tempfile::TempDir;

fn sample_project(id: &str, subdomain: &str) -> ProjectRecord {
    ProjectRecord {
        id: id.to_string(),
        subdomain: subdomain.to_string(),
        status: "active".to_string(),
        mode: "shared".to_string(),
        ready: true,
    }
}

fn assert_send_sync<T: Send + Sync>() {}
fn assert_send<T: Send>(_: &T) {}

async fn setup_registry_sql() -> (TempDir, Arc<SqlEngine>) {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path())).unwrap();
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                subdomain TEXT NOT NULL UNIQUE,
                status TEXT NOT NULL,
                mode TEXT NOT NULL,
                ready INTEGER NOT NULL DEFAULT 1
            )",
            vec![],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "CREATE TABLE IF NOT EXISTS project_domains (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                domain TEXT NOT NULL UNIQUE,
                status TEXT NOT NULL
            )",
            vec![],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
    (dir, sql)
}

async fn upsert_project(sql: &SqlEngine, id: &str, subdomain: &str, status: &str, ready: i64) {
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "INSERT OR REPLACE INTO projects (id, subdomain, status, mode, ready) VALUES (?, ?, ?, 'shared', ?)",
            vec![
                SqlValue::Text(id.to_string()),
                SqlValue::Text(subdomain.to_string()),
                SqlValue::Text(status.to_string()),
                SqlValue::Integer(ready),
            ],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
}

#[test]
fn positive_and_negative_caps_are_hard_and_isolated() {
    let cache = HostLookupCache::new(3, 2);
    let t0 = Instant::now();
    let pos_ttl = Duration::from_secs(5);
    let neg_ttl = Duration::from_secs(1);

    let p_a = sample_project("pa", "a");
    let p_b = sample_project("pb", "b");
    let p_c = sample_project("pc", "c");
    let p_d = sample_project("pd", "d");

    for (host, proj) in [
        ("a.sites.local", &p_a),
        ("b.sites.local", &p_b),
        ("c.sites.local", &p_c),
    ] {
        let CacheLookup::Miss { epoch } = cache.lookup(host, t0) else {
            panic!("expected cold miss for {host}");
        };
        assert!(cache.store_if_epoch(host, Some(proj.clone()), t0 + pos_ttl, t0, epoch));
    }
    assert_eq!(cache.positive_len(), 3);

    // Promote `a` to MRU so `b` becomes LRU.
    let t1 = t0 + Duration::from_millis(500);
    assert_eq!(
        cache.lookup("a.sites.local", t1),
        CacheLookup::Hit(Some(p_a.clone()))
    );

    // Inserting `d` evicts LRU `b`.
    let CacheLookup::Miss { epoch } = cache.lookup("d.sites.local", t1) else {
        panic!("expected miss for d");
    };
    assert!(cache.store_if_epoch("d.sites.local", Some(p_d.clone()), t1 + pos_ttl, t1, epoch));
    assert_eq!(cache.positive_len(), 3);
    assert!(!cache.contains_positive("b.sites.local"));
    assert!(cache.contains_positive("a.sites.local"));
    assert!(cache.contains_positive("c.sites.local"));
    assert!(cache.contains_positive("d.sites.local"));

    // Updating an existing positive key refreshes value in place and promotes to MRU.
    let mut p_c_v2 = p_c.clone();
    p_c_v2.status = "suspended".to_string();
    let current_epoch = cache.invalidation_epoch();
    assert!(cache.store_if_epoch(
        "c.sites.local",
        Some(p_c_v2.clone()),
        t1 + pos_ttl,
        t1,
        current_epoch,
    ));
    assert_eq!(cache.positive_len(), 3);
    assert_eq!(
        cache.lookup("c.sites.local", t1),
        CacheLookup::Hit(Some(p_c_v2))
    );

    // Flood the negative cache with 100 distinct unknown hosts: must stay capped at 2 and
    // never evict a single positive entry.
    for i in 0..100 {
        let host = format!("unknown-{i}.sites.local");
        let CacheLookup::Miss { epoch } = cache.lookup(&host, t1) else {
            panic!("expected miss for {host}");
        };
        assert!(cache.store_if_epoch(&host, None, t1 + neg_ttl, t1, epoch));
        assert!(cache.negative_len() <= 2);
    }

    assert_eq!(cache.negative_len(), 2);
    assert_eq!(
        cache.lookup("unknown-98.sites.local", t1),
        CacheLookup::Hit(None)
    );
    assert_eq!(
        cache.lookup("unknown-99.sites.local", t1),
        CacheLookup::Hit(None)
    );
    assert!(!cache.contains_negative("unknown-0.sites.local"));
    assert!(!cache.contains_negative("unknown-97.sites.local"));

    assert_eq!(cache.positive_len(), 3);
    assert_eq!(
        cache.lookup("a.sites.local", t1),
        CacheLookup::Hit(Some(p_a))
    );
    assert_eq!(
        cache.lookup("d.sites.local", t1),
        CacheLookup::Hit(Some(p_d))
    );

    // Zero-capacity and cap-1 edge cases.
    let zero = HostLookupCache::new(0, 0);
    let CacheLookup::Miss { epoch } = zero.lookup("z.sites.local", t0) else {
        panic!("expected miss on zero-cap cache");
    };
    assert!(!zero.store_if_epoch("z.sites.local", Some(p_b.clone()), t0 + pos_ttl, t0, epoch));
    assert_eq!(zero.positive_len(), 0);
    assert!(!zero.store_if_epoch("z2.sites.local", None, t0 + neg_ttl, t0, epoch));
    assert_eq!(zero.negative_len(), 0);

    let one = HostLookupCache::new(1, 1);
    let e1 = one.invalidation_epoch();
    assert!(one.store_if_epoch("first.sites.local", Some(p_b.clone()), t0 + pos_ttl, t0, e1));
    assert!(one.store_if_epoch("second.sites.local", Some(p_b), t0 + pos_ttl, t0, e1));
    assert_eq!(one.positive_len(), 1);
    assert!(!one.contains_positive("first.sites.local"));
    assert!(one.contains_positive("second.sites.local"));
}

#[test]
fn ttl_expiry_opportunistic_head_reclaim_and_disjoint_transitions() {
    let cache = HostLookupCache::new(4, 4);
    let t0 = Instant::now();
    let ttl = Duration::from_secs(5);
    let p_a = sample_project("pa", "a");
    let p_b = sample_project("pb", "b");
    let p_c = sample_project("pc", "c");
    let p_d = sample_project("pd", "d");

    let epoch = cache.invalidation_epoch();
    assert!(cache.store_if_epoch("a.sites.local", Some(p_a), t0 + ttl, t0, epoch));
    assert!(cache.store_if_epoch("b.sites.local", Some(p_b), t0 + ttl, t0, epoch));
    let t3 = t0 + Duration::from_secs(3);
    assert!(cache.store_if_epoch("c.sites.local", Some(p_c.clone()), t3 + ttl, t3, epoch));
    assert_eq!(cache.positive_len(), 3);

    // At exact expiry boundary (`expires_at <= now`), `a` expires on lookup and is removed.
    let t5 = t0 + ttl;
    assert_eq!(
        cache.lookup("a.sites.local", t5),
        CacheLookup::Miss { epoch }
    );
    assert_eq!(cache.positive_len(), 2);
    assert!(!cache.contains_positive("a.sites.local"));

    // Inserting `d` opportunistically reclaims expired LRU head `b` in O(1).
    assert!(cache.store_if_epoch("d.sites.local", Some(p_d.clone()), t5 + ttl, t5, epoch));
    assert!(!cache.contains_positive("b.sites.local"));
    assert_eq!(cache.positive_len(), 2);
    assert_eq!(
        cache.lookup("c.sites.local", t5),
        CacheLookup::Hit(Some(p_c.clone()))
    );
    assert_eq!(
        cache.lookup("d.sites.local", t5),
        CacheLookup::Hit(Some(p_d))
    );

    // Already-expired write is refused.
    assert!(!cache.store_if_epoch("late.sites.local", None, t5, t5, epoch));
    assert_eq!(cache.negative_len(), 0);

    // Positive -> Negative and Negative -> Positive transitions keep tables strictly disjoint.
    assert!(cache.store_if_epoch("c.sites.local", None, t5 + ttl, t5, epoch));
    assert!(!cache.contains_positive("c.sites.local"));
    assert!(cache.contains_negative("c.sites.local"));
    assert_eq!(cache.lookup("c.sites.local", t5), CacheLookup::Hit(None));

    assert!(cache.store_if_epoch("c.sites.local", Some(p_c.clone()), t5 + ttl, t5, epoch));
    assert!(cache.contains_positive("c.sites.local"));
    assert!(!cache.contains_negative("c.sites.local"));
    assert_eq!(
        cache.lookup("c.sites.local", t5),
        CacheLookup::Hit(Some(p_c))
    );
}

#[test]
fn invalidation_preserves_targets_and_rejects_late_stale_responses() {
    let cache = HostLookupCache::new(8, 8);
    let t0 = Instant::now();
    let ttl = Duration::from_secs(30);
    let p1_v1 = sample_project("p1", "p1");
    let mut p1_v2 = sample_project("p1", "p1");
    p1_v2.status = "suspended".to_string();
    let p2 = sample_project("p2", "p2");

    // 1. `invalidate_host` blocks late stale response even after a fresh value was cached.
    let CacheLookup::Miss { epoch: req1_epoch } = cache.lookup("p1.sites.local", t0) else {
        panic!("expected miss");
    };
    assert!(cache.store_if_epoch("p2.sites.local", Some(p2.clone()), t0 + ttl, t0, req1_epoch));
    cache.invalidate_host("p1.sites.local");

    // Fresh lookup after invalidation succeeds and populates cache.
    let CacheLookup::Miss { epoch: req2_epoch } = cache.lookup("p1.sites.local", t0) else {
        panic!("expected miss after invalidate_host");
    };
    assert_ne!(req1_epoch, req2_epoch);
    assert!(cache.store_if_epoch(
        "p1.sites.local",
        Some(p1_v2.clone()),
        t0 + ttl,
        t0,
        req2_epoch
    ));

    // Late response from req1 (started before invalidate_host) must NOT overwrite p1_v2.
    assert!(!cache.store_if_epoch(
        "p1.sites.local",
        Some(p1_v1.clone()),
        t0 + ttl,
        t0,
        req1_epoch
    ));
    assert_eq!(
        cache.lookup("p1.sites.local", t0),
        CacheLookup::Hit(Some(p1_v2))
    );
    // Unrelated host `p2` survived `invalidate_host("p1.sites.local")`.
    assert_eq!(
        cache.lookup("p2.sites.local", t0),
        CacheLookup::Hit(Some(p2.clone()))
    );

    // 2. `invalidate_project` removes all positive hosts for that project, preserves others,
    // and blocks late stale positive and negative responses captured before invalidation.
    let epoch_before_proj_inv = cache.invalidation_epoch();
    assert!(cache.store_if_epoch(
        "custom-p1.example.com",
        Some(p1_v1.clone()),
        t0 + ttl,
        t0,
        epoch_before_proj_inv,
    ));
    assert!(cache.store_if_epoch("neg.sites.local", None, t0 + ttl, t0, epoch_before_proj_inv));

    cache.invalidate_project("p1");
    assert!(!cache.contains_positive("p1.sites.local"));
    assert!(!cache.contains_positive("custom-p1.example.com"));
    assert!(cache.contains_positive("p2.sites.local"));
    assert!(cache.contains_negative("neg.sites.local"));

    assert!(!cache.store_if_epoch(
        "p1.sites.local",
        Some(p1_v1.clone()),
        t0 + ttl,
        t0,
        epoch_before_proj_inv,
    ));
    assert!(!cache.store_if_epoch(
        "newly-created.sites.local",
        None,
        t0 + ttl,
        t0,
        epoch_before_proj_inv,
    ));
    assert!(!cache.contains_positive("p1.sites.local"));
    assert!(!cache.contains_negative("newly-created.sites.local"));

    // 3. `invalidate_all` clears both caches and blocks late responses.
    let epoch_before_all = cache.invalidation_epoch();
    cache.invalidate_all();
    assert_eq!(cache.positive_len(), 0);
    assert_eq!(cache.negative_len(), 0);
    assert!(!cache.store_if_epoch("p2.sites.local", Some(p2), t0 + ttl, t0, epoch_before_all,));
    assert!(!cache.store_if_epoch("neg2.sites.local", None, t0 + ttl, t0, epoch_before_all));
    assert_eq!(cache.positive_len(), 0);
    assert_eq!(cache.negative_len(), 0);
}

#[tokio::test]
async fn host_registry_bounds_cache_without_touching_dynamic_routes_and_blocks_stale_writes() {
    assert_send_sync::<HostRegistry>();
    let (_dir, sql) = setup_registry_sql().await;
    for i in 0..4 {
        upsert_project(&sql, &format!("p{i}"), &format!("p{i}"), "active", 1).await;
    }

    let cfg = IngressConfig {
        registry_positive_ttl: Duration::from_secs(60),
        registry_negative_ttl: Duration::from_secs(60),
        ..IngressConfig::default()
    };
    let registry = HostRegistry::with_cache_limits(sql.clone(), cfg, 2, 2);

    let oversized = "x".repeat(254);
    assert_eq!(
        registry.resolve_host(&oversized).await.unwrap(),
        HostRoute::Unknown
    );
    assert!(!registry.check_tls_ask(&oversized).await.unwrap());
    assert_eq!(registry.cache.negative_len(), 0);

    // Dynamic routes are completely independent of the lookup cache caps (10 > cap 2).
    for i in 0..10 {
        registry.register_route(
            &format!("dyn-{i}.sites.mosetta.local"),
            HostRoute::CodeStatic,
        );
    }
    assert_eq!(registry.list_routes().len(), 10);
    for i in 0..10 {
        assert_eq!(
            registry
                .resolve_host(&format!("dyn-{i}.sites.mosetta.local"))
                .await
                .unwrap(),
            HostRoute::CodeStatic
        );
    }

    // Positive lookup cache is hard-capped at 2 even across 4 distinct active projects.
    // Also assert at compile time that lookup futures are `Send` (no lock held across `.await`).
    for i in 0..4 {
        let host = format!("p{i}.sites.mosetta.local");
        let fut = registry.resolve_host(&host);
        assert_send(&fut);
        let route = fut.await.unwrap();
        assert!(matches!(route, HostRoute::Project(ref p) if p.id == format!("p{i}")));
        assert!(registry.cache.positive_len() <= 2);
    }
    assert_eq!(registry.cache.positive_len(), 2);
    assert!(registry.cache.contains_positive("p2.sites.mosetta.local"));
    assert!(registry.cache.contains_positive("p3.sites.mosetta.local"));

    // Negative flood is hard-capped at 2 and does not evict positive entries.
    for i in 0..6 {
        assert_eq!(
            registry
                .resolve_host(&format!("missing-{i}.sites.mosetta.local"))
                .await
                .unwrap(),
            HostRoute::Unknown
        );
        assert!(registry.cache.negative_len() <= 2);
    }
    assert_eq!(registry.cache.negative_len(), 2);
    assert_eq!(registry.cache.positive_len(), 2);

    // Simulate in-flight lookup racing with `invalidate_project`.
    let now = Instant::now();
    let CacheLookup::Miss { epoch: stale_epoch } =
        registry.cache.lookup("p0.sites.mosetta.local", now)
    else {
        panic!("expected p0 to be evicted from cap-2 cache");
    };
    upsert_project(&sql, "p0", "p0", "suspended", 1).await;
    registry.invalidate_project("p0");
    assert!(!registry.cache.store_if_epoch(
        "p0.sites.mosetta.local",
        Some(sample_project("p0", "p0")),
        now + Duration::from_secs(60),
        now,
        stale_epoch,
    ));
    assert_eq!(
        registry
            .resolve_host("p0.sites.mosetta.local")
            .await
            .unwrap(),
        HostRoute::Unknown
    );
    let tls_fut = registry.check_tls_ask("p0.sites.mosetta.local");
    assert_send(&tls_fut);
    assert!(!tls_fut.await.unwrap());

    // `invalidate_host` normalizes casing/trailing dot and invalidates cached entries.
    assert!(registry.cache.contains_positive("p3.sites.mosetta.local"));
    registry.invalidate_host("P3.SITES.MOSETTA.LOCAL.");
    assert!(!registry.cache.contains_positive("p3.sites.mosetta.local"));

    // `register_route` and `unregister_route` both bump invalidation epoch to block stale writes.
    let now2 = Instant::now();
    let CacheLookup::Miss { epoch: before_reg } =
        registry.cache.lookup("p1.sites.mosetta.local", now2)
    else {
        panic!("expected miss for p1");
    };
    registry.register_route("p1.sites.mosetta.local", HostRoute::CdnStatic);
    assert!(!registry.cache.store_if_epoch(
        "p1.sites.mosetta.local",
        Some(sample_project("p1", "p1")),
        now2 + Duration::from_secs(60),
        now2,
        before_reg,
    ));
    let CacheLookup::Miss {
        epoch: before_unreg,
    } = registry.cache.lookup("p1.sites.mosetta.local", now2)
    else {
        panic!("expected miss for p1 after register_route");
    };
    assert!(registry.unregister_route("p1.sites.mosetta.local"));
    assert!(!registry.cache.store_if_epoch(
        "p1.sites.mosetta.local",
        Some(sample_project("p1", "p1")),
        now2 + Duration::from_secs(60),
        now2,
        before_unreg,
    ));
    assert_eq!(registry.list_routes().len(), 10);
}

#[test]
fn many_sites_survive_negative_churn_and_invalidation_reaches_all_shards() {
    let cache = HostLookupCache::new(
        DEFAULT_MAX_POSITIVE_CACHE_ENTRIES,
        DEFAULT_MAX_NEGATIVE_CACHE_ENTRIES,
    );
    let now = Instant::now();
    let expiry = now + Duration::from_secs(5);
    let hosts: Vec<_> = (0..10_000)
        .map(|i| format!("p{i}.sites.mosetta.local"))
        .collect();
    for name in &hosts {
        let project = sample_project("shared", name);
        assert!(cache.store_if_epoch(name, Some(project), expiry, now, 0));
        assert!(cache.store_if_epoch(&format!("missing-{name}"), None, expiry, now, 0));
    }
    assert_eq!(cache.positive_len(), hosts.len());
    assert!(cache.negative_len() <= DEFAULT_MAX_NEGATIVE_CACHE_ENTRIES);
    for name in &hosts {
        assert!(matches!(cache.lookup(name, now), CacheLookup::Hit(Some(_))));
    }
    cache.invalidate_project("shared");
    assert_eq!(cache.positive_len(), 0);
    for name in &hosts {
        assert!(!cache.store_if_epoch(name, None, expiry, now, 0));
    }
    cache.invalidate_all();
    assert_eq!(cache.negative_len(), 0);
}
