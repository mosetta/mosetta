use anyhow::{Context, Result, anyhow, ensure};
use mosetta_engine_v8::{V8Engine, V8EngineConfig};
use mosetta_host_api::{
    ExecutionLimits, HostOps, HttpRequest, InvocationGrant, InvocationRequest, JsEngine,
    MockEngine, MockHostOps, ModuleEntry, ModuleGraph, ResponseBody,
};
use mosetta_host_ops::{RealHostOps, RealHostOpsConfig};
use mosetta_sql::{SqlEngine, SqlEngineConfig, SyncMode};
use mosetta_storage::{ObjectStore, ObjectStoreConfig, PutOptions, StorageLayout};
use serde_json::{Value as JsonValue, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version") | Some("-V") | Some("version") => {
            println!(
                "mosetta-rt {} (v8={})",
                env!("CARGO_PKG_VERSION"),
                V8Engine::is_v8_enabled()
            );
            Ok(())
        }
        Some("selftest") => {
            let force_mock = args.iter().any(|a| a == "--mock");
            run_selftest(force_mock).await
        }
        Some("bench-stage2") => {
            let concurrency = parse_flag_usize(&args, "--concurrency").unwrap_or(16);
            let orders = parse_flag_usize(&args, "--orders").unwrap_or(640);
            let reads = parse_flag_usize(&args, "--reads").unwrap_or(2000);
            let workers = parse_flag_usize(&args, "--workers").unwrap_or(4);
            let repo_root = parse_flag_string(&args, "--repo-root")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../.."));
            run_bench_stage2(repo_root, workers, concurrency, orders, reads).await
        }
        Some("lab-bridge") => {
            let memory_mb = args
                .get(1)
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(128);
            let cpu_ms = args.get(2).and_then(|s| s.parse::<u64>().ok()).unwrap_or(1000);
            let wall_ms = args.get(3).and_then(|s| s.parse::<u64>().ok()).unwrap_or(4000);
            run_lab_bridge(memory_mb, cpu_ms, wall_ms).await
        }
        _ => {
            println!(
                "mosetta-rt {} — Mosetta unified runtime (v8={})",
                env!("CARGO_PKG_VERSION"),
                V8Engine::is_v8_enabled()
            );
            println!("Usage:");
            println!("  mosetta-rt version");
            println!("  mosetta-rt selftest [--mock]");
            println!("  mosetta-rt bench-stage2 [--concurrency 16] [--orders 640] [--reads 2000] [--workers 4] [--repo-root <path>]");
            println!("  mosetta-rt lab-bridge <memory_mb> <cpu_ms> <wall_ms>");
            Ok(())
        }
    }
}

fn parse_flag_string(args: &[String], name: &str) -> Option<String> {
    args.windows(2)
        .find(|w| w[0] == name)
        .map(|w| w[1].clone())
}

fn parse_flag_usize(args: &[String], name: &str) -> Option<usize> {
    parse_flag_string(args, name).and_then(|v| v.parse::<usize>().ok())
}

async fn run_selftest(force_mock: bool) -> Result<()> {
    let host = MockHostOps::new();
    host.set_secret("default", "SELFTEST_SECRET", "mosetta-ok");

    let engine: Arc<dyn JsEngine> = if !force_mock && V8Engine::is_v8_enabled() {
        Arc::new(V8Engine::new(V8EngineConfig {
            worker_threads: 2,
            max_cached_contexts_per_thread: 8,
        })?)
    } else {
        Arc::new(MockEngine::new())
    };

    let mut modules = BTreeMap::new();
    modules.insert(
        "util.mjs".to_string(),
        ModuleEntry::esm("export const add = (a, b) => a + b;"),
    );
    modules.insert(
        "index.mjs".to_string(),
        ModuleEntry::esm(
            r#"
import { add } from './util.mjs';
export default {
  async fetch(request, env) {
    const secret = await env.SECRETS.get('SELFTEST_SECRET');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('mosetta'));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return Response.json({
      ok: true,
      sum: add(20, 22),
      secret,
      sha256Prefix: hex.slice(0, 8),
      url: request.url,
    });
  },
};
"#,
        ),
    );
    let graph = Arc::new(ModuleGraph::multi_esm("selftest", 1, "index.mjs", modules));
    let req = InvocationRequest::new(graph, HttpRequest::get("https://selftest.invalid/check"));
    let resp = engine.invoke(req, host).await?;
    let (head, body, stats) = resp.into_buffered().await?;
    ensure!(head.status == 200, "unexpected selftest status {}", head.status);
    let parsed: JsonValue = serde_json::from_slice(&body)?;
    if engine.name() == "v8" {
        ensure!(parsed["ok"] == true, "selftest payload ok != true: {parsed}");
        ensure!(parsed["sum"] == 42, "selftest sum != 42: {parsed}");
        ensure!(parsed["secret"] == "mosetta-ok", "selftest secret mismatch: {parsed}");
    }
    engine.shutdown().await;
    println!(
        "mosetta-rt selftest PASS (engine={}, cpu={}us, wall={}us)",
        engine.name(),
        stats.cpu_time_us,
        stats.wall_time_us
    );
    Ok(())
}

