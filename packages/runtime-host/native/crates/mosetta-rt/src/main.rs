use anyhow::{Context, Result, anyhow, ensure};
use mosetta_engine_v8::{V8Engine, V8EngineConfig};
use mosetta_host_api::{
    ExecutionLimits, HttpRequest, InvocationRequest, JsEngine, MockEngine, MockHostOps,
    ModuleEntry, ModuleGraph, ResponseBody,
};
use serde_json::Value as JsonValue;
use std::collections::BTreeMap;
use std::sync::Arc;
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
            println!("  mosetta-rt lab-bridge <memory_mb> <cpu_ms> <wall_ms>");
            Ok(())
        }
    }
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

/// Framed stdio bridge over fd 3 compatible with `mosetta-runtime-lab/bridge/runtime.mjs`.
#[cfg(unix)]
async fn run_lab_bridge(memory_mb: usize, cpu_ms: u64, wall_ms: u64) -> Result<()> {
    use std::os::unix::io::FromRawFd;

    // Duplicate fd 3 so reader and writer can operate cleanly on Unix sockets/pipes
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

    // Signal Ready ('R' + 0 bytes)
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
