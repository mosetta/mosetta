#![cfg(feature = "v8")]

use mosetta_engine_v8::{
    DEFAULT_WEIGHT, FairQueueConfig, FairQueueError, MAX_WEIGHT, V8Engine, V8EngineConfig,
    V8EngineOptions,
};
use mosetta_host_api::{
    BoxFuture, CallScope, EngineError, ExecutionLimits, GrantSpec, HostOpRequest, HostOpResponse,
    HostOps, HttpRequest, InvocationGrant, InvocationRequest, InvocationStats, JsEngine,
    MockHostOps, ModuleGraph, Priority,
};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::Barrier;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

/// Busy-spin JS module burning deterministic CPU work (`?iters=N`) without I/O.
const CPU_SPIN_JS: &str = r#"
export default {
    fetch(req) {
        const url = new URL(req.url);
        const iters = Number(url.searchParams.get("iters") || "50000");
        let acc = 0;
        for (let i = 0; i < iters; i++) {
            acc = (acc + ((i * 2654435761) >>> 0)) >>> 0;
        }
        return new Response(String(acc));
    }
};
"#;

/// JS module that performs an async HostOp (I/O wait) followed by a short CPU loop.
const IO_THEN_CPU_JS: &str = r#"
export default {
    async fetch(req, env) {
        const url = new URL(req.url);
        const iters = Number(url.searchParams.get("iters") || "20000");
        const val = await env.SECRETS.get("WAIT");
        let acc = val ? val.length : 0;
        for (let i = 0; i < iters; i++) {
            acc = (acc + ((i * 2654435761) >>> 0)) >>> 0;
        }
        return new Response(String(acc));
    }
};
"#;

const BLOCK_ON_HOST_JS: &str = r#"
export default {
    async fetch(_req, env) {
        await env.SECRETS.get("HOLD");
        return new Response("released");
    }
};
"#;

fn esm(name: &str, code: &str) -> Arc<ModuleGraph> {
    Arc::new(ModuleGraph::single_esm(name, 1, "index.mjs", code))
}

fn project_grant(project_id: &str) -> Arc<InvocationGrant> {
    InvocationGrant::for_project(project_id, 16)
}

fn scoped_grant(project: &str, system: bool, depth: u8) -> Arc<InvocationGrant> {
    InvocationGrant::scoped(
        GrantSpec {
            project_id: project.into(),
            ..Default::default()
        },
        CallScope {
            system,
            initiator_project_id: (!system).then(|| Arc::from(project)),
            depth,
            has_project_ancestor: depth > 0,
            ..Default::default()
        },
    )
}

async fn invoke_ok(
    engine: &V8Engine,
    module: &Arc<ModuleGraph>,
    url: &str,
    grant: Arc<InvocationGrant>,
    priority: Priority,
    host: Arc<dyn HostOps>,
) -> Result<(String, InvocationStats), EngineError> {
    let mut req = InvocationRequest::new(module.clone(), HttpRequest::get(url))
        .with_grant(grant)
        .with_priority(priority);
    req.limits = ExecutionLimits {
        request_cpu_ms: 1_000,
        startup_cpu_ms: 1_000,
        wall_timeout_ms: 10_000,
        ..ExecutionLimits::default()
    };
    let (head, body, stats) = engine.invoke(req, host).await?.into_buffered().await?;
    assert_eq!(head.status, 200);
    Ok((String::from_utf8(body).unwrap(), stats))
}

/// Calibrate JS loop iteration count to burn roughly `target_us` real V8 CPU on this host.
async fn calibrate_iters(engine: &V8Engine, module: &Arc<ModuleGraph>, target_us: u64) -> u64 {
    let host = MockHostOps::new();
    // Warm up context + JIT tiering first.
    for _ in 0..3 {
        let _ = invoke_ok(
            engine,
            module,
            "https://cal.invalid/?iters=200000",
            project_grant("cal"),
            Priority::Normal,
            host.clone(),
        )
        .await
        .unwrap();
    }
    // Grow the probe until one synchronous turn spans multiple Windows GetThreadTimes
    // (~15.6 ms) ticks so probes cannot quantize to 0 or 1 tick, and avoid stopping
    // growth early on a single wall-clock preemption spike while CPU still reads 0.
    const MIN_PROBE_CPU_US: u64 = 45_000;
    const MAX_PROBE_WALL_US: u64 = 250_000;
    const MAX_PROBE_ITERS: u64 = 64_000_000;
    let mut probe = 250_000u64;
    let mut wall_breaches = 0u8;
    loop {
        let (_, st) = invoke_ok(
            engine,
            module,
            &format!("https://cal.invalid/?iters={probe}"),
            project_grant("cal"),
            Priority::Normal,
            host.clone(),
        )
        .await
        .unwrap();
        if st.cpu_time_us >= MIN_PROBE_CPU_US || probe >= MAX_PROBE_ITERS {
            break;
        }
        if st.wall_time_us >= MAX_PROBE_WALL_US {
            wall_breaches += 1;
            if st.cpu_time_us > 0 || wall_breaches >= 2 {
                break;
            }
            continue;
        }
        wall_breaches = 0;
        probe = probe.saturating_mul(2).min(MAX_PROBE_ITERS);
    }
    let samples = 5u64;
    let mut total_cpu = 0u64;
    let mut walls = [0u64; 5];
    for slot in &mut walls {
        let (_, st) = invoke_ok(
            engine,
            module,
            &format!("https://cal.invalid/?iters={probe}"),
            project_grant("cal"),
            Priority::Normal,
            host.clone(),
        )
        .await
        .unwrap();
        total_cpu = total_cpu.saturating_add(st.cpu_time_us);
        *slot = st.wall_time_us;
    }
    walls.sort_unstable();
    let median_wall_total = walls[walls.len() / 2].saturating_mul(samples);
    let measured_total_us = if total_cpu >= MIN_PROBE_CPU_US {
        total_cpu
    } else {
        median_wall_total.max(1)
    };
    let total_iters = u128::from(probe) * u128::from(samples);
    let scaled = (total_iters * u128::from(target_us)) / u128::from(measured_total_us);
    u64::try_from(scaled)
        .unwrap_or(u64::MAX)
        .clamp(5_000, 200_000_000)
}