/// Reproducible end-to-end Stage 2 benchmark:
/// - Real unmodified `tools/performance/fixtures/tiles/perfCatalog/perfCatalog.server.ts`
///   (`seed` -> `listCatalog` JOIN -> concurrent `order+receipt` under `F_FULLFSYNC` and POSIX `FULL`)
///   through `V8Engine + RealHostOps + mosetta-sql` on real disk.
/// - `3-RPC Object Store` through `V8Engine + RealHostOps + mosetta-storage` on real disk.
async fn run_bench_stage2(
    repo_root: PathBuf,
    worker_threads: usize,
    concurrency: usize,
    total_orders: usize,
    total_reads: usize,
) -> Result<()> {
    ensure!(
        V8Engine::is_v8_enabled(),
        "bench-stage2 requires the `v8` feature to be enabled"
    );

    let tmp_dir = std::env::temp_dir().join(format!(
        "mosetta-bench-stage2-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir)?;

    // Bundle REAL unmodified perfCatalog.server.ts via esbuild
    let bundle_path = bundle_unmodified_perf_catalog(&repo_root, &tmp_dir)?;
    let perf_esm = std::fs::read_to_string(&bundle_path)?;
    let perf_mod = Arc::new(ModuleGraph::single_esm(
        "bench-perf-catalog-stage2",
        1,
        "perfCatalog.esm.mjs",
        perf_esm,
    ));

    let store3_mod = Arc::new(ModuleGraph::single_esm(
        "bench-store3-stage2",
        1,
        "index.mjs",
        r#"
export default {
  async fetch(_req, env) {
    let total = 0;
    for (let i = 0; i < 3; i++) {
      const obj = await env.STORE.get('bench/asset-' + i + '.json');
      if (!obj.found) return new Response('missing', { status: 500 });
      total += obj.size;
    }
    return Response.json({ ok: true, bytes: total });
  },
};
"#,
    ));

    let engine: Arc<dyn JsEngine> = Arc::new(V8Engine::new(V8EngineConfig {
        worker_threads,
        max_cached_contexts_per_thread: 16,
    })?);

    println!(
        "=== PM-0148 Stage 2 End-to-End Benchmark (V8Engine {} threads + RealHostOps + real disk, c={}) ===",
        worker_threads, concurrency
    );

    // 1. Run perfCatalog under SyncMode::FullFsync (macOS F_FULLFSYNC / strict durability)
    run_perf_catalog_suite(
        "F_FULLFSYNC",
        SyncMode::FullFsync,
        &tmp_dir.join("sql-fullfsync"),
        &tmp_dir.join("store-fullfsync"),
        &engine,
        &perf_mod,
        concurrency,
        total_orders,
        total_reads,
    )
    .await?;

    // 2. Run perfCatalog under SyncMode::Full (POSIX FULL)
    run_perf_catalog_suite(
        "POSIX FULL",
        SyncMode::Full,
        &tmp_dir.join("sql-full"),
        &tmp_dir.join("store-full"),
        &engine,
        &perf_mod,
        concurrency,
        total_orders,
        total_reads,
    )
    .await?;

    // 3. Run 3-RPC Object Store benchmark on real disk (.objects.sqlite + streaming files)
    let store_sql = SqlEngine::open_primary(SqlEngineConfig::new(tmp_dir.join("sql-store3")))?;
    let store_obj = ObjectStore::open(
        ObjectStoreConfig::new(tmp_dir.join("store-bench3")).with_layout(StorageLayout::Digest),
    )?;
    for i in 0..3 {
        let payload = format!("{{\"ok\":true,\"asset\":{i},\"data\":\"{}\"}}", "x".repeat(512));
        store_obj
            .put_bytes(
                "code",
                &format!("bench/asset-{i}.json"),
                payload.as_bytes(),
                PutOptions {
                    content_type: Some("application/json".into()),
                    ..PutOptions::default()
                },
            )
            .await?;
    }
    let store_host: Arc<dyn HostOps> =
        RealHostOps::new(store_sql.clone(), store_obj.clone(), RealHostOpsConfig::default())?;

    // Warmup
    for _ in 0..concurrency {
        let r = engine
            .invoke(
                InvocationRequest::new(store3_mod.clone(), HttpRequest::get("https://bench.invalid/")),
                store_host.clone(),
            )
            .await?;
        let (head, _, _) = r.into_buffered().await?;
        ensure!(head.status == 200);
    }

    let per_worker = total_reads / concurrency;
    let t0 = Instant::now();
    let mut handles = Vec::with_capacity(concurrency);
    for _ in 0..concurrency {
        let eng = engine.clone();
        let m = store3_mod.clone();
        let h = store_host.clone();
        handles.push(tokio::spawn(async move {
            let mut lats = Vec::with_capacity(per_worker);
            for _ in 0..per_worker {
                let s = Instant::now();
                let resp = eng
                    .invoke(
                        InvocationRequest::new(m.clone(), HttpRequest::get("https://bench.invalid/")),
                        h.clone(),
                    )
                    .await?;
                let (head, _, _) = resp.into_buffered().await?;
                ensure!(head.status == 200);
                lats.push(s.elapsed().as_micros() as u64);
            }
            Ok::<Vec<u64>, anyhow::Error>(lats)
        }));
    }
    let mut lats = Vec::with_capacity(total_reads);
    for h in handles {
        lats.extend(h.await??);
    }
    print_latency_row("3-RPC Object Store (real disk, digest)", &mut lats, t0.elapsed().as_secs_f64(), "");

    engine.shutdown().await;
    store_sql.shutdown();
    let _ = std::fs::remove_dir_all(&tmp_dir);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_perf_catalog_suite(
    mode_label: &str,
    sync_mode: SyncMode,
    sql_dir: &std::path::Path,
    store_dir: &std::path::Path,
    engine: &Arc<dyn JsEngine>,
    perf_mod: &Arc<ModuleGraph>,
    concurrency: usize,
    total_orders: usize,
    total_reads: usize,
) -> Result<()> {
    let sql = SqlEngine::open_primary(
        SqlEngineConfig::new(sql_dir)
            .with_sync_mode(sync_mode)
            .with_readers_per_db(concurrency.clamp(4, 16)),
    )?;
    let storage = ObjectStore::open(ObjectStoreConfig::new(store_dir))?;
    let host = RealHostOps::new(sql.clone(), storage, RealHostOpsConfig::default())?;
    let host_dyn: Arc<dyn HostOps> = host.clone();

    let owner_hdr = r#"{"id":"__LEASED_OWNER__"}"#;
    let project = "perf-catalog";

    // 1. Seed via real CatalogOrder { op: "seed" }
    let seed_req = HttpRequest::post(
        "https://bench.invalid/perfCatalog/catalogOrder",
        serde_json::to_vec(&json!({ "op": "seed", "marker": "A", "i": 0, "hot": false }))?,
    )
    .with_header("content-type", "application/json")
    .with_header("x-mosetta-identity", owner_hdr);
    let seed_inv = InvocationRequest::new(perf_mod.clone(), seed_req)
        .with_grant(InvocationGrant::for_project(project, 50));
    let (head, body, _) = engine.invoke(seed_inv, host_dyn.clone()).await?.into_buffered().await?;
    ensure!(
        head.status == 200,
        "seed failed ({}): {}",
        head.status,
        String::from_utf8_lossy(&body)
    );

    // 2. Benchmark `listCatalog` JOIN (real WAL reader pool + prepare_cached)
    if sync_mode == SyncMode::FullFsync {
        for i in 0..concurrency {
            let req = HttpRequest::post(
                "https://bench.invalid/perfCatalog/listCatalog",
                serde_json::to_vec(&json!({ "i": i }))?,
            )
            .with_header("content-type", "application/json");
            let inv = InvocationRequest::new(perf_mod.clone(), req)
                .with_grant(InvocationGrant::for_project(project, 50));
            let (h, _, _) = engine.invoke(inv, host_dyn.clone()).await?.into_buffered().await?;
            ensure!(h.status == 200);
        }

        let per_worker = total_reads / concurrency;
        let t0 = Instant::now();
        let mut handles = Vec::with_capacity(concurrency);
        for w in 0..concurrency {
            let eng = engine.clone();
            let m = perf_mod.clone();
            let hd = host_dyn.clone();
            handles.push(tokio::spawn(async move {
                let mut lats = Vec::with_capacity(per_worker);
                for k in 0..per_worker {
                    let s = Instant::now();
                    let req = HttpRequest::post(
                        "https://bench.invalid/perfCatalog/listCatalog",
                        serde_json::to_vec(&json!({ "i": w * per_worker + k }))?,
                    )
                    .with_header("content-type", "application/json");
                    let inv = InvocationRequest::new(m.clone(), req)
                        .with_grant(InvocationGrant::for_project(project, 50));
                    let (h, body, _) = eng.invoke(inv, hd.clone()).await?.into_buffered().await?;
                    ensure!(h.status == 200, "listCatalog failed: {}", String::from_utf8_lossy(&body));
                    lats.push(s.elapsed().as_micros() as u64);
                }
                Ok::<Vec<u64>, anyhow::Error>(lats)
            }));
        }
        let mut lats = Vec::with_capacity(total_reads);
        for h in handles {
            lats.extend(h.await??);
        }
        print_latency_row("perfCatalog listCatalog JOIN (real WAL)", &mut lats, t0.elapsed().as_secs_f64(), "");
    }

    // 3. Benchmark concurrent `order + receipt` transactions
    let metrics_before = sql.metrics_snapshot();
    let per_worker = (total_orders / concurrency).max(1);
    let t0 = Instant::now();
    let mut handles = Vec::with_capacity(concurrency);
    for w in 0..concurrency {
        let eng = engine.clone();
        let m = perf_mod.clone();
        let hd = host_dyn.clone();
        handles.push(tokio::spawn(async move {
            let mut lats = Vec::with_capacity(per_worker);
            for k in 0..per_worker {
                let order_id = 10_000 + w * per_worker + k;
                let s = Instant::now();
                // Step A: order (3-statement atomic batch inside Group Commit)
                let order_req = HttpRequest::post(
                    "https://bench.invalid/perfCatalog/catalogOrder",
                    serde_json::to_vec(&json!({ "op": "order", "marker": "A", "i": order_id, "hot": false }))?,
                )
                .with_header("content-type", "application/json")
                .with_header("x-mosetta-identity", owner_hdr);
                let inv = InvocationRequest::new(m.clone(), order_req)
                    .with_grant(InvocationGrant::for_project(project, 50));
                let (h1, b1, _) = eng.invoke(inv, hd.clone()).await?.into_buffered().await?;
                ensure!(h1.status == 200, "order failed ({}): {}", h1.status, String::from_utf8_lossy(&b1));

                // Step B: receipt (verify committed snapshot immediately)
                let rec_req = HttpRequest::post(
                    "https://bench.invalid/perfCatalog/catalogOrder",
                    serde_json::to_vec(&json!({ "op": "receipt", "marker": "A", "i": order_id, "hot": false }))?,
                )
                .with_header("content-type", "application/json")
                .with_header("x-mosetta-identity", owner_hdr);
                let inv2 = InvocationRequest::new(m.clone(), rec_req)
                    .with_grant(InvocationGrant::for_project(project, 50));
                let (h2, b2, _) = eng.invoke(inv2, hd.clone()).await?.into_buffered().await?;
                ensure!(h2.status == 200, "receipt failed ({}): {}", h2.status, String::from_utf8_lossy(&b2));
                let parsed: JsonValue = serde_json::from_slice(&b2)?;
                let lines = parsed["lines"].as_array().ok_or_else(|| anyhow!("missing receipt lines"))?;
                ensure!(lines.len() == 2, "expected 2 receipt lines");
                for line in lines {
                    let stock = line["stock"].as_i64().unwrap_or(-1);
                    let sold = line["sold"].as_i64().unwrap_or(-1);
                    ensure!(
                        stock + sold == 1_000_000,
                        "INVARIANT BROKEN in receipt: stock={stock}, sold={sold}"
                    );
                }
                lats.push(s.elapsed().as_micros() as u64);
            }
            Ok::<Vec<u64>, anyhow::Error>(lats)
        }));
    }
    let mut lats = Vec::with_capacity(per_worker * concurrency);
    for h in handles {
        lats.extend(h.await??);
    }
    let elapsed = t0.elapsed().as_secs_f64();
    let metrics_after = sql.metrics_snapshot();

    // Global SQL invariant check: EVERY product in the DB must satisfy stock + sold === 1_000_000
    let inv_qr = sql
        .query_json(
            &format!("app_{project}"),
            "SELECT COUNT(*) FROM products p WHERE p.stock + (SELECT SUM(l.qty) FROM lines l WHERE l.product = p.id) != 1000000",
            &[],
        )
        .await?;
    let broken_count = match inv_qr.rows.first().and_then(|r| r.first()) {
        Some(mosetta_sql::SqlValue::Integer(n)) => *n,
        other => return Err(anyhow!("unexpected invariant query result: {other:?}")),
    };
    ensure!(
        broken_count == 0,
        "GLOBAL INVARIANT VIOLATED: {broken_count} products have stock + sold != 1_000_000"
    );

    let delta_writes = metrics_after.total_writes.saturating_sub(metrics_before.total_writes);
    let delta_groups = metrics_after.total_groups.saturating_sub(metrics_before.total_groups);
    let avg_grp = if delta_groups > 0 {
        delta_writes as f64 / delta_groups as f64
    } else {
        0.0
    };
    let extra = format!(
        " | avgGroup={avg_grp:.2} maxGroup={} invariant=1000000 OK",
        metrics_after.max_group_size
    );
    print_latency_row(
        &format!("perfCatalog order+receipt ({mode_label})"),
        &mut lats,
        elapsed,
        &extra,
    );

    sql.shutdown();
    Ok(())
}

fn print_latency_row(label: &str, lats: &mut [u64], elapsed_secs: f64, extra: &str) {
    lats.sort_unstable();
    let n = lats.len();
    let rps = (n as f64) / elapsed_secs.max(1e-9);
    let p50 = (lats[n / 2] as f64) / 1000.0;
    let p95 = (lats[(n * 95) / 100] as f64) / 1000.0;
    println!(
        "{label:<44} | {rps:>9.1} r/s | p50={p50:>6.2} ms | p95={p95:>6.2} ms | ok={n}/{n}{extra}"
    );
}

fn bundle_unmodified_perf_catalog(repo_root: &std::path::Path, tmp_dir: &std::path::Path) -> Result<PathBuf> {
    let build_mjs = tmp_dir.join("bundle_perf.mjs");
    let out_file = tmp_dir.join("perfCatalog.esm.mjs");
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
    )?;
    let status = Command::new("node")
        .arg(&build_mjs)
        .arg(repo_root)
        .arg(&out_file)
        .status()
        .context("failed to execute node esbuild bundler for perfCatalog.server.ts")?;
    ensure!(status.success(), "esbuild bundling of perfCatalog.server.ts failed");
    Ok(out_file)
}

/// Framed stdio bridge over fd 3 compatible with `mosetta-runtime-lab/bridge/runtime.mjs`.
#[cfg(unix)]
async fn run_lab_bridge(memory_mb: usize, cpu_ms: u64, wall_ms: u64) -> Result<()> {
    use std::os::unix::io::FromRawFd;

    let raw_read = unsafe { libc::dup(3) };
    ensure!(raw_read >= 0, "lab-bridge requires fd 3 pipe");
    let raw_write = unsafe { libc::dup(3) };
    ensure!(raw_write >= 0, "lab-bridge failed to dup fd 3");

    let std_read = unsafe { std::fs::File::from_raw_fd(raw_read) };
    let std_write = unsafe { std::fs::File::from_raw_fd(raw_write) };
    let mut reader = tokio::fs::File::from_std(std_read);
    let mut writer = tokio::fs::File::from_std(std_write);

    let script_bytes = read_frame(&mut reader)
        .await
        .context("failed to read initial script frame")?;
    let source = String::from_utf8(script_bytes).context("script is not UTF-8")?;

    let is_esm = looks_like_esm(&source);
    let graph = if is_esm {
        Arc::new(ModuleGraph::single_esm("lab-worker", 1, "worker.mjs", source))
    } else {
        let mut g = ModuleGraph::single_classic("lab-worker", 1, source);
        g.bindings = Vec::new();
        Arc::new(g)
    };

    let engine: Arc<dyn JsEngine> = if V8Engine::is_v8_enabled() {
        Arc::new(V8Engine::new(V8EngineConfig {
            worker_threads: 1,
            max_cached_contexts_per_thread: 4,
        })?)
    } else {
        Arc::new(MockEngine::new())
    };
    let host = MockHostOps::new();
    let limits = ExecutionLimits {
        startup_cpu_ms: cpu_ms.max(500),
        request_cpu_ms: cpu_ms,
        wall_timeout_ms: wall_ms,
        heap_initial_mb: 8,
        heap_max_mb: memory_mb,
        max_array_buffer_mb: memory_mb,
        max_subrequests: 50,
        max_response_bytes: 16 * 1024 * 1024,
    };

    write_tagged_frame(&mut writer, b'R', &[]).await?;

    loop {
        let meta_bytes = match read_frame(&mut reader).await {
            Ok(b) => b,
            Err(_) => break,
        };
        let body_bytes = match read_frame(&mut reader).await {
            Ok(b) => b,
            Err(_) => break,
        };

        let meta: Vec<JsonValue> = serde_json::from_slice(&meta_bytes)?;
        let method = meta
            .first()
            .and_then(|v| v.as_str())
            .unwrap_or("GET")
            .to_string();
        let url = meta
            .get(1)
            .and_then(|v| v.as_str())
            .unwrap_or("https://lab.invalid/")
            .to_string();
        let mut headers = Vec::new();
        if let Some(obj) = meta.get(2).and_then(|v| v.as_object()) {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    headers.push((k.clone(), s.to_string()));
                }
            }
        }

        let http_req = HttpRequest {
            method,
            url,
            headers,
            body: body_bytes,
        };
        let inv = InvocationRequest::new(graph.clone(), http_req).with_limits(limits.clone());
        match engine.invoke(inv, host.clone()).await {
            Ok(resp) => {
                let head_payload = serde_json::to_vec(&serde_json::json!([
                    resp.head.status,
                    resp.head.headers
                ]))?;
                write_tagged_frame(&mut writer, b'H', &head_payload).await?;

                match resp.body {
                    ResponseBody::Empty => {}
                    ResponseBody::Bytes(b) => {
                        if !b.is_empty() {
                            write_tagged_frame(&mut writer, b'B', &b).await?;
                        }
                    }
                    ResponseBody::Stream(mut stream) => {
                        while let Some(chunk_res) = stream.next_chunk().await {
                            match chunk_res {
                                Ok(chunk) if !chunk.is_empty() => {
                                    write_tagged_frame(&mut writer, b'B', &chunk).await?;
                                }
                                Ok(_) => {}
                                Err(e) => {
                                    write_tagged_frame(&mut writer, b'E', e.to_string().as_bytes())
                                        .await?;
                                    return Ok(());
                                }
                            }
                        }
                    }
                }

                let engine_ns: u64 = match resp.completion.await {
                    Ok(Ok(stats)) => stats.wall_time_us.saturating_mul(1_000),
                    Ok(Err(e)) => {
                        write_tagged_frame(&mut writer, b'E', e.to_string().as_bytes()).await?;
                        return Ok(());
                    }
                    Err(_) => 0,
                };
                write_tagged_frame(&mut writer, b'D', &engine_ns.to_be_bytes()).await?;
            }
            Err(e) => {
                write_tagged_frame(&mut writer, b'E', e.to_string().as_bytes()).await?;
                break;
            }
        }
    }

    engine.shutdown().await;
    Ok(())
}

#[cfg(not(unix))]
async fn run_lab_bridge(_memory_mb: usize, _cpu_ms: u64, _wall_ms: u64) -> Result<()> {
    Err(anyhow!("lab-bridge requires a Unix platform with fd 3"))
}

fn looks_like_esm(src: &str) -> bool {
    let trimmed = src.trim_start();
    trimmed.starts_with("export ")
        || trimmed.starts_with("import ")
        || src.contains("\nexport default")
        || src.contains("\nexport {")
}

async fn read_frame<R: AsyncReadExt + Unpin>(r: &mut R) -> Result<Vec<u8>> {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf).await?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len > 16 * 1024 * 1024 {
        return Err(anyhow!("frame exceeds 16 MiB limit"));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).await?;
    Ok(buf)
}

async fn write_tagged_frame<W: AsyncWriteExt + Unpin>(
    w: &mut W,
    tag: u8,
    payload: &[u8],
) -> Result<()> {
    let mut header = [0u8; 5];
    header[0] = tag;
    header[1..5].copy_from_slice(&(payload.len() as u32).to_be_bytes());
    w.write_all(&header).await?;
    if !payload.is_empty() {
        w.write_all(payload).await?;
    }
    w.flush().await?;
    Ok(())
}
