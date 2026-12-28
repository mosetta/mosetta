#![cfg(feature = "v8")]

#[path = "child_pool/pool.rs"]
mod pool;
#[path = "child_pool/wasm.rs"]
mod wasm;

use mosetta_engine_v8::{V8Engine, V8EngineConfig, V8EngineOptions};
use mosetta_host_api::{
    CallScope, ContextPolicy, EngineError, GrantSpec, HostOpRequest, HostOpResponse, HostOps,
    HttpRequest, HttpResponseHead, InvocationGrant, InvocationRequest, InvocationStats, JsEngine,
    MockHostOps, ModuleEntry, ModuleGraph,
};
use pool::{ChildPool, ChildPoolConfig, RESERVED_CHILD_TARGET, VerifiedChildTarget};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::time::timeout;
use wasm::{
    EXPECTED_RESIZE_SHA256, HALF_INPUT_BYTES, HALF_OUTPUT_BYTES, INPUT_BYTES, OUTPUT_BYTES,
    OUTPUT_HEIGHT, OUTPUT_WIDTH, build_resize_wasm, synthetic_rgb_128x96,
};

fn parent_engine(project_threads: usize) -> Arc<V8Engine> {
    let slots = project_threads.max(1);
    let (worker_threads, system_threads) = if slots == 1 { (1, None) } else { (slots + 1, Some(0)) };
    Arc::new(
        V8Engine::with_options(
            V8EngineConfig {
                worker_threads,
                max_cached_contexts_per_thread: 4,
                max_concurrent_per_thread: 4,
            },
            V8EngineOptions { system_threads, ..Default::default() },
        )
        .unwrap(),
    )
}

fn make_pool(threads: usize, max_payload: usize, max_in_flight: usize, cpu_ms: u64) -> Arc<ChildPool> {
    ChildPool::new(ChildPoolConfig {
        physical_threads: threads,
        max_children_per_project: 1,
        max_children_per_parent: 1,
        max_payload_bytes: max_payload,
        max_in_flight_bytes: max_in_flight,
        child_cpu_ms: cpu_ms,
    })
    .unwrap()
}

fn parent_grant(project: &str, inv_id: &str, deadline: Option<Instant>) -> Arc<InvocationGrant> {
    InvocationGrant::scoped(
        GrantSpec {
            invocation_id: inv_id.into(),
            project_id: project.into(),
            db_namespace: format!("app_{project}"),
            default_bucket: "code".into(),
            max_subrequests: 16,
            allow_outbound_fetch: false,
            allowed_bindings: vec!["INVOKE".into()],
        },
        CallScope {
            initiator_project_id: Some(Arc::from(project)),
            deadline,
            ..Default::default()
        },
    )
}

const CHILD_CLIENT_JS: &str = r#"
export async function reserve(env, bytes, extra = {}, version = '1') {
  const res = await env.INVOKE.fetch('https://child.invalid/reserve', {
    method: 'POST',
    headers: { 'x-mosetta-target-worker': 'child', 'x-mosetta-target-version': version, 'x-child-bytes': String(bytes), ...extra },
  });
  return { status: res.status, text: await res.text(), id: res.headers.get('x-child-reservation') };
}
export function run(env, id, body, extra = {}, version = '1') {
  return env.INVOKE.fetch('https://child.invalid/run', {
    method: 'POST',
    headers: { 'x-mosetta-target-worker': 'child', 'x-mosetta-target-version': version, 'x-child-reservation': id, ...extra },
    body,
  });
}
"#;

fn verified_graph(
    id: &str,
    version: u64,
    parent_src: &str,
    child_src: &str,
) -> (Arc<ModuleGraph>, VerifiedChildTarget) {
    let mut modules = BTreeMap::new();
    modules.insert("parent.mjs".into(), ModuleEntry::esm(parent_src));
    modules.insert("child.mjs".into(), ModuleEntry::esm(child_src));
    modules.insert("child_client.mjs".into(), ModuleEntry::esm(CHILD_CLIENT_JS));
    modules.insert("resize.wasm".into(), ModuleEntry::wasm(build_resize_wasm()));
    let mut graph = ModuleGraph::multi_esm(id, version, "parent.mjs", modules);
    graph.bindings = vec!["INVOKE".into()];
    let target = VerifiedChildTarget::from_parent_graph(&graph, "child.mjs").unwrap();
    (Arc::new(graph), target)
}

async fn invoke_buf(
    engine: &V8Engine,
    graph: &Arc<ModuleGraph>,
    http: HttpRequest,
    grant: Arc<InvocationGrant>,
    host: Arc<dyn HostOps>,
    policy: ContextPolicy,
    cpu_ms: Option<u64>,
) -> Result<(HttpResponseHead, Vec<u8>, InvocationStats), EngineError> {
    let mut req = InvocationRequest::new(graph.clone(), http).with_grant(grant);
    req.limits.context_policy = policy;
    if let Some(cpu) = cpu_ms {
        req.limits.request_cpu_ms = cpu;
    }
    engine.invoke(req, host).await?.into_buffered().await
}

