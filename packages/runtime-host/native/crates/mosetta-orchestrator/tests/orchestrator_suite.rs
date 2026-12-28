use mosetta_host_api::{
    BodyStream, BoxFuture, EngineError, EngineStats, HostOps, HttpRequest, HttpResponseData,
    HttpResponseHead, InvocationRequest, InvocationResponse, InvocationStats, JsEngine, MockEngine,
    MockHostOps, ModuleGraph, ResponseBody,
};
use mosetta_orchestrator::{
    FairAdmissionConfig, LruConfig, OrchestratedInvocation, Orchestrator, OrchestratorConfig,
    OrchestratorError, TenantKey,
};
use parking_lot::Mutex;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

/// Spy engine recording every `evict_module` call without requiring V8.
struct SpyEngine {
    inner: MockEngine,
    evictions: Mutex<Vec<(String, Option<u64>)>>,
    invocations: AtomicU64,
}

impl SpyEngine {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: MockEngine::new(),
            evictions: Mutex::new(Vec::new()),
            invocations: AtomicU64::new(0),
        })
    }

    fn evictions(&self) -> Vec<(String, Option<u64>)> {
        self.evictions.lock().clone()
    }
}

impl JsEngine for SpyEngine {
    fn name(&self) -> &'static str {
        "spy-mock"
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        host_ops: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        self.invocations.fetch_add(1, Ordering::Relaxed);
        self.inner.invoke(req, host_ops)
    }

    fn evict_module(&self, module_id: &str, version: Option<u64>) {
        self.evictions
            .lock()
            .push((module_id.to_string(), version));
        self.inner.evict_module(module_id, version);
    }

    fn stats(&self) -> EngineStats {
        let mut s = self.inner.stats();
        s.total_invocations = self.invocations.load(Ordering::Relaxed);
        s
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        self.inner.shutdown()
    }
}

/// Engine that produces a controllable SSE stream to test grant holding & revocation on cancel.
struct SlowStreamEngine;

