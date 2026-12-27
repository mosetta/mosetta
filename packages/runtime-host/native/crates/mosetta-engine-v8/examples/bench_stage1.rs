#[cfg(not(feature = "v8"))]
fn main() {
    eprintln!("bench_stage1 requires the `v8` feature");
}

#[cfg(feature = "v8")]
#[tokio::main]
async fn main() {
    use mosetta_engine_v8::{V8Engine, V8EngineConfig};
    use mosetta_host_api::{
        HttpRequest, InvocationRequest, JsEngine, MockEngine, MockHostOps, ModuleGraph,
    };
    use serde_json::json;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::Arc;
    use std::time::Instant;

    async fn run_bench(
        label: &str,
        engine: &Arc<dyn JsEngine>,
        module: Arc<ModuleGraph>,
        host: Arc<MockHostOps>,
        req_template: HttpRequest,
        concurrency: usize,
        total_requests: usize,
    ) {
        // Warmup
        for _ in 0..(concurrency * 2) {
            let r = engine
                .invoke(InvocationRequest::new(module.clone(), req_template.clone()), host.clone())
                .await
                .expect("warmup invoke");
            let (head, _, _) = r.into_buffered().await.expect("warmup body");
            assert_eq!(head.status, 200);
        }

        let per_worker = total_requests / concurrency;
        let t0 = Instant::now();
        let mut handles = Vec::with_capacity(concurrency);
        for _ in 0..concurrency {
            let eng = engine.clone();
            let m = module.clone();
            let h = host.clone();
            let tpl = req_template.clone();
            handles.push(tokio::spawn(async move {
                let mut lats = Vec::with_capacity(per_worker);
                for _ in 0..per_worker {
                    let s = Instant::now();
                    let resp = eng
                        .invoke(InvocationRequest::new(m.clone(), tpl.clone()), h.clone())
                        .await
                        .expect("bench invoke");
                    let (head, _, _) = resp.into_buffered().await.expect("bench body");
                    assert_eq!(head.status, 200);
                    lats.push(s.elapsed().as_micros() as u64);
                }
                lats
            }));
        }

        let mut all_lats = Vec::with_capacity(total_requests);
        for h in handles {
            all_lats.extend(h.await.unwrap());
        }
        let elapsed = t0.elapsed().as_secs_f64();
        all_lats.sort_unstable();
        let count = all_lats.len();
        let rps = (count as f64) / elapsed;
        let p50_ms = (all_lats[count / 2] as f64) / 1000.0;
        let p95_ms = (all_lats[(count * 95) / 100] as f64) / 1000.0;
        println!(
            "{label:<44} | {rps:>10.1} r/s | p50={p50_ms:>6.2} ms | p95={p95_ms:>6.2} ms | ok={count}/{count}"
        );
    }

    let host = MockHostOps::new();
    host.put_object("code", "bench/asset-0.json", b"{\"ok\":true,\"n\":0}".to_vec(), "application/json");
    host.put_object("code", "bench/asset-1.json", b"{\"ok\":true,\"n\":1}".to_vec(), "application/json");
    host.put_object("code", "bench/asset-2.json", b"{\"ok\":true,\"n\":2}".to_vec(), "application/json");
    host.set_sql_handler(Arc::new(|_ns, _sql, _params| {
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
    }));

    let ping_mod = Arc::new(ModuleGraph::single_esm(
        "bench-ping",
        1,
        "index.mjs",
        "export default { fetch() { return Response.json({ ok: true }); } };",
    ));
    let db1_mod = Arc::new(ModuleGraph::single_esm(
        "bench-db1",
        1,
        "index.mjs",
        "export default { async fetch(_req, env) { const r = await env.DATABASE.query('SELECT id FROM products WHERE id=?', [1]); return Response.json({ rows: r.rows.length }); } };",
    ));
    let db5_mod = Arc::new(ModuleGraph::single_esm(
        "bench-db5",
        1,
        "index.mjs",
        "export default { async fetch(_req, env) { let n = 0; for (let i = 0; i < 5; i++) { const r = await env.DATABASE.query('SELECT id FROM products WHERE id=?', [i+1]); n += r.rows.length; } return Response.json({ rows: n }); } };",
    ));
    let store3_mod = Arc::new(ModuleGraph::single_esm(
        "bench-store3",
        1,
        "index.mjs",
        "export default { async fetch(_req, env) { let b = 0; for (let i = 0; i < 3; i++) { const o = await env.STORE.get('bench/asset-' + i + '.json'); b += o.size; } return Response.json({ bytes: b }); } };",
    ));

    // Bundle real perfCatalog + React 19 SSR ESM
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../..");
    let tmp_dir = std::env::temp_dir().join(format!("mosetta-bench-stage1-{}", std::process::id()));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let build_mjs = tmp_dir.join("build.mjs");
    std::fs::write(
        &build_mjs,
        r#"
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const repoRoot = process.argv[2];
const outDir = process.argv[3];
const require = createRequire(path.join(repoRoot, 'packages/cli/package.json'));
const esbuild = require('esbuild');
const srcDir = path.join(outDir, 'src');
fs.mkdirSync(srcDir, { recursive: true });
const perfSrc = fs.readFileSync(path.join(repoRoot, 'tools/performance/fixtures/tiles/perfCatalog/perfCatalog.server.ts'), 'utf8')
  .replaceAll('__LEASED_OWNER__', 'owner-bench');
fs.writeFileSync(path.join(srcDir, 'perfCatalog.server.ts'), perfSrc);
fs.copyFileSync(path.join(repoRoot, 'tools/performance/fixtures/tiles/perfCatalog/perfCatalogCommon.ts'), path.join(srcDir, 'perfCatalogCommon.ts'));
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
  bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022',
  tsconfigRaw: JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
  nodePaths: [path.join(repoRoot, 'node_modules'), path.join(repoRoot, 'packages/server-action/node_modules')],
  plugins: [mosettaResolve], outfile: path.join(outDir, 'perfCatalog.esm.mjs'), logLevel: 'error',
});
fs.writeFileSync(path.join(srcDir, 'ssr.tsx'), `
import React from 'react';
import { renderToString } from 'react-dom/server';
const items = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, name: 'Product #' + (i + 1), price: 100 + i * 7 }));
function Page() {
  return React.createElement('main', null,
    React.createElement('h1', null, 'Mosetta React 19 SSR Benchmark'),
    React.createElement('ul', null, items.map((it) => React.createElement('li', { key: it.id }, it.name + ' — $' + it.price))),
  );
}
export default {
  fetch() {
    return new Response('<!doctype html>' + renderToString(React.createElement(Page)), { headers: { 'content-type': 'text/html; charset=utf-8' } });
  },
};
`);
await esbuild.build({
  entryPoints: [path.join(srcDir, 'ssr.tsx')],
  bundle: true, format: 'esm', platform: 'browser', conditions: ['browser', 'import', 'default'],
  mainFields: ['module', 'main'], target: 'es2022',
  nodePaths: [path.join(repoRoot, 'node_modules'), path.join(repoRoot, 'packages/react/node_modules')],
  outfile: path.join(outDir, 'reactSsr.esm.mjs'), logLevel: 'error',
});
"#,
    )
    .unwrap();
    let status = Command::new("node")
        .arg(&build_mjs)
        .arg(&repo_root)
        .arg(&tmp_dir)
        .status()
        .unwrap();
    assert!(status.success());

    let perf_mod = Arc::new(ModuleGraph::single_esm(
        "bench-perfCatalog",
        1,
        "perfCatalog.esm.mjs",
        std::fs::read_to_string(tmp_dir.join("perfCatalog.esm.mjs")).unwrap(),
    ));
    let ssr_mod = Arc::new(ModuleGraph::single_esm(
        "bench-react-ssr",
        1,
        "reactSsr.esm.mjs",
        std::fs::read_to_string(tmp_dir.join("reactSsr.esm.mjs")).unwrap(),
    ));

    let mock_engine: Arc<dyn JsEngine> = Arc::new(MockEngine::new());
    let v8_engine: Arc<dyn JsEngine> = Arc::new(
        V8Engine::new(V8EngineConfig {
            worker_threads: 4,
            max_cached_contexts_per_thread: 16,
            ..V8EngineConfig::default()
        })
        .unwrap(),
    );

    println!("=== Stage 1 Engine Benchmark (c=8, 4 V8 worker threads, upstream v8 158.1.0) ===");
    run_bench(
        "MockEngine 0-RPC Ping",
        &mock_engine,
        ping_mod.clone(),
        host.clone(),
        HttpRequest::get("https://bench.invalid/"),
        8,
        4000,
    )
    .await;
    run_bench(
        "V8Engine 0-RPC Ping (ESM)",
        &v8_engine,
        ping_mod,
        host.clone(),
        HttpRequest::get("https://bench.invalid/"),
        8,
        2000,
    )
    .await;
    run_bench(
        "V8Engine 1-RPC SQL SELECT (ESM)",
        &v8_engine,
        db1_mod,
        host.clone(),
        HttpRequest::get("https://bench.invalid/"),
        8,
        2000,
    )
    .await;
    run_bench(
        "V8Engine 5-RPC SQL SELECT (ESM)",
        &v8_engine,
        db5_mod,
        host.clone(),
        HttpRequest::get("https://bench.invalid/"),
        8,
        2000,
    )
    .await;
    run_bench(
        "V8Engine 3-RPC Object Store (ESM)",
        &v8_engine,
        store3_mod,
        host.clone(),
        HttpRequest::get("https://bench.invalid/"),
        8,
        2000,
    )
    .await;
    run_bench(
        "V8Engine Real perfCatalog ServerAction (ESM)",
        &v8_engine,
        perf_mod,
        host.clone(),
        HttpRequest::post(
            "https://bench.invalid/perfCatalog/listCatalog",
            serde_json::to_vec(&json!({ "i": 1 })).unwrap(),
        )
        .with_header("content-type", "application/json"),
        8,
        2000,
    )
    .await;
    run_bench(
        "V8Engine Real React 19 SSR 40 items (ESM)",
        &v8_engine,
        ssr_mod,
        host,
        HttpRequest::get("https://bench.invalid/"),
        8,
        800,
    )
    .await;

    let stats = v8_engine.stats();
    println!(
        "V8Engine stats: invocations={}, hits={}, misses={}, errors={}, cached_contexts={}",
        stats.total_invocations,
        stats.context_cache_hits,
        stats.context_cache_misses,
        stats.total_errors,
        stats.cached_contexts
    );
    v8_engine.shutdown().await;
    let _ = std::fs::remove_dir_all(&tmp_dir);
}