async fn get_text(
    engine: &V8Engine,
    app: &(Arc<ModuleGraph>, VerifiedChildTarget),
    pool: &Arc<ChildPool>,
    project: &str,
    inv_id: &str,
    url: &str,
    policy: ContextPolicy,
) -> Result<(String, InvocationStats), EngineError> {
    let grant = parent_grant(project, inv_id, Some(Instant::now() + Duration::from_secs(3)));
    let host = pool.host_ops_for_parent(app.1.clone(), inv_id);
    let (_, body, stats) = invoke_buf(engine, &app.0, HttpRequest::get(url), grant, host, policy, None).await?;
    Ok((String::from_utf8(body).unwrap(), stats))
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

const RESIZE_PARENT_JS: &str = r#"
import resizeWasm from './resize.wasm';
import { reserve, run } from './child_client.mjs';
const SRC = 131072, DST = 196608, HALF_IN = 18432, HALF_OUT = 4608;
export default {
  async fetch(req, env) {
    globalThis.role = 'parent';
    const raw = await req.bytes();
    const repeats = Math.max(1, Number(req.headers.get('x-repeats') || '1'));
    if (new URL(req.url).pathname === '/single') {
      const mem = new WebAssembly.Memory({ initial: 4, maximum: 4 });
      new Uint8Array(mem.buffer, SRC, HALF_IN * 2).set(raw);
      const { resize } = new WebAssembly.Instance(resizeWasm, { env: { memory: mem } }).exports;
      for (let i = 0; i < repeats; i++) resize(0, 48);
      return new Response(new Uint8Array(mem.buffer, DST, HALF_OUT * 2).slice(), { status: 200 });
    }
    const bottomBuf = new ArrayBuffer(HALF_IN);
    new Uint8Array(bottomBuf).set(raw.subarray(HALF_IN, HALF_IN * 2));
    const slot = await reserve(env, bottomBuf.byteLength);
    if (slot.status !== 200) {
      return new Response(`rejected:${slot.status}:${slot.text}:detached=${bottomBuf.detached}`, { status: slot.status });
    }
    if (bottomBuf.detached) throw new Error('detached before transfer');
    const moved = bottomBuf.transfer();
    if (!bottomBuf.detached || moved.byteLength !== HALF_IN) throw new Error('transfer failed');
    const childPromise = run(env, slot.id, new Uint8Array(moved), { 'x-child-repeats': String(repeats) });
    // Flush env.INVOKE.fetch's `await req.bytes()` microtask and yield one turn so the parent
    // event loop drains StartHostOp to the child OS thread before parent Wasm runs.
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));

    const mem = new WebAssembly.Memory({ initial: 4, maximum: 4 });
    new Uint8Array(mem.buffer, SRC, HALF_IN).set(raw.subarray(0, HALF_IN));
    const { resize } = new WebAssembly.Instance(resizeWasm, { env: { memory: mem } }).exports;
    for (let i = 0; i < repeats; i++) resize(0, 24);
    const topHalf = new Uint8Array(mem.buffer, DST, HALF_OUT).slice();

    const childRes = await childPromise;
    if (childRes.status !== 200) return new Response(`child-error:${childRes.status}`, { status: 500 });
    const bottomHalf = await childRes.bytes();
    if (bottomHalf.byteLength !== HALF_OUT || globalThis.role !== 'parent') throw new Error('bad child result');
    const combined = new Uint8Array(HALF_OUT * 2);
    combined.set(topHalf, 0);
    combined.set(bottomHalf, HALF_OUT);
    return new Response(combined, { status: 200, headers: { 'x-child-role-check': childRes.headers.get('x-child-role-check') || '' } });
  },
};
"#;

const RESIZE_CHILD_JS: &str = r#"
import resizeWasm from './resize.wasm';
const SRC = 131072, DST = 196608, HALF_IN = 18432, HALF_OUT = 4608;
export default {
  async fetch(req, env) {
    if (globalThis.role !== undefined || globalThis.tenantSecret !== undefined) return new Response('leaked-global', { status: 500 });
    globalThis.role = 'child';
    if (env && Object.keys(env).length > 0) return new Response('unexpected-env', { status: 500 });
    const repeats = Math.max(1, Number(req.headers.get('x-child-repeats') || '1'));
    const mem = new WebAssembly.Memory({ initial: 4, maximum: 4 });
    new Uint8Array(mem.buffer, SRC + HALF_IN, HALF_IN).set(await req.bytes());
    const { resize } = new WebAssembly.Instance(resizeWasm, { env: { memory: mem } }).exports;
    for (let i = 0; i < repeats; i++) resize(24, 48);
    return new Response(new Uint8Array(mem.buffer, DST + HALF_OUT, HALF_OUT).slice(), {
      status: 200,
      headers: { 'x-child-role-check': 'isolated-child' },
    });
  },
};
"#;

