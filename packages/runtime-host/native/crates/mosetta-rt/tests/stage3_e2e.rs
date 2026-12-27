#![cfg(feature = "v8")]

use http_body_util::{BodyExt, Empty};
use hyper_util::rt::{TokioExecutor, TokioIo};
use mosetta_engine_v8::{V8Engine, V8EngineConfig};
use mosetta_host_api::{ExecutionLimits, HostOps, JsEngine, ModuleGraph};
use mosetta_host_ops::{RealHostOps, RealHostOpsConfig};
use mosetta_ingress::{
    EdgeCacheConfig, IngressConfig, IngressServer, IngressState, RateLimitConfig,
    StaticModuleResolver, SystemRole,
};
use mosetta_orchestrator::{FairAdmissionConfig, Orchestrator, OrchestratorConfig};
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig, SqlValue, SyncMode};
use mosetta_storage::{ObjectStore, ObjectStoreConfig};
use serde_json::{Value as JsonValue, json};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

async fn setup_registry(sql: &SqlEngine, projects: &[(&str, &str)]) {
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, subdomain TEXT NOT NULL UNIQUE, status TEXT NOT NULL, mode TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 1)",
            vec![],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
    for (id, sub) in projects {
        sql.query_prepared(
            "registry",
            PreparedSql::new(
                "INSERT OR REPLACE INTO projects (id, subdomain, status, mode, ready) VALUES (?, ?, 'active', 'shared', 1)",
                vec![SqlValue::Text((*id).into()), SqlValue::Text((*sub).into())],
            ),
            QueryPriority::High,
        )
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn http_sse_streams_first_frame_before_second_timer_and_disconnect_revokes_grant() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    setup_registry(&sql, &[("sse-app", "sse")]).await;

    let sse_mod = Arc::new(ModuleGraph::single_esm(
        "prj:sse-app:main",
        1,
        "index.mjs",
        r#"
export default {
  fetch() {
    let timer = null;
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode('data: frame-1\n\n'));
        timer = setTimeout(() => {
          try {
            controller.enqueue(enc.encode('data: frame-2\n\n'));
            controller.close();
          } catch {}
        }, 2500);
      },
      cancel() {
        if (timer !== null) clearTimeout(timer);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      },
    });
  },
};
"#,
    ));

    let engine: Arc<dyn JsEngine> = Arc::new(
        V8Engine::new(V8EngineConfig {
            worker_threads: 2,
            max_cached_contexts_per_thread: 8,
            ..V8EngineConfig::default()
        })
        .unwrap(),
    );
    let host_ops: Arc<dyn HostOps> =
        RealHostOps::new(sql.clone(), storage.clone(), RealHostOpsConfig::default()).unwrap();
    let orch = Orchestrator::new(
        engine,
        host_ops,
        OrchestratorConfig {
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );
    let resolver = StaticModuleResolver::new();
    resolver.register_project("sse-app", "main", sse_mod, ExecutionLimits::default());

    let cfg = IngressConfig {
        platform_domain: "mosetta.link".into(),
        projects_domain: "sites.mosetta.link".into(),
        rate_limit: RateLimitConfig {
            enabled: false,
            ..RateLimitConfig::default()
        },
        ..IngressConfig::default()
    };
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), resolver);
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();

    // Open a raw TCP HTTP/1.1 connection so we can verify zero-buffer delivery of frame-1
    // BEFORE the 2.5s timer fires, and then hard-close the TCP socket to trigger cancellation!
    let mut tcp = TcpStream::connect(server.public_addr).await.unwrap();
    tcp.write_all(
        b"GET /events HTTP/1.1\r\nHost: sse.sites.mosetta.link\r\nConnection: close\r\n\r\n",
    )
    .await
    .unwrap();

    let t0 = Instant::now();
    let mut received = Vec::new();
    let mut buf = [0u8; 1024];
    while !String::from_utf8_lossy(&received).contains("data: frame-1\n\n") {
        let n = tokio::time::timeout(Duration::from_millis(800), tcp.read(&mut buf))
            .await
            .expect("timed out waiting for first SSE frame")
            .unwrap();
        assert!(n > 0, "stream closed before first SSE frame");
        received.extend_from_slice(&buf[..n]);
    }
    let frame1_ms = t0.elapsed().as_millis();
    assert!(
        frame1_ms < 800,
        "frame-1 must arrive well before the 2500ms second timer (got {frame1_ms}ms)"
    );
    assert!(
        !String::from_utf8_lossy(&received).contains("frame-2"),
        "frame-2 must not have fired yet"
    );
    assert_eq!(
        orch.metrics().active_grants,
        1,
        "InvocationGrant must be held while SSE stream is open"
    );

    // Hard-close client TCP socket -> server detects disconnect, cancels stream, revokes grant!
    drop(tcp);

    // Wait for immediate revocation (must happen well before the 2500ms second timer!)
    let cancel_t0 = Instant::now();
    tokio::time::timeout(Duration::from_millis(800), async {
        while orch.metrics().active_grants > 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("InvocationGrant was not revoked promptly after client TCP disconnect");
    assert!(
        cancel_t0.elapsed() < Duration::from_millis(800),
        "revocation took too long: {:?}",
        cancel_t0.elapsed()
    );
    assert_eq!(orch.metrics().active_grants, 0);
    assert!(orch.metrics().grants_revoked >= 1);

    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}

#[tokio::test]
async fn http_e2e_perf_catalog_react19_ssr_and_http2_h2c() {
    let dir = TempDir::new().unwrap();
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../..");

    // Bundle unmodified perfCatalog.server.ts and real React 19 SSR via esbuild
    let build_mjs = dir.path().join("build_stage3_test.mjs");
    let perf_out = dir.path().join("perfCatalog.esm.mjs");
    let ssr_src = dir.path().join("ssr.tsx");
    let ssr_out = dir.path().join("reactSsr.esm.mjs");
    std::fs::write(
        &ssr_src,
        r#"
import React from 'react';
import { renderToString } from 'react-dom/server';
function App() {
  return React.createElement('main', null,
    React.createElement('h1', null, 'Mosetta Stage 3 React 19 SSR'),
    React.createElement('p', null, 'Rendered inside V8 behind mosetta-ingress'),
  );
}
export default {
  fetch() {
    return new Response('<!doctype html>' + renderToString(React.createElement(App)), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  },
};
"#,
    )
    .unwrap();
    std::fs::write(
        &build_mjs,
        r#"
import { createRequire } from 'node:module';
import path from 'node:path';
const [repoRoot, perfOut, ssrSrc, ssrOut] = process.argv.slice(2);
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
  bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022',
  tsconfigRaw: JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
  nodePaths: [path.join(repoRoot, 'node_modules'), path.join(repoRoot, 'packages/server-action/node_modules')],
  plugins: [mosettaResolve], outfile: perfOut, logLevel: 'error',
});
await esbuild.build({
  entryPoints: [ssrSrc],
  bundle: true, format: 'esm', platform: 'browser', conditions: ['browser', 'import', 'default'],
  mainFields: ['module', 'main'], target: 'es2022',
  nodePaths: [path.join(repoRoot, 'node_modules'), path.join(repoRoot, 'packages/react/node_modules')],
  outfile: ssrOut, logLevel: 'error',
});
"#,
    )
    .unwrap();
    let st = Command::new("node")
        .arg(&build_mjs)
        .arg(&repo_root)
        .arg(&perf_out)
        .arg(&ssr_src)
        .arg(&ssr_out)
        .status()
        .unwrap();
    assert!(st.success(), "esbuild bundling failed");

    let perf_mod = Arc::new(ModuleGraph::single_esm(
        "prj:perf-catalog:main",
        1,
        "perfCatalog.esm.mjs",
        std::fs::read_to_string(&perf_out).unwrap(),
    ));
    let ssr_mod = Arc::new(ModuleGraph::single_esm(
        "prj:react-ssr:main",
        1,
        "reactSsr.esm.mjs",
        std::fs::read_to_string(&ssr_out).unwrap(),
    ));
    let api_mod = Arc::new(ModuleGraph::single_esm(
        "sys:api",
        1,
        "index.mjs",
        "export default { fetch(req) { return Response.json({ ok: true, url: req.url }); } };",
    ));

    let sql = SqlEngine::open_primary(
        SqlEngineConfig::new(dir.path().join("sql"))
            .with_sync_mode(SyncMode::FullFsync)
            .with_readers_per_db(8),
    )
    .unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    setup_registry(&sql, &[("perf-catalog", "perf"), ("react-ssr", "ssr")]).await;

    // 4 V8 worker threads with cooperative I/O multiplexing (`max_concurrent_per_thread = 8`)
    let engine: Arc<dyn JsEngine> = Arc::new(
        V8Engine::new(V8EngineConfig {
            worker_threads: 4,
            max_cached_contexts_per_thread: 16,
            max_concurrent_per_thread: 8,
        })
        .unwrap(),
    );
    let host_ops: Arc<dyn HostOps> =
        RealHostOps::new(sql.clone(), storage.clone(), RealHostOpsConfig::default()).unwrap();
    let orch = Orchestrator::new(
        engine,
        host_ops,
        OrchestratorConfig {
            admission: FairAdmissionConfig {
                max_inflight_per_project: 32,
                max_project_inflight: 64,
                ..FairAdmissionConfig::default()
            },
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let resolver = StaticModuleResolver::new();
    resolver.register_system(SystemRole::Api, api_mod, ExecutionLimits::default());
    resolver.register_project("perf-catalog", "main", perf_mod, ExecutionLimits::default());
    resolver.register_project("react-ssr", "main", ssr_mod, ExecutionLimits::default());

    let cfg = IngressConfig {
        platform_domain: "mosetta.link".into(),
        projects_domain: "sites.mosetta.link".into(),
        edge_cache: EdgeCacheConfig {
            enabled: true,
            ..EdgeCacheConfig::default()
        },
        rate_limit: RateLimitConfig {
            enabled: false,
            ..RateLimitConfig::default()
        },
        ..IngressConfig::default()
    };
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), resolver);
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await.unwrap();
    let base = format!("http://{}", server.public_addr);
    let client = reqwest::Client::new();
    let owner_hdr = r#"{"id":"__LEASED_OWNER__"}"#;

    // 1. Real HTTP perfCatalog: seed -> listCatalog -> 16-way concurrent order+receipt under F_FULLFSYNC
    let seed = client
        .post(format!("{base}/perfCatalog/catalogOrder"))
        .header("host", "perf.sites.mosetta.link")
        .header("content-type", "application/json")
        .header("x-mosetta-identity", owner_hdr)
        .body(serde_json::to_vec(&json!({ "op": "seed", "marker": "A", "i": 0, "hot": false })).unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(seed.status(), 200);

    let list = client
        .post(format!("{base}/perfCatalog/listCatalog"))
        .header("host", "perf.sites.mosetta.link")
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&json!({ "i": 1 })).unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(list.status(), 200);

    let metrics_before = sql.metrics_snapshot();
    let mut handles = Vec::new();
    for w in 0..16usize {
        let c = client.clone();
        let u = format!("{base}/perfCatalog/catalogOrder");
        handles.push(tokio::spawn(async move {
            for k in 0..4usize {
                let id = 1000 + w * 4 + k;
                let r1 = c
                    .post(&u)
                    .header("host", "perf.sites.mosetta.link")
                    .header("content-type", "application/json")
                    .header("x-mosetta-identity", owner_hdr)
                    .body(serde_json::to_vec(&json!({ "op": "order", "marker": "A", "i": id, "hot": false })).unwrap())
                    .send()
                    .await
                    .unwrap();
                assert_eq!(r1.status(), 200);
                let r2 = c
                    .post(&u)
                    .header("host", "perf.sites.mosetta.link")
                    .header("content-type", "application/json")
                    .header("x-mosetta-identity", owner_hdr)
                    .body(serde_json::to_vec(&json!({ "op": "receipt", "marker": "A", "i": id, "hot": false })).unwrap())
                    .send()
                    .await
                    .unwrap();
                assert_eq!(r2.status(), 200);
                let parsed: JsonValue = serde_json::from_slice(&r2.bytes().await.unwrap()).unwrap();
                for line in parsed["lines"].as_array().unwrap() {
                    assert_eq!(
                        line["stock"].as_i64().unwrap() + line["sold"].as_i64().unwrap(),
                        1_000_000
                    );
                }
            }
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
    let metrics_after = sql.metrics_snapshot();
    let dw = metrics_after.total_writes - metrics_before.total_writes;
    let dg = metrics_after.total_groups - metrics_before.total_groups;
    let avg_group = dw as f64 / dg.max(1) as f64;
    assert!(
        metrics_after.max_group_size >= 4,
        "4-thread cooperative V8 multiplexing must batch >= 4 writes into Group Commit under F_FULLFSYNC (avgGroup={avg_group:.2}, maxGroup={})",
        metrics_after.max_group_size
    );

    // 2. Real React 19 SSR (uncached because of `Cache-Control: no-store`)
    let ssr_resp = client
        .get(format!("{base}/"))
        .header("host", "ssr.sites.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(ssr_resp.status(), 200);
    assert_eq!(
        ssr_resp.headers().get("x-mosetta-edge-cache").unwrap(),
        "BYPASS"
    );
    let html = ssr_resp.text().await.unwrap();
    assert!(html.starts_with("<!doctype html>"));
    assert!(html.contains("Mosetta Stage 3 React 19 SSR"));

    // 3. Real HTTP/2 (h2c prior-knowledge) request on the exact same unified public port!
    let h2_tcp = TcpStream::connect(server.public_addr).await.unwrap();
    let (mut h2_sender, h2_conn) =
        hyper::client::conn::http2::handshake(TokioExecutor::new(), TokioIo::new(h2_tcp))
            .await
            .unwrap();
    let h2_bg = tokio::spawn(async move {
        let _ = h2_conn.await;
    });
    let h2_req = http::Request::builder()
        .version(http::Version::HTTP_2)
        .uri("http://api.mosetta.link/v1/h2-check")
        .body(Empty::<bytes::Bytes>::new())
        .unwrap();
    let h2_resp = h2_sender.send_request(h2_req).await.unwrap();
    assert_eq!(h2_resp.version(), http::Version::HTTP_2);
    assert_eq!(h2_resp.status(), 200);
    let h2_body = h2_resp.into_body().collect().await.unwrap().to_bytes();
    let h2_json: JsonValue = serde_json::from_slice(&h2_body).unwrap();
    assert_eq!(h2_json["ok"], true);
    assert!(h2_json["url"].as_str().unwrap().contains("/v1/h2-check"));

    drop(h2_sender);
    h2_bg.abort();
    server.shutdown().await;
    orch.shutdown().await;
    sql.shutdown();
}