impl JsEngine for SlowStreamEngine {
    fn name(&self) -> &'static str {
        "slow-stream-mock"
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        _host_ops: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        Box::pin(async move {
            let (tx, rx) = mpsc::channel::<Result<Vec<u8>, EngineError>>(8);
            let cancel = CancellationToken::new();
            let cancel_bg = cancel.clone();
            let (comp_tx, comp_rx) = oneshot::channel();
            let req_cancel = req.cancel.clone();

            tokio::spawn(async move {
                let _ = tx.send(Ok(b"data: frame-1\n\n".to_vec())).await;
                tokio::select! {
                    _ = cancel_bg.cancelled() => {}
                    _ = req_cancel.cancelled() => {}
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {
                        let _ = tx.send(Ok(b"data: frame-2\n\n".to_vec())).await;
                    }
                }
                let _ = comp_tx.send(Ok(InvocationStats::default()));
            });

            Ok(InvocationResponse {
                head: HttpResponseHead {
                    status: 200,
                    headers: vec![("content-type".into(), "text/event-stream".into())],
                },
                body: ResponseBody::Stream(BodyStream::new(rx, cancel)),
                completion: comp_rx,
            })
        })
    }

    fn evict_module(&self, _module_id: &str, _version: Option<u64>) {}

    fn stats(&self) -> EngineStats {
        EngineStats {
            engine_name: "slow-stream-mock".into(),
            worker_threads: 1,
            ..EngineStats::default()
        }
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

#[tokio::test]
async fn fair_admission_isolates_noisy_tenant_from_system_and_neighbor() {
    let mock = MockEngine::with_handler(Arc::new(|req: &InvocationRequest, _host: &Arc<dyn HostOps>| {
        let is_noisy = req.grant.spec().project_id == "noisy";
        Box::pin(async move {
            // `prj:noisy` holds its slots for 150ms; `sys:platform` and `prj:good` finish in 1ms.
            if is_noisy {
                tokio::time::sleep(Duration::from_millis(150)).await;
            } else {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            Ok(HttpResponseData {
                status: 200,
                headers: vec![("content-type".into(), "text/plain".into())],
                body: b"ok".to_vec(),
            })
        })
    }));

    let orch = Orchestrator::new(
        Arc::new(mock),
        MockHostOps::new(),
        OrchestratorConfig {
            admission: FairAdmissionConfig {
                max_system_inflight: 4,
                max_project_inflight: 8,
                max_inflight_per_project: 2,
                max_queue_per_project: 2,
                max_system_queue: 8,
                queue_wait_timeout: Duration::from_millis(80),
                retry_after_secs: 1,
                ..FairAdmissionConfig::default()
            },
            lru: LruConfig::default(),
            lru_sweep_interval: None,
        },
    );

    let noisy_mod = Arc::new(ModuleGraph::single_esm("prj:noisy:main", 1, "index.mjs", "export default {}"));
    let good_mod = Arc::new(ModuleGraph::single_esm("prj:good:main", 1, "index.mjs", "export default {}"));
    let sys_mod = Arc::new(ModuleGraph::single_esm("sys:platform", 1, "index.mjs", "export default {}"));

    // Flood `prj:noisy` with 12 simultaneous slow requests (exceeds cap=2 + queue=2 -> must get 429/503)
    let mut noisy_handles = Vec::new();
    for i in 0..12 {
        let o = orch.clone();
        let m = noisy_mod.clone();
        noisy_handles.push(tokio::spawn(async move {
            let inv = OrchestratedInvocation::new(
                TenantKey::project("noisy", "main", 1),
                m,
                HttpRequest::get(format!("https://noisy.local/{i}")),
            );
            o.invoke(inv).await
        }));
    }

    // Give noisy requests a moment to saturate `prj:noisy`'s cap
    tokio::time::sleep(Duration::from_millis(15)).await;

    // While `prj:noisy` is saturated, BOTH `sys:platform` AND `prj:good` (within its own cap)
    // must achieve 100% 200 OK with low latency!
    let t0 = Instant::now();
    let mut neighbor_handles = Vec::new();
    for i in 0..4 {
        let o = orch.clone();
        let gm = good_mod.clone();
        let sm = sys_mod.clone();
        neighbor_handles.push(tokio::spawn(async move {
            for wave in 0..2 {
                let sys_inv = OrchestratedInvocation::new(
                    TenantKey::system("platform", 1),
                    sm.clone(),
                    HttpRequest::get(format!("https://platform.local/{i}/{wave}")),
                );
                let (sys_head, _, _) = o.invoke(sys_inv).await?.into_buffered().await?;
                assert_eq!(sys_head.status, 200);

                let good_inv = OrchestratedInvocation::new(
                    TenantKey::project("good", "main", 1),
                    gm.clone(),
                    HttpRequest::get(format!("https://good.local/{i}/{wave}")),
                );
                let (good_head, _, _) = o.invoke(good_inv).await?.into_buffered().await?;
                assert_eq!(good_head.status, 200);
            }
            Ok::<(), OrchestratorError>(())
        }));
    }

    for h in neighbor_handles {
        h.await.unwrap().expect("sys:platform and prj:good must never fail under noisy neighbor");
    }
    let neighbor_elapsed = t0.elapsed();
    assert!(
        neighbor_elapsed < Duration::from_millis(120),
        "neighbors were delayed by noisy tenant: {neighbor_elapsed:?}"
    );

    let mut noisy_ok = 0usize;
    let mut noisy_rejected = 0usize;
    for h in noisy_handles {
        match h.await.unwrap() {
            Ok(resp) => {
                let (head, _, _) = resp.into_buffered().await.unwrap();
                assert_eq!(head.status, 200);
                noisy_ok += 1;
            }
            Err(err) => {
                let code = err.http_status();
                assert!(
                    code == 429 || code == 503,
                    "expected 429 or 503 for noisy tenant, got {code}: {err}"
                );
                noisy_rejected += 1;
            }
        }
    }

    assert!(noisy_ok >= 2, "at least cap=2 noisy requests should succeed");
    assert!(
        noisy_rejected >= 6,
        "noisy tenant excess must be shed with 429/503, rejected={noisy_rejected}"
    );

    // Wait briefly for completion tasks to settle and verify zero leaked grants/slots
    tokio::time::sleep(Duration::from_millis(20)).await;
    let metrics = orch.metrics();
    assert_eq!(metrics.sys_inflight, 0);
    assert_eq!(metrics.prj_inflight, 0);
    assert_eq!(metrics.active_grants, 0);
    assert!(metrics.rejected_fair_limit >= noisy_rejected as u64);
    orch.shutdown().await;
}

#[tokio::test]
async fn lru_eviction_evicts_idle_modules_without_restart() {
    let spy = SpyEngine::new();
    let orch = Orchestrator::new(
        spy.clone(),
        MockHostOps::new(),
        OrchestratorConfig {
            admission: FairAdmissionConfig::default(),
            lru: LruConfig {
                max_warm_modules: 2,
                max_warm_bytes: 10 * 1024 * 1024,
                idle_ttl: Duration::from_secs(30),
                affinity_lanes: 2,
            },
            lru_sweep_interval: None,
        },
    );

    // Load 3 distinct project modules sequentially -> module 1 must be evicted via LRU when module 3 loads
    for idx in 1..=3u64 {
        let mod_id = format!("prj:p{idx}:palette");
        let graph = Arc::new(ModuleGraph::single_esm(
            mod_id,
            1,
            "index.mjs",
            "export default {}",
        ));
        let inv = OrchestratedInvocation::new(
            TenantKey::project(format!("p{idx}"), "palette", 1),
            graph,
            HttpRequest::get("https://p.local/"),
        );
        let (head, _, _) = orch.invoke(inv).await.unwrap().into_buffered().await.unwrap();
        assert_eq!(head.status, 200);
        // Yield so completion task drops lease before next module loads
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    let ev1 = spy.evictions();
    assert!(
        ev1.contains(&("prj:p1:palette".to_string(), Some(1))),
        "expected LRU eviction of p1, got {ev1:?}"
    );
    assert_eq!(orch.metrics().warm_modules, 2);

    // Warm hit on p2
    let p2 = Arc::new(ModuleGraph::single_esm(
        "prj:p2:palette",
        1,
        "index.mjs",
        "export default {}",
    ));
    let inv_p2 = OrchestratedInvocation::new(
        TenantKey::project("p2", "palette", 1),
        p2,
        HttpRequest::get("https://p2.local/"),
    );
    let _ = orch.invoke(inv_p2).await.unwrap().into_buffered().await.unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    assert_eq!(orch.metrics().warm_hits, 1);
    assert_eq!(orch.metrics().cold_starts, 3);

    // TTL eviction without process restart (simulate future time + 60s)
    let evicted = orch.evict_idle_at(Instant::now() + Duration::from_secs(60));
    assert_eq!(evicted, 2);
    assert_eq!(orch.metrics().warm_modules, 0);
    assert!(orch.metrics().lru_evictions >= 3);

    orch.shutdown().await;
}

#[tokio::test]
async fn deterministic_grant_held_during_stream_and_revoked_on_cancel() {
    let orch = Orchestrator::new(
        Arc::new(SlowStreamEngine),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let graph = Arc::new(ModuleGraph::single_esm("prj:sse:main", 1, "index.mjs", "export default {}"));
    let inv = OrchestratedInvocation::new(
        TenantKey::project("sse", "main", 1),
        graph,
        HttpRequest::get("https://sse.local/events"),
    );

    let resp = orch.invoke(inv).await.unwrap();
    let grant = resp.grant.clone();
    assert!(grant.is_active(), "grant must remain active while stream is open");
    assert_eq!(orch.metrics().active_grants, 1);

    let ResponseBody::Stream(mut stream) = resp.body else {
        panic!("expected streaming response");
    };
    let first = stream.next_chunk().await.unwrap().unwrap();
    assert_eq!(first, b"data: frame-1\n\n");
    assert!(grant.is_active(), "grant must remain active after first chunk");

    // Client drops / cancels the stream early -> grant must be revoked immediately!
    stream.cancel();
    tokio::time::timeout(Duration::from_millis(200), async {
        while grant.is_active() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("grant was not revoked promptly on stream cancellation");

    assert!(!grant.is_active());
    assert!(grant.check_active().is_err());
    tokio::time::sleep(Duration::from_millis(15)).await;
    assert_eq!(orch.metrics().active_grants, 0);
    assert_eq!(orch.metrics().prj_inflight, 0);

    orch.shutdown().await;
}

#[tokio::test]
async fn priority_p0_preempts_p1_p2_storm_and_p2_ages_without_starvation() {
    use mosetta_orchestrator::{AgingConfig, Priority};

    let mock = MockEngine::with_handler(Arc::new(
        |req: &InvocationRequest, _host: &Arc<dyn HostOps>| {
            let url = req.request.url.clone();
            Box::pin(async move {
                tokio::time::sleep(Duration::from_millis(12)).await;
                Ok(HttpResponseData {
                    status: 200,
                    headers: vec![],
                    body: url.into_bytes(),
                })
            })
        },
    ));

    let orch = Orchestrator::new(
        Arc::new(mock),
        MockHostOps::new(),
        OrchestratorConfig {
            admission: FairAdmissionConfig {
                max_system_inflight: 4,
                max_project_inflight: 1,
                max_inflight_per_project: 1,
                max_queue_per_project: 32,
                max_system_queue: 16,
                queue_wait_timeout: Duration::from_secs(3),
                retry_after_secs: 1,
                aging: AgingConfig {
                    promote_normal_after: Duration::from_millis(40),
                    promote_background_after: Duration::from_millis(80),
                },
            },
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let prj_graph = Arc::new(ModuleGraph::single_esm("prj:busy:main", 1, "index.mjs", "export default {}"));
    let sys_graph = Arc::new(ModuleGraph::single_esm("sys:auth", 1, "index.mjs", "export default {}"));
    let order = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));

    // 1. Saturate the single project slot with a holder + queued P2 background tasks
    let mut handles = Vec::new();
    for idx in 0..4 {
        let o = orch.clone();
        let g = prj_graph.clone();
        let ord = order.clone();
        handles.push(tokio::spawn(async move {
            let inv = OrchestratedInvocation::new(
                TenantKey::project("busy", "main", 1),
                g,
                HttpRequest::get(format!("https://busy.local/bg/{idx}")),
            )
            .with_priority(Priority::Background);
            let (head, _, _) = o.invoke(inv).await.unwrap().into_buffered().await.unwrap();
            assert_eq!(head.status, 200);
            ord.lock().push(format!("p2-{idx}"));
        }));
    }

    tokio::time::sleep(Duration::from_millis(4)).await;

    // 2. Enqueue a P0 Critical project task AND a P0 sys:auth task during the P2 storm
    let p0_prj_start = Instant::now();
    let o_p0 = orch.clone();
    let g_p0 = prj_graph.clone();
    let ord_p0 = order.clone();
    let p0_prj_handle = tokio::spawn(async move {
        let inv = OrchestratedInvocation::new(
            TenantKey::project("busy", "main", 1),
            g_p0,
            HttpRequest::get("https://busy.local/critical"),
        )
        .with_priority(Priority::Critical);
        let (head, _, _) = o_p0.invoke(inv).await.unwrap().into_buffered().await.unwrap();
        assert_eq!(head.status, 200);
        ord_p0.lock().push("p0-prj".to_string());
        p0_prj_start.elapsed()
    });

    let sys_start = Instant::now();
    let sys_inv = OrchestratedInvocation::new(
        TenantKey::system("auth", 1),
        sys_graph,
        HttpRequest::get("https://auth.local/verify"),
    );
    let (sys_head, _, _) = orch.invoke(sys_inv).await.unwrap().into_buffered().await.unwrap();
    assert_eq!(sys_head.status, 200);
    let sys_elapsed = sys_start.elapsed();

    let p0_prj_elapsed = p0_prj_handle.await.unwrap();
    for h in handles {
        h.await.unwrap();
    }

    let finished = order.lock().clone();
    assert_eq!(finished.len(), 5, "all P0 and P2 tasks must complete without starvation");
    let p0_pos = finished.iter().position(|s| s == "p0-prj").unwrap();
    assert!(
        p0_pos <= 2,
        "P0 critical task should jump ahead of queued P2 tasks, order={finished:?}"
    );
    assert!(
        sys_elapsed < Duration::from_millis(120),
        "sys:auth P0 latency too high under P2 storm: {sys_elapsed:?}"
    );
    assert!(
        p0_prj_elapsed < Duration::from_millis(150),
        "project P0 latency too high under P2 storm: {p0_prj_elapsed:?}"
    );

    orch.shutdown().await;
}

#[tokio::test]
async fn nested_calls_share_foreground_only_and_bound_streams_and_queue_wait() {
    let orch = Orchestrator::new(
        Arc::new(SlowStreamEngine),
        MockHostOps::new(),
        OrchestratorConfig {
            admission: FairAdmissionConfig {
                max_inflight_per_project: 1,
                ..Default::default()
            },
            ..Default::default()
        },
    );
    let make = |project| {
        OrchestratedInvocation::new(
            TenantKey::project(project, "main", 1),
            Arc::new(ModuleGraph::single_esm(
                "shared",
                1,
                "index.js",
                "export default {}",
            )),
            HttpRequest::get("https://local/"),
        )
    };
    let root = orch.invoke(make("a")).await.unwrap();
    let parent = root.grant.scope();
    let mut nested = make("a").with_parent(parent.clone());
    nested.limits.max_response_bytes = 5;
    let child = orch.invoke(nested).await.unwrap();
    assert_eq!(orch.metrics().prj_inflight, 1);
    assert!(matches!(
        child.into_buffered_response().await,
        Err(EngineError::ResponseSizeLimitExceeded { .. })
    ));
    let neighbor = orch
        .invoke(make("b").with_parent(parent.clone()))
        .await
        .unwrap();
    assert_eq!(orch.metrics().prj_inflight, 2);
    let mut queued = make("b").with_parent(parent.clone());
    queued.limits.wall_timeout_ms = 20;
    assert!(matches!(
        orch.invoke(queued).await,
        Err(OrchestratorError::Engine(
            EngineError::WallTimeoutExceeded { .. }
        ))
    ));
    let cancel = CancellationToken::new();
    let stop = cancel.clone();
    tokio::spawn(async move {
        tokio::task::yield_now().await;
        stop.cancel();
    });
    assert!(matches!(
        orch.invoke(make("a").with_cancel(cancel)).await,
        Err(OrchestratorError::Engine(EngineError::Cancelled))
    ));
    let mut deep = parent.clone();
    deep.depth = 8;
    assert!(orch.invoke(make("a").with_parent(deep)).await.is_err());
    drop(neighbor);
    drop(root);
    tokio::time::timeout(Duration::from_secs(1), async {
        while orch.metrics().active_grants > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(orch.metrics().prj_inflight, 0);
    assert_eq!(orch.metrics().grants_issued, orch.metrics().grants_revoked);
}