#[tokio::test]
async fn composite_real_wasm_rgb_resize_matches_reference_sha256_and_isolates_globals() {
    let parents = parent_engine(1);
    let pool = make_pool(1, 32 * 1024, 64 * 1024, 500);
    let (graph, target) = verified_graph("prj:img:resize", 1, RESIZE_PARENT_JS, RESIZE_CHILD_JS);
    let input = synthetic_rgb_128x96();
    assert_eq!((input.len(), HALF_INPUT_BYTES, HALF_OUTPUT_BYTES), (INPUT_BYTES, 18_432, 4_608));

    for run_idx in 1..=2u64 {
        let inv_id = format!("inv-resize-{run_idx}");
        let grant = parent_grant("proj-img", &inv_id, Some(Instant::now() + Duration::from_secs(3)));
        let (head, body, _) = invoke_buf(
            &parents, &graph,
            HttpRequest::post("https://worker.invalid/resize", input.clone()),
            grant, pool.host_ops_for_parent(target.clone(), &inv_id),
            ContextPolicy::Reusable, None,
        ).await.unwrap();
        assert_eq!(head.status, 200);
        assert_eq!(head.header("x-child-role-check"), Some("isolated-child"));
        assert_eq!(body.len(), OUTPUT_BYTES);
        for y in 0..OUTPUT_HEIGHT {
            for x in 0..OUTPUT_WIDTH {
                let off = (y * OUTPUT_WIDTH + x) * 3;
                assert_eq!(&body[off..off + 3], &[x as u8, y as u8, 77u8]);
            }
        }
        assert_eq!(sha256_hex(&body), EXPECTED_RESIZE_SHA256);
    }

    pool.wait_until_drained(Duration::from_secs(1)).await;
    let snap = pool.snapshot();
    assert_eq!((snap.completed_runs, snap.active_total, snap.active_bytes, snap.pending_reservations), (2, 0, 0, 0));
    assert_eq!(pool.engine_stats().total_invocations, 2);
    pool.shutdown().await;
    parents.shutdown().await;
}

#[tokio::test]
async fn capacity_quota_and_policy_reject_immediately_before_detach() {
    let bad = ModuleGraph::single_esm("prj:bad", 1, "parent.mjs", "export default {}");
    assert!(matches!(VerifiedChildTarget::from_parent_graph(&bad, "missing.mjs"), Err(EngineError::CapabilityRevoked { .. })));

    let parents = parent_engine(2);
    let pool = make_pool(1, 1024, 1024, 500);
    const POLICY_PARENT_JS: &str = r#"
    import { reserve, run } from './child_client.mjs';
    export default {
      async fetch(req, env) {
        const p = new URL(req.url).pathname;
        if (p === '/hold-and-second') {
          const b1 = new ArrayBuffer(128);
          const r1 = await reserve(env, b1.byteLength);
          const first = run(env, r1.id, new Uint8Array(b1.transfer()), { 'x-child-mode': 'sleep-80' });
          const b2 = new ArrayBuffer(64); new Uint8Array(b2).fill(42);
          const r2 = await reserve(env, b2.byteLength);
          if (b2.detached || new Uint8Array(b2)[0] !== 42) return new Response('b2-corrupted', { status: 500 });
          const firstRes = await first;
          return new Response(`${r2.status}:${r2.text}:${firstRes.status}:detached=${b2.detached}`);
        }
        if (p === '/oversize-and-policy') {
          const big = new ArrayBuffer(2048); new Uint8Array(big).fill(9);
          const over = await reserve(env, big.byteLength);
          if (big.detached || new Uint8Array(big)[0] !== 9) return new Response('big-corrupted', { status: 500 });
          let entryDenied = false, verDenied = false, smuggleDenied = false;
          try { await reserve(env, 16, { 'x-child-entry': 'https://evil.invalid/x.js' }); } catch { entryDenied = true; }
          try { await reserve(env, 16, {}, '2'); } catch { verDenied = true; }
          const rSmall = await reserve(env, 16);
          try { await run(env, rSmall.id, new Uint8Array(128)); } catch { smuggleDenied = true; }
          return new Response(`${over.status}:${over.text}:detached=${big.detached}:entry=${entryDenied}:ver=${verDenied}:smuggle=${smuggleDenied}`);
        }
        const buf = new ArrayBuffer(64); new Uint8Array(buf).fill(55);
        const r = await reserve(env, buf.byteLength);
        return new Response(`${r.status}:${r.text}:detached=${buf.detached}:first=${new Uint8Array(buf)[0]}`);
      },
    };
    "#;
    const SLEEP_CHILD_JS: &str = r#"
    export default {
      async fetch(req) {
        const bytes = await req.bytes();
        if (req.headers.get('x-child-mode') === 'sleep-80') await new Promise((r) => setTimeout(r, 80));
        return new Response(bytes, { status: 200 });
      },
    };
    "#;
    let app = verified_graph("prj:policy", 1, POLICY_PARENT_JS, SLEEP_CHILD_JS);
    let iso = ContextPolicy::Isolated;

    assert_eq!(get_text(&parents, &app, &pool, "proj-p", "inv-p1", "https://w.invalid/hold-and-second", iso).await.unwrap().0, "429:parent_child_limit:200:detached=false");
    assert_eq!(get_text(&parents, &app, &pool, "proj-p", "inv-p2", "https://w.invalid/oversize-and-policy", iso).await.unwrap().0, "413:bytes_quota_exceeded:detached=false:entry=true:ver=true:smuggle=true");
    pool.wait_until_drained(Duration::from_secs(1)).await;

    let (p_bg, app_bg, pool_bg) = (parents.clone(), app.clone(), pool.clone());
    let busy = tokio::spawn(async move {
        get_text(&p_bg, &app_bg, &pool_bg, "proj-a", "inv-hold", "https://w.invalid/hold-and-second", iso).await.unwrap()
    });
    pool.wait_until_running(1, Duration::from_secs(2)).await;
    assert_eq!(get_text(&parents, &app, &pool, "proj-b", "inv-b", "https://w.invalid/try-once", iso).await.unwrap().0, "503:pool_saturated:detached=false:first=55");

    let _ = busy.await.unwrap();
    pool.wait_until_drained(Duration::from_secs(2)).await;
    let snap = pool.snapshot();
    assert_eq!((snap.active_total, snap.active_bytes, snap.pending_reservations), (0, 0, 0));
    assert!(snap.rejected_capacity >= 2 && snap.rejected_bytes >= 2 && snap.rejected_policy >= 2);
    pool.shutdown().await;
    parents.shutdown().await;
}

