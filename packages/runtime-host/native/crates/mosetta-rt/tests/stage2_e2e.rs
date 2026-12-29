#![cfg(feature = "v8")]

use mosetta_engine_v8::{V8Engine, V8EngineConfig};
use mosetta_host_api::{
    HostOps, HttpRequest, InvocationGrant, InvocationRequest, JsEngine, ModuleGraph,
};
use mosetta_host_ops::{RealHostOps, RealHostOpsConfig};
use mosetta_sql::{SqlEngine, SqlEngineConfig, SqlValue, SyncMode};
use mosetta_storage::{ObjectStore, ObjectStoreConfig, PutOptions, StorageLayout};
use serde_json::{Value as JsonValue, json};
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use tempfile::TempDir;

#[tokio::test]
async fn v8_real_host_ops_unmodified_perf_catalog_and_object_store_e2e() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../..");
    let tmp_dir = TempDir::new().unwrap();

    // Bundle REAL unmodified `tools/performance/fixtures/tiles/perfCatalog/perfCatalog.server.ts`
    let build_mjs = tmp_dir.path().join("bundle.mjs");
    let out_file = tmp_dir.path().join("perfCatalog.esm.mjs");
    std::fs::write(
        &build_mjs,
        r#"
import { createRequire } from 'node:module';
import path from 'node:path';
const repoRoot = process.argv[2];
const outFile = process.argv[3];
const require = createRequire(path.join(repoRoot, 'packages/cli/package.json'));
const esbuild = require('esbuild');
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
  entryPoints: [path.join(repoRoot, 'tools/performance/fixtures/tiles/perfCatalog/perfCatalog.server.ts')],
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
  outfile: outFile,
  logLevel: 'error',
});
"#,
    )
    .unwrap();
    let status = Command::new("node")
        .arg(&build_mjs)
        .arg(&repo_root)
        .arg(&out_file)
        .status()
        .expect("run node esbuild");
    assert!(status.success(), "esbuild bundling failed");

    let perf_mod = Arc::new(ModuleGraph::single_esm(
        "perfCatalog-e2e",
        1,
        "perfCatalog.esm.mjs",
        std::fs::read_to_string(&out_file).unwrap(),
    ));

    let sql = SqlEngine::open_primary(
        SqlEngineConfig::new(tmp_dir.path().join("sql"))
            .with_sync_mode(SyncMode::FullFsync)
            .with_readers_per_db(8),
    )
    .unwrap();
    let storage = ObjectStore::open(
        ObjectStoreConfig::new(tmp_dir.path().join("store")).with_layout(StorageLayout::Digest),
    )
    .unwrap();
    let host = RealHostOps::new(sql.clone(), storage.clone(), RealHostOpsConfig::default()).unwrap();
    let host_dyn: Arc<dyn HostOps> = host.clone();

    let engine = Arc::new(
        V8Engine::new(V8EngineConfig {
            worker_threads: 4,
            max_cached_contexts_per_thread: 8,
            ..V8EngineConfig::default()
        })
        .unwrap(),
    );

    let owner_hdr = r#"{"id":"__LEASED_OWNER__"}"#;
    let project = "e2e-catalog";

    // 1. Seed via real `CatalogOrder { op: "seed" }`
    let seed_req = HttpRequest::post(
        "https://site.invalid/perfCatalog/catalogOrder",
        serde_json::to_vec(&json!({ "op": "seed", "marker": "B", "i": 0, "hot": false })).unwrap(),
    )
    .with_header("content-type", "application/json")
    .with_header("x-mosetta-identity", owner_hdr);
    let (h, b, _) = engine
        .invoke(
            InvocationRequest::new(perf_mod.clone(), seed_req)
                .with_grant(InvocationGrant::for_project(project, 50)),
            host_dyn.clone(),
        )
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    assert_eq!(h.status, 200, "seed failed: {}", String::from_utf8_lossy(&b));

    // 2. Verify `listCatalog` JOIN returns 20 seeded products
    let list_req = HttpRequest::post(
        "https://site.invalid/perfCatalog/listCatalog",
        serde_json::to_vec(&json!({ "i": 0 })).unwrap(),
    )
    .with_header("content-type", "application/json");
    let (lh, lb, _) = engine
        .invoke(
            InvocationRequest::new(perf_mod.clone(), list_req)
                .with_grant(InvocationGrant::for_project(project, 50)),
            host_dyn.clone(),
        )
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    assert_eq!(lh.status, 200);
    let list_json: JsonValue = serde_json::from_slice(&lb).unwrap();
    assert_eq!(list_json["products"].as_array().unwrap().len(), 20);
    assert_eq!(list_json["products"][0]["catalog"], "Catalog-B");

    // 3. Concurrent `order + receipt` (8 tasks x 12 orders = 96 real F_FULLFSYNC transactions!)
    let mut handles = Vec::new();
    for w in 0..8usize {
        let eng = engine.clone();
        let m = perf_mod.clone();
        let hd = host_dyn.clone();
        handles.push(tokio::spawn(async move {
            for k in 0..12usize {
                let order_id = 100 + w * 12 + k;
                let order_req = HttpRequest::post(
                    "https://site.invalid/perfCatalog/catalogOrder",
                    serde_json::to_vec(&json!({
                        "op": "order",
                        "marker": "B",
                        "i": order_id,
                        "hot": k % 2 == 0,
                    }))
                    .unwrap(),
                )
                .with_header("content-type", "application/json")
                .with_header("x-mosetta-identity", owner_hdr);
                let (oh, ob, _) = eng
                    .invoke(
                        InvocationRequest::new(m.clone(), order_req)
                            .with_grant(InvocationGrant::for_project(project, 50)),
                        hd.clone(),
                    )
                    .await
                    .unwrap()
                    .into_buffered()
                    .await
                    .unwrap();
                assert_eq!(oh.status, 200, "order failed: {}", String::from_utf8_lossy(&ob));

                let rec_req = HttpRequest::post(
                    "https://site.invalid/perfCatalog/catalogOrder",
                    serde_json::to_vec(&json!({
                        "op": "receipt",
                        "marker": "B",
                        "i": order_id,
                        "hot": k % 2 == 0,
                    }))
                    .unwrap(),
                )
                .with_header("content-type", "application/json")
                .with_header("x-mosetta-identity", owner_hdr);
                let (rh, rb, _) = eng
                    .invoke(
                        InvocationRequest::new(m.clone(), rec_req)
                            .with_grant(InvocationGrant::for_project(project, 50)),
                        hd.clone(),
                    )
                    .await
                    .unwrap()
                    .into_buffered()
                    .await
                    .unwrap();
                assert_eq!(rh.status, 200, "receipt failed: {}", String::from_utf8_lossy(&rb));
                let rjson: JsonValue = serde_json::from_slice(&rb).unwrap();
                let lines = rjson["lines"].as_array().unwrap();
                assert_eq!(lines.len(), 2);
                for line in lines {
                    assert_eq!(
                        line["stock"].as_i64().unwrap() + line["sold"].as_i64().unwrap(),
                        1_000_000
                    );
                }
            }
        }));
    }
    for handle in handles {
        handle.await.unwrap();
    }

    let broken = sql
        .query_json(
            &format!("app_{project}"),
            "SELECT COUNT(*) FROM products p WHERE p.stock + (SELECT SUM(l.qty) FROM lines l WHERE l.product = p.id) != 1000000",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(broken.rows[0][0], SqlValue::Integer(0));

    // 4. End-to-end 3-RPC Object Store worker through V8Engine + RealHostOps + mosetta-storage
    for i in 0..3 {
        storage
            .put_bytes(
                "code",
                &format!("e2e/k{i}.json"),
                format!("{{\"i\":{i}}}").as_bytes(),
                PutOptions {
                    content_type: Some("application/json".into()),
                    ..PutOptions::default()
                },
            )
            .await
            .unwrap();
    }
    let store_mod = Arc::new(ModuleGraph::single_esm(
        "store-e2e",
        1,
        "index.mjs",
        r#"
export default {
  async fetch(_req, env) {
    await env.STORE.put('e2e/written.txt', 'from-v8', { contentType: 'text/plain' });
    const head = await env.STORE.head('e2e/written.txt');
    const got = await env.STORE.get('e2e/written.txt');
    let bytes = 0;
    for (let i = 0; i < 3; i++) {
      const o = await env.STORE.get('e2e/k' + i + '.json');
      bytes += o.size;
    }
    const listed = await env.STORE.list('e2e/');
    async function exercise(key) {
      const results = await Promise.all(['one', 'two'].map(body =>
        env.STORE.put(key, body, { bucket: 'code', ifNoneMatch: '*' })));
      const first = await env.STORE.get(key, 'code');
      const changed = await env.STORE.put(key, 'changed', { bucket: 'code', ifMatch: first.etag });
      const stale = await env.STORE.put(key, 'wrong', { bucket: 'code', ifMatch: first.etag });
      const current = await env.STORE.get(key, 'code');
      return results.filter(result => result.ok).length === 1 &&
        results.filter(result => result.preconditionFailed && !result.ok).length === 1 &&
        changed.ok && changed.etag !== first.etag && !stale.ok && stale.preconditionFailed &&
        current.body === 'changed' && current.etag === changed.etag;
    }
    return Response.json({
      conditional: env.STORE.supportsConditionalWrites,
      blob: await exercise('projects/probe/code.js'),
      binding: await exercise('projects/probe/releases/bindings/contract/v1.json'),
      headFound: head.found,
      body: got.body,
      bytes,
      count: listed.items.length,
    });
  },
};
"#,
    ));
    let (sh, sb, _) = engine
        .invoke(
            InvocationRequest::new(store_mod, HttpRequest::get("https://site.invalid/store")),
            host_dyn,
        )
        .await
        .unwrap()
        .into_buffered()
        .await
        .unwrap();
    assert_eq!(sh.status, 200, "store e2e failed: {}", String::from_utf8_lossy(&sb));
    let sjson: JsonValue = serde_json::from_slice(&sb).unwrap();
    assert_eq!(sjson["headFound"], true);
    assert_eq!(sjson["body"], "from-v8");
    assert_eq!(sjson["count"], 4);
    assert_eq!(sjson["conditional"], true);
    assert_eq!(sjson["blob"], true);
    assert_eq!(sjson["binding"], true);

    engine.shutdown().await;
    sql.shutdown();
}
