#![cfg(feature = "v8")]

use mosetta_engine_v8::{V8Engine, V8EngineConfig, V8EngineOptions};
use mosetta_host_api::{
    BoxFuture, CallScope, EngineError, ExecutionLimits, GrantSpec, HostOpRequest, HostOpResponse,
    HostOps, HttpRequest, InvocationGrant, InvocationRequest, JsEngine, MockHostOps, ModuleGraph,
    ResponseBody,
};
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::Barrier;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

const SSE_HOLD_JS: &str = r#"
export default {
  fetch(_req, env) {
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(enc.encode("data: open\n\n"));
        await env.SECRETS.get("HOLD_SSE");
        controller.enqueue(enc.encode("data: closed\n\n"));
        controller.close();
      },
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream" },
    });
  },
};
"#;

/// Cold module with non-trivial top-level module evaluation so concurrent burst arrivals
/// observe `in_flight > 0` while `active_project` is still `None` during startup.
const COLD_GET_JS: &str = r#"
let boot = 0;
for (let i = 0; i < 600000; i++) {
  boot = (boot + ((i * 2654435761) >>> 0)) >>> 0;
}
export default {
  fetch() {
    return new Response(`b-ok:${boot}`);
  },
};
"#;

/// Cold streaming module: runs heavy startup evaluation, returns an open SSE body immediately,
/// and stays active until the client cancels the stream or the host releases the op.
const COLD_STREAM_JS: &str = r#"
let boot = 0;
for (let i = 0; i < 600000; i++) {
  boot = (boot + ((i * 2654435761) >>> 0)) >>> 0;
}
export default {
  fetch(_req, env) {
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(enc.encode(`data: b-stream:${boot}\n\n`));
        await env.SECRETS.get("HOLD_B_STREAM");
        controller.close();
      },
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream" },
    });
  },
};
"#;

const HOLD_HOST_JS: &str = r#"
export default {
  async fetch(_req, env) {
    await env.SECRETS.get("HOLD");
    return new Response("released");
  },
};
"#;

#[derive(Default)]
struct HoldHost {
    started: CancellationToken,
    release: CancellationToken,
    active_ops: AtomicUsize,
}

struct ActiveOpGuard<'a>(&'a AtomicUsize);

impl Drop for ActiveOpGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

impl HostOps for HoldHost {
    fn invoke<'a>(
        &'a self,
        _grant: &'a InvocationGrant,
        _op: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        Box::pin(async move {
            self.active_ops.fetch_add(1, Ordering::AcqRel);
            let _guard = ActiveOpGuard(&self.active_ops);
            self.started.cancel();
            self.release.cancelled().await;
            Ok(HostOpResponse::Json(serde_json::json!("ok")))
        })
    }
}

fn esm(id: &str, code: &str) -> Arc<ModuleGraph> {
    Arc::new(ModuleGraph::single_esm(id, 1, "index.mjs", code))
}

fn project_grant(project_id: &str) -> Arc<InvocationGrant> {
    InvocationGrant::for_project(project_id, 16)
}

/// Find distinct module IDs whose `DefaultHasher % bucket_count` cover every bucket `0..bucket_count`.
fn module_ids_for_all_buckets(prefix: &str, bucket_count: usize) -> Vec<String> {
    let mut found: Vec<Option<String>> = vec![None; bucket_count];
    let mut seq = 0usize;
    while found.iter().any(Option::is_none) {
        let candidate = format!("{prefix}:{seq}");
        let mut h = std::collections::hash_map::DefaultHasher::new();
        candidate.hash(&mut h);
        let bucket = (h.finish() as usize) % bucket_count;
        if found[bucket].is_none() {
            found[bucket] = Some(candidate);
        }
        seq += 1;
    }
    found.into_iter().map(Option::unwrap).collect()
}