#[tokio::test]
async fn reusable_parent_releases_failed_reserve_and_retains_no_child_refs() {
    let parents = parent_engine(1);
    let pool = make_pool(1, 4096, 4096, 500);
    const REUSABLE_PARENT_JS: &str = r#"
    import { reserve, run } from './child_client.mjs';
    let savedFailedId, savedDoneId, savedOrigBuf;
    export default {
      async fetch(req, env) {
        const p = new URL(req.url).pathname;
        if (p === '/fail-after-reserve') {
          savedFailedId = (await reserve(env, 32)).id;
          throw new Error('fail-before-run');
        }
        if (p === '/replay-failed') {
          let denied = false;
          try { await run(env, savedFailedId, new Uint8Array(32)); } catch { denied = true; }
          return new Response('failed-replay-denied=' + denied);
        }
        if (p === '/complete-and-save') {
          const buf = new ArrayBuffer(16); new Uint8Array(buf).fill(3); savedOrigBuf = buf;
          const r = await reserve(env, buf.byteLength); savedDoneId = r.id;
          const res = await run(env, r.id, new Uint8Array(buf.transfer()));
          return new Response(await res.text(), { status: res.status });
        }
        let replayDenied = false;
        try { await run(env, savedDoneId, new Uint8Array(16)); } catch { replayDenied = true; }
        const detachedOk = savedOrigBuf.detached === true && savedOrigBuf.byteLength === 0;
        const buf = new ArrayBuffer(16);
        const r = await reserve(env, buf.byteLength);
        const res = await run(env, r.id, new Uint8Array(buf.transfer()));
        return new Response(`detached=${detachedOk}:replayDenied=${replayDenied}:fresh=${await res.text()}`);
      },
    };
    "#;
    const CHECK_CHILD_JS: &str = r#"
    export default {
      async fetch(req) {
        const clean = globalThis.prevChild === undefined;
        globalThis.prevChild = 'dirty';
        return new Response(`clean=${clean}:len=${(await req.bytes()).byteLength}`);
      },
    };
    "#;
    let app = verified_graph("prj:reuse", 1, REUSABLE_PARENT_JS, CHECK_CHILD_JS);
    let warm = ContextPolicy::Reusable;

    let err = get_text(&parents, &app, &pool, "proj-r", "inv-r1", "https://r.invalid/fail-after-reserve", warm).await.unwrap_err();
    assert!(matches!(err, EngineError::JsException(_)), "got {err:?}");
    pool.wait_until_drained(Duration::from_secs(1)).await;

    let (b2, s2) = get_text(&parents, &app, &pool, "proj-r", "inv-r2", "https://r.invalid/replay-failed", warm).await.unwrap();
    assert!(s2.context_cache_hit && b2 == "failed-replay-denied=true");

    let (b3, s3) = get_text(&parents, &app, &pool, "proj-r", "inv-r3", "https://r.invalid/complete-and-save", warm).await.unwrap();
    assert!(s3.context_cache_hit && b3 == "clean=true:len=16");
    pool.wait_until_drained(Duration::from_secs(1)).await;
    assert_eq!(pool.engine_stats().cached_contexts, 0);

    let (b4, s4) = get_text(&parents, &app, &pool, "proj-r", "inv-r4", "https://r.invalid/verify", warm).await.unwrap();
    assert!(s4.context_cache_hit);
    assert_eq!(b4, "detached=true:replayDenied=true:fresh=clean=true:len=16");
    assert_eq!(pool.engine_stats().cached_contexts, 0);
    pool.shutdown().await;
    parents.shutdown().await;
}

#[tokio::test]
async fn child_forbids_nested_launch_and_all_host_ops() {
    let parents = parent_engine(1);
    let pool = make_pool(1, 4096, 4096, 500);
    const PARENT_JS: &str = r#"
    import { reserve, run } from './child_client.mjs';
    export default {
      async fetch(_req, env) {
        const r = await reserve(env, 4);
        const res = await run(env, r.id, Uint8Array.of(1, 2, 3, 4));
        return new Response(await res.text(), { status: res.status });
      },
    };
    "#;
    const PROBE_CHILD_JS: &str = r#"
    export default {
      async fetch(_req, env) {
        const noBindings = ['DATABASE', 'STORE', 'SECRETS', 'INVOKE', 'LOADER', 'CACHE'].every((k) => env?.[k] === undefined);
        const noWorkerGlobal = typeof globalThis.Worker === 'undefined';
        let fetchDenied = false;
        try { await fetch('https://example.invalid/net'); } catch { fetchDenied = true; }
        return new Response(JSON.stringify({ noBindings, noWorkerGlobal, fetchDenied }));
      },
    };
    "#;
    let app = verified_graph("prj:deny", 1, PARENT_JS, PROBE_CHILD_JS);
    let (body, _) = get_text(&parents, &app, &pool, "proj-deny", "inv-deny", "https://w.invalid/", ContextPolicy::Isolated).await.unwrap();
    let report: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!((report["noBindings"].as_bool(), report["noWorkerGlobal"].as_bool(), report["fetchDenied"].as_bool()), (Some(true), Some(true), Some(true)));

    let child_deny = pool.deny_host_ops();
    let dummy = InvocationGrant::new(GrantSpec::default());
    for op in [
        HostOpRequest::InvokeWorker { target_worker: RESERVED_CHILD_TARGET.into(), target_version: 1, request: HttpRequest::post("https://child.invalid/reserve", vec![]) },
        HostOpRequest::DbQuery { sql: "SELECT 1".into(), params: vec![], namespace: None },
        HostOpRequest::SecretGet { name: "SECRET".into() },
    ] {
        assert!(matches!(child_deny.invoke(&dummy, op).await, Err(EngineError::CapabilityRevoked { .. })));
    }
    assert!(pool.snapshot().child_denied_host_ops >= 3);
    pool.wait_until_drained(Duration::from_secs(1)).await;
    pool.shutdown().await;
    parents.shutdown().await;
}

