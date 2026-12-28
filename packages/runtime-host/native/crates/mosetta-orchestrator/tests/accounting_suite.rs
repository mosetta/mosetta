use mosetta_host_api::{
    BodyStream, BoxFuture, CpuTurnKind, EngineError, EngineStats, GrantSpec, HostOps,
    HttpRequest, HttpResponseData, HttpResponseHead, InvocationRequest, InvocationResponse,
    InvocationStats, JsEngine, MockEngine, MockHostOps, ModuleGraph, ResponseBody,
};
use mosetta_orchestrator::{
    FairAdmissionConfig, LruConfig, OrchestratedInvocation, Orchestrator, OrchestratorConfig,
    OrchestratorError, ProjectAccountingConfig, TenantKey,
};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Notify, mpsc, oneshot};
use tokio_util::sync::CancellationToken;

/// Engine that reports explicit per-turn CPU via `grant.record_cpu_turn(...)` AND also populates
/// `InvocationStats.cpu_time_us` to verify the orchestrator never double-counts CPU.
struct TurnReportingEngine {
    startup_us: u64,
    turns_us: Vec<u64>,
    stats_cpu_us: u64,
    response_body: Vec<u8>,
    fail_after_turns: Option<EngineError>,
}

impl JsEngine for TurnReportingEngine {
    fn name(&self) -> &'static str {
        "turn-reporting-mock"
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        _host_ops: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        let startup_us = self.startup_us;
        let turns_us = self.turns_us.clone();
        let stats_cpu_us = self.stats_cpu_us;
        let body = self.response_body.clone();
        let fail_after_turns = self.fail_after_turns.clone();
        Box::pin(async move {
            if startup_us > 0 {
                req.grant.record_cpu_turn(CpuTurnKind::Startup, startup_us);
            }
            for t in turns_us {
                req.grant.record_cpu_turn(CpuTurnKind::Turn, t);
            }
            if let Some(err) = fail_after_turns {
                req.grant.revoke("failed after turns");
                return Err(err);
            }
            let (tx, rx) = oneshot::channel();
            let _ = tx.send(Ok(InvocationStats {
                cpu_time_us: stats_cpu_us,
                wall_time_us: 100,
                context_cache_hit: startup_us == 0,
                subrequests_used: 0,
                wait_until_count: 0,
            }));
            Ok(InvocationResponse {
                head: HttpResponseHead::ok(),
                body: if body.is_empty() {
                    ResponseBody::Empty
                } else {
                    ResponseBody::Bytes(body)
                },
                completion: rx,
            })
        })
    }

    fn evict_module(&self, _module_id: &str, _version: Option<u64>) {}

    fn stats(&self) -> EngineStats {
        EngineStats {
            engine_name: "turn-reporting-mock".into(),
            worker_threads: 1,
            ..Default::default()
        }
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

/// Engine with a controllable streaming response and controllable background `waitUntil` turn.
struct ControllableStreamAndWaitUntilEngine {
    release_wait_until: Arc<Notify>,
    wait_until_cpu_us: u64,
    dispatch_cpu_us: u64,
    stream_mode: bool,
}

impl JsEngine for ControllableStreamAndWaitUntilEngine {
    fn name(&self) -> &'static str {
        "controllable-mock"
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        _host_ops: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        let notify = self.release_wait_until.clone();
        let wait_cpu = self.wait_until_cpu_us;
        let dispatch_cpu = self.dispatch_cpu_us;
        let stream_mode = self.stream_mode;
        Box::pin(async move {
            req.grant.record_cpu_turn(CpuTurnKind::Turn, dispatch_cpu);
            let (comp_tx, comp_rx) = oneshot::channel();
            let grant = req.grant.clone();
            let req_cancel = req.cancel.clone();

            if stream_mode {
                let (chunk_tx, chunk_rx) = mpsc::channel::<Result<Vec<u8>, EngineError>>(8);
                let stream_cancel = CancellationToken::new();
                let sc = stream_cancel.clone();
                tokio::spawn(async move {
                    let _ = chunk_tx.send(Ok(b"chunk-1".to_vec())).await;
                    tokio::select! {
                        _ = sc.cancelled() => {
                            grant.record_cpu_turn(CpuTurnKind::Turn, 42);
                            let _ = comp_tx.send(Err(EngineError::Cancelled));
                            return;
                        }
                        _ = req_cancel.cancelled() => {
                            grant.record_cpu_turn(CpuTurnKind::Turn, 42);
                            let _ = comp_tx.send(Err(EngineError::Cancelled));
                            return;
                        }
                        _ = notify.notified() => {
                            let _ = chunk_tx.send(Ok(b"chunk-2".to_vec())).await;
                        }
                    }
                    drop(chunk_tx);
                    grant.record_cpu_turn(CpuTurnKind::Turn, wait_cpu);
                    let _ = comp_tx.send(Ok(InvocationStats {
                        cpu_time_us: dispatch_cpu + wait_cpu,
                        wall_time_us: 50,
                        context_cache_hit: true,
                        subrequests_used: 0,
                        wait_until_count: 1,
                    }));
                });
                Ok(InvocationResponse {
                    head: HttpResponseHead::ok(),
                    body: ResponseBody::Stream(BodyStream::new(chunk_rx, stream_cancel)),
                    completion: comp_rx,
                })
            } else {
                tokio::spawn(async move {
                    notify.notified().await;
                    grant.record_cpu_turn(CpuTurnKind::Turn, wait_cpu);
                    let _ = comp_tx.send(Ok(InvocationStats {
                        cpu_time_us: dispatch_cpu + wait_cpu,
                        wall_time_us: 50,
                        context_cache_hit: true,
                        subrequests_used: 0,
                        wait_until_count: 1,
                    }));
                });
                Ok(InvocationResponse {
                    head: HttpResponseHead::ok(),
                    body: ResponseBody::Bytes(b"fast-body".to_vec()),
                    completion: comp_rx,
                })
            }
        })
    }

    fn evict_module(&self, _module_id: &str, _version: Option<u64>) {}

    fn stats(&self) -> EngineStats {
        EngineStats {
            engine_name: "controllable-mock".into(),
            worker_threads: 1,
            ..Default::default()
        }
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

fn graph(id: &str) -> Arc<ModuleGraph> {
    Arc::new(ModuleGraph::single_esm(
        id,
        1,
        "index.mjs",
        "export default {}",
    ))
}

#[tokio::test]
async fn initiator_propagates_across_root_and_nested_system_without_changing_permissions_or_slots() {
    let engine = Arc::new(TurnReportingEngine {
        startup_us: 0,
        turns_us: vec![120],
        stats_cpu_us: 120,
        response_body: b"resp".to_vec(),
        fail_after_turns: None,
    });
    let orch = Orchestrator::new(
        engine,
        MockHostOps::new(),
        OrchestratorConfig {
            admission: FairAdmissionConfig {
                max_inflight_per_project: 1,
                ..Default::default()
            },
            lru_sweep_interval: None,
            ..Default::default()
        },
    );

    // 1. Root call: guest site served via `sys:platform` (system executor, project admission quota)
    let mut root_inv = OrchestratedInvocation::new(
        TenantKey::system("platform", 1),
        graph("sys:platform"),
        HttpRequest::post("https://guest.example/page", b"root-req".to_vec()),
    )
    .with_admission_tenant(TenantKey::project("proj-guest", "site-ingress", 1));
    root_inv.grant_spec.allowed_bindings = vec!["LOADER".into(), "INVOKE".into()];

    // Hold root open via a stream-like parent scope check: first inspect the issued grant!
    let root_resp = orch.invoke(root_inv).await.unwrap();
    let root_grant = root_resp.grant.clone();
    assert_eq!(root_grant.initiator_project_id(), Some("proj-guest"));
    assert!(root_grant.is_system());
    assert_eq!(root_grant.scope().quota.as_deref(), Some("proj-guest"));
    assert_eq!(
        root_grant.spec().allowed_bindings,
        vec!["LOADER".to_string(), "INVOKE".to_string()]
    );

    // Keep foreground flag true on a cloned parent scope to simulate an active parent awaiting children
    let parent_scope = root_grant.scope().clone();
    parent_scope
        .foreground
        .store(true, std::sync::atomic::Ordering::Release);

    // 2. Nested project dynamic worker (same quota -> shares foreground slot; own restricted bindings)
    let mut child_prj_inv = OrchestratedInvocation::new(
        TenantKey::project("proj-guest", "palette", 1),
        graph("prj:proj-guest:palette"),
        HttpRequest::post("https://guest.example/render", b"nested-in".to_vec()),
    )
    .with_parent(parent_scope.clone())
    // Even if someone passes a different initiator on a nested call, parent initiator MUST win.
    .with_initiator_project_id("spoofed-project");
    child_prj_inv.grant_spec.allowed_bindings = vec!["DATABASE".into()];

    let child_prj = orch.invoke(child_prj_inv).await.unwrap();
    let child_prj_grant = child_prj.grant.clone();
    assert_eq!(child_prj_grant.initiator_project_id(), Some("proj-guest"));
    assert!(!child_prj_grant.is_system());
    assert_eq!(child_prj_grant.scope().quota.as_deref(), Some("proj-guest"));
    assert_eq!(
        child_prj_grant.spec().allowed_bindings,
        vec!["DATABASE".to_string()],
        "initiator propagation must never grant parent LOADER/INVOKE bindings"
    );

    // 3. Nested `sys:auth` call invoked from the project worker:
    //    executor is System, quota is None (uses System pool slot), initiator MUST remain `proj-guest`!
    let mut child_sys_inv = OrchestratedInvocation::new(
        TenantKey::system("auth", 1),
        graph("sys:auth"),
        HttpRequest::get("https://auth.internal/verify"),
    )
    .with_parent(child_prj_grant.scope().clone());
    child_sys_inv.grant_spec.allowed_bindings = vec!["DATABASE".into(), "SECRETS".into()];

    let child_sys = orch.invoke(child_sys_inv).await.unwrap();
    let child_sys_grant = child_sys.grant.clone();
    assert_eq!(child_sys_grant.initiator_project_id(), Some("proj-guest"));
    assert!(child_sys_grant.is_system());
    assert_eq!(child_sys_grant.scope().quota, None);
    assert_eq!(child_sys_grant.spec().project_id, "sys:auth");

    // 4. Nested delegated call into another project `proj-other`:
    //    executor & quota belong to `proj-other`, initiator MUST remain `proj-guest`!
    let mut child_other_inv = OrchestratedInvocation::new(
        TenantKey::project("proj-other", "worker", 1),
        graph("prj:proj-other:worker"),
        HttpRequest::get("https://other.internal/hook"),
    )
    .with_parent(child_prj_grant.scope().clone());
    child_other_inv.grant_spec = GrantSpec {
        project_id: "proj-other".into(),
        db_namespace: "app_proj-other".into(),
        allowed_bindings: vec!["DATABASE_READ".into()],
        ..Default::default()
    };
    let child_other = orch.invoke(child_other_inv).await.unwrap();
    let child_other_grant = child_other.grant.clone();
    assert_eq!(child_other_grant.initiator_project_id(), Some("proj-guest"));
    assert!(!child_other_grant.is_system());
    assert_eq!(child_other_grant.scope().quota.as_deref(), Some("proj-other"));
    assert_eq!(child_other_grant.spec().project_id, "proj-other");
    assert_eq!(child_other_grant.spec().db_namespace, "app_proj-other");

    let _ = child_other.into_buffered().await.unwrap();
    let _ = child_sys.into_buffered().await.unwrap();
    let _ = child_prj.into_buffered().await.unwrap();
    let _ = root_resp.into_buffered().await.unwrap();

    tokio::time::timeout(Duration::from_secs(1), async {
        while orch.metrics().active_grants > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let snap = orch.project_accounting_snapshot();
    assert_eq!(snap.node.root_invocations_total, 0);
    assert_eq!(snap.node.cpu.total_us, 0);
    assert_eq!(snap.tracked_projects, 1);
    assert_eq!(snap.projects[0].project_id, "proj-guest");

    let u = &snap.projects[0].usage;
    assert_eq!(u.active_invocations, 0);
    assert_eq!(u.queued_invocations, 0);
    assert_eq!(u.root_invocations_total, 1);
    assert_eq!(u.nested_invocations_total, 3);
    // 2 system executors (sys:platform + sys:auth) * 120us + 2 project executors (palette + proj-other) * 120us
    assert_eq!(u.cpu.system_executor_us, 240);
    assert_eq!(u.cpu.system_executor_turns, 2);
    assert_eq!(u.cpu.project_executor_us, 240);
    assert_eq!(u.cpu.project_executor_turns, 2);
    assert_eq!(u.cpu.total_us, 480);
    assert_eq!(u.cpu.turns_total, 4);
    // Ingress bytes counted strictly on root; nested bytes counted strictly as internal buffers
    assert_eq!(u.io.ingress_request_bytes, 8); // "root-req"
    assert_eq!(u.io.ingress_response_bytes, 4); // "resp"
    assert_eq!(u.io.internal_buffer_bytes, 9 + 4 * 3); // "nested-in" + 3 nested "resp"
    assert_eq!(u.latency.samples, 1);
    assert_eq!(u.errors_total, 0);

    orch.shutdown().await;
}

#[tokio::test]
async fn pure_system_work_is_separated_into_node_bucket() {
    let engine = Arc::new(TurnReportingEngine {
        startup_us: 30,
        turns_us: vec![70],
        stats_cpu_us: 70,
        response_body: b"ok".to_vec(),
        fail_after_turns: None,
    });
    let orch = Orchestrator::new(
        engine,
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..Default::default()
        },
    );

    let root = orch
        .invoke(OrchestratedInvocation::new(
            TenantKey::system("cabinet", 1),
            graph("sys:cabinet"),
            HttpRequest::get("https://cabinet.internal/"),
        ))
        .await
        .unwrap();
    assert_eq!(root.grant.initiator_project_id(), None);
    let nested = orch
        .invoke(
            OrchestratedInvocation::new(
                TenantKey::system("auth", 1),
                graph("sys:auth"),
                HttpRequest::get("https://auth.internal/"),
            )
            .with_parent(root.grant.scope().clone()),
        )
        .await
        .unwrap();
    assert_eq!(nested.grant.initiator_project_id(), None);

    let _ = nested.into_buffered().await.unwrap();
    let _ = root.into_buffered().await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), async {
        while orch.metrics().active_grants > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let snap = orch.project_accounting_snapshot();
    assert_eq!(snap.tracked_projects, 0);
    assert!(snap.projects.is_empty());
    assert_eq!(snap.overflow.cpu.total_us, 0);
    assert_eq!(snap.node.root_invocations_total, 1);
    assert_eq!(snap.node.nested_invocations_total, 1);
    assert_eq!(snap.node.cpu.startup_us, 60);
    assert_eq!(snap.node.cpu.system_executor_us, 200);
    assert_eq!(snap.node.cpu.total_us, 200);
    assert_eq!(snap.node.cpu.turns_total, 4);
    assert_eq!(snap.total.cpu.total_us, 200);

    orch.shutdown().await;
}

#[tokio::test]
async fn cpu_turn_accounting_never_double_counts_and_retains_failed_turn_cpu() {
    // Case 1: Turn-reporting engine succeeds (3 turns: 100 startup + 250 + 150 = 500; stats says 400)
    let engine_ok = Arc::new(TurnReportingEngine {
        startup_us: 100,
        turns_us: vec![250, 150],
        stats_cpu_us: 400,
        response_body: b"done".to_vec(),
        fail_after_turns: None,
    });
    let orch_ok = Orchestrator::new(
        engine_ok,
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..Default::default()
        },
    );
    let resp = orch_ok
        .invoke(OrchestratedInvocation::new(
            TenantKey::project("p-turns", "main", 1),
            graph("prj:p-turns:main"),
            HttpRequest::get("https://p.local/"),
        ))
        .await
        .unwrap();
    let _ = resp.into_buffered().await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), async {
        while orch_ok.metrics().active_grants > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let snap = orch_ok.project_accounting_snapshot();
    let u = &snap.projects[0].usage;
    assert_eq!(
        u.cpu.total_us, 500,
        "must count actual turns (100+250+150) without double-counting InvocationStats"
    );
    assert_eq!(u.cpu.startup_us, 100);
    assert_eq!(u.cpu.project_executor_us, 500);
    assert_eq!(u.cpu.turns_total, 3);
    orch_ok.shutdown().await;

    // Case 2: Engine fails with CpuLimitExceeded AFTER executing startup + turn
    let engine_fail = Arc::new(TurnReportingEngine {
        startup_us: 80,
        turns_us: vec![520],
        stats_cpu_us: 0,
        response_body: Vec::new(),
        fail_after_turns: Some(EngineError::CpuLimitExceeded {
            limit_ms: 1,
            used_ms: 1,
        }),
    });
    let orch_fail = Orchestrator::new(
        engine_fail,
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..Default::default()
        },
    );
    let err = orch_fail
        .invoke(OrchestratedInvocation::new(
            TenantKey::project("p-oom-cpu", "main", 1),
            graph("prj:p-oom-cpu:main"),
            HttpRequest::get("https://p.local/"),
        ))
        .await;
    assert!(matches!(
        err,
        Err(OrchestratorError::Engine(EngineError::CpuLimitExceeded { .. }))
    ));
    let snap = orch_fail.project_accounting_snapshot();
    let u = &snap.projects[0].usage;
    assert_eq!(u.cpu.total_us, 600);
    assert_eq!(u.cpu.startup_us, 80);
    assert_eq!(u.cpu.turns_total, 2);
    assert_eq!(u.active_invocations, 0);
    assert_eq!(u.errors_total, 1);
    assert_eq!(u.failures.cpu_limit, 1);
    assert_eq!(u.latency.samples, 1);
    orch_fail.shutdown().await;
}

#[tokio::test]
async fn active_queued_rejections_cancellations_and_wait_until_lifecycle() {
    // Part A: Queueing, live active/queued gauges, 429 fair limit, and queued cancellation
    let gate = Arc::new(Notify::new());
    let gate_h = gate.clone();
    let mock = MockEngine::with_handler(Arc::new(move |_req, _host| {
        let g = gate_h.clone();
        Box::pin(async move {
            g.notified().await;
            Ok(HttpResponseData {
                status: 200,
                headers: vec![],
                body: b"ok".to_vec(),
            })
        })
    }));
    let orch = Orchestrator::new(
        Arc::new(mock),
        MockHostOps::new(),
        OrchestratorConfig {
            admission: FairAdmissionConfig {
                max_inflight_per_project: 1,
                max_queue_per_project: 2,
                queue_wait_timeout: Duration::from_secs(2),
                ..Default::default()
            },
            lru_sweep_interval: None,
            ..Default::default()
        },
    );
    let make = || {
        OrchestratedInvocation::new(
            TenantKey::project("busy", "main", 1),
            graph("prj:busy:main"),
            HttpRequest::get("https://busy.local/"),
        )
    };

    let h1 = {
        let o = orch.clone();
        tokio::spawn(async move { o.invoke(make()).await })
    };
    tokio::time::timeout(Duration::from_secs(1), async {
        while orch.project_accounting_snapshot().total.active_invocations < 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    // Enqueue 2 waiters (one will be cancelled while queued, one will acquire after holder finishes)
    let cancel_q = CancellationToken::new();
    let h2 = {
        let o = orch.clone();
        let c = cancel_q.clone();
        tokio::spawn(async move { o.invoke(make().with_cancel(c)).await })
    };
    let h3 = {
        let o = orch.clone();
        tokio::spawn(async move { o.invoke(make()).await })
    };
    tokio::time::timeout(Duration::from_secs(1), async {
        while orch.project_accounting_snapshot().total.queued_invocations < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    // 4th request exceeds max_queue_per_project=2 -> fast 429 FairLimitExceeded
    let rejected = orch.invoke(make()).await;
    assert!(matches!(
        rejected,
        Err(OrchestratorError::FairLimitExceeded { .. })
    ));

    let mid = orch.project_accounting_snapshot();
    assert_eq!(mid.projects[0].usage.active_invocations, 1);
    assert_eq!(mid.projects[0].usage.queued_invocations, 2);
    assert_eq!(mid.projects[0].usage.failures.fair_limit_exceeded, 1);

    // Cancel waiter h2 while queued
    tokio::time::sleep(Duration::from_millis(5)).await;
    cancel_q.cancel();
    assert!(matches!(
        h2.await.unwrap(),
        Err(OrchestratorError::Engine(EngineError::Cancelled))
    ));
    tokio::time::timeout(Duration::from_secs(1), async {
        while orch.project_accounting_snapshot().total.queued_invocations != 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    // Release h1, then release h3
    gate.notify_one();
    let r1 = h1.await.unwrap().unwrap();
    let _ = r1.into_buffered().await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), async {
        while orch.project_accounting_snapshot().total.queued_invocations != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    gate.notify_one();
    let r3 = h3.await.unwrap().unwrap();
    let _ = r3.into_buffered().await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), async {
        while orch.metrics().active_grants > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let end = orch.project_accounting_snapshot();
    let u = &end.projects[0].usage;
    assert_eq!(u.active_invocations, 0);
    assert_eq!(u.queued_invocations, 0);
    assert_eq!(u.root_invocations_total, 4);
    assert_eq!(u.errors_total, 2);
    assert_eq!(u.failures.fair_limit_exceeded, 1);
    assert_eq!(u.failures.cancelled, 1);
    assert!(u.queue_wait_us_total > 0);
    assert!(u.queue_wait_us_max > 0);
    assert_eq!(u.latency.samples, 4);
    orch.shutdown().await;

    // Part B: Background waitUntil keeps active_invocations=1 after foreground release and charges CPU
    let wait_notify = Arc::new(Notify::new());
    let orch_wu = Orchestrator::new(
        Arc::new(ControllableStreamAndWaitUntilEngine {
            release_wait_until: wait_notify.clone(),
            wait_until_cpu_us: 333,
            dispatch_cpu_us: 111,
            stream_mode: false,
        }),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..Default::default()
        },
    );
    let resp = orch_wu
        .invoke(OrchestratedInvocation::new(
            TenantKey::project("p-wu", "main", 1),
            graph("prj:p-wu:main"),
            HttpRequest::get("https://wu.local/"),
        ))
        .await
        .unwrap();
    assert_eq!(orch_wu.metrics().prj_inflight, 0, "foreground slot released early");
    assert_eq!(
        orch_wu.project_accounting_snapshot().projects[0]
            .usage
            .active_invocations,
        1,
        "waitUntil keeps active accounting alive"
    );
    wait_notify.notify_one();
    let _ = resp.into_buffered().await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), async {
        while orch_wu.metrics().active_grants > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let wu_snap = orch_wu.project_accounting_snapshot();
    assert_eq!(wu_snap.projects[0].usage.active_invocations, 0);
    assert_eq!(wu_snap.projects[0].usage.cpu.total_us, 444);
    assert_eq!(wu_snap.projects[0].usage.cpu.turns_total, 2);
    assert_eq!(wu_snap.projects[0].usage.io.ingress_response_bytes, 9);
    orch_wu.shutdown().await;

    // Part C: Stream cancellation counts partial bytes once, cancellation once, and preserves CPU
    let stream_notify = Arc::new(Notify::new());
    let orch_st = Orchestrator::new(
        Arc::new(ControllableStreamAndWaitUntilEngine {
            release_wait_until: stream_notify,
            wait_until_cpu_us: 0,
            dispatch_cpu_us: 200,
            stream_mode: true,
        }),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..Default::default()
        },
    );
    let resp = orch_st
        .invoke(OrchestratedInvocation::new(
            TenantKey::project("p-stream", "main", 1),
            graph("prj:p-stream:main"),
            HttpRequest::get("https://stream.local/"),
        ))
        .await
        .unwrap();
    let ResponseBody::Stream(mut stream) = resp.body else {
        panic!("expected stream");
    };
    let first = stream.next_chunk().await.unwrap().unwrap();
    assert_eq!(first, b"chunk-1");
    stream.cancel();
    tokio::time::timeout(Duration::from_secs(1), async {
        while orch_st.metrics().active_grants > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let st_snap = orch_st.project_accounting_snapshot();
    let su = &st_snap.projects[0].usage;
    assert_eq!(su.active_invocations, 0);
    assert_eq!(su.io.ingress_response_bytes, 7); // "chunk-1" only
    assert_eq!(su.errors_total, 1, "cancelled stream must count failure once");
    assert_eq!(su.failures.cancelled, 1);
    assert_eq!(su.cpu.total_us, 242); // 200 dispatch + 42 cancel turn
    orch_st.shutdown().await;

    // Part D: Forced shutdown during active stream records ShuttingDown once and clears active gauges
    let sd_notify = Arc::new(Notify::new());
    let orch_sd = Orchestrator::new(
        Arc::new(ControllableStreamAndWaitUntilEngine {
            release_wait_until: sd_notify,
            wait_until_cpu_us: 0,
            dispatch_cpu_us: 55,
            stream_mode: true,
        }),
        MockHostOps::new(),
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..Default::default()
        },
    );
    let _open_resp = orch_sd
        .invoke(OrchestratedInvocation::new(
            TenantKey::project("p-shutdown", "main", 1),
            graph("prj:p-shutdown:main"),
            HttpRequest::get("https://sd.local/"),
        ))
        .await
        .unwrap();
    assert_eq!(
        orch_sd.project_accounting_snapshot().total.active_invocations,
        1
    );
    orch_sd.shutdown().await;
    let sd_snap = orch_sd.project_accounting_snapshot();
    assert_eq!(sd_snap.total.active_invocations, 0);
    assert_eq!(sd_snap.projects[0].usage.errors_total, 1);
    assert_eq!(sd_snap.projects[0].usage.failures.shutting_down, 1);
    assert!(
        sd_snap.projects[0].usage.cpu.total_us == 55
            || sd_snap.projects[0].usage.cpu.total_us == 97,
        "shutdown preserves dispatch turn (55us) plus optional cancel cleanup turn (42us), got {}",
        sd_snap.projects[0].usage.cpu.total_us
    );
}

#[tokio::test]
async fn ten_thousand_projects_stay_bounded_conserve_totals_and_never_leak_pii() {
    let engine = Arc::new(TurnReportingEngine {
        startup_us: 0,
        turns_us: vec![15],
        stats_cpu_us: 15,
        response_body: b"x".to_vec(),
        fail_after_turns: None,
    });
    let orch = Orchestrator::with_accounting(
        engine,
        MockHostOps::new(),
        OrchestratorConfig {
            lru: LruConfig {
                max_warm_modules: 64,
                ..Default::default()
            },
            lru_sweep_interval: None,
            ..Default::default()
        },
        ProjectAccountingConfig {
            max_tracked_projects: 128,
        },
    );

    let shared_mod = graph("shared-site");
    let t0 = Instant::now();
    for i in 0..10_000usize {
        let pid = format!("tenant-{i:05}");
        let req = HttpRequest::post(
            format!("https://site.local/private?email=user{i}@secret.invalid&token=TOPSECRET_{i}"),
            b"SENSITIVE_POST_BODY".to_vec(),
        )
        .with_header("authorization", "Bearer SUPER_SECRET_JWT_TOKEN")
        .with_header("cookie", "session=PRIVATE_COOKIE_VALUE");
        let inv = OrchestratedInvocation::new(
            TenantKey::project(pid, "main", 1),
            shared_mod.clone(),
            req,
        );
        let resp = orch.invoke(inv).await.unwrap();
        let _ = resp.into_buffered().await.unwrap();
    }
    let elapsed = t0.elapsed();

    tokio::time::timeout(Duration::from_secs(2), async {
        while orch.metrics().active_grants > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let snap = orch.project_accounting_snapshot();
    assert_eq!(snap.max_tracked_projects, 128);
    assert_eq!(snap.tracked_projects, 128);
    assert_eq!(snap.projects.len(), 128);
    assert_eq!(snap.evicted_series_total, 10_000 - 128);
    assert_eq!(snap.total.root_invocations_total, 10_000);
    assert_eq!(snap.total.cpu.total_us, 150_000);
    assert_eq!(snap.total.io.ingress_request_bytes, 10_000 * 19);
    assert_eq!(snap.total.io.ingress_response_bytes, 10_000);
    assert_eq!(snap.total.active_invocations, 0);
    assert_eq!(snap.total.latency.samples, 10_000);

    let tracked_cpu: u64 = snap.projects.iter().map(|p| p.usage.cpu.total_us).sum();
    assert_eq!(tracked_cpu + snap.overflow.cpu.total_us, 150_000);

    // Operator top-10 projection keeps totals conserved
    let top10 = orch.project_accounting_snapshot_top(10);
    assert_eq!(top10.projects.len(), 10);
    assert_eq!(top10.total.cpu.total_us, 150_000);
    let top10_cpu: u64 = top10.projects.iter().map(|p| p.usage.cpu.total_us).sum();
    assert_eq!(top10_cpu + top10.overflow.cpu.total_us, 150_000);

    // Verify strict absence of PII in serialized operator JSON
    let json_text = serde_json::to_string(&snap).unwrap();
    for forbidden in [
        "secret.invalid",
        "TOPSECRET",
        "SENSITIVE_POST_BODY",
        "SUPER_SECRET_JWT_TOKEN",
        "PRIVATE_COOKIE_VALUE",
        "Bearer",
        "/private",
    ] {
        assert!(
            !json_text.contains(forbidden),
            "operator accounting snapshot leaked sensitive data: {forbidden}"
        );
    }

    assert!(
        elapsed < Duration::from_secs(15),
        "10,000 projects overhead too high: {elapsed:?}"
    );
    orch.shutdown().await;
}

#[tokio::test]
async fn orchestrator_concurrent_10k_rotation_snapshots_are_monotonic_and_conserve_cpu() {
    let engine = Arc::new(TurnReportingEngine {
        startup_us: 0,
        turns_us: vec![13],
        stats_cpu_us: 13,
        response_body: b"ok".to_vec(),
        fail_after_turns: None,
    });
    let orch = Orchestrator::with_accounting(
        engine,
        MockHostOps::new(),
        OrchestratorConfig {
            admission: FairAdmissionConfig {
                max_project_inflight: 64,
                max_inflight_per_project: 16,
                ..Default::default()
            },
            lru: LruConfig {
                max_warm_modules: 64,
                ..Default::default()
            },
            lru_sweep_interval: None,
        },
        ProjectAccountingConfig {
            max_tracked_projects: 64,
        },
    );

    let shared_mod = graph("shared-rot");
    let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let done_r = done.clone();
    let orch_r = orch.clone();

    // Concurrent snapshot_top(20) reader during continuous 10,000-project rotation
    let reader = tokio::spawn(async move {
        let mut prev_cpu = 0u64;
        let mut prev_inv = 0u64;
        let mut samples = 0u64;
        while !done_r.load(std::sync::atomic::Ordering::Acquire) {
            let snap = orch_r.project_accounting_snapshot_top(20);
            assert!(snap.projects.len() <= 20);
            assert!(
                snap.total.cpu.total_us >= prev_cpu,
                "total CPU regressed across concurrent rotation: prev={prev_cpu}, curr={}",
                snap.total.cpu.total_us
            );
            assert!(
                snap.total.root_invocations_total >= prev_inv,
                "total invocations regressed across concurrent rotation: prev={prev_inv}, curr={}",
                snap.total.root_invocations_total
            );
            let sum_proj: u64 = snap.projects.iter().map(|p| p.usage.cpu.total_us).sum();
            assert_eq!(
                sum_proj + snap.overflow.cpu.total_us + snap.node.cpu.total_us,
                snap.total.cpu.total_us
            );
            prev_cpu = snap.total.cpu.total_us;
            prev_inv = snap.total.root_invocations_total;
            samples += 1;
            tokio::task::yield_now().await;
        }
        samples
    });

    let workers = 4usize;
    let per_worker = 2_500usize;
    let mut joins = Vec::with_capacity(workers);
    for w in 0..workers {
        let o = orch.clone();
        let m = shared_mod.clone();
        joins.push(tokio::spawn(async move {
            for i in 0..per_worker {
                let pid = format!("stream-{w}-{i:05}");
                let inv = OrchestratedInvocation::new(
                    TenantKey::project(pid, "main", 1),
                    m.clone(),
                    HttpRequest::get("https://stream.local/"),
                );
                let resp = o.invoke(inv).await.unwrap();
                let _ = resp.into_buffered().await.unwrap();
            }
        }));
    }
    for j in joins {
        j.await.unwrap();
    }
    done.store(true, std::sync::atomic::Ordering::Release);
    let snapshot_samples = reader.await.unwrap();
    assert!(snapshot_samples > 0);

    tokio::time::timeout(Duration::from_secs(2), async {
        while orch.metrics().active_grants > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let final_snap = orch.project_accounting_snapshot_top(20);
    assert_eq!(final_snap.projects.len(), 20);
    assert_eq!(final_snap.total.root_invocations_total, 10_000);
    assert_eq!(final_snap.total.cpu.total_us, 130_000);
    assert_eq!(final_snap.total.active_invocations, 0);
    assert!(final_snap.evicted_series_total > 0);
    orch.shutdown().await;
}

/// Synthetic benchmark for PM-0182 review: 10,000 distinct initiators, RSS, `snapshot_top(20)`
/// cost, and stream bottleneck with vs without accounting. Run explicitly with `--ignored --nocapture`.
#[tokio::test]
#[ignore]
async fn synthetic_bench_10k_initiators_rss_and_top20() {
    fn current_rss_kib() -> Option<u64> {
        let pid = std::process::id().to_string();
        let out = std::process::Command::new("ps")
            .args(["-o", "rss=", "-p", &pid])
            .output()
            .ok()?;
        String::from_utf8_lossy(&out.stdout).trim().parse::<u64>().ok()
    }

    let pids: Vec<String> = (0..10_000).map(|i| format!("bench-proj-{i:05}")).collect();
    let shared_mod = graph("bench-mod");
    let rss_start = current_rss_kib().unwrap_or(0);

    // 1. Baseline: MockEngine directly (no Orchestrator, no ProjectAccounting) for 10k calls (4 workers)
    let raw_engine = Arc::new(TurnReportingEngine {
        startup_us: 0,
        turns_us: vec![10],
        stats_cpu_us: 10,
        response_body: b"ok".to_vec(),
        fail_after_turns: None,
    });
    let raw_host = MockHostOps::new();
    let t_raw = Instant::now();
    let mut joins = Vec::new();
    for chunk in 0..4usize {
        let eng = raw_engine.clone();
        let host = raw_host.clone();
        let m = shared_mod.clone();
        joins.push(tokio::spawn(async move {
            for _ in 0..2_500 {
                let req = InvocationRequest::new(m.clone(), HttpRequest::get("https://b.local/"));
                let resp = eng.invoke(req, host.clone()).await.unwrap();
                let _ = resp.into_buffered().await.unwrap();
            }
        }));
        let _ = chunk;
    }
    for j in joins {
        j.await.unwrap();
    }
    let dt_raw = t_raw.elapsed();
    let rss_after_raw = current_rss_kib().unwrap_or(0);

    // 2. Orchestrator with max_tracked_projects = 0 (overflow-only, zero per-project table eviction)
    let orch_zero = Orchestrator::with_accounting(
        raw_engine.clone(),
        raw_host.clone(),
        OrchestratorConfig {
            admission: FairAdmissionConfig {
                max_project_inflight: 64,
                max_inflight_per_project: 16,
                ..Default::default()
            },
            lru: LruConfig {
                max_warm_modules: 64,
                ..Default::default()
            },
            lru_sweep_interval: None,
        },
        ProjectAccountingConfig {
            max_tracked_projects: 0,
        },
    );
    let pids_arc = Arc::new(pids);
    let t_zero = Instant::now();
    let mut joins = Vec::new();
    for w in 0..4usize {
        let o = orch_zero.clone();
        let m = shared_mod.clone();
        let ps = pids_arc.clone();
        joins.push(tokio::spawn(async move {
            for i in (w * 2_500)..((w + 1) * 2_500) {
                let inv = OrchestratedInvocation::new(
                    TenantKey::project(ps[i].clone(), "main", 1),
                    m.clone(),
                    HttpRequest::get("https://b.local/"),
                );
                let resp = o.invoke(inv).await.unwrap();
                let _ = resp.into_buffered().await.unwrap();
            }
        }));
    }
    for j in joins {
        j.await.unwrap();
    }
    let dt_zero = t_zero.elapsed();
    let rss_after_zero = current_rss_kib().unwrap_or(0);
    orch_zero.shutdown().await;

    // 3. Orchestrator with max_tracked_projects = 256 (full bounded accounting + LRU rotation)
    let orch_256 = Orchestrator::with_accounting(
        raw_engine.clone(),
        raw_host.clone(),
        OrchestratorConfig {
            admission: FairAdmissionConfig {
                max_project_inflight: 64,
                max_inflight_per_project: 16,
                ..Default::default()
            },
            lru: LruConfig {
                max_warm_modules: 64,
                ..Default::default()
            },
            lru_sweep_interval: None,
        },
        ProjectAccountingConfig {
            max_tracked_projects: 256,
        },
    );
    let t_256 = Instant::now();
    let mut joins = Vec::new();
    for w in 0..4usize {
        let o = orch_256.clone();
        let m = shared_mod.clone();
        let ps = pids_arc.clone();
        joins.push(tokio::spawn(async move {
            for i in (w * 2_500)..((w + 1) * 2_500) {
                let inv = OrchestratedInvocation::new(
                    TenantKey::project(ps[i].clone(), "main", 1),
                    m.clone(),
                    HttpRequest::get("https://b.local/"),
                );
                let resp = o.invoke(inv).await.unwrap();
                let _ = resp.into_buffered().await.unwrap();
            }
        }));
    }
    for j in joins {
        j.await.unwrap();
    }
    let dt_256 = t_256.elapsed();
    let rss_after_256 = current_rss_kib().unwrap_or(0);

    // 4. Cost of snapshot_top(20) and JSON serialization on 256 populated tracked rows
    let t_snap = Instant::now();
    let mut last_snap = orch_256.project_accounting_snapshot_top(20);
    for _ in 1..1_000 {
        last_snap = orch_256.project_accounting_snapshot_top(20);
    }
    let dt_snap_1000 = t_snap.elapsed();

    let t_json = Instant::now();
    let mut json_len = 0usize;
    for _ in 0..1_000 {
        json_len = serde_json::to_vec(&last_snap).unwrap().len();
    }
    let dt_json_1000 = t_json.elapsed();

    // 5. Same 10k concurrent stream WITH continuous background snapshot_top(20) polling
    let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let done_r = done.clone();
    let orch_r = orch_256.clone();
    let poller = tokio::spawn(async move {
        let mut count = 0u64;
        while !done_r.load(std::sync::atomic::Ordering::Acquire) {
            let _ = orch_r.project_accounting_snapshot_top(20);
            count += 1;
            tokio::task::yield_now().await;
        }
        count
    });
    let t_256_poll = Instant::now();
    let mut joins = Vec::new();
    for w in 0..4usize {
        let o = orch_256.clone();
        let m = shared_mod.clone();
        let ps = pids_arc.clone();
        joins.push(tokio::spawn(async move {
            for i in (w * 2_500)..((w + 1) * 2_500) {
                let inv = OrchestratedInvocation::new(
                    TenantKey::project(ps[i].clone(), "main", 1),
                    m.clone(),
                    HttpRequest::get("https://b.local/"),
                );
                let resp = o.invoke(inv).await.unwrap();
                let _ = resp.into_buffered().await.unwrap();
            }
        }));
    }
    for j in joins {
        j.await.unwrap();
    }
    let dt_256_poll = t_256_poll.elapsed();
    done.store(true, std::sync::atomic::Ordering::Release);
    let poll_count = poller.await.unwrap();
    let rss_after_poll = current_rss_kib().unwrap_or(0);

    // 6. Hot-path (same 256 projects repeated 10,000 times, zero eviction) vs 10,000 cold rotations
    let t_hot = Instant::now();
    let mut joins = Vec::new();
    for w in 0..4usize {
        let o = orch_256.clone();
        let m = shared_mod.clone();
        let ps = pids_arc.clone();
        joins.push(tokio::spawn(async move {
            for i in 0..2_500usize {
                let pid = ps[(w * 64 + (i % 64)) % 256].clone();
                let inv = OrchestratedInvocation::new(
                    TenantKey::project(pid, "main", 1),
                    m.clone(),
                    HttpRequest::get("https://b.local/"),
                );
                let resp = o.invoke(inv).await.unwrap();
                let _ = resp.into_buffered().await.unwrap();
            }
        }));
    }
    for j in joins {
        j.await.unwrap();
    }
    let dt_hot = t_hot.elapsed();
    // 7. Also measure per-call orchestrator cost with FairAdmission::prune_idle_projects()
    let rss_end = current_rss_kib().unwrap_or(0);

    eprintln!("=== PM-0182 SYNTHETIC BENCH (10,000 invocations, 4 workers) ===");
    eprintln!(
        "baseline_raw_engine_10k: {:?} ({:.1} us/req), rss_kib: {} -> {}",
        dt_raw,
        dt_raw.as_secs_f64() * 1e6 / 10_000.0,
        rss_start,
        rss_after_raw
    );
    eprintln!(
        "orch_10k_distinct_max0:  {:?} ({:.1} us/req), rss_kib: {}",
        dt_zero,
        dt_zero.as_secs_f64() * 1e6 / 10_000.0,
        rss_after_zero
    );
    eprintln!(
        "orch_10k_distinct_max256:{:?} ({:.1} us/req), rss_kib: {}",
        dt_256,
        dt_256.as_secs_f64() * 1e6 / 10_000.0,
        rss_after_256
    );
    eprintln!(
        "orch_10k_distinct_poll:  {:?} ({:.1} us/req), snapshots={}, rss_kib: {}",
        dt_256_poll,
        dt_256_poll.as_secs_f64() * 1e6 / 10_000.0,
        poll_count,
        rss_after_poll
    );
    eprintln!(
        "orch_10k_hot256_no_evict:{:?} ({:.1} us/req), rss_kib: {}",
        dt_hot,
        dt_hot.as_secs_f64() * 1e6 / 10_000.0,
        rss_end
    );
    eprintln!(
        "snapshot_top_20 (1000x): {:?} ({:.2} us/call), json_1000x: {:?} ({:.2} us/call, {} bytes)",
        dt_snap_1000,
        dt_snap_1000.as_secs_f64() * 1e6 / 1_000.0,
        dt_json_1000,
        dt_json_1000.as_secs_f64() * 1e6 / 1_000.0,
        json_len
    );
    orch_256.shutdown().await;
}