#[tokio::test]
async fn legacy_sse_a_does_not_stall_concurrent_cold_burst_of_b() {
    // Legacy V8 pool: 4 workers, 1 system lane + 3 project lanes (default non-fair mode).
    let engine = Arc::new(
        V8Engine::with_options(
            V8EngineConfig {
                worker_threads: 4,
                max_cached_contexts_per_thread: 16,
                max_concurrent_per_thread: 8,
            },
            V8EngineOptions {
                system_threads: Some(1),
                ..Default::default()
            },
        )
        .unwrap(),
    );

    let sse_mod = esm("prj:a:sse", SSE_HOLD_JS);
    let sse_host = Arc::new(HoldHost::default());
    let mut sse_req =
        InvocationRequest::new(sse_mod, HttpRequest::get("https://a.invalid/events"))
            .with_grant(project_grant("proj-a"));
    sse_req.limits = ExecutionLimits {
        wall_timeout_ms: 15_000,
        request_cpu_ms: 2_000,
        startup_cpu_ms: 2_000,
        ..ExecutionLimits::default()
    };

    // Start long-lived SSE stream for project A and wait until its lane is actively bound to A.
    let sse_resp = timeout(
        Duration::from_secs(2),
        engine.invoke(sse_req, sse_host.clone()),
    )
    .await
    .expect("SSE A invoke timed out")
    .unwrap();
    assert_eq!(sse_resp.head.status, 200);
    let mut sse_stream = match sse_resp.body {
        ResponseBody::Stream(s) => s,
        other => panic!("expected streaming SSE response, got {other:?}"),
    };
    let first_chunk = timeout(Duration::from_secs(2), sse_stream.next_chunk())
        .await
        .expect("SSE A first chunk timed out")
        .expect("SSE A ended prematurely")
        .unwrap();
    assert_eq!(String::from_utf8(first_chunk).unwrap(), "data: open\n\n");
    timeout(Duration::from_secs(2), sse_host.started.cancelled())
        .await
        .expect("SSE A did not enter hold HostOp");

    // 1. Buffered waves: pick 3 cold module IDs explicitly covering all 3 project-lane hash
    //    buckets (0, 1, 2) so one wave is guaranteed to collide with SSE A's preferred lane.
    //    Before PM-0185, 2 of 8 requests landed behind SSE A because `active_project` is `None`
    //    while the other 2 lanes are still starting up with `in_flight > 0`.
    let mock_host = MockHostOps::new();
    for (wave, mod_id) in module_ids_for_all_buckets("prj:b:cold", 3)
        .into_iter()
        .enumerate()
    {
        let cold_mod = esm(&mod_id, COLD_GET_JS);
        let project_id = format!("proj-b-{wave}");
        let barrier = Arc::new(Barrier::new(8));
        let started = Instant::now();
        let mut handles = Vec::with_capacity(8);
        for i in 0..8usize {
            let eng = engine.clone();
            let m = cold_mod.clone();
            let pid = project_id.clone();
            let h = mock_host.clone();
            let b = barrier.clone();
            handles.push(tokio::spawn(async move {
                b.wait().await;
                let mut req = InvocationRequest::new(
                    m,
                    HttpRequest::get(format!("https://{pid}.invalid/{i}")),
                )
                .with_grant(project_grant(&pid));
                req.limits = ExecutionLimits {
                    wall_timeout_ms: 10_000,
                    request_cpu_ms: 2_000,
                    startup_cpu_ms: 2_000,
                    ..ExecutionLimits::default()
                };
                let (head, body, _) = eng.invoke(req, h).await?.into_buffered().await?;
                assert_eq!(head.status, 200);
                Ok::<String, EngineError>(String::from_utf8(body).unwrap())
            }));
        }

        for (i, handle) in handles.into_iter().enumerate() {
            let body = timeout(Duration::from_secs(2), handle)
                .await
                .unwrap_or_else(|_| {
                    panic!(
                        "wave {wave} GET #{i} stalled behind foreign SSE A ({}ms elapsed)",
                        started.elapsed().as_millis()
                    )
                })
                .unwrap()
                .unwrap();
            assert!(body.starts_with("b-ok:"), "unexpected body: {body}");
        }
    }

    // 2. Streaming wave: 8 simultaneous cold streaming GETs for project B while SSE A stays open.
    //    Hold all 8 streaming bodies open concurrently until all 8 response headers (and initial
    //    chunks) are collected, then cancel all 8 streams and verify full lane release.
    let stream_b_mod = esm("prj:b:stream-cold", COLD_STREAM_JS);
    let stream_b_host = Arc::new(HoldHost::default());
    let stream_barrier = Arc::new(Barrier::new(8));
    let stream_started = Instant::now();
    let mut invoke_handles = Vec::with_capacity(8);
    for i in 0..8usize {
        let eng = engine.clone();
        let m = stream_b_mod.clone();
        let h = stream_b_host.clone();
        let b = stream_barrier.clone();
        invoke_handles.push(tokio::spawn(async move {
            b.wait().await;
            let mut req = InvocationRequest::new(
                m,
                HttpRequest::get(format!("https://b-stream.invalid/{i}")),
            )
            .with_grant(project_grant("proj-b-stream"));
            req.limits = ExecutionLimits {
                wall_timeout_ms: 15_000,
                request_cpu_ms: 2_000,
                startup_cpu_ms: 2_000,
                ..ExecutionLimits::default()
            };
            eng.invoke(req, h).await
        }));
    }

    let mut held_streams = Vec::with_capacity(8);
    let mut stream_completions = Vec::with_capacity(8);
    for (i, handle) in invoke_handles.into_iter().enumerate() {
        let resp = timeout(Duration::from_secs(2), handle)
            .await
            .unwrap_or_else(|_| {
                panic!(
                    "streaming B #{i} stalled behind foreign SSE A before headers ({}ms elapsed)",
                    stream_started.elapsed().as_millis()
                )
            })
            .unwrap()
            .unwrap();
        assert_eq!(resp.head.status, 200);
        let stream = match resp.body {
            ResponseBody::Stream(s) => s,
            other => panic!("expected streaming body for B #{i}, got {other:?}"),
        };
        held_streams.push(stream);
        stream_completions.push(resp.completion);
    }

    // Read the first chunk from every held stream while all 8 streams remain open simultaneously.
    for (i, stream) in held_streams.iter_mut().enumerate() {
        let chunk = timeout(Duration::from_secs(2), stream.next_chunk())
            .await
            .unwrap_or_else(|_| panic!("streaming B #{i} first chunk timed out"))
            .unwrap_or_else(|| panic!("streaming B #{i} closed before first chunk"))
            .unwrap();
        let text = String::from_utf8(chunk).unwrap();
        assert!(
            text.starts_with("data: b-stream:"),
            "unexpected stream B #{i} chunk: {text}"
        );
    }

    // Cancel all 8 streaming B responses by dropping their BodyStreams, then verify all 8
    // completions terminate, all pending HostOps are released, and another project runs freely.
    drop(held_streams);
    for (i, comp) in stream_completions.into_iter().enumerate() {
        let res = timeout(Duration::from_secs(2), comp)
            .await
            .unwrap_or_else(|_| panic!("cancelled streaming B #{i} did not finish"))
            .expect("worker dropped completion channel");
        assert!(
            res.is_err(),
            "expected cancelled streaming B #{i} completion error, got {res:?}"
        );
    }
    timeout(Duration::from_secs(2), async {
        while stream_b_host.active_ops.load(Ordering::Acquire) != 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("cancelled streaming B left dangling HostOps");

    // Verify freed lanes accept a fresh project immediately while SSE A is still alive.
    let probe_mod = esm("prj:c:probe", COLD_GET_JS);
    let (probe_head, probe_body, _) = timeout(Duration::from_secs(2), async {
        engine
            .invoke(
                InvocationRequest::new(probe_mod, HttpRequest::get("https://c.invalid/probe"))
                    .with_grant(project_grant("proj-c")),
                mock_host.clone(),
            )
            .await?
            .into_buffered()
            .await
    })
    .await
    .expect("probe after streaming B cancellation stalled")
    .unwrap();
    assert_eq!(probe_head.status, 200);
    assert!(String::from_utf8(probe_body).unwrap().starts_with("b-ok:"));

    // Release SSE A only AFTER all buffered and streaming B waves completed and cleaned up.
    sse_host.release.cancel();
    let second_chunk = timeout(Duration::from_secs(2), sse_stream.next_chunk())
        .await
        .expect("SSE A closing chunk timed out")
        .expect("SSE A missing closing chunk")
        .unwrap();
    assert_eq!(String::from_utf8(second_chunk).unwrap(), "data: closed\n\n");
    assert!(sse_stream.next_chunk().await.is_none());
    let _ = timeout(Duration::from_secs(2), sse_resp.completion)
        .await
        .expect("SSE A completion timed out")
        .unwrap()
        .unwrap();

    engine.shutdown().await;
}

#[tokio::test]
async fn legacy_dynamic_split_preserves_nested_anchor_routing() {
    // Dynamic split (system_threads = Some(0)): middle lanes are shared, lane 0 is the
    // system anchor and lane n-1 is the project anchor. Nested calls must still route
    // safely via their anchor without deadlocking behind suspended parents.
    let engine = Arc::new(
        V8Engine::with_options(
            V8EngineConfig {
                worker_threads: 4,
                max_cached_contexts_per_thread: 8,
                max_concurrent_per_thread: 2,
            },
            V8EngineOptions {
                system_threads: Some(0),
                ..Default::default()
            },
        )
        .unwrap(),
    );

    let hold_mod = esm("prj:dyn:hold", HOLD_HOST_JS);
    let fast_sys = esm("sys:dyn:nested", COLD_GET_JS);
    let fast_proj = esm("prj:dyn:nested", COLD_GET_JS);

    // Occupy project lanes with held invocations of another project.
    let h1 = Arc::new(HoldHost::default());
    let h2 = Arc::new(HoldHost::default());
    let e1 = engine.clone();
    let e2 = engine.clone();
    let m1 = hold_mod.clone();
    let m2 = hold_mod.clone();
    let h1c = h1.clone();
    let h2c = h2.clone();
    let t1 = tokio::spawn(async move {
        e1.invoke(
            InvocationRequest::new(m1, HttpRequest::get("https://p1.invalid/"))
                .with_grant(project_grant("hold-1")),
            h1c,
        )
        .await?
        .into_buffered()
        .await
    });
    let t2 = tokio::spawn(async move {
        e2.invoke(
            InvocationRequest::new(m2, HttpRequest::get("https://p2.invalid/"))
                .with_grant(project_grant("hold-2")),
            h2c,
        )
        .await?
        .into_buffered()
        .await
    });
    timeout(Duration::from_secs(2), h1.started.cancelled())
        .await
        .unwrap();
    timeout(Duration::from_secs(2), h2.started.cancelled())
        .await
        .unwrap();

    // Nested system call routes cleanly via system anchor (lane 0) even under project load.
    let nested_sys_grant = InvocationGrant::scoped(
        GrantSpec {
            project_id: "sys".into(),
            ..Default::default()
        },
        CallScope {
            system: true,
            depth: 1,
            has_project_ancestor: true,
            ..Default::default()
        },
    );
    let (head_s, body_s, _) = timeout(Duration::from_secs(2), async {
        engine
            .invoke(
                InvocationRequest::new(fast_sys, HttpRequest::get("https://sys.invalid/"))
                    .with_grant(nested_sys_grant),
                MockHostOps::new(),
            )
            .await?
            .into_buffered()
            .await
    })
    .await
    .expect("nested system call stalled in dynamic split")
    .unwrap();
    assert_eq!(head_s.status, 200);
    assert!(String::from_utf8(body_s).unwrap().starts_with("b-ok:"));

    // Nested project call routes cleanly when an idle/compatible lane exists.
    let nested_proj_grant = InvocationGrant::scoped(
        GrantSpec {
            project_id: "nested-proj".into(),
            ..Default::default()
        },
        CallScope {
            system: false,
            depth: 1,
            has_project_ancestor: true,
            ..Default::default()
        },
    );
    let (head_p, body_p, _) = timeout(Duration::from_secs(2), async {
        engine
            .invoke(
                InvocationRequest::new(fast_proj, HttpRequest::get("https://np.invalid/"))
                    .with_grant(nested_proj_grant),
                MockHostOps::new(),
            )
            .await?
            .into_buffered()
            .await
    })
    .await
    .expect("nested project call stalled in dynamic split")
    .unwrap();
    assert_eq!(head_p.status, 200);
    assert!(String::from_utf8(body_p).unwrap().starts_with("b-ok:"));

    h1.release.cancel();
    h2.release.cancel();
    t1.await.unwrap().unwrap();
    t2.await.unwrap().unwrap();
    engine.shutdown().await;
}