#[tokio::test]
async fn two_projects_are_isolated_in_shared_pool_with_per_project_limit() {
    let parents = parent_engine(2);
    let pool = make_pool(2, 32 * 1024, 28 * 1024, 500);
    const PROJ_A_PARENT_JS: &str = r#"
    import { reserve, run } from './child_client.mjs';
    export default {
      async fetch(req, env) {
        const url = new URL(req.url);
        const buf = new ArrayBuffer(Number(url.searchParams.get('bytes') || '10000'));
        const r = await reserve(env, buf.byteLength);
        if (r.status !== 200) return new Response(`${r.status}:${r.text}:detached=${buf.detached}`);
        const res = await run(env, r.id, new Uint8Array(buf.transfer()));
        return new Response(await res.text(), { status: res.status });
      },
    };
    "#;
    const PROJ_A_CHILD_JS: &str = r#"
    export default {
      async fetch() {
        const clean = globalThis.tenantSecret === undefined;
        globalThis.tenantSecret = 'proj-a-secret';
        return new Response(`proj-a-ok:clean=${clean}`);
      },
    };
    "#;
    let app_a = verified_graph("prj:a", 1, PROJ_A_PARENT_JS, PROJ_A_CHILD_JS);
    let (graph_b, target_b) = verified_graph("prj:b", 1, RESIZE_PARENT_JS, RESIZE_CHILD_JS);
    let iso = ContextPolicy::Isolated;

    // Time spent scheduling the other parents varies across CI hosts. Keep A's
    // bytes reserved until both rejections and B's successful resize are observed.
    let host_a = pool.host_ops_for_parent(app_a.1.clone(), "inv-a1");
    let release_a = host_a.pause_next_reply();
    let (p_bg, graph_a) = (parents.clone(), app_a.0.clone());
    let task_a1 = tokio::spawn(async move {
        let grant = parent_grant("proj-a", "inv-a1", Some(Instant::now() + Duration::from_secs(3)));
        let (_, body, _) = invoke_buf(
            &p_bg, &graph_a, HttpRequest::get("https://a.invalid/"), grant, host_a, iso, None,
        ).await.unwrap();
        String::from_utf8(body).unwrap()
    });
    pool.wait_until_running(1, Duration::from_secs(2)).await;
    assert_eq!(pool.active_for_project("proj-a"), 1);

    assert_eq!(get_text(&parents, &app_a, &pool, "proj-a", "inv-a2", "https://a.invalid/", iso).await.unwrap().0, "429:project_child_limit:detached=false");
    assert_eq!(get_text(&parents, &app_a, &pool, "proj-c", "inv-c1", "https://c.invalid/?bytes=20000", iso).await.unwrap().0, "503:pool_bytes_saturated:detached=false");

    let (head_b, body_b, _) = invoke_buf(
        &parents, &graph_b,
        HttpRequest::post("https://b.invalid/resize", synthetic_rgb_128x96()),
        parent_grant("proj-b", "inv-b1", Some(Instant::now() + Duration::from_secs(3))),
        pool.host_ops_for_parent(target_b, "inv-b1"), iso, None,
    ).await.unwrap();
    assert_eq!(head_b.status, 200);
    assert_eq!(sha256_hex(&body_b), EXPECTED_RESIZE_SHA256);
    assert_eq!(pool.active_for_project("proj-a"), 1);

    release_a.send(()).unwrap();
    assert_eq!(task_a1.await.unwrap(), "proj-a-ok:clean=true");
    assert_eq!(get_text(&parents, &app_a, &pool, "proj-a", "inv-a3", "https://a.invalid/", iso).await.unwrap().0, "proj-a-ok:clean=true");

    pool.wait_until_drained(Duration::from_secs(2)).await;
    assert_eq!((pool.active_for_project("proj-a"), pool.active_for_project("proj-b")), (0, 0));
    pool.shutdown().await;
    parents.shutdown().await;
}

