#![cfg(feature = "v8")]

use mosetta_engine_v8::{V8Engine, V8EngineConfig, V8EngineOptions};
use mosetta_host_api::{
    EngineError, ExecutionLimits, GrantSpec, HostOps, HttpRequest, InvocationGrant,
    InvocationRequest, JsEngine, MockHostOps, ModuleEntry, ModuleGraph, ResponseBody,
};
use serde_json::{Value as JsonValue, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn make_engine(threads: usize) -> V8Engine {
    V8Engine::new(V8EngineConfig {
        worker_threads: threads,
        max_cached_contexts_per_thread: 16,
        ..V8EngineConfig::default()
    })
    .expect("V8Engine::new")
}

#[tokio::test]
async fn multi_module_esm_dynamic_import_and_wasm() {
    let engine = make_engine(2);
    let host = MockHostOps::new();

    // Minimal valid Wasm module exporting `answer() -> i32 { 42 }`
    let wasm_bytes: Vec<u8> = vec![
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 7, 10, 1, 6, 97, 110,
        115, 119, 101, 114, 0, 0, 10, 6, 1, 4, 0, 65, 42, 11,
    ];

    let mut modules = BTreeMap::new();
    modules.insert("lib/math.mjs".into(), ModuleEntry::esm("export const mul = (a, b) => a * b;"));
    modules.insert("data/config.json".into(), ModuleEntry::json(r#"{"label":"mosetta"}"#));
    modules.insert("assets/note.txt".into(), ModuleEntry::text("hello-text"));
    modules.insert("assets/answer.wasm".into(), ModuleEntry::wasm(wasm_bytes));
    modules.insert("lazy/chunk.mjs".into(), ModuleEntry::esm("export default 'lazy-loaded';"));
    modules.insert(
        "src/entry.mjs".into(),
        ModuleEntry::esm(
            r#"
import { mul } from '../lib/math.mjs';
import cfg from '../data/config.json';
import note from '../assets/note.txt';
import wasmMod from '../assets/answer.wasm';

export default {
  async fetch() {
    const lazy = (await import('../lazy/chunk.mjs')).default;
    const dynData = (await import('data:text/javascript,export default 7')).default;
    const inst = new WebAssembly.Instance(wasmMod);
    return Response.json({
      prod: mul(6, dynData),
      label: cfg.label,
      note,
      lazy,
      wasm: inst.exports.answer(),
    });
  },
};
"#,
        ),
    );

    let graph = Arc::new(ModuleGraph::multi_esm("esm-graph", 1, "src/entry.mjs", modules));
    let req = InvocationRequest::new(graph, HttpRequest::get("https://test.invalid/"));
    let (head, body, stats) = engine
        .invoke(req, host)
        .await
        .expect("invoke ok")
        .into_buffered()
        .await
        .expect("buffered ok");
    assert_eq!(head.status, 200);
    let val: JsonValue = serde_json::from_slice(&body).expect("json");
    assert_eq!(val["prod"], 42);
    assert_eq!(val["label"], "mosetta");
    assert_eq!(val["note"], "hello-text");
    assert_eq!(val["lazy"], "lazy-loaded");
    assert_eq!(val["wasm"], 42);
    assert!(!stats.context_cache_hit);
    engine.shutdown().await;
}

#[tokio::test]
async fn warm_context_cache_hit_and_eviction() {
    let engine = make_engine(1);
    let host = MockHostOps::new();
    let graph = Arc::new(ModuleGraph::single_esm(
        "counter",
        1,
        "index.mjs",
        r#"
let n = 0;
export default {
  fetch() {
    n += 1;
    return Response.json({ n });
  },
};
"#,
    ));

    let (_, b1, s1) = engine
        .invoke(InvocationRequest::new(graph.clone(), HttpRequest::get("https://c.invalid/")), host.clone())
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    assert!(!s1.context_cache_hit);
    assert_eq!(serde_json::from_slice::<JsonValue>(&b1).unwrap()["n"], 1);

    let (_, b2, s2) = engine
        .invoke(InvocationRequest::new(graph.clone(), HttpRequest::get("https://c.invalid/")), host.clone())
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    assert!(s2.context_cache_hit);
    assert_eq!(serde_json::from_slice::<JsonValue>(&b2).unwrap()["n"], 2);

    engine.evict_module("counter", Some(1));
    tokio::time::sleep(Duration::from_millis(15)).await;

    let (_, b3, s3) = engine
        .invoke(InvocationRequest::new(graph.clone(), HttpRequest::get("https://c.invalid/")), host.clone())
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    assert!(!s3.context_cache_hit);
    assert_eq!(serde_json::from_slice::<JsonValue>(&b3).unwrap()["n"], 1);
    engine.shutdown().await;
}

#[tokio::test]
async fn streaming_sse_and_cancellation_revokes_grant() {
    let engine = make_engine(2);
    let host = MockHostOps::new();
    host.set_secret("default", "TOKEN", "s3cr3t");

    let graph = Arc::new(ModuleGraph::single_esm(
        "sse-cancel",
        1,
        "index.mjs",
        r#"
export default {
  fetch(request, env) {
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const s = await env.SECRETS.get('TOKEN');
        controller.enqueue(enc.encode(`data: first:${s}\n\n`));
        await new Promise((r) => setTimeout(r, 120));
        controller.enqueue(enc.encode('data: second\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  },
};
"#,
    ));

    // 1. Full SSE delivery: first chunk arrives BEFORE the 120ms delay completes
    let t0 = Instant::now();
    let req = InvocationRequest::new(graph.clone(), HttpRequest::get("https://sse.invalid/full"));
    let grant = req.grant.clone();
    let resp = engine.invoke(req, host.clone()).await.expect("invoke ok");
    assert_eq!(resp.head.status, 200);
    let ResponseBody::Stream(mut stream) = resp.body else {
        panic!("expected streaming body");
    };
    let first = stream.next_chunk().await.unwrap().unwrap();
    let first_elapsed = t0.elapsed();
    assert_eq!(String::from_utf8_lossy(&first), "data: first:s3cr3t\n\n");
    assert!(
        first_elapsed < Duration::from_millis(100),
        "expected first SSE frame before 120ms sleep, took {first_elapsed:?}"
    );
    assert!(grant.is_active(), "grant must stay active during streaming");
    let second = stream.next_chunk().await.unwrap().unwrap();
    assert_eq!(String::from_utf8_lossy(&second), "data: second\n\n");
    assert!(stream.next_chunk().await.is_none());
    let _ = resp.completion.await;
    assert!(!grant.is_active(), "grant must be revoked after stream completes");

    // 2. Client cancels stream mid-flight -> grant revoked immediately
    let req2 = InvocationRequest::new(graph.clone(), HttpRequest::get("https://sse.invalid/cancel"));
    let grant2 = req2.grant.clone();
    let resp2 = engine.invoke(req2, host.clone()).await.expect("invoke ok");
    let ResponseBody::Stream(mut stream2) = resp2.body else {
        panic!("expected streaming body");
    };
    let chunk1 = stream2.next_chunk().await.unwrap().unwrap();
    assert!(String::from_utf8_lossy(&chunk1).contains("first:s3cr3t"));
    stream2.cancel();
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        !grant2.is_active(),
        "grant must be revoked immediately when response stream is cancelled"
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn wait_until_keeps_grant_until_settled_and_error_revokes_grant() {
    let engine = make_engine(2);
    let host = MockHostOps::new();
    host.set_secret("default", "BG_KEY", "bg-ok");

    let graph = Arc::new(ModuleGraph::single_esm(
        "wait-until",
        1,
        "index.mjs",
        r#"
export default {
  async fetch(request, env, ctx) {
    if (request.url.endsWith('/boom')) {
      throw new Error('intentional failure');
    }
    ctx.waitUntil((async () => {
      await new Promise((r) => setTimeout(r, 25));
      const v = await env.SECRETS.get('BG_KEY');
      await env.STORE.put('bg/result.txt', v);
    })());
    return new Response('accepted', { status: 202 });
  },
};
"#,
    ));

    let req = InvocationRequest::new(graph.clone(), HttpRequest::get("https://w.invalid/run"));
    let grant = req.grant.clone();
    let (head, body, stats) = engine
        .invoke(req, host.clone())
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    assert_eq!(head.status, 202);
    assert_eq!(body, b"accepted");
    assert_eq!(stats.wait_until_count, 1);
    assert!(!grant.is_active(), "grant must be revoked after waitUntil completes");

    // Verify waitUntil wrote to MockHostOps while grant was still active
    let check_grant = InvocationGrant::for_project("default", 10);
    let stored = host
        .invoke(
            &check_grant,
            mosetta_host_api::HostOpRequest::StoreGet {
                bucket: None,
                key: "bg/result.txt".into(),
            },
        )
        .await
        .unwrap();
    let mosetta_host_api::HostOpResponse::Json(v) = stored else {
        panic!("expected json");
    };
    assert_eq!(v["found"], true);
    assert_eq!(v["body"], "bg-ok");

    // Error path immediately revokes grant
    let err_req = InvocationRequest::new(graph, HttpRequest::get("https://w.invalid/boom"));
    let err_grant = err_req.grant.clone();
    let err = engine.invoke(err_req, host).await.err().expect("must fail");
    assert!(matches!(err, EngineError::JsException(_)));
    assert!(!err_grant.is_active(), "grant must be revoked on JS exception");
    engine.shutdown().await;
}

#[tokio::test]
async fn cpu_limit_startup_limit_wall_timeout_and_oom_isolate_neighbors() {
    let engine = make_engine(2);
    let host = MockHostOps::new();

    let healthy = Arc::new(ModuleGraph::single_esm(
        "healthy-neighbor",
        1,
        "index.mjs",
        "export default { fetch() { return new Response('healthy'); } };",
    ));

    // 1. Request CPU infinite loop -> CpuLimitExceeded
    let cpu_hog = Arc::new(ModuleGraph::single_esm(
        "cpu-hog",
        1,
        "index.mjs",
        "export default { fetch() { let x = 0; while (true) { x = (x + 1) | 0; } } };",
    ));
    let cpu_limits = ExecutionLimits {
        request_cpu_ms: 50,
        wall_timeout_ms: 2_000,
        ..ExecutionLimits::default()
    };
    let err = engine
        .invoke(
            InvocationRequest::new(cpu_hog, HttpRequest::get("https://hog.invalid/"))
                .with_limits(cpu_limits),
            host.clone(),
        )
        .await
        .err()
        .expect("cpu hog must be terminated");
    assert!(
        matches!(err, EngineError::CpuLimitExceeded { .. }),
        "expected CpuLimitExceeded, got {err:?}"
    );
    assert_eq!(err.http_status(), 546);

    // 2. Startup CPU infinite loop -> StartupCpuLimitExceeded
    let startup_hog = Arc::new(ModuleGraph::single_esm(
        "startup-hog",
        1,
        "index.mjs",
        "while (true) {} export default { fetch() { return new Response('never'); } };",
    ));
    let startup_limits = ExecutionLimits {
        startup_cpu_ms: 50,
        wall_timeout_ms: 2_000,
        ..ExecutionLimits::default()
    };
    let err = engine
        .invoke(
            InvocationRequest::new(startup_hog, HttpRequest::get("https://hog.invalid/"))
                .with_limits(startup_limits),
            host.clone(),
        )
        .await
        .err()
        .expect("startup hog must be terminated");
    assert!(
        matches!(err, EngineError::StartupCpuLimitExceeded { .. }),
        "expected StartupCpuLimitExceeded, got {err:?}"
    );

    // 3. Wall-clock timeout during async sleep (0 CPU used) -> WallTimeoutExceeded
    let sleeper = Arc::new(ModuleGraph::single_esm(
        "sleeper",
        1,
        "index.mjs",
        "export default { async fetch() { await new Promise((r) => setTimeout(r, 3000)); return new Response('late'); } };",
    ));
    let wall_limits = ExecutionLimits {
        request_cpu_ms: 500,
        wall_timeout_ms: 80,
        ..ExecutionLimits::default()
    };
    let err = engine
        .invoke(
            InvocationRequest::new(sleeper, HttpRequest::get("https://sleep.invalid/"))
                .with_limits(wall_limits),
            host.clone(),
        )
        .await
        .err()
        .expect("sleeper must hit wall timeout");
    assert!(
        matches!(err, EngineError::WallTimeoutExceeded { .. }),
        "expected WallTimeoutExceeded, got {err:?}"
    );

    // 4. ArrayBuffer OOM bomb -> MemoryLimitExceeded without crashing process
    let ab_oom = Arc::new(ModuleGraph::single_esm(
        "ab-oom",
        1,
        "index.mjs",
        "export default { fetch() { const a = []; for (let i = 0; i < 32; i++) a.push(new Uint8Array(8 * 1024 * 1024)); return new Response(String(a.length)); } };",
    ));
    let ab_limits = ExecutionLimits {
        heap_max_mb: 32,
        max_array_buffer_mb: 16,
        ..ExecutionLimits::default()
    };
    let err = engine
        .invoke(
            InvocationRequest::new(ab_oom, HttpRequest::get("https://oom.invalid/"))
                .with_limits(ab_limits),
            host.clone(),
        )
        .await
        .err()
        .expect("ArrayBuffer OOM must fail cleanly");
    assert!(
        matches!(err, EngineError::MemoryLimitExceeded { limit_mb: 16 }),
        "expected MemoryLimitExceeded, got {err:?}"
    );

    // 5. V8 Heap OOM bomb -> MemoryLimitExceeded without crashing process
    let heap_oom = Arc::new(ModuleGraph::single_esm(
        "heap-oom",
        1,
        "index.mjs",
        "export default { fetch() { const a = []; for (let i = 0; i < 200000; i++) a.push({ s: 'x'.repeat(2048), i }); return new Response(String(a.length)); } };",
    ));
    let heap_limits = ExecutionLimits {
        heap_initial_mb: 4,
        heap_max_mb: 16,
        max_array_buffer_mb: 8,
        request_cpu_ms: 3_000,
        wall_timeout_ms: 5_000,
        ..ExecutionLimits::default()
    };
    let err = engine
        .invoke(
            InvocationRequest::new(heap_oom, HttpRequest::get("https://heap.invalid/"))
                .with_limits(heap_limits),
            host.clone(),
        )
        .await
        .err()
        .expect("V8 heap OOM must fail cleanly");
    assert!(
        matches!(err, EngineError::MemoryLimitExceeded { limit_mb: 16 }),
        "expected MemoryLimitExceeded, got {err:?}"
    );

    // 6. Neighbor isolate still runs healthy immediately after all adversarial crashes!
    for _ in 0..4 {
        let (head, body, _) = engine
            .invoke(
                InvocationRequest::new(healthy.clone(), HttpRequest::get("https://ok.invalid/")),
                host.clone(),
            )
            .await
            .expect("neighbor must survive adversarial runs")
            .into_buffered()
            .await
            .unwrap();
        assert_eq!(head.status, 200);
        assert_eq!(body, b"healthy");
    }

    engine.shutdown().await;
}

#[tokio::test]
async fn fetch_ssrf_guard_and_subrequest_budget() {
    let engine = make_engine(2);
    let host = MockHostOps::new();

    let graph = Arc::new(ModuleGraph::single_esm(
        "ssrf-worker",
        1,
        "index.mjs",
        r#"
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const targets = [
      'http://localhost./secret',
      'http://127.0.0.1./secret',
      'http://100.64.0.1/cgnat',
      'http://[fe80::1]/link-local',
      'http://[64:ff9b::127.0.0.1]/nat64',
      'http://[::ffff:127.0.0.1]/mapped',
      'http://service.internal/meta',
    ];
    if (url.pathname === '/ssrf') {
      const results = [];
      for (const t of targets) {
        try {
          await fetch(t);
          results.push({ target: t, blocked: false });
        } catch (e) {
          results.push({ target: t, blocked: true, msg: String(e) });
        }
      }
      return Response.json({ results });
    }
    if (url.pathname === '/budget') {
      const statuses = [];
      for (let i = 0; i < 3; i++) {
        try {
          const r = await fetch('https://example.com/item/' + i);
          statuses.push(r.status);
        } catch (e) {
          statuses.push('ERR:' + String(e));
        }
      }
      return Response.json({ statuses });
    }
    return new Response('ok');
  },
};
"#,
    ));

    // All SSRF probes blocked
    let (_, body, _) = engine
        .invoke(
            InvocationRequest::new(graph.clone(), HttpRequest::get("https://t.invalid/ssrf")),
            host.clone(),
        )
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    let val: JsonValue = serde_json::from_slice(&body).unwrap();
    for item in val["results"].as_array().unwrap() {
        assert_eq!(item["blocked"], true, "SSRF target was not blocked: {item}");
    }

    // Subrequest budget enforced (max 2 -> 3rd fails)
    let grant = InvocationGrant::new(GrantSpec {
        max_subrequests: 2,
        ..GrantSpec::default()
    });
    let (_, body, stats) = engine
        .invoke(
            InvocationRequest::new(graph, HttpRequest::get("https://t.invalid/budget"))
                .with_grant(grant),
            host,
        )
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    let val: JsonValue = serde_json::from_slice(&body).unwrap();
    let statuses = val["statuses"].as_array().unwrap();
    assert_eq!(statuses[0], 200);
    assert_eq!(statuses[1], 200);
    assert!(
        statuses[2]
            .as_str()
            .unwrap()
            .to_ascii_lowercase()
            .contains("subrequest"),
        "expected subrequest error, got {:?}",
        statuses[2]
    );
    assert!(stats.subrequests_used >= 2);
    engine.shutdown().await;
}

/// End-to-end verification of REAL Mosetta ESM bundles compiled from this monorepo:
/// 1. `perfCatalog.server.ts` (`@mosetta/server-action` + `@mosetta/di` + `zod` + `DATABASE_TOKEN`)
/// 2. Real React 19 SSR (`react` + `react-dom/server` `renderToString`) + streaming SSE
#[tokio::test]
async fn real_mosetta_server_action_and_react_ssr_esm_bundles() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../..");
    let perf_src = repo_root.join("tools/performance/fixtures/tiles/perfCatalog/perfCatalog.server.ts");
    let esbuild_pkg = repo_root.join("packages/cli/package.json");
    if !perf_src.exists() || !esbuild_pkg.exists() {
        return;
    }

    let tmp_dir = std::env::temp_dir().join(format!("mosetta-e2e-stage1-{}", std::process::id()));
    std::fs::create_dir_all(&tmp_dir).unwrap();

    // Bundle both real Mosetta perfCatalog.server.ts AND real React 19 SSR as NATIVE ESM!
    let build_script = r#"
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const repoRoot = process.argv[2];
const outDir = process.argv[3];
const require = createRequire(path.join(repoRoot, 'packages/cli/package.json'));
const esbuild = require('esbuild');

const srcDir = path.join(outDir, 'src');
fs.mkdirSync(srcDir, { recursive: true });
const perfSrc = fs.readFileSync(
  path.join(repoRoot, 'tools/performance/fixtures/tiles/perfCatalog/perfCatalog.server.ts'),
  'utf8',
).replaceAll('__LEASED_OWNER__', 'owner-e2e');
fs.writeFileSync(path.join(srcDir, 'perfCatalog.server.ts'), perfSrc);
fs.copyFileSync(
  path.join(repoRoot, 'tools/performance/fixtures/tiles/perfCatalog/perfCatalogCommon.ts'),
  path.join(srcDir, 'perfCatalogCommon.ts'),
);

const mosettaResolve = {
  name: 'mosetta-resolve',
  setup(build) {
    const map = {
      '@mosetta/server-action/core': path.join(repoRoot, 'packages/server-action/src/core/core.ts'),
      '@mosetta/server-action/server': path.join(repoRoot, 'packages/server-action/src/server/server.ts'),
      '@mosetta/server-action': path.join(repoRoot, 'packages/server-action/src/server-action.ts'),
      '@mosetta/di': path.join(repoRoot, 'packages/di/src/di.ts'),
      '@mosetta/core': path.join(repoRoot, 'packages/core/src/core.ts'),
      '@mosetta/core/naming': path.join(repoRoot, 'packages/core/src/naming.mjs'),
      '@mosetta/runtime/naming': path.join(repoRoot, 'packages/runtime/src/naming.js'),
    };
    build.onResolve({ filter: /^@mosetta\// }, (args) => (map[args.path] ? { path: map[args.path] } : null));
  },
};

await esbuild.build({
  entryPoints: [path.join(srcDir, 'perfCatalog.server.ts')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  target: 'es2022',
  tsconfigRaw: JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
  nodePaths: [
    path.join(repoRoot, 'node_modules'),
    path.join(repoRoot, 'packages/server-action/node_modules'),
  ],
  plugins: [mosettaResolve],
  outfile: path.join(outDir, 'perfCatalog.esm.mjs'),
  logLevel: 'error',
});

// Real React 19 SSR ESM worker
fs.writeFileSync(
  path.join(srcDir, 'ssr.tsx'),
  `import React from 'react';
import { renderToString } from 'react-dom/server';

function CatalogPage({ items }: { items: Array<{ id: number; name: string; price: number }> }) {
  return React.createElement(
    'main',
    { 'data-mosetta-ssr': 'true' },
    React.createElement('h1', null, 'Mosetta React 19 SSR'),
    React.createElement(
      'ul',
      null,
      items.map((it) => React.createElement('li', { key: it.id }, it.name + ' — $' + it.price)),
    ),
  );
}

export default {
  async fetch(_request: Request, env: { DATABASE: { query: (s: string, p: unknown[]) => Promise<{ columns: string[]; rows: unknown[][] }> } }) {
    const q = await env.DATABASE.query('SELECT id, name, price FROM products LIMIT 2', []);
    const items = q.rows.map((r) => ({ id: Number(r[0]), name: String(r[1]), price: Number(r[2]) }));
    const html = '<!doctype html>' + renderToString(React.createElement(CatalogPage, { items }));
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  },
};
`,
);

await esbuild.build({
  entryPoints: [path.join(srcDir, 'ssr.tsx')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  conditions: ['browser', 'import', 'default'],
  mainFields: ['module', 'main'],
  target: 'es2022',
  nodePaths: [
    path.join(repoRoot, 'node_modules'),
    path.join(repoRoot, 'packages/react/node_modules'),
  ],
  outfile: path.join(outDir, 'reactSsr.esm.mjs'),
  logLevel: 'error',
});
"#;
    let build_mjs = tmp_dir.join("build.mjs");
    std::fs::write(&build_mjs, build_script).unwrap();

    let status = Command::new("node")
        .arg(&build_mjs)
        .arg(&repo_root)
        .arg(&tmp_dir)
        .status()
        .expect("run esbuild via node");
    assert!(status.success(), "esbuild bundling of real Mosetta modules failed");

    let perf_esm = std::fs::read_to_string(tmp_dir.join("perfCatalog.esm.mjs")).unwrap();
    let ssr_esm = std::fs::read_to_string(tmp_dir.join("reactSsr.esm.mjs")).unwrap();

    let engine = make_engine(2);
    let host = MockHostOps::new();
    host.set_sql_handler(Arc::new(|_ns, sql, _params| {
        if sql.contains("FROM products") {
            Ok(json!({
                "columns": ["id", "catalog", "name", "price", "stock", "sold"],
                "rows": [
                    [1, "Catalog-A", "Item-A-1", 117, 999999, 1],
                    [2, "Catalog-A", "Item-A-2", 134, 999998, 2]
                ],
                "changes": 0,
                "lastRowId": 0,
                "rowsRead": 2,
                "rowsWritten": 0
            }))
        } else {
            Ok(json!({
                "columns": [],
                "rows": [],
                "changes": 1,
                "lastRowId": 1,
                "rowsRead": 0,
                "rowsWritten": 1
            }))
        }
    }));

    // 1. Run REAL unmodified `perfCatalog.server.ts` ServerAction (listCatalog) as native ESM!
    let perf_graph = Arc::new(ModuleGraph::single_esm(
        "perfCatalog",
        1,
        "perfCatalog.esm.mjs",
        perf_esm,
    ));
    let action_req = HttpRequest::post(
        "https://site.invalid/perfCatalog/listCatalog",
        serde_json::to_vec(&json!({ "i": 3 })).unwrap(),
    )
    .with_header("content-type", "application/json");
    let (head, body, _) = engine
        .invoke(InvocationRequest::new(perf_graph.clone(), action_req.clone()), host.clone())
        .await
        .expect("perfCatalog invoke ok")
        .into_buffered()
        .await
        .unwrap();
    assert_eq!(
        head.status,
        200,
        "perfCatalog listCatalog failed: {}",
        String::from_utf8_lossy(&body)
    );
    let parsed: JsonValue = serde_json::from_slice(&body).expect("valid json response");
    assert_eq!(parsed["products"][0]["name"], "Item-A-1");
    assert_eq!(parsed["products"][1]["price"], 134);
    assert!(!host.recorded_sql_queries().is_empty());

    // Zod schema validation rejects invalid input cleanly (400)
    let bad_req = HttpRequest::post(
        "https://site.invalid/perfCatalog/listCatalog",
        serde_json::to_vec(&json!({ "i": -5 })).unwrap(),
    )
    .with_header("content-type", "application/json");
    let (bad_head, _, _) = engine
        .invoke(InvocationRequest::new(perf_graph.clone(), bad_req), host.clone())
        .await
        .expect("zod validation response")
        .into_buffered()
        .await
        .unwrap();
    assert_eq!(bad_head.status, 400);

    // 2. Run REAL React 19 SSR bundle as native ESM!
    let host_ssr = MockHostOps::new();
    host_ssr.set_sql_handler(Arc::new(|_ns, _sql, _params| {
        Ok(json!({
            "columns": ["id", "name", "price"],
            "rows": [
                [1, "Mosetta Widget", 49],
                [2, "Mosetta Pro", 199]
            ],
            "changes": 0,
            "lastRowId": 0,
            "rowsRead": 2,
            "rowsWritten": 0
        }))
    }));
    let ssr_graph = Arc::new(ModuleGraph::single_esm(
        "react-ssr",
        1,
        "reactSsr.esm.mjs",
        ssr_esm,
    ));
    let (ssr_head, ssr_body, _) = engine
        .invoke(
            InvocationRequest::new(ssr_graph.clone(), HttpRequest::get("https://site.invalid/")),
            host_ssr.clone(),
        )
        .await
        .expect("React 19 SSR invoke ok")
        .into_buffered()
        .await
        .unwrap();
    assert_eq!(ssr_head.status, 200);
    let html = String::from_utf8(ssr_body).unwrap();
    assert!(html.contains("data-mosetta-ssr=\"true\""), "got html: {html}");
    assert!(html.contains("Mosetta React 19 SSR"), "got html: {html}");
    assert!(html.contains("Mosetta Widget"), "got html: {html}");
    assert!(html.contains("Mosetta Pro"), "got html: {html}");

    engine.shutdown().await;
    for code_cache in [false, true] {
        let engine = V8Engine::with_options(
            V8EngineConfig { worker_threads: 1, ..Default::default() },
            V8EngineOptions { fresh_context: true, code_cache, ..Default::default() },
        ).unwrap();
        for _ in 0..2 {
            let action = InvocationRequest::new(perf_graph.clone(), action_req.clone());
            let ssr = InvocationRequest::new(ssr_graph.clone(), HttpRequest::get("https://site.invalid/"));
            let (a, b) = tokio::join!(engine.invoke(action, host.clone()), engine.invoke(ssr, host_ssr.clone()));
            for (result, expected) in [(a, "Item-A-1"), (b, "Mosetta Widget")] {
                let (head, bytes, stats) = result.unwrap().into_buffered().await.unwrap();
                assert_eq!(head.status, 200);
                assert!(String::from_utf8_lossy(&bytes).contains(expected));
                assert!(!stats.context_cache_hit);
            }
        }
        let stats = engine.stats();
        assert_eq!(stats.cached_contexts, 0);
        assert_eq!(stats.code_cache_hits, if code_cache { 2 } else { 0 });
        engine.shutdown().await;
    }
    #[cfg(feature = "heap-diagnostics")]
    {
        check_rotation(perf_graph, host, action_req, "Item-A-1").await;
        check_rotation(ssr_graph, host_ssr, HttpRequest::get("https://site.invalid/"), "Mosetta Widget").await;
    }
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn v8_priority_orders_p0_ahead_of_p2_without_starving_p2() {
    use mosetta_host_api::Priority;

    // Single worker thread with cooperative multiplexing (max_concurrent = 4)
    let engine = Arc::new(
        V8Engine::new(V8EngineConfig {
            worker_threads: 1,
            max_cached_contexts_per_thread: 8,
            max_concurrent_per_thread: 4,
        })
        .expect("v8 engine"),
    );
    let host = MockHostOps::new();

    let graph = Arc::new(ModuleGraph::single_esm(
        "prio-worker",
        1,
        "index.mjs",
        r#"
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const delay = Number(url.searchParams.get('delay') || '0');
    if (delay > 0) {
      await new Promise((r) => setTimeout(r, delay));
    }
    return new Response(url.pathname);
  },
};
"#,
    ));

    // Warm module first
    let _ = engine
        .invoke(
            InvocationRequest::new(graph.clone(), HttpRequest::get("https://p.invalid/warm")),
            host.clone(),
        )
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();

    // Launch P2 background requests and a P0 critical request concurrently on the single V8 lane
    let mut p2_handles = Vec::new();
    for i in 0..8 {
        let eng = engine.clone();
        let g = graph.clone();
        let h = host.clone();
        p2_handles.push(tokio::spawn(async move {
            let (head, body, _) = eng
                .invoke(
                    InvocationRequest::new(
                        g,
                        HttpRequest::get(format!("https://p.invalid/p2-{i}?delay=15")),
                    )
                    .with_priority(Priority::Background),
                    h,
                )
                .await
                .unwrap()
                .into_buffered()
                .await
                .unwrap();
            assert_eq!(head.status, 200);
            String::from_utf8(body).unwrap()
        }));
    }

    let p0_start = std::time::Instant::now();
    let (p0_head, p0_body, _) = engine
        .invoke(
            InvocationRequest::new(
                graph.clone(),
                HttpRequest::get("https://p.invalid/p0-fast?delay=5"),
            )
            .with_priority(Priority::Critical),
            host.clone(),
        )
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    let p0_elapsed = p0_start.elapsed();
    assert_eq!(p0_head.status, 200);
    assert_eq!(p0_body, b"/p0-fast");
    assert!(
        p0_elapsed < std::time::Duration::from_millis(250),
        "P0 invocation took too long under P2 load: {p0_elapsed:?}"
    );

    for (i, h) in p2_handles.into_iter().enumerate() {
        assert_eq!(h.await.unwrap(), format!("/p2-{i}"));
    }

    engine.shutdown().await;
}

#[tokio::test]
async fn streaming_backpressure_slow_reader_delivers_all_chunks_without_blocking_v8_thread() {
    let engine = Arc::new(
        V8Engine::new(V8EngineConfig {
            worker_threads: 1,
            max_cached_contexts_per_thread: 8,
            max_concurrent_per_thread: 16,
        })
        .expect("v8 engine"),
    );
    let host = MockHostOps::new();

    let graph = Arc::new(ModuleGraph::single_esm(
        "slow-reader-backpressure",
        1,
        "index.mjs",
        r#"
export default {
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/fast') {
      return new Response('fast-ok');
    }
    const count = Number(url.searchParams.get('count') || '0');
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < count; i++) {
          controller.enqueue(new Uint8Array([i & 0xff]));
        }
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    });
  },
};
"#,
    ));

    let limits = ExecutionLimits {
        wall_timeout_ms: 60_000,
        request_cpu_ms: 2_000,
        ..ExecutionLimits::default()
    };

    let read_slow_stream = |count: usize| {
        let eng = engine.clone();
        let g = graph.clone();
        let h = host.clone();
        let lim = limits.clone();
        async move {
            let req = InvocationRequest::new(
                g,
                HttpRequest::get(format!("https://bp.invalid/stream?count={count}")),
            )
            .with_limits(lim);
            let resp = eng.invoke(req, h).await.expect("streaming invoke ok");
            assert_eq!(resp.head.status, 200);
            let ResponseBody::Stream(mut stream) = resp.body else {
                panic!("expected streaming body for count={count}");
            };
            let mut received = Vec::with_capacity(count);
            while let Some(chunk_res) = stream.next_chunk().await {
                let chunk = chunk_res.expect("chunk ok");
                received.extend_from_slice(&chunk);
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            let stats = resp
                .completion
                .await
                .expect("completion channel ok")
                .expect("invocation stats ok");
            let _ = stats;
            let expected: Vec<u8> = (0..count).map(|i| (i & 0xff) as u8).collect();
            assert_eq!(
                received.len(),
                count,
                "count={count}: expected {count} bytes, got {}",
                received.len()
            );
            assert_eq!(received, expected, "count={count}: byte sequence mismatch");
        }
    };

    // Concurrent fast probe on the SAME 1-thread V8Engine while the 200-chunk stream is paused
    // under channel backpressure (after 150ms, all 32 buffer slots are full and chunk #33 is
    // suspended in `reserve_owned()`).
    let fast_probe = {
        let eng = engine.clone();
        let g = graph.clone();
        let h = host.clone();
        let lim = limits.clone();
        async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            let t0 = Instant::now();
            let req = InvocationRequest::new(g, HttpRequest::get("https://bp.invalid/fast"))
                .with_limits(lim);
            let (head, body, _) = eng
                .invoke(req, h)
                .await
                .expect("fast probe invoke ok")
                .into_buffered()
                .await
                .expect("fast probe buffered ok");
            let elapsed = t0.elapsed();
            assert_eq!(head.status, 200);
            assert_eq!(body, b"fast-ok");
            assert!(
                elapsed < Duration::from_millis(500),
                "V8 worker thread was blocked during backpressure: fast probe took {elapsed:?}"
            );
        }
    };

    tokio::join!(
        read_slow_stream(2),
        read_slow_stream(32),
        read_slow_stream(33),
        read_slow_stream(100),
        read_slow_stream(200),
        fast_probe,
    );

    engine.shutdown().await;
}

#[tokio::test]
async fn buffered_response_exceeding_max_response_bytes_returns_explicit_error() {
    let engine = make_engine(1);
    let host = MockHostOps::new();

    let graph = Arc::new(ModuleGraph::single_esm(
        "buffered-limit",
        1,
        "index.mjs",
        r#"
export default {
  fetch(request) {
    const url = new URL(request.url);
    const size = Number(url.searchParams.get('size') || '0');
    return new Response(new Uint8Array(size), { status: 200 });
  },
};
"#,
    ));

    let limit_bytes = 4096usize;
    let limits = ExecutionLimits {
        max_response_bytes: limit_bytes,
        ..ExecutionLimits::default()
    };

    // Exact boundary succeeds with HTTP 200
    let (head, body, _) = engine
        .invoke(
            InvocationRequest::new(
                graph.clone(),
                HttpRequest::get(format!("https://lim.invalid/?size={limit_bytes}")),
            )
            .with_limits(limits.clone()),
            host.clone(),
        )
        .await
        .expect("exact limit must succeed")
        .into_buffered()
        .await
        .expect("buffered ok");
    assert_eq!(head.status, 200);
    assert_eq!(body.len(), limit_bytes);

    // Exceeding max_response_bytes returns explicit ResponseSizeLimitExceeded (HTTP 502), never 200
    let over_size = limit_bytes + 1024;
    let req = InvocationRequest::new(
        graph,
        HttpRequest::get(format!("https://lim.invalid/?size={over_size}")),
    )
    .with_limits(limits);
    let grant = req.grant.clone();
    let err = engine
        .invoke(req, host)
        .await
        .err()
        .expect("oversized buffered response must fail explicitly");
    assert_eq!(
        err,
        EngineError::ResponseSizeLimitExceeded {
            limit_bytes,
            actual_bytes: over_size,
        }
    );
    assert_eq!(err.http_status(), 502);
    assert!(
        !grant.is_active(),
        "grant must be revoked on ResponseSizeLimitExceeded"
    );

    engine.shutdown().await;
}

/// Build with --features heap-diagnostics to reproduce the 33/32 regression without a service.
#[cfg(feature = "heap-diagnostics")]
async fn check_rotation(
    graph: Arc<ModuleGraph>,
    host: Arc<dyn HostOps>,
    request: HttpRequest,
    expected: &str,
) {
    let engine = V8Engine::new(V8EngineConfig {
        worker_threads: 1,
        max_cached_contexts_per_thread: 32,
        ..Default::default()
    }).unwrap();
    let graphs: Vec<_> = (0..33).map(|idx| {
        let mut g = (*graph).clone();
        g.id = format!("{}-{idx}", graph.id);
        Arc::new(g)
    }).collect();
    let mut initial_id = None;
    let mut latencies = Vec::new();
    let mut plateau = Vec::new();
    for i in 0..5000 {
        let start = Instant::now();
        let req = InvocationRequest::new(graphs[i % 33].clone(), request.clone());
        let (head, body, stats) = engine.invoke(req, host.clone()).await
            .unwrap_or_else(|e| panic!("{} request {}: {e}", graph.id, i+1))
            .into_buffered().await.unwrap();
        latencies.push(start.elapsed().as_micros());
        assert_eq!(head.status, 200);
        assert!(String::from_utf8_lossy(&body).contains(expected));
        assert!(!stats.context_cache_hit);
        if i == 0 || (i + 1) % 500 == 0 {
            let heap = engine.sample_heap().await.unwrap();
            let rss_kib = Command::new("ps").args(["-o", "rss=", "-p", &std::process::id().to_string()])
                .output().ok().and_then(|out| String::from_utf8_lossy(&out.stdout).trim().parse::<usize>().ok());
            eprintln!("{} n={} {heap:?} rss_kib={rss_kib:?}", graph.id, i+1);
            assert_eq!(heap.isolate_id, *initial_id.get_or_insert(heap.isolate_id));
            assert!(heap.native_contexts <= 33);
            if i >= 999 {
                plateau.push(heap.used_bytes);
            }
        }
    }
    // Allow some code/metadata variation but reject continued linear heap growth.
    assert!(plateau.last().unwrap() < &(plateau[0] * 3 / 2));
    latencies.sort_unstable();
    eprintln!("{} p50={} p95={} p99={} us",graph.id,latencies[2499],latencies[4749],latencies[4949]);
    engine.shutdown().await;
}