#[tokio::test]
async fn rejects_dynamic_split_and_validates_host_weights() {
    // Experimental fair scheduling explicitly rejects dynamic shared-lane mode.
    let err = V8Engine::with_fair_scheduling(
        V8EngineConfig {
            worker_threads: 4,
            ..Default::default()
        },
        V8EngineOptions {
            system_threads: Some(0),
            ..Default::default()
        },
        FairQueueConfig::default(),
    )
    .err()
    .expect("dynamic split must be rejected for fair scheduling");
    assert!(matches!(err, EngineError::EngineUnavailable(_)), "{err:?}");

    let err = V8Engine::with_fair_scheduling(
        V8EngineConfig {
            worker_threads: 1,
            ..Default::default()
        },
        V8EngineOptions::default(),
        FairQueueConfig::default(),
    )
    .err()
    .expect("single-worker pool must be rejected for fair scheduling");
    assert!(matches!(err, EngineError::EngineUnavailable(_)), "{err:?}");

    // Default constructor stays unchanged and still accepts dynamic split.
    let legacy = V8Engine::with_options(
        V8EngineConfig {
            worker_threads: 2,
            ..Default::default()
        },
        V8EngineOptions {
            system_threads: Some(0),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        legacy.set_project_weight("", 2),
        Err(FairQueueError::InvalidProjectId)
    );
    assert_eq!(
        legacy.set_project_weight("p1", 0),
        Err(FairQueueError::InvalidWeight(0))
    );
    legacy.shutdown().await;

    // Fixed split succeeds and validates host weight updates without restart.
    let fair = V8Engine::with_fair_scheduling(
        V8EngineConfig {
            worker_threads: 2,
            ..Default::default()
        },
        V8EngineOptions {
            system_threads: Some(1),
            ..Default::default()
        },
        FairQueueConfig::default(),
    )
    .unwrap();
    assert_eq!(
        fair.set_project_weight("", 2),
        Err(FairQueueError::InvalidProjectId)
    );
    assert_eq!(
        fair.set_project_weight("p1", 0),
        Err(FairQueueError::InvalidWeight(0))
    );
    assert_eq!(
        fair.set_project_weight("p1", MAX_WEIGHT + 1),
        Err(FairQueueError::InvalidWeight(MAX_WEIGHT + 1))
    );
    fair.set_project_weight("p1", 4).unwrap();
    fair.reset_project_weight("p1");
    fair.set_project_weight("p1", DEFAULT_WEIGHT).unwrap();
    fair.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn single_project_lane_1_to_1_expensive_vs_cheap_real_v8_cpu() {
    // 1 dedicated System lane + 1 dedicated Project lane.
    let engine = Arc::new(
        V8Engine::with_fair_scheduling(
            V8EngineConfig {
                worker_threads: 2,
                max_cached_contexts_per_thread: 16,
                max_concurrent_per_thread: 4,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
            FairQueueConfig::default(),
        )
        .unwrap(),
    );

    let heavy_mod = esm("prj:heavy:main", CPU_SPIN_JS);
    let cheap_mod = esm("prj:cheap:main", CPU_SPIN_JS);
    // Keep five times as much JS work on the heavy side. At 2 ms, fixed
    // invocation costs can dominate the cheap loop, particularly on Windows
    // where a 15.625 ms CPU tick spans several turns. Measure the same pair
    // for longer so both queues contribute many independently charged turns.
    let cheap_iters = calibrate_iters(&engine, &cheap_mod, 8_000).await;
    let heavy_iters = cheap_iters.saturating_mul(5);

    // Warm up both contexts before measuring steady-state CPU shares.
    let host = MockHostOps::new();
    for (m, pid, iters) in [
        (&heavy_mod, "heavy", heavy_iters),
        (&cheap_mod, "cheap", cheap_iters),
    ] {
        invoke_ok(
            &engine,
            m,
            &format!("https://{pid}.invalid/?iters={iters}"),
            project_grant(pid),
            Priority::Normal,
            host.clone(),
        )
        .await
        .unwrap();
    }

    const TASKS_PER_PROJECT: usize = 10;
    let start = Arc::new(Barrier::new(TASKS_PER_PROJECT * 2 + 1));
    let stop = Arc::new(AtomicBool::new(false));
    let heavy_cpu = Arc::new(AtomicU64::new(0));
    let cheap_cpu = Arc::new(AtomicU64::new(0));
    let heavy_turns = Arc::new(AtomicU64::new(0));
    let cheap_turns = Arc::new(AtomicU64::new(0));

    let mut handles = Vec::with_capacity(TASKS_PER_PROJECT * 2);
    for (m, pid, iters, cpu_acc, turns_acc) in [
        (
            heavy_mod,
            "heavy",
            heavy_iters,
            heavy_cpu.clone(),
            heavy_turns.clone(),
        ),
        (
            cheap_mod,
            "cheap",
            cheap_iters,
            cheap_cpu.clone(),
            cheap_turns.clone(),
        ),
    ] {
        for _ in 0..TASKS_PER_PROJECT {
            let eng = engine.clone();
            let m = m.clone();
            let start = start.clone();
            let stop = stop.clone();
            let cpu_acc = cpu_acc.clone();
            let turns_acc = turns_acc.clone();
            let host = host.clone();
            handles.push(tokio::spawn(async move {
                let url = format!("https://{pid}.invalid/?iters={iters}");
                start.wait().await;
                while !stop.load(Ordering::Relaxed) {
                    let (_, st) = invoke_ok(
                        &eng,
                        &m,
                        &url,
                        project_grant(pid),
                        Priority::Normal,
                        host.clone(),
                    )
                    .await
                    .unwrap_or_else(|e| {
                        stop.store(true, Ordering::Relaxed);
                        panic!("{pid} invocation failed in 1:1 fair window: {e:?}");
                    });
                    if !stop.load(Ordering::Relaxed) {
                        cpu_acc.fetch_add(st.cpu_time_us, Ordering::Relaxed);
                        turns_acc.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }));
        }
    }

    start.wait().await;
    let window_start = Instant::now();
    tokio::time::sleep(Duration::from_secs(4)).await;
    stop.store(true, Ordering::Relaxed);
    let window_ms = window_start.elapsed().as_millis();
    for h in handles {
        h.await.unwrap();
    }
    let drain_ms = window_start.elapsed().as_millis().saturating_sub(window_ms);

    let h_cpu = heavy_cpu.load(Ordering::Relaxed);
    let c_cpu = cheap_cpu.load(Ordering::Relaxed);
    let h_turns = heavy_turns.load(Ordering::Relaxed);
    let c_turns = cheap_turns.load(Ordering::Relaxed);
    let h_avg = h_cpu / h_turns.max(1);
    let c_avg = c_cpu / c_turns.max(1);
    let total = (h_cpu + c_cpu) as f64;
    let diag = format!(
        "heavy=({h_cpu}us, {h_turns} turns, avg={h_avg}us, iters={heavy_iters}) \
         cheap=({c_cpu}us, {c_turns} turns, avg={c_avg}us, iters={cheap_iters}) \
         window={window_ms}ms drain={drain_ms}ms"
    );
    assert!(
        total > 200_000.0,
        "expected real CPU load, got {total} us; {diag}"
    );
    let heavy_share = h_cpu as f64 / total;
    let cheap_share = c_cpu as f64 / total;
    eprintln!("equal CPU weights: {diag}");
    // Without weighted CPU fairness, a 5x cost ratio gives heavy ~83% / cheap ~17%.
    assert!(
        (0.35..=0.65).contains(&heavy_share),
        "1:1 CPU share out of CI band: heavy={heavy_share:.3} cheap={cheap_share:.3}; {diag}",
    );
    assert!(
        c_turns > h_turns * 2,
        "cheap neighbor should complete far more turns for equal CPU share: heavy={heavy_share:.3} cheap={cheap_share:.3}; {diag}",
    );

    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn multi_lane_weights_1_to_2_and_live_weight_switch() {
    // 1 dedicated System lane + 2 dedicated Project lanes.
    let engine = Arc::new(
        V8Engine::with_fair_scheduling(
            V8EngineConfig {
                worker_threads: 3,
                max_cached_contexts_per_thread: 16,
                max_concurrent_per_thread: 4,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
            FairQueueConfig::default(),
        )
        .unwrap(),
    );

    let mod_a = esm("prj:alpha:main", CPU_SPIN_JS);
    let mod_b = esm("prj:beta:main", CPU_SPIN_JS);
    // Single calibration base so alpha (~8 ms) and beta (~3 ms) preserve an exact 8:3 ratio
    // without independent Windows GetThreadTimes quantization drift.
    let iters_b = calibrate_iters(&engine, &mod_b, 3_000).await;
    let iters_a = (iters_b.saturating_mul(8) / 3).max(iters_b.saturating_add(1));
    let host = MockHostOps::new();

    // Warm up both contexts across both project lanes.
    let url_a = format!("https://alpha.invalid/?iters={iters_a}");
    let url_b = format!("https://beta.invalid/?iters={iters_b}");
    for _ in 0..4 {
        let (ra, rb) = tokio::join!(
            invoke_ok(
                &engine,
                &mod_a,
                &url_a,
                project_grant("alpha"),
                Priority::Normal,
                host.clone(),
            ),
            invoke_ok(
                &engine,
                &mod_b,
                &url_b,
                project_grant("beta"),
                Priority::Normal,
                host.clone(),
            ),
        );
        ra.unwrap();
        rb.unwrap();
    }

    struct WindowStats {
        alpha_cpu_us: u64,
        beta_cpu_us: u64,
        alpha_turns: u64,
        beta_turns: u64,
        window_ms: u128,
        drain_ms: u128,
    }

    impl WindowStats {
        fn diag(&self, iters_a: u64, iters_b: u64) -> String {
            let a_avg = self.alpha_cpu_us / self.alpha_turns.max(1);
            let b_avg = self.beta_cpu_us / self.beta_turns.max(1);
            format!(
                "alpha={}us/{}t(avg={}us,iters={iters_a}) beta={}us/{}t(avg={}us,iters={iters_b}) window={}ms drain={}ms",
                self.alpha_cpu_us,
                self.alpha_turns,
                a_avg,
                self.beta_cpu_us,
                self.beta_turns,
                b_avg,
                self.window_ms,
                self.drain_ms,
            )
        }
    }

    async fn run_window(
        engine: &Arc<V8Engine>,
        mod_a: &Arc<ModuleGraph>,
        mod_b: &Arc<ModuleGraph>,
        iters_a: u64,
        iters_b: u64,
        dur: Duration,
    ) -> WindowStats {
        // 16 tasks per project (< max_queued_new_per_project=32) keeps ~14 queued beta turns
        // (~21 ms across 2 lanes) buffered across ~15.6 ms Windows scheduler quanta.
        const TASKS_PER_PROJECT: usize = 16;
        let host = MockHostOps::new();
        let start = Arc::new(Barrier::new(TASKS_PER_PROJECT * 2 + 1));
        let stop = Arc::new(AtomicBool::new(false));
        let cpu_a = Arc::new(AtomicU64::new(0));
        let cpu_b = Arc::new(AtomicU64::new(0));
        let turns_a = Arc::new(AtomicU64::new(0));
        let turns_b = Arc::new(AtomicU64::new(0));
        let mut handles = Vec::with_capacity(TASKS_PER_PROJECT * 2);
        for (m, pid, iters, acc, turns) in [
            (
                mod_a.clone(),
                "alpha",
                iters_a,
                cpu_a.clone(),
                turns_a.clone(),
            ),
            (
                mod_b.clone(),
                "beta",
                iters_b,
                cpu_b.clone(),
                turns_b.clone(),
            ),
        ] {
            for _ in 0..TASKS_PER_PROJECT {
                let eng = engine.clone();
                let m = m.clone();
                let start = start.clone();
                let stop = stop.clone();
                let acc = acc.clone();
                let turns = turns.clone();
                let host = host.clone();
                handles.push(tokio::spawn(async move {
                    let url = format!("https://{pid}.invalid/?iters={iters}");
                    start.wait().await;
                    while !stop.load(Ordering::Relaxed) {
                        let (_, st) = invoke_ok(
                            &eng,
                            &m,
                            &url,
                            project_grant(pid),
                            Priority::Normal,
                            host.clone(),
                        )
                        .await
                        .unwrap_or_else(|e| {
                            stop.store(true, Ordering::Relaxed);
                            panic!("{pid} invocation failed in multi-lane fair window: {e:?}");
                        });
                        if !stop.load(Ordering::Relaxed) {
                            acc.fetch_add(st.cpu_time_us, Ordering::Relaxed);
                            turns.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }));
            }
        }
        start.wait().await;
        let started = Instant::now();
        tokio::time::sleep(dur).await;
        stop.store(true, Ordering::Relaxed);
        let window_ms = started.elapsed().as_millis();
        for h in handles {
            h.await.unwrap();
        }
        let drain_ms = started.elapsed().as_millis().saturating_sub(window_ms);
        WindowStats {
            alpha_cpu_us: cpu_a.load(Ordering::Relaxed),
            beta_cpu_us: cpu_b.load(Ordering::Relaxed),
            alpha_turns: turns_a.load(Ordering::Relaxed),
            beta_turns: turns_b.load(Ordering::Relaxed),
            window_ms,
            drain_ms,
        }
    }

    // Window 1: alpha=1, beta=2 -> target beta ~66.7%.
    engine.set_project_weight("beta", 2).unwrap();
    let w1 = run_window(
        &engine,
        &mod_a,
        &mod_b,
        iters_a,
        iters_b,
        Duration::from_millis(1_500),
    )
    .await;
    let d1 = w1.diag(iters_a, iters_b);
    assert!(
        w1.alpha_cpu_us + w1.beta_cpu_us > 200_000 && w1.alpha_turns > 0 && w1.beta_turns > 0,
        "1:2 phase had insufficient work: {d1}"
    );
    let b1_share = w1.beta_cpu_us as f64 / (w1.alpha_cpu_us + w1.beta_cpu_us).max(1) as f64;
    assert!(
        (0.52..=0.82).contains(&b1_share),
        "1:2 phase failed: beta_share={b1_share:.3} ({d1})"
    );

    // Live weight flip without restart: alpha=2, beta=1 -> target alpha ~66.7%.
    engine.set_project_weight("alpha", 2).unwrap();
    engine.reset_project_weight("beta");
    let w2 = run_window(
        &engine,
        &mod_a,
        &mod_b,
        iters_a,
        iters_b,
        Duration::from_millis(1_500),
    )
    .await;
    let d2 = w2.diag(iters_a, iters_b);
    assert!(
        w2.alpha_cpu_us + w2.beta_cpu_us > 200_000 && w2.alpha_turns > 0 && w2.beta_turns > 0,
        "2:1 flipped phase had insufficient work: {d2}"
    );
    let a2_share = w2.alpha_cpu_us as f64 / (w2.alpha_cpu_us + w2.beta_cpu_us).max(1) as f64;
    assert!(
        (0.52..=0.82).contains(&a2_share),
        "2:1 flipped phase failed: alpha_share={a2_share:.3} ({d2})"
    );

    engine.shutdown().await;
}

struct DelayedSecretHost(Duration);

impl HostOps for DelayedSecretHost {
    fn invoke<'a>(
        &'a self,
        _grant: &'a InvocationGrant,
        _op: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        let delay = self.0;
        Box::pin(async move {
            tokio::time::sleep(delay).await;
            Ok(HostOpResponse::Json(serde_json::json!("ok-secret")))
        })
    }
}

#[tokio::test]
async fn io_wait_is_not_billed_as_cpu_and_continuations_complete() {
    let engine = Arc::new(
        V8Engine::with_fair_scheduling(
            V8EngineConfig {
                worker_threads: 3,
                max_cached_contexts_per_thread: 16,
                max_concurrent_per_thread: 4,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
            FairQueueConfig::default(),
        )
        .unwrap(),
    );

    let io_mod = esm("prj:io:main", IO_THEN_CPU_JS);
    let cpu_mod = esm("prj:cpu:main", CPU_SPIN_JS);
    // Calibrate the CPU control well above Windows GetThreadTimes (~15.6 ms) tick
    // granularity so `cpu_stats.cpu_time_us` cannot quantize to 0, while keeping
    // the I/O continuation tiny (~2 ms) from the same calibration base.
    let cpu_iters = calibrate_iters(&engine, &cpu_mod, 50_000).await;
    let io_iters = (cpu_iters / 25).max(5_000);

    // Warm up io_mod once so compile time is excluded.
    let fast_host: Arc<dyn HostOps> = Arc::new(DelayedSecretHost(Duration::from_millis(5)));
    invoke_ok(
        &engine,
        &io_mod,
        &format!("https://io.invalid/?iters={io_iters}"),
        project_grant("io-proj"),
        Priority::Normal,
        fast_host,
    )
    .await
    .unwrap();

    // Run 120ms I/O-bound call alongside calibrated CPU-bound neighbor: even if both
    // short I/O turns each land on a ~15.6ms Windows CPU clock tick (~31.25ms),
    // billed CPU remains well below `wall_time_us / 2` (>=60ms).
    let slow_host: Arc<dyn HostOps> = Arc::new(DelayedSecretHost(Duration::from_millis(120)));
    let io_url = format!("https://io.invalid/?iters={io_iters}");
    let cpu_url = format!("https://cpu.invalid/?iters={cpu_iters}");
    let (io_res, cpu_res) = tokio::join!(
        invoke_ok(
            &engine,
            &io_mod,
            &io_url,
            project_grant("io-proj"),
            Priority::Normal,
            slow_host,
        ),
        invoke_ok(
            &engine,
            &cpu_mod,
            &cpu_url,
            project_grant("cpu-proj"),
            Priority::Normal,
            MockHostOps::new(),
        ),
    );

    let (_, io_stats) = io_res.unwrap();
    let (_, cpu_stats) = cpu_res.unwrap();
    assert!(
        io_stats.wall_time_us >= 100_000,
        "expected >=100ms wall wait, got {}us",
        io_stats.wall_time_us
    );
    assert!(
        io_stats.cpu_time_us < io_stats.wall_time_us / 2,
        "I/O waiting must not be billed as CPU: cpu={}us wall={}us io_iters={}",
        io_stats.cpu_time_us,
        io_stats.wall_time_us,
        io_iters
    );
    assert!(
        cpu_stats.cpu_time_us > 0,
        "CPU control must bill >0us: cpu={}us wall={}us cpu_iters={}",
        cpu_stats.cpu_time_us,
        cpu_stats.wall_time_us,
        cpu_iters
    );

    engine.shutdown().await;
}

#[derive(Default)]
struct HoldHost {
    started: CancellationToken,
    release: CancellationToken,
}

impl HostOps for HoldHost {
    fn invoke<'a>(
        &'a self,
        _grant: &'a InvocationGrant,
        _op: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        Box::pin(async move {
            self.started.cancel();
            self.release.cancelled().await;
            Ok(HostOpResponse::Json(serde_json::json!("ok")))
        })
    }
}

#[tokio::test]
async fn cancellation_deadlines_neighbors_nested_and_system_reserve() {
    // 1 dedicated System lane + 1 dedicated Project lane (max_concurrent=1 for nested test).
    let engine = Arc::new(
        V8Engine::with_fair_scheduling(
            V8EngineConfig {
                worker_threads: 2,
                max_cached_contexts_per_thread: 16,
                max_concurrent_per_thread: 1,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
            FairQueueConfig {
                max_queued_new_per_project: 8,
                max_queued_new: 32,
                ..FairQueueConfig::default()
            },
        )
        .unwrap(),
    );

    let spin_mod = esm("prj:hog:main", CPU_SPIN_JS);
    let sys_mod = esm("sys:auth", CPU_SPIN_JS);
    let block_mod = esm("prj:parent:main", BLOCK_ON_HOST_JS);
    let light_iters = calibrate_iters(&engine, &spin_mod, 1_500).await;
    let hog_iters = light_iters.saturating_mul(10);

    // 1. Saturate the single Project lane with `hog`, verify System reserve + small neighbor + cancel/deadline.
    let stop_hog = Arc::new(AtomicBool::new(false));
    let mut hog_tasks = Vec::new();
    for _ in 0..4 {
        let eng = engine.clone();
        let m = spin_mod.clone();
        let stop = stop_hog.clone();
        hog_tasks.push(tokio::spawn(async move {
            let url = format!("https://hog.invalid/?iters={hog_iters}");
            while !stop.load(Ordering::Relaxed) {
                invoke_ok(
                    &eng,
                    &m,
                    &url,
                    project_grant("hog"),
                    Priority::Normal,
                    MockHostOps::new(),
                )
                .await
                .unwrap_or_else(|e| {
                    stop.store(true, Ordering::Relaxed);
                    panic!("hog load invocation failed: {e:?}");
                });
            }
        }));
    }

    tokio::time::sleep(Duration::from_millis(40)).await;

    // System reserve runs on dedicated lane 0 and responds promptly despite saturated project lane.
    let sys_t0 = Instant::now();
    timeout(
        Duration::from_millis(500),
        invoke_ok(
            &engine,
            &sys_mod,
            "https://auth.internal/?iters=1000",
            scoped_grant("sys:auth", true, 0),
            Priority::Critical,
            MockHostOps::new(),
        ),
    )
    .await
    .expect("system lane timed out")
    .unwrap();
    assert!(sys_t0.elapsed() < Duration::from_millis(500));

    // Small neighbor does not starve behind `hog`.
    timeout(
        Duration::from_secs(2),
        invoke_ok(
            &engine,
            &spin_mod,
            &format!("https://neighbor.invalid/?iters={light_iters}"),
            project_grant("neighbor"),
            Priority::Normal,
            MockHostOps::new(),
        ),
    )
    .await
    .expect("small neighbor starved")
    .unwrap();

    // Pre-cancelled invocation cleans up immediately without leaking slots.
    let cancelled_req = InvocationRequest::new(
        spin_mod.clone(),
        HttpRequest::get(format!("https://cancel.invalid/?iters={hog_iters}")),
    )
    .with_grant(project_grant("cancel-proj"));
    cancelled_req.cancel.cancel();
    let cancel_err = engine
        .invoke(cancelled_req, MockHostOps::new())
        .await
        .err()
        .expect("expected Cancelled");
    assert_eq!(cancel_err, EngineError::Cancelled);

    // Tiny wall deadline expires cleanly.
    let mut short_req = InvocationRequest::new(
        spin_mod.clone(),
        HttpRequest::get(format!("https://short.invalid/?iters={}", hog_iters * 4)),
    )
    .with_grant(project_grant("short-proj"));
    short_req.limits.wall_timeout_ms = 5;
    let exp_err = engine
        .invoke(short_req, MockHostOps::new())
        .await
        .err()
        .expect("expected WallTimeoutExceeded");
    assert!(
        matches!(exp_err, EngineError::WallTimeoutExceeded { .. }),
        "unexpected error: {exp_err:?}"
    );

    stop_hog.store(true, Ordering::Relaxed);
    for h in hog_tasks {
        h.await.unwrap();
    }

    // 2. Nested same-project continuation succeeds on saturated project lane (max_concurrent=1),
    //    while incompatible cross-project nested call fails fast instead of deadlocking.
    let hold = Arc::new(HoldHost::default());
    let hold_bg = hold.clone();
    let eng_bg = engine.clone();
    let bmod = block_mod.clone();
    let parent_task = tokio::spawn(async move {
        invoke_ok(
            &eng_bg,
            &bmod,
            "https://one.invalid/",
            scoped_grant("one", false, 0),
            Priority::Normal,
            hold_bg,
        )
        .await
    });
    timeout(Duration::from_secs(2), hold.started.cancelled())
        .await
        .unwrap();

    // Same-project nested child (`depth=1`, `has_project_ancestor=true`) succeeds!
    timeout(
        Duration::from_secs(2),
        invoke_ok(
            &engine,
            &spin_mod,
            "https://one.invalid/?iters=5000",
            scoped_grant("one", false, 1),
            Priority::Normal,
            MockHostOps::new(),
        ),
    )
    .await
    .expect("nested same-project child deadlocked")
    .unwrap();

    // Incompatible cross-project nested child fails fast with EngineUnavailable.
    let bad_nested = timeout(
        Duration::from_secs(2),
        invoke_ok(
            &engine,
            &spin_mod,
            "https://other.invalid/?iters=5000",
            scoped_grant("other", false, 1),
            Priority::Normal,
            MockHostOps::new(),
        ),
    )
    .await
    .expect("incompatible nested call hung instead of failing fast")
    .unwrap_err();
    assert!(
        matches!(bad_nested, EngineError::EngineUnavailable(_)),
        "expected EngineUnavailable, got {bad_nested:?}"
    );

    hold.release.cancel();
    parent_task.await.unwrap().unwrap();
    engine.shutdown().await;
}

#[tokio::test]
async fn background_priority_ages_without_starvation_under_normal_load() {
    let engine = Arc::new(
        V8Engine::with_fair_scheduling(
            V8EngineConfig {
                worker_threads: 2,
                max_cached_contexts_per_thread: 8,
                max_concurrent_per_thread: 2,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
            FairQueueConfig {
                promote_background_after_us: 100_000,
                ..FairQueueConfig::default()
            },
        )
        .unwrap(),
    );

    let spin_mod = esm("prj:prio:main", CPU_SPIN_JS);
    let iters = calibrate_iters(&engine, &spin_mod, 8_000).await;
    let stop = Arc::new(AtomicBool::new(false));
    let mut normal_tasks = Vec::new();
    for _ in 0..3 {
        let eng = engine.clone();
        let m = spin_mod.clone();
        let stop = stop.clone();
        normal_tasks.push(tokio::spawn(async move {
            let url = format!("https://norm.invalid/?iters={iters}");
            while !stop.load(Ordering::Relaxed) {
                invoke_ok(
                    &eng,
                    &m,
                    &url,
                    project_grant("norm-proj"),
                    Priority::Normal,
                    MockHostOps::new(),
                )
                .await
                .unwrap_or_else(|e| {
                    stop.store(true, Ordering::Relaxed);
                    panic!("normal load invocation failed: {e:?}");
                });
            }
        }));
    }

    tokio::time::sleep(Duration::from_millis(30)).await;
    let bg_res = timeout(
        Duration::from_secs(2),
        invoke_ok(
            &engine,
            &spin_mod,
            "https://bg.invalid/?iters=5000",
            project_grant("bg-proj"),
            Priority::Background,
            MockHostOps::new(),
        ),
    )
    .await
    .expect("background task starved under normal load");
    bg_res.unwrap();

    stop.store(true, Ordering::Relaxed);
    for h in normal_tasks {
        h.await.unwrap();
    }
    engine.shutdown().await;
}

struct BarrierHoldHost {
    entered: AtomicU64,
    target: u64,
    all_entered: CancellationToken,
    release: CancellationToken,
}

impl BarrierHoldHost {
    fn new(target: u64) -> Self {
        Self {
            entered: AtomicU64::new(0),
            target,
            all_entered: CancellationToken::new(),
            release: CancellationToken::new(),
        }
    }
}

impl HostOps for BarrierHoldHost {
    fn invoke<'a>(
        &'a self,
        _grant: &'a InvocationGrant,
        _op: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        Box::pin(async move {
            if self.entered.fetch_add(1, Ordering::AcqRel) + 1 >= self.target {
                self.all_entered.cancel();
            }
            self.release.cancelled().await;
            Ok(HostOpResponse::Json(serde_json::json!("released")))
        })
    }
}

#[tokio::test]
async fn burst_on_same_preferred_lane_starts_both_idle_lanes_before_first_finishes() {
    // 1 System lane + 2 Project lanes, max_concurrent=1 so two invocations can ONLY
    // run concurrently if BOTH idle project lanes wake immediately on a burst targeting
    // the exact same module (identical preferred_lane hash) before the first settles.
    let engine = Arc::new(
        V8Engine::with_fair_scheduling(
            V8EngineConfig {
                worker_threads: 3,
                max_cached_contexts_per_thread: 8,
                max_concurrent_per_thread: 1,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
            FairQueueConfig::default(),
        )
        .unwrap(),
    );

    let hold_mod = esm("prj:same-module:main", BLOCK_ON_HOST_JS);
    let host = Arc::new(BarrierHoldHost::new(2));

    let e1 = engine.clone();
    let e2 = engine.clone();
    let m1 = hold_mod.clone();
    let m2 = hold_mod.clone();
    let h1 = host.clone();
    let h2 = host.clone();

    let t1 = tokio::spawn(async move {
        invoke_ok(
            &e1,
            &m1,
            "https://p1.invalid/",
            project_grant("proj-1"),
            Priority::Normal,
            h1,
        )
        .await
    });
    let t2 = tokio::spawn(async move {
        invoke_ok(
            &e2,
            &m2,
            "https://p2.invalid/",
            project_grant("proj-2"),
            Priority::Normal,
            h2,
        )
        .await
    });

    // Both invocations MUST enter HostOp concurrently BEFORE either finishes!
    timeout(Duration::from_secs(2), host.all_entered.cancelled())
        .await
        .expect("second idle project lane stayed asleep due to Notify coalescing");

    host.release.cancel();
    assert_eq!(t1.await.unwrap().unwrap().0, "released");
    assert_eq!(t2.await.unwrap().unwrap().0, "released");
    engine.shutdown().await;
}

#[tokio::test]
async fn multi_lane_same_project_cancel_does_not_drop_other_lane_continuations() {
    // 1 System lane + 2 Project lanes, max_concurrent=1: two concurrent invocations of
    // the SAME project ("shared") execute on lane 1 and lane 2 simultaneously, both
    // starting at local inv_id=1 and cont_id=1. Cancelling one must NOT cancel or
    // corrupt the other lane's continuation.
    let engine = Arc::new(
        V8Engine::with_fair_scheduling(
            V8EngineConfig {
                worker_threads: 3,
                max_cached_contexts_per_thread: 8,
                max_concurrent_per_thread: 1,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
            FairQueueConfig::default(),
        )
        .unwrap(),
    );

    let hold_mod = esm("prj:shared:main", BLOCK_ON_HOST_JS);
    let host1 = Arc::new(HoldHost::default());
    let host2 = Arc::new(HoldHost::default());

    let mut req1 = InvocationRequest::new(hold_mod.clone(), HttpRequest::get("https://shared.invalid/1"))
        .with_grant(project_grant("shared"));
    let cancel1 = CancellationToken::new();
    req1.cancel = cancel1.clone();

    let req2 = InvocationRequest::new(hold_mod.clone(), HttpRequest::get("https://shared.invalid/2"))
        .with_grant(project_grant("shared"));

    let e1 = engine.clone();
    let e2 = engine.clone();
    let h1 = host1.clone();
    let h2 = host2.clone();
    let t1 = tokio::spawn(async move {
        e1.invoke(req1, h1).await?.into_buffered().await
    });
    let t2 = tokio::spawn(async move {
        e2.invoke(req2, h2).await?.into_buffered().await
    });

    // Wait until BOTH invocations of "shared" are active on the two distinct project lanes.
    timeout(Duration::from_secs(2), host1.started.cancelled())
        .await
        .expect("lane A invocation did not start");
    timeout(Duration::from_secs(2), host2.started.cancelled())
        .await
        .expect("lane B invocation did not start concurrently");

    // Release host2 first (enqueuing lane B's continuation cont_id=1) AND cancel req1
    // (invoking cancel_invocation on lane A for the exact same project "shared" & inv_id=1).
    host2.release.cancel();
    cancel1.cancel();

    let res1 = timeout(Duration::from_secs(2), t1).await.unwrap().unwrap();
    assert_eq!(res1.unwrap_err(), EngineError::Cancelled);

    let (_, body2, _) = timeout(Duration::from_secs(2), t2)
        .await
        .expect("lane B continuation was wrongly dropped by lane A cancel")
        .unwrap()
        .unwrap();
    assert_eq!(String::from_utf8(body2).unwrap(), "released");

    engine.shutdown().await;
}

#[tokio::test]
async fn continuous_cpu_load_services_evict_cleanup_timer_and_shutdown() {
    // 1 System lane + 1 Project lane saturated continuously by FairPool CPU turns:
    // verify bounded control & I/O service for same-(module_id, version) Evict,
    // spawn_local setTimeout completion, Promise.race losing-branch cleanup, and Shutdown.
    let engine = Arc::new(
        V8Engine::with_fair_scheduling(
            V8EngineConfig {
                worker_threads: 2,
                max_cached_contexts_per_thread: 16,
                max_concurrent_per_thread: 4,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
            FairQueueConfig::default(),
        )
        .unwrap(),
    );

    const STATEFUL_CPU_JS: &str = r#"
let counter = 0;
export default {
  fetch(req) {
    counter += 1;
    const iters = Number(new URL(req.url).searchParams.get("iters") || "20000");
    let acc = 0;
    for (let i = 0; i < iters; i++) acc = (acc + (i ^ 31)) | 0;
    return new Response(`${counter}:${acc}`);
  }
};
"#;
    const TIMER_JS: &str = r#"
export default {
  async fetch() {
    await new Promise((r) => setTimeout(r, 10));
    return new Response("timer-ok");
  }
};
"#;
    const RACE_JS: &str = r#"
export default {
  async fetch(_req, env) {
    const fast = env.SECRETS.get("fast");
    const slow = env.SECRETS.get("slow");
    const winner = await Promise.race([fast, slow]);
    return new Response(String(winner));
  }
};
"#;

    #[derive(Default)]
    struct RaceHost {
        slow_started: CancellationToken,
        slow_dropped: CancellationToken,
        slow_release: CancellationToken,
    }
    struct DropSignal(CancellationToken);
    impl Drop for DropSignal {
        fn drop(&mut self) {
            self.0.cancel();
        }
    }
    impl HostOps for RaceHost {
        fn invoke<'a>(
            &'a self,
            _grant: &'a InvocationGrant,
            op: HostOpRequest,
        ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
            Box::pin(async move {
                let is_fast = format!("{op:?}").contains("fast");
                if is_fast {
                    // Ensure the losing `slow` branch has started polling and armed its
                    // `DropSignal` before `fast` resolves `Promise.race`.
                    self.slow_started.cancelled().await;
                    Ok(HostOpResponse::Json(serde_json::json!("fast-won")))
                } else {
                    let _signal = DropSignal(self.slow_dropped.clone());
                    self.slow_started.cancel();
                    self.slow_release.cancelled().await;
                    Ok(HostOpResponse::Json(serde_json::json!("slow-lost")))
                }
            })
        }
    }

    let load_mod = esm("prj:sat:load", CPU_SPIN_JS);
    let stateful_mod = esm("prj:sat:evict", STATEFUL_CPU_JS);
    let timer_mod = esm("prj:sat:timer", TIMER_JS);
    let race_mod = esm("prj:sat:race", RACE_JS);
    let load_iters = calibrate_iters(&engine, &load_mod, 3_000).await;
    let host = MockHostOps::new();

    // Prime stateful_mod so its context is cached (counter = 1 -> hit counter = 2).
    let (b1, s1) = invoke_ok(
        &engine,
        &stateful_mod,
        "https://evict.invalid/?iters=100",
        project_grant("evict-proj"),
        Priority::Normal,
        host.clone(),
    )
    .await
    .unwrap();
    assert!(b1.starts_with("1:"));
    assert!(!s1.context_cache_hit);
    let (b2, s2) = invoke_ok(
        &engine,
        &stateful_mod,
        "https://evict.invalid/?iters=100",
        project_grant("evict-proj"),
        Priority::Normal,
        host.clone(),
    )
    .await
    .unwrap();
    assert!(b2.starts_with("2:"));
    assert!(s2.context_cache_hit);

    // Start 4 continuous CPU saturation loops so FairPool stays non-empty on the project lane.
    let stop = Arc::new(AtomicBool::new(false));
    let shutting_down = Arc::new(AtomicBool::new(false));
    let mut load_tasks = Vec::new();
    for i in 0..4 {
        let e = engine.clone();
        let m = load_mod.clone();
        let h = host.clone();
        let st = stop.clone();
        let sd = shutting_down.clone();
        load_tasks.push(tokio::spawn(async move {
            let pid = format!("sat-{i}");
            let url = format!("https://sat-{i}.invalid/?iters={load_iters}");
            while !st.load(Ordering::Acquire) {
                if let Err(err) = invoke_ok(
                    &e,
                    &m,
                    &url,
                    project_grant(&pid),
                    Priority::Normal,
                    h.clone(),
                )
                .await
                {
                    assert!(
                        sd.load(Ordering::Acquire),
                        "saturation task {pid} failed before shutdown: {err:?}"
                    );
                    break;
                }
            }
        }));
    }
    tokio::time::sleep(Duration::from_millis(25)).await;

    // 1. Evict exact (module_id, Some(version)) UNDER continuous CPU load -> must take effect!
    engine.evict_module(&stateful_mod.id, Some(stateful_mod.version));
    let mut saw_fresh_after_evict = false;
    for _ in 0..5 {
        let (body, stats) = timeout(
            Duration::from_secs(2),
            invoke_ok(
                &engine,
                &stateful_mod,
                "https://evict.invalid/?iters=100",
                project_grant("evict-proj"),
                Priority::Normal,
                host.clone(),
            ),
        )
        .await
        .expect("evict check timed out under continuous CPU load")
        .unwrap();
        if !stats.context_cache_hit && body.starts_with("1:") {
            saw_fresh_after_evict = true;
            break;
        }
    }
    assert!(
        saw_fresh_after_evict,
        "WorkerMessage::Evict for same (module_id, version) was starved by continuous FairPool load"
    );

    // 2. Async setTimeout (spawn_local + Tokio timer wheel) MUST complete under continuous load.
    let (timer_body, _) = timeout(
        Duration::from_secs(2),
        invoke_ok(
            &engine,
            &timer_mod,
            "https://timer.invalid/",
            project_grant("timer-proj"),
            Priority::Normal,
            host.clone(),
        ),
    )
    .await
    .expect("spawn_local timer starved under continuous FairPool CPU load")
    .unwrap();
    assert_eq!(timer_body, "timer-ok");

    // 3. Promise.race losing HostOp branch is aborted/cleaned up immediately on InvocationDone.
    let race_host = Arc::new(RaceHost::default());
    let (race_body, _) = timeout(
        Duration::from_secs(2),
        invoke_ok(
            &engine,
            &race_mod,
            "https://race.invalid/",
            project_grant("race-proj"),
            Priority::Normal,
            race_host.clone(),
        ),
    )
    .await
    .expect("Promise.race timed out under continuous load")
    .unwrap();
    assert_eq!(race_body, "fast-won");
    timeout(Duration::from_secs(2), race_host.slow_dropped.cancelled())
        .await
        .expect("losing Promise.race HostOp was not cleaned up on InvocationDone");

    // 4. Shutdown while load is still actively hammering the fair pool MUST complete promptly.
    shutting_down.store(true, Ordering::Release);
    timeout(Duration::from_secs(2), engine.shutdown())
        .await
        .expect("shutdown starved under continuous FairPool CPU load");
    stop.store(true, Ordering::Release);
    for t in load_tasks {
        timeout(Duration::from_secs(2), t)
            .await
            .expect("load task did not exit after shutdown")
            .unwrap();
    }
}

#[tokio::test]
async fn idle_lane_does_not_spin_on_foreign_pinned_and_wakes_on_new_invoke() {
    // 1 System lane + 2 Project lanes: lane A holds an async HostOp + pinned continuation,
    // lane B stays open with only lane A's foreign pinned turns, then a fresh invoke wakes lane B.
    let engine = Arc::new(
        V8Engine::with_fair_scheduling(
            V8EngineConfig {
                worker_threads: 3,
                max_cached_contexts_per_thread: 8,
                max_concurrent_per_thread: 1,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
            FairQueueConfig::default(),
        )
        .unwrap(),
    );

    let hold_mod = esm("prj:pinned:only", BLOCK_ON_HOST_JS);
    let fast_mod = esm("prj:pinned:only", CPU_SPIN_JS);
    let hold_host = Arc::new(HoldHost::default());

    let e1 = engine.clone();
    let m1 = hold_mod.clone();
    let h1 = hold_host.clone();
    let t1 = tokio::spawn(async move {
        invoke_ok(
            &e1,
            &m1,
            "https://p1.invalid/",
            project_grant("p1"),
            Priority::Normal,
            h1,
        )
        .await
    });
    timeout(Duration::from_secs(2), hold_host.started.cancelled())
        .await
        .expect("first invocation did not enter HostOp");

    // Let the second project lane stay idle while only lane A is active.
    tokio::time::sleep(Duration::from_millis(40)).await;

    // Submit a new invocation targeting the SAME module_id (same preferred_lane hash!):
    // idle lane B must wake immediately and complete while lane A is still blocked in HostOp.
    let (body_b, _) = timeout(
        Duration::from_secs(2),
        invoke_ok(
            &engine,
            &fast_mod,
            "https://p2.invalid/?iters=500",
            project_grant("p2"),
            Priority::Normal,
            MockHostOps::new(),
        ),
    )
    .await
    .expect("idle lane B failed to wake for new invocation")
    .unwrap();
    assert!(!body_b.is_empty());

    hold_host.release.cancel();
    assert_eq!(t1.await.unwrap().unwrap().0, "released");
    engine.shutdown().await;
}

#[tokio::test]
async fn drop_cancel_distinct_initiator_owner_limits_and_continuation_quota() {
    let fair_cfg = FairQueueConfig {
        max_queued_continuations_per_project: 2,
        ..FairQueueConfig::default()
    };
    let engine = Arc::new(
        V8Engine::with_fair_scheduling(
            V8EngineConfig {
                worker_threads: 3,
                max_cached_contexts_per_thread: 8,
                max_concurrent_per_thread: 2,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
            fair_cfg,
        )
        .unwrap(),
    );

    let grant_with = |initiator: &str, owner: &str| {
        InvocationGrant::scoped(
            GrantSpec {
                project_id: owner.into(),
                allowed_bindings: vec!["SECRETS".into()],
                ..Default::default()
            },
            CallScope {
                initiator_project_id: Some(Arc::from(initiator)),
                ..Default::default()
            },
        )
    };

    // 1. Two distinct initiators sharing the SAME real owner (spec.project_id):
    // dropping/cancelling init-1 while in flight must revoke its grant, clear its lock,
    // and never disrupt init-2.
    let hold_mod = esm("prj:shared-owner:main", BLOCK_ON_HOST_JS);
    let h1 = Arc::new(HoldHost::default());
    let h2 = Arc::new(HoldHost::default());
    let g1 = grant_with("init-one", "owner-shared");
    let g2 = grant_with("init-two", "owner-shared");

    let req1 = InvocationRequest::new(hold_mod.clone(), HttpRequest::get("https://so.invalid/1"))
        .with_grant(g1.clone());
    let req2 = InvocationRequest::new(hold_mod.clone(), HttpRequest::get("https://so.invalid/2"))
        .with_grant(g2.clone());

    let e1 = engine.clone();
    let e2 = engine.clone();
    let h1c = h1.clone();
    let h2c = h2.clone();
    let t1 = tokio::spawn(async move { e1.invoke(req1, h1c).await?.into_buffered().await });
    let t2 = tokio::spawn(async move { e2.invoke(req2, h2c).await?.into_buffered().await });

    timeout(Duration::from_secs(2), h1.started.cancelled())
        .await
        .expect("init-one did not start");
    timeout(Duration::from_secs(2), h2.started.cancelled())
        .await
        .expect("init-two did not start");

    // Abort (drop) t1's invoke future directly!
    t1.abort();
    let _ = t1.await;
    // Wait briefly for worker cancellation cleanup, verify g1 was revoked, and release init-two.
    let revoked = timeout(Duration::from_secs(2), async {
        while g1.is_active() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await;
    assert!(revoked.is_ok(), "dropped invoke future did not revoke init-one grant");

    h2.release.cancel();
    let (_, body2, _) = timeout(Duration::from_secs(2), t2)
        .await
        .expect("init-two stalled after init-one drop")
        .unwrap()
        .unwrap();
    assert_eq!(String::from_utf8(body2).unwrap(), "released");

    // 2. Same initiator with DIFFERENT real owners ("owner-a" vs "owner-b") AND different
    // heap_max_mb: lane 1 running owner-a must NOT block or fail owner-b on free lane 2.
    let ha = Arc::new(HoldHost::default());
    let ga = grant_with("same-init", "owner-a");
    let gb = grant_with("same-init", "owner-b");
    let mut req_a = InvocationRequest::new(hold_mod.clone(), HttpRequest::get("https://oa.invalid/"))
        .with_grant(ga);
    req_a.limits.heap_max_mb = 64;
    let mut req_b = InvocationRequest::new(esm("prj:ob:main", CPU_SPIN_JS), HttpRequest::get("https://ob.invalid/?iters=500"))
        .with_grant(gb);
    req_b.limits.heap_max_mb = 128;

    let ea = engine.clone();
    let hac = ha.clone();
    let ta = tokio::spawn(async move { ea.invoke(req_a, hac).await?.into_buffered().await });
    timeout(Duration::from_secs(2), ha.started.cancelled())
        .await
        .expect("owner-a did not start");

    let (_, body_b, _) = timeout(Duration::from_secs(2), async {
        engine
            .invoke(req_b, MockHostOps::new())
            .await?
            .into_buffered()
            .await
    })
    .await
    .expect("owner-b with same initiator and distinct heap_max_mb stalled behind owner-a")
    .unwrap();
    assert!(!body_b.is_empty());
    ha.release.cancel();
    let (_, body_a, _) = timeout(Duration::from_secs(2), ta).await.unwrap().unwrap().unwrap();
    assert_eq!(String::from_utf8(body_a).unwrap(), "released");

    // 3. Continuation quota overflow (> max_queued_continuations_per_project=2) must NOT
    // bypass FairPool into event_queue without a lease; it fails the overflowing invocation
    // cleanly while leaving neighbors healthy.
    const STORM_JS: &str = r#"
export default {
  async fetch(_req, env) {
    const ops = [];
    for (let i = 0; i < 12; i++) ops.push(env.SECRETS.get("k" + i));
    await Promise.all(ops);
    return new Response("storm-ok");
  }
};
"#;
    let storm_mod = esm("prj:storm:main", STORM_JS);
    let storm_res = timeout(Duration::from_secs(2), async {
        engine
            .invoke(
                InvocationRequest::new(storm_mod, HttpRequest::get("https://storm.invalid/"))
                    .with_grant(project_grant("storm-proj")),
                MockHostOps::new(),
            )
            .await?
            .into_buffered()
            .await
    })
    .await
    .expect("continuation storm timed out");
    assert!(
        matches!(storm_res, Err(EngineError::EngineUnavailable(_))),
        "continuation storm must fail cleanly instead of bypassing FairPool quota: {storm_res:?}"
    );

    // Neighbor project stays healthy immediately after the quota-exceeding invocation fails.
    let (ok_body, _) = timeout(
        Duration::from_secs(2),
        invoke_ok(
            &engine,
            &esm("prj:healthy:main", CPU_SPIN_JS),
            "https://healthy.invalid/?iters=500",
            project_grant("healthy-proj"),
            Priority::Normal,
            MockHostOps::new(),
        ),
    )
    .await
    .expect("neighbor stalled after continuation quota overflow")
    .unwrap();
    assert!(!ok_body.is_empty());

    engine.shutdown().await;
}

#[tokio::test]
async fn wait_until_at_max_total_does_not_drain_fair_pool_into_local_pending() {
    // 1 System lane + 2 Project lanes, max_concurrent_per_thread=1 -> max_total = 128.
    // Fill lane A's `active` map with 128 background `ctx.waitUntil(...)` invocations
    // (foreground == 0, active.len() == 128). A fresh shared invocation of the SAME project
    // must NOT be popped by lane A into its local `pending` queue behind the 128 waitUntil
    // tasks; it must remain in FairPool and run immediately on open lane B!
    let engine = Arc::new(
        V8Engine::with_fair_scheduling(
            V8EngineConfig {
                worker_threads: 3,
                max_cached_contexts_per_thread: 8,
                max_concurrent_per_thread: 1,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
            FairQueueConfig {
                max_queued_continuations: 512,
                max_queued_continuations_per_project: 256,
                ..FairQueueConfig::default()
            },
        )
        .unwrap(),
    );

    const WAIT_UNTIL_JS: &str = r#"
export default {
  fetch(_req, env, ctx) {
    ctx.waitUntil(env.SECRETS.get("BG"));
    return new Response("fg-done");
  }
};
"#;
    let wu_mod = esm("prj:wu:main", WAIT_UNTIL_JS);
    let blocker_mod = esm("prj:wu:blocker", BLOCK_ON_HOST_JS);
    let fast_mod = esm("prj:wu:fast", CPU_SPIN_JS);
    let blocker_host = Arc::new(HoldHost::default());
    let hold_host = Arc::new(HoldHost::default());

    // Pin lane B with a held request of another project so all 128 `waitUntil` calls
    // land deterministically on lane A (reaching `active.len() == max_total == 128`).
    let eb = engine.clone();
    let bm = blocker_mod.clone();
    let bh = blocker_host.clone();
    let blocker_task = tokio::spawn(async move {
        invoke_ok(
            &eb,
            &bm,
            "https://blocker.invalid/",
            project_grant("blocker-proj"),
            Priority::Normal,
            bh,
        )
        .await
    });
    timeout(Duration::from_secs(2), blocker_host.started.cancelled())
        .await
        .expect("blocker did not occupy lane B");

    // Submit 128 fast foreground responses whose waitUntil HostOps stay pending on lane A.
    let mut completions = Vec::with_capacity(128);
    for i in 0..128 {
        let req = InvocationRequest::new(
            wu_mod.clone(),
            HttpRequest::get(format!("https://wu.invalid/{i}")),
        )
        .with_grant(project_grant("wu-proj"));
        let resp = timeout(
            Duration::from_secs(3),
            engine.invoke(req, hold_host.clone()),
        )
        .await
        .expect("waitUntil foreground timed out")
        .unwrap();
        assert_eq!(resp.head.status, 200);
        completions.push(resp.completion);
    }

    // Now lane A has active.len() == 128 (max_total) with foreground == 0, while lane B
    // is still held by `blocker-proj`. Submit the 129th `wu-proj` call: lane A gets woken
    // (same compat key) and polls FairPool, so if `pinned_only` were false it would swallow
    // this shared turn into lane A's local `pending` behind the 128 held waitUntil tasks.
    let e_fast = engine.clone();
    let fm = fast_mod.clone();
    let call_129 = tokio::spawn(async move {
        invoke_ok(
            &e_fast,
            &fm,
            "https://wu.invalid/fast?iters=500",
            project_grant("wu-proj"),
            Priority::Normal,
            MockHostOps::new(),
        )
        .await
    });
    tokio::time::sleep(Duration::from_millis(30)).await;

    // Release ONLY lane B's blocker (keep all 128 waitUntil tasks on lane A held!):
    // because call 129 stayed in FairPool instead of draining into lane A's local `pending`,
    // newly-opened lane B picks it up and completes it immediately!
    blocker_host.release.cancel();
    assert_eq!(
        timeout(Duration::from_secs(2), blocker_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .0,
        "released"
    );
    let (fast_body, _) = timeout(Duration::from_secs(2), call_129)
        .await
        .expect("shared invoke was swallowed into full waitUntil lane's local pending")
        .unwrap()
        .unwrap();
    assert!(!fast_body.is_empty());

    // Release all 128 waitUntil HostOps and verify every background completion finishes cleanly.
    hold_host.release.cancel();
    for comp in completions {
        let stats = timeout(Duration::from_secs(3), comp)
            .await
            .expect("waitUntil completion timed out")
            .unwrap()
            .unwrap();
        assert_eq!(stats.wait_until_count, 1);
    }

    engine.shutdown().await;
}