#[tokio::test]
async fn cancellation_and_shared_deadline_release_pool_and_drop_late_replies() {
    let parents = parent_engine(2);
    let pool = make_pool(1, 32 * 1024, 32 * 1024, 2_000);
    const CANCEL_PARENT_JS: &str = r#"
    import { reserve, run } from './child_client.mjs';
    export default {
      async fetch(req, env) {
        const mode = new URL(req.url).searchParams.get('mode') || 'spin';
        const buf = new ArrayBuffer(128);
        const r = await reserve(env, buf.byteLength);
        if (r.status !== 200) return new Response('reserve:' + r.status, { status: r.status });
        const res = await run(env, r.id, new Uint8Array(buf.transfer()), { 'x-child-mode': mode });
        return new Response(await res.text(), { status: res.status });
      },
    };
    "#;
    const CANCEL_CHILD_JS: &str = r#"
    export default {
      async fetch(req) {
        const mode = req.headers.get('x-child-mode') || 'spin';
        if (mode === 'spin') { while (true) {} }
        if (mode === 'sleep') { await new Promise((r) => setTimeout(r, 1500)); return new Response('LATE_REPLY'); }
        return new Response('ok');
      },
    };
    "#;
    let (cancel_graph, cancel_target) = verified_graph("prj:cancel", 1, CANCEL_PARENT_JS, CANCEL_CHILD_JS);
    let (resize_graph, resize_target) = verified_graph("prj:recover", 1, RESIZE_PARENT_JS, RESIZE_CHILD_JS);

    for (inv_id, mode) in [("inv-spin", "spin"), ("inv-sleep", "sleep")] {
        let grant = parent_grant("proj-c", inv_id, Some(Instant::now() + Duration::from_secs(5)));
        let host = pool.host_ops_for_parent(cancel_target.clone(), inv_id);
        let (p_bg, g_bg, grant_bg) = (parents.clone(), cancel_graph.clone(), grant.clone());
        let task = tokio::spawn(async move {
            invoke_buf(&p_bg, &g_bg, HttpRequest::get(format!("https://c.invalid/?mode={mode}")), grant_bg, host, ContextPolicy::Isolated, None).await
        });
        pool.wait_until_running(1, Duration::from_secs(2)).await;
        grant.revoke("client cancelled");
        assert_eq!(timeout(Duration::from_secs(2), task).await.unwrap().unwrap().unwrap_err(), EngineError::Cancelled);
        pool.wait_until_drained(Duration::from_secs(2)).await;
    }

    // Revoke between /reserve and /run releases the reservation without executing child.
    let mid_grant = parent_grant("proj-c", "inv-mid", Some(Instant::now() + Duration::from_secs(3)));
    let mid_host = pool.host_ops_for_parent(cancel_target.clone(), "inv-mid");
    let HostOpResponse::Http(res_data) = mid_host.invoke(&mid_grant, HostOpRequest::InvokeWorker {
        target_worker: RESERVED_CHILD_TARGET.into(), target_version: 1,
        request: HttpRequest::post("https://child.invalid/reserve", vec![]).with_header("x-child-bytes", "64"),
    }).await.unwrap() else { panic!("expected http reserve response"); };
    assert_eq!((res_data.status, pool.snapshot().pending_reservations), (200, 1));
    mid_grant.revoke("revoked before run");
    let mid_err = mid_host.invoke(&mid_grant, HostOpRequest::InvokeWorker {
        target_worker: RESERVED_CHILD_TARGET.into(), target_version: 1,
        request: HttpRequest::post("https://child.invalid/run", vec![1u8; 64]).with_header("x-child-reservation", String::from_utf8(res_data.body).unwrap()),
    }).await.unwrap_err();
    assert_eq!(mid_err, EngineError::Cancelled);
    drop(mid_host);
    pool.wait_until_drained(Duration::from_secs(1)).await;

    // 1. Shared 120ms deadline (both grant deadline and parent wall_timeout_ms = 120ms) bounds child sleep.
    let dl_start = Instant::now();
    let mut dl_req = InvocationRequest::new(cancel_graph.clone(), HttpRequest::get("https://c.invalid/?mode=sleep"))
        .with_grant(parent_grant("proj-c", "inv-dl", Some(dl_start + Duration::from_millis(120))));
    dl_req.limits.wall_timeout_ms = 120;
    let dl_res = timeout(Duration::from_secs(2), async {
        parents.invoke(dl_req, pool.host_ops_for_parent(cancel_target.clone(), "inv-dl")).await?.into_buffered().await
    }).await.unwrap();
    assert!(dl_start.elapsed() < Duration::from_secs(1));
    assert!(
        matches!(dl_res, Err(EngineError::WallTimeoutExceeded { .. } | EngineError::Cancelled)),
        "expected WallTimeoutExceeded or Cancelled for shared 120ms deadline, got {dl_res:?}"
    );
    pool.wait_until_drained(Duration::from_secs(2)).await;
    assert_eq!(pool.snapshot().completed_runs, 0, "child LATE_REPLY must not complete after shared deadline");

    // 2. Separate parent wall_timeout_ms (120ms) stricter than grant.deadline (5s):
    //    parent expires at 120ms and cancels child before it can emit LATE_REPLY.
    let parent_dl_start = Instant::now();
    let mut parent_dl_req = InvocationRequest::new(cancel_graph.clone(), HttpRequest::get("https://c.invalid/?mode=sleep"))
        .with_grant(parent_grant("proj-c", "inv-parent-dl", Some(parent_dl_start + Duration::from_secs(5))));
    parent_dl_req.limits.wall_timeout_ms = 120;
    let parent_dl_res = timeout(Duration::from_secs(2), async {
        parents.invoke(parent_dl_req, pool.host_ops_for_parent(cancel_target.clone(), "inv-parent-dl")).await?.into_buffered().await
    }).await.unwrap();
    assert!(parent_dl_start.elapsed() < Duration::from_secs(1));
    assert!(
        matches!(parent_dl_res, Err(EngineError::WallTimeoutExceeded { .. } | EngineError::Cancelled)),
        "expected WallTimeoutExceeded or Cancelled for separate 120ms parent timeout, got {parent_dl_res:?}"
    );
    pool.wait_until_drained(Duration::from_secs(2)).await;
    assert_eq!(pool.snapshot().completed_runs, 0, "child LATE_REPLY must not complete after separate parent timeout");

    // 3. Separate shared grant.deadline (120ms) stricter than parent wall_timeout_ms (5s):
    //    shared grant deadline bounds both parent and child at 120ms without JS rejection.
    let grant_dl_start = Instant::now();
    let mut grant_dl_req = InvocationRequest::new(cancel_graph, HttpRequest::get("https://c.invalid/?mode=sleep"))
        .with_grant(parent_grant("proj-c", "inv-grant-dl", Some(grant_dl_start + Duration::from_millis(120))));
    grant_dl_req.limits.wall_timeout_ms = 5_000;
    let grant_dl_res = timeout(Duration::from_secs(2), async {
        parents.invoke(grant_dl_req, pool.host_ops_for_parent(cancel_target, "inv-grant-dl")).await?.into_buffered().await
    }).await.unwrap();
    assert!(grant_dl_start.elapsed() < Duration::from_secs(1));
    assert!(
        matches!(grant_dl_res, Err(EngineError::WallTimeoutExceeded { .. } | EngineError::Cancelled)),
        "expected WallTimeoutExceeded or Cancelled for 120ms grant deadline under 5s parent limit, got {grant_dl_res:?}"
    );
    pool.wait_until_drained(Duration::from_secs(2)).await;
    assert_eq!(pool.snapshot().completed_runs, 0, "child LATE_REPLY must not complete after grant deadline");

    let (head, body, _) = invoke_buf(
        &parents, &resize_graph,
        HttpRequest::post("https://ok.invalid/resize", synthetic_rgb_128x96()),
        parent_grant("proj-ok", "inv-ok", Some(Instant::now() + Duration::from_secs(3))),
        pool.host_ops_for_parent(resize_target, "inv-ok"), ContextPolicy::Isolated, None,
    ).await.unwrap();
    assert_eq!((head.status, sha256_hex(&body).as_str()), (200, EXPECTED_RESIZE_SHA256));
    pool.wait_until_drained(Duration::from_secs(1)).await;
    assert_eq!(pool.snapshot().completed_runs, 1);
    pool.shutdown().await;
    parents.shutdown().await;
}

#[derive(Default)]
struct BenchAgg {
    lats: Vec<u64>,
    p_cpus: Vec<u64>,
    c_cpus: Vec<u64>,
    t_cpus: Vec<u64>,
    peak_rss: u64,
}

fn percentile_us(values: &[u64], pct: usize) -> u64 {
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    sorted[(sorted.len() * pct).div_ceil(100).saturating_sub(1).min(sorted.len() - 1)]
}

fn process_rss_kib() -> u64 {
    std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &std::process::id().to_string()])
        .output().ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0)
}

/// Machine-readable CSV benchmark comparing single-isolate Wasm vs parent + 1 child Wasm
/// across compute levels with alternating series and explicit copy/memory accounting.
#[tokio::test]
#[ignore = "manual payoff benchmark; run with --ignored --nocapture"]
async fn bench_child_pool_payoff_csv() {
    const REPEATS: [u32; 5] = [1, 16, 256, 1024, 2048];
    const SERIES: usize = 3;
    const SAMPLES: usize = 5;
    const BUDGET: Duration = Duration::from_secs(45);
    const COPIED_CHILD_BYTES: usize = HALF_INPUT_BYTES + HALF_OUTPUT_BYTES;
    const WASM_4_PAGES: usize = 4 * 64 * 1024;
    let csv_path = std::env::var_os("PM0178_BENCH_CSV");

    let parents = parent_engine(1);
    let pool = make_pool(1, 32 * 1024, 64 * 1024, 4_000);
    let (graph, target) = verified_graph("prj:bench:resize", 1, RESIZE_PARENT_JS, RESIZE_CHILD_JS);
    let input = synthetic_rgb_128x96();
    let profile = if cfg!(debug_assertions) { "debug" } else { "release" };

    // Warmup both paths before starting the measurement clock.
    for w in 0..2u32 {
        for mode in ["single", "parent_child"] {
            let inv_id = format!("warm-{mode}-{w}");
            let (url, host): (&str, Arc<dyn HostOps>) = if mode == "single" {
                ("https://bench.invalid/single", MockHostOps::new())
            } else {
                ("https://bench.invalid/resize", pool.host_ops_for_parent(target.clone(), &inv_id))
            };
            let (_, body, _) = invoke_buf(
                &parents, &graph,
                HttpRequest::post(url, input.clone()).with_header("x-repeats", "1"),
                parent_grant("proj-bench", &inv_id, Some(Instant::now() + Duration::from_secs(5))),
                host, ContextPolicy::Reusable, Some(4_000),
            ).await.unwrap();
            assert_eq!(sha256_hex(&body), EXPECTED_RESIZE_SHA256);
        }
    }
    pool.wait_until_drained(Duration::from_secs(2)).await;

    let bench_start = Instant::now();
    let mut csv = String::from(
        "series,mode,repeats,samples,input_bytes,output_bytes,copied_bytes,wasm_mem_bytes,latency_p50_us,latency_p95_us,parent_cpu_p50_us,child_cpu_p50_us,total_cpu_p50_us,rss_kib,hash_ok,build_profile\n",
    );
    let mut agg: BTreeMap<(&'static str, u32), BenchAgg> = BTreeMap::new();

    'levels: for repeats in REPEATS {
        for series in 1..=SERIES {
            let order = if series % 2 == 1 { ["single", "parent_child"] } else { ["parent_child", "single"] };
            for mode in order {
                if bench_start.elapsed() >= BUDGET { break 'levels; }
                let (mut lats, mut p_cpus, mut c_cpus, mut t_cpus) = (Vec::with_capacity(SAMPLES), Vec::with_capacity(SAMPLES), Vec::with_capacity(SAMPLES), Vec::with_capacity(SAMPLES));
                for sample in 0..SAMPLES {
                    let inv_id = format!("b-r{repeats}-s{series}-{mode}-{sample}");
                    let grant = parent_grant("proj-bench", &inv_id, Some(Instant::now() + Duration::from_secs(10)));
                    let t0 = Instant::now();
                    let (body, p_cpu, c_cpu) = if mode == "single" {
                        let (h, b, st) = invoke_buf(
                            &parents, &graph,
                            HttpRequest::post("https://bench.invalid/single", input.clone()).with_header("x-repeats", repeats.to_string()),
                            grant, MockHostOps::new(), ContextPolicy::Reusable, Some(4_000),
                        ).await.unwrap();
                        assert_eq!(h.status, 200);
                        (b, st.cpu_time_us, 0)
                    } else {
                        let host = pool.host_ops_for_parent(target.clone(), &inv_id);
                        let (h, b, st) = invoke_buf(
                            &parents, &graph,
                            HttpRequest::post("https://bench.invalid/resize", input.clone()).with_header("x-repeats", repeats.to_string()),
                            grant, host.clone(), ContextPolicy::Reusable, Some(4_000),
                        ).await.unwrap();
                        assert_eq!(h.status, 200);
                        (b, st.cpu_time_us, host.child_cpu_us())
                    };
                    let lat_us = t0.elapsed().as_micros() as u64;
                    assert_eq!((body.len(), sha256_hex(&body).as_str()), (OUTPUT_BYTES, EXPECTED_RESIZE_SHA256));
                    lats.push(lat_us); p_cpus.push(p_cpu); c_cpus.push(c_cpu); t_cpus.push(p_cpu.saturating_add(c_cpu));
                }
                let rss = process_rss_kib();
                let (copied, wasm_mem) = if mode == "single" { (0, WASM_4_PAGES) } else { (COPIED_CHILD_BYTES, WASM_4_PAGES * 2) };
                csv.push_str(&format!(
                    "{series},{mode},{repeats},{SAMPLES},{INPUT_BYTES},{OUTPUT_BYTES},{copied},{wasm_mem},{},{},{},{},{},{rss},true,{profile}\n",
                    percentile_us(&lats, 50), percentile_us(&lats, 95),
                    percentile_us(&p_cpus, 50), percentile_us(&c_cpus, 50), percentile_us(&t_cpus, 50),
                ));
                let entry = agg.entry((mode, repeats)).or_default();
                entry.lats.extend_from_slice(&lats); entry.p_cpus.extend_from_slice(&p_cpus);
                entry.c_cpus.extend_from_slice(&c_cpus); entry.t_cpus.extend_from_slice(&t_cpus);
                entry.peak_rss = entry.peak_rss.max(rss);
            }
        }
    }

    for repeats in REPEATS {
        for mode in ["single", "parent_child"] {
            if let Some(a) = agg.get(&(mode, repeats)) {
                let (copied, wasm_mem) = if mode == "single" { (0, WASM_4_PAGES) } else { (COPIED_CHILD_BYTES, WASM_4_PAGES * 2) };
                csv.push_str(&format!(
                    "summary,{mode},{repeats},{},{INPUT_BYTES},{OUTPUT_BYTES},{copied},{wasm_mem},{},{},{},{},{},{},true,{profile}\n",
                    a.lats.len(), percentile_us(&a.lats, 50), percentile_us(&a.lats, 95),
                    percentile_us(&a.p_cpus, 50), percentile_us(&a.c_cpus, 50), percentile_us(&a.t_cpus, 50), a.peak_rss,
                ));
            }
        }
    }

    if let Some(path) = csv_path {
        use std::io::Write;
        std::fs::File::create_new(path)
            .expect("create new benchmark CSV")
            .write_all(csv.as_bytes())
            .expect("write benchmark CSV");
    }
    println!("bench_elapsed_ms={}\n{csv}", bench_start.elapsed().as_millis());
    pool.wait_until_drained(Duration::from_secs(2)).await;
    assert_eq!(pool.snapshot().active_total, 0);
    pool.shutdown().await;
    parents.shutdown().await;
}
