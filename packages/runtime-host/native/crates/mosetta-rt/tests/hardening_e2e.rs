#![cfg(feature = "v8")]

use serde_json::Value as JsonValue;
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

struct SpawnedRt {
    child: Child,
    http_addr: String,
    internal_addr: String,
    control_token: String,
}

impl SpawnedRt {
    fn spawn(
        data_dir: &Path,
        extra_args: &[&str],
        envs: &[(&str, String)],
    ) -> Self {
        let bin = env!("CARGO_BIN_EXE_mosetta-rt");
        let control_token = format!("tok-hardening-{}", free_port());
        let mut cmd = Command::new(bin);
        cmd.args([
            "serve",
            "--role",
            "primary",
            "--public",
            "127.0.0.1:0",
            "--internal",
            "127.0.0.1:0",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--platform-domain",
            "mosetta.link",
            "--projects-domain",
            "mosetta.link",
            "--workers",
            "4",
            "--sync-mode",
            "normal",
            "--disable-rate-limit",
            "--disable-edge-cache",
            "--announce-json",
        ]);
        cmd.args(extra_args);
        cmd.env("MOSETTA_RT_CONTROL_TOKEN", &control_token);
        for (k, v) in envs {
            cmd.env(k, v);
        }
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        let mut child = cmd.spawn().expect("spawn mosetta-rt");
        let stdout = child.stdout.take().expect("stdout pipe");
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let deadline = Instant::now() + Duration::from_secs(15);
        let ready: JsonValue = loop {
            line.clear();
            let n = reader.read_line(&mut line).expect("read ready line");
            if n == 0 {
                let mut err_buf = String::new();
                if let Some(mut se) = child.stderr.take() {
                    let _ = std::io::Read::read_to_string(&mut se, &mut err_buf);
                }
                panic!("mosetta-rt exited before ready. stderr={err_buf}");
            }
            if let Ok(v) = serde_json::from_str::<JsonValue>(line.trim())
                && v.get("event").and_then(|e| e.as_str()) == Some("ready")
            {
                break v;
            }
            assert!(Instant::now() < deadline, "timed out waiting for mosetta-rt");
        };

        let http_addr = ready["httpAddr"].as_str().unwrap().to_string();
        let internal_addr = ready["internalAddr"].as_str().unwrap().to_string();
        Self {
            child,
            http_addr,
            internal_addr,
            control_token,
        }
    }

    async fn shutdown(mut self) {
        let client = reqwest::Client::new();
        let _ = client
            .post(format!(
                "http://{}/__mosetta_rt_control__/shutdown",
                self.internal_addr
            ))
            .header("authorization", format!("Bearer {}", self.control_token))
            .header("content-type", "application/json")
            .body("{}")
            .send()
            .await;
        for _ in 0..40 {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for SpawnedRt {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn write_verified_bundle_set(
    dir: &Path,
    platform_js: &str,
    api_js: &str,
    auth_js: &str,
) {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("platform.mjs"), platform_js).unwrap();
    std::fs::write(dir.join("api.mjs"), api_js).unwrap();
    std::fs::write(dir.join("auth.mjs"), auth_js).unwrap();

    let p_sha = sha256_hex(platform_js.as_bytes());
    let a_sha = sha256_hex(api_js.as_bytes());
    let u_sha = sha256_hex(auth_js.as_bytes());

    let manifest = serde_json::json!({
        "version": 1,
        "files": {
            "platform.mjs": { "sha256": p_sha, "bytes": platform_js.len() },
            "api.mjs": { "sha256": a_sha, "bytes": api_js.len() },
            "auth.mjs": { "sha256": u_sha, "bytes": auth_js.len() }
        },
        "workers": [
            {
                "tenantKey": "sys:platform",
                "entry": "platform.mjs",
                "modules": { "platform.mjs": "platform.mjs" },
                "sha256": { "platform.mjs": p_sha },
                "bindings": ["DATABASE", "STORE", "SECRETS", "INVOKE", "LOADER"],
                "dbNamespace": "registry"
            },
            {
                "tenantKey": "sys:api",
                "entry": "api.mjs",
                "modules": { "api.mjs": "api.mjs" },
                "sha256": { "api.mjs": a_sha },
                "bindings": ["DATABASE", "STORE", "SECRETS", "INVOKE", "LOADER"],
                "dbNamespace": "registry"
            },
            {
                "tenantKey": "sys:auth",
                "entry": "auth.mjs",
                "modules": { "auth.mjs": "auth.mjs" },
                "sha256": { "auth.mjs": u_sha },
                "bindings": ["DATABASE", "STORE", "SECRETS", "INVOKE"],
                "dbNamespace": "registry"
            }
        ]
    });
    std::fs::write(
        dir.join("bundles-manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
}

#[tokio::test]
async fn prod_profile_verifies_bundles_manifest_sha256_and_presence_while_dev_allows_no_bundles() {
    let tmp = TempDir::new().unwrap();
    let bin = env!("CARGO_BIN_EXE_mosetta-rt");

    // 1. `--profile prod` without bundles MUST fail fast before binding!
    let missing_out = Command::new(bin)
        .args([
            "serve",
            "--profile",
            "prod",
            "--public",
            "127.0.0.1:0",
            "--internal",
            "127.0.0.1:0",
            "--data-dir",
            tmp.path().join("missing").to_str().unwrap(),
            "--bundles-dir",
            tmp.path().join("empty-bundles").to_str().unwrap(),
        ])
        .output()
        .expect("run mosetta-rt prod without bundles");
    assert!(
        !missing_out.status.success(),
        "prod profile without platform/api/auth bundles must fail fast"
    );
    let missing_stderr = String::from_utf8_lossy(&missing_out.stderr);
    assert!(
        missing_stderr.contains("sys:platform")
            && missing_stderr.contains("sys:api")
            && missing_stderr.contains("sys:auth"),
        "error must name missing core bundles, got: {missing_stderr}"
    );

    // 2. `--profile stage` with tampered `platform.mjs` SHA-256 MUST fail fast!
    let tampered_dir = tmp.path().join("tampered-bundles");
    let ok_worker = "export default { fetch() { return new Response('ok'); } };";
    write_verified_bundle_set(&tampered_dir, ok_worker, ok_worker, ok_worker);
    std::fs::write(
        tampered_dir.join("platform.mjs"),
        "export default { fetch() { return new Response('tampered!!'); } };",
    )
    .unwrap();

    let tampered_out = Command::new(bin)
        .args([
            "serve",
            "--profile",
            "stage",
            "--public",
            "127.0.0.1:0",
            "--internal",
            "127.0.0.1:0",
            "--data-dir",
            tmp.path().join("tampered-data").to_str().unwrap(),
            "--bundles-dir",
            tampered_dir.to_str().unwrap(),
        ])
        .output()
        .expect("run mosetta-rt stage with tampered bundle");
    assert!(
        !tampered_out.status.success(),
        "stage profile with tampered bundle SHA-256 must fail fast"
    );
    let tampered_stderr = String::from_utf8_lossy(&tampered_out.stderr);
    assert!(
        tampered_stderr.contains("mismatch"),
        "tampered bundle must report size/SHA-256 mismatch, got: {tampered_stderr}"
    );

    // 3. Valid `bundles-manifest.json` passes `--profile prod` cleanly!
    let valid_dir = tmp.path().join("valid-bundles");
    write_verified_bundle_set(&valid_dir, ok_worker, ok_worker, ok_worker);
    let prod_rt = SpawnedRt::spawn(
        &tmp.path().join("valid-prod-data"),
        &["--profile", "prod", "--bundles-dir", valid_dir.to_str().unwrap()],
        &[],
    );
    prod_rt.shutdown().await;

    // 4. Default `--profile dev` starts cleanly WITHOUT bundles!
    let dev_rt = SpawnedRt::spawn(
        &tmp.path().join("dev-no-bundles"),
        &["--profile", "dev"],
        &[],
    );
    dev_rt.shutdown().await;
}

#[tokio::test]
async fn thirty_two_concurrent_guest_chains_with_nested_auth_and_slow_wait_until_never_deadlock_or_delay_http() {
    let tmp = TempDir::new().unwrap();
    let bundles_dir = tmp.path().join("bundles");
    let data_dir = tmp.path().join("data");

    // `sys:platform` serves guest site `chain.mosetta.link` (project `proj-chain`, no project override),
    // calls nested `env.INVOKE.fetch(sys:auth)` which schedules an 850ms `ctx.waitUntil`, AND
    // schedules its own 850ms `ctx.waitUntil`!
    let platform_js = r#"
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/seed') {
      await env.DATABASE.open('registry').query(`
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          subdomain TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,
          mode TEXT NOT NULL,
          ready INTEGER NOT NULL DEFAULT 1
        )
      `);
      await env.DATABASE.open('registry').query(
        "INSERT OR REPLACE INTO projects (id, subdomain, status, mode, ready) VALUES ('proj-chain', 'chain', 'active', 'shared', 1)"
      );
      return Response.json({ seeded: true });
    }
    const authRes = await env.INVOKE.fetch('https://auth.internal/verify?n=' + (url.searchParams.get('n') || '0'), {
      headers: { 'x-mosetta-target-worker': 'sys:auth' },
    });
    const authJson = await authRes.json();
    // Register slow background waitUntil work (850ms) — MUST NOT delay HTTP response!
    ctx.waitUntil(new Promise((resolve) => setTimeout(resolve, 850)));
    return Response.json({ ok: true, auth: authJson });
  }
};
"#;
    let auth_js = r#"
export default {
  async fetch(request, _env, ctx) {
    const url = new URL(request.url);
    // Slow background waitUntil inside nested sys:auth (850ms) — MUST NOT block INVOKE response!
    ctx.waitUntil(new Promise((resolve) => setTimeout(resolve, 850)));
    return Response.json({ verified: true, n: url.searchParams.get('n') || '0' });
  }
};
"#;
    let api_js = "export default { fetch() { return new Response('api-ok'); } };";

    write_verified_bundle_set(&bundles_dir, platform_js, api_js, auth_js);
    let rt = SpawnedRt::spawn(
        &data_dir,
        &["--profile", "prod", "--bundles-dir", bundles_dir.to_str().unwrap()],
        &[],
    );

    let client = reqwest::Client::new();
    let seed = client
        .get(format!("http://{}/seed", rt.http_addr))
        .header("host", "platform.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(seed.status(), 200);

    // Fire 32 simultaneous guest site chains (`chain.mosetta.link` -> `sys:platform` -> `INVOKE(sys:auth)`):
    // - Must NOT deadlock on `PoolClass::System` (guest quota separated from `sys:platform` role!).
    // - Must NOT wait for the 850ms `waitUntil` tasks in either `sys:auth` or `sys:platform`!
    let started = Instant::now();
    let mut handles = Vec::new();
    for i in 0..32usize {
        let cli = client.clone();
        let addr = rt.http_addr.clone();
        handles.push(tokio::spawn(async move {
            let r = cli
                .get(format!("http://{addr}/page?n={i}"))
                .header("host", "chain.mosetta.link")
                .send()
                .await
                .unwrap();
            let status = r.status();
            let body = r.text().await.unwrap();
            (i, status, body)
        }));
    }

    for h in handles {
        let (i, status, body) = h.await.unwrap();
        assert_eq!(status, 200, "chain {i} failed: {body}");
        let v: JsonValue = serde_json::from_str(&body).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["auth"]["verified"], true);
        assert_eq!(v["auth"]["n"], i.to_string());
    }
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(750),
        "32 concurrent guest chains with 850ms waitUntil must complete HTTP responses without waiting on waitUntil (<750ms), took {elapsed:?}"
    );

    rt.shutdown().await;
}

#[tokio::test]
async fn trusted_sys_api_builder_handles_6s_delay_and_17mib_artifact_while_guest_keeps_strict_defaults() {
    let tmp = TempDir::new().unwrap();
    let bundles_dir = tmp.path().join("bundles");
    let data_dir = tmp.path().join("data");

    // Local mock build-broker on 127.0.0.1: sleeps 6 seconds and returns a 17 MiB binary artifact.
    let artifact_len: usize = 17 * 1024 * 1024;
    let broker_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let broker_addr = broker_listener.local_addr().unwrap();
    let broker_task = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = broker_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut req_buf = vec![0u8; 4096];
                let _ = socket.read(&mut req_buf).await;
                // Deliberately exceed guest 5s wall_timeout_ms (6s delay)
                tokio::time::sleep(Duration::from_secs(6)).await;
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {artifact_len}\r\nConnection: close\r\n\r\n"
                );
                if socket.write_all(header.as_bytes()).await.is_err() {
                    return;
                }
                let chunk = vec![0x5Au8; 256 * 1024];
                let mut remaining = artifact_len;
                while remaining > 0 {
                    let n = remaining.min(chunk.len());
                    if socket.write_all(&chunk[..n]).await.is_err() {
                        return;
                    }
                    remaining -= n;
                }
                let _ = socket.shutdown().await;
            });
        }
    });

    let builder_url = format!("http://{broker_addr}");
    let platform_js = r#"
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/seed') {
      await env.DATABASE.open('registry').query(`
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          subdomain TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,
          mode TEXT NOT NULL,
          ready INTEGER NOT NULL DEFAULT 1
        )
      `);
      await env.DATABASE.open('registry').query(
        "INSERT OR REPLACE INTO projects (id, subdomain, status, mode, ready) VALUES ('guest1', 'guest1', 'active', 'shared', 1)"
      );
      return Response.json({ ok: true });
    }
    return new Response('platform-ok');
  }
};
"#;
    let api_js = r#"
export default {
  async fetch(_request, env) {
    const builderUrl = await env.SECRETS.get('BUILDER_URL');
    const resp = await fetch(builderUrl + '/build', { method: 'POST', body: '{}' });
    const bytes = new Uint8Array(await resp.arrayBuffer());
    return Response.json({
      status: resp.status,
      bytes: bytes.byteLength,
      first: bytes[0],
      last: bytes[bytes.byteLength - 1],
    });
  }
};
"#;
    let auth_js = "export default { fetch() { return new Response('auth-ok'); } };";

    write_verified_bundle_set(&bundles_dir, platform_js, api_js, auth_js);
    let rt = SpawnedRt::spawn(
        &data_dir,
        &["--profile", "prod", "--bundles-dir", bundles_dir.to_str().unwrap()],
        &[("BUILDER_URL", builder_url.clone())],
    );

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap();

    // Seed guest1 project and deploy a guest worker testing default guest limits
    let seed = client
        .get(format!("http://{}/seed", rt.http_addr))
        .header("host", "platform.mosetta.link")
        .send()
        .await
        .unwrap();
    assert_eq!(seed.status(), 200);

    let deploy_payload = serde_json::to_vec(&serde_json::json!({
        "tenantKey": "prj:guest1:main",
        "entry": "index.mjs",
        "modules": {
            "index.mjs": format!(r#"
export default {{
  async fetch(request) {{
    const u = new URL(request.url);
    if (u.pathname === '/ssrf') {{
      try {{
        await fetch('{builder_url}/build');
        return new Response('unexpected-allow', {{ status: 200 }});
      }} catch (e) {{
        return Response.json({{ blocked: true, error: String(e) }}, {{ status: 403 }});
      }}
    }}
    if (u.pathname === '/slow-guest') {{
      await new Promise((r) => setTimeout(r, 6000));
      return new Response('should-have-timed-out');
    }}
    return new Response('guest-ok');
  }}
}};
"#)
        }
    }))
    .unwrap();
    let deploy = client
        .post(format!(
            "http://{}/__mosetta_rt_control__/modules/deploy",
            rt.internal_addr
        ))
        .header("authorization", format!("Bearer {}", rt.control_token))
        .header("content-type", "application/json")
        .body(deploy_payload)
        .send()
        .await
        .unwrap();
    assert_eq!(deploy.status(), 200);

    // Run trusted `sys:api` build (6s + 17 MiB) AND guest negative checks in parallel!
    let api_fut = client
        .post(format!("http://{}/v1/build", rt.http_addr))
        .header("host", "api.mosetta.link")
        .send();
    let guest_ssrf_fut = client
        .get(format!("http://{}/ssrf", rt.http_addr))
        .header("host", "guest1.mosetta.link")
        .send();
    let guest_timeout_fut = client
        .get(format!("http://{}/slow-guest", rt.http_addr))
        .header("host", "guest1.mosetta.link")
        .send();

    let (api_res, ssrf_res, timeout_res) = tokio::join!(api_fut, guest_ssrf_fut, guest_timeout_fut);

    let api_resp = api_res.unwrap();
    assert_eq!(
        api_resp.status(),
        200,
        "trusted sys:api -> build-broker must handle 6s delay and 17 MiB artifact"
    );
    let api_json: JsonValue = serde_json::from_slice(&api_resp.bytes().await.unwrap()).unwrap();
    assert_eq!(api_json["status"], 200);
    assert_eq!(api_json["bytes"], artifact_len);
    assert_eq!(api_json["first"], 0x5A);
    assert_eq!(api_json["last"], 0x5A);

    let ssrf_resp = ssrf_res.unwrap();
    assert_eq!(ssrf_resp.status(), 403, "guest palette must NOT reach private BUILDER_URL");
    let ssrf_json: JsonValue = serde_json::from_slice(&ssrf_resp.bytes().await.unwrap()).unwrap();
    assert_eq!(ssrf_json["blocked"], true);

    let timeout_resp = timeout_res.unwrap();
    assert_eq!(
        timeout_resp.status().as_u16(),
        546,
        "guest palette must still be strictly bound by 5s default wall_timeout_ms (HTTP 546)"
    );

    broker_task.abort();
    rt.shutdown().await;
}

#[tokio::test]
async fn project_quota_barrier_database_and_nested_auth_make_progress() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().join("bundles");
    let platform = r#"
export default {
 async fetch(req, env) {
   const url = new URL(req.url);
   if (url.pathname === '/seed') {
     await env.DATABASE.query('CREATE TABLE projects(id TEXT PRIMARY KEY, subdomain TEXT UNIQUE, status TEXT, mode TEXT, ready INTEGER)');
     await env.DATABASE.query("INSERT INTO projects VALUES ('a','a','active','shared',1),('b','b','active','shared',1)");
     await env.DATABASE.query('CREATE TABLE arrivals(n INTEGER)');
     return new Response('ok');
   }
   const id = url.hostname.split('.')[0];
   if (id === 'a') {
     await env.DATABASE.query('INSERT INTO arrivals VALUES (1)');
     while ((await env.DATABASE.query('SELECT COUNT(*) FROM arrivals')).rows[0][0] < 16) {
       await new Promise(r => setTimeout(r, 10));
     }
   }
   const source = `export default { async fetch(req, env, ctx) {
     const id = new URL(req.url).hostname.split('.')[0];
     await env.DATABASE.query('CREATE TABLE IF NOT EXISTS log(id TEXT)');
     await env.DATABASE.query('INSERT INTO log VALUES (?)', [id]);
     const ids = await env.DATABASE.query('SELECT DISTINCT id FROM log');
     const auth = await env.INVOKE.fetch('https://auth.internal/verify', {headers:{'x-mosetta-target-worker':'sys:auth'}});
     ctx.waitUntil(new Promise(r => setTimeout(r, 100)));
     return new Response(ids.rows.flat().join(',') + ':' + await auth.text());
   }}`;
   return env.LOADER.eval({ workerName:'same-source', entry:'worker.js',
     projectId:id, dbNamespace:'app_' + id, invokeTargets:['sys:auth'],
     modules:{'worker.js': {kind:'esm',source}} }, req);
 }
};"#;
    let auth = "export default {async fetch(){await new Promise(r=>setTimeout(r,30));return new Response('auth')}}";
    write_verified_bundle_set(&dir, platform, auth, auth);
    let rt = SpawnedRt::spawn(tmp.path(), &["--bundles-dir", dir.to_str().unwrap()], &[]);
    let client = reqwest::Client::new();
    let get = |host: &str, path: &str| {
        client
            .get(format!("http://{}{path}", rt.http_addr))
            .header("host", format!("{host}.mosetta.link"))
    };
    assert_eq!(get("platform", "/seed").send().await.unwrap().status(), 200);
    let mut jobs = tokio::task::JoinSet::new();
    for id in std::iter::repeat_n("a", 16).chain(["b", "auth"]) {
        let request = get(id, "/");
        jobs.spawn(async move {
            let res = request.send().await.unwrap();
            let status = res.status();
            let text = res.text().await.unwrap();
            assert_eq!(status, 200, "{id} {text}");
            assert_eq!(
                text,
                if id == "auth" {
                    "auth".to_string()
                } else {
                    format!("{id}:auth")
                }
            );
        });
    }
    tokio::time::timeout(Duration::from_secs(4), jobs.join_all())
        .await
        .unwrap();
    rt.shutdown().await;
}

#[tokio::test]
async fn public_perimeter_cache_and_recovery_after_failed_initialization() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().join("bundles");
    let platform = r#"
let pending;
export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === '/cpu') {
      pending = new Promise(() => {});
      for (;;) {}
    }
    if (path === '/wall') pending = new Promise(() => {});
    if (pending) await pending;
    if (path === '/ready') return new Response('healthy');
    const source = `export default { async fetch(req, env) {
      const path = new URL(req.url).pathname;
      let blocked = false;
      try { await env.INVOKE.fetch('https://cap.internal/__mosetta_rt_cap__/store',
        { method:'POST', headers:{'x-mosetta-target-worker':'sys:platform'} }); }
      catch { blocked = true; }
      const data = await env.CACHE.getOrCompute('index', 60, () => ({ first: path }));
      data.first = 'mutated';
      const key = 'https://cache.invalid/index';
      if (path === '/a') {
        await caches.default.put(key, new Response('public', {headers:{'cache-control':'public, max-age=60'}}));
        await caches.default.put(key+'/private', new Response('p', {headers:{'cache-control':'private, max-age=60'}}));
      }
      const hit = await caches.default.match(key);
      return Response.json([blocked, (await env.CACHE.get('index')).first, hit ? await hit.text() : null,
          !!(await caches.default.match(key+'/private'))]);
    }}`;
    const id = path === '/b' || path === '/unknown' ? 'b' : 'a';
    const warm = ['/again','/unknown','/changed-env'].includes(path);
    const code = path === '/new' ? source + '\n// deploy' : source;
    const out = await env.LOADER.eval({ workerName:'shared', entry:'worker.js', projectId:id,
       dbNamespace:'app_' + id, staticEnvJson:path === '/changed-env' ? '{"rev":2}' : null,
       modules:warm ? null : {'worker.js':{kind:'esm',source:code}} }, req);
    return out.cacheMiss ? new Response('miss') : out;
  }
};"#;
    write_verified_bundle_set(&dir, platform, platform, platform);
    let rt = SpawnedRt::spawn(
        tmp.path(),
        &["--bundles-dir", dir.to_str().unwrap()],
        &[
            ("MOSETTA_RT_SYS_CPU_MS", "90".into()),
            ("MOSETTA_RT_SYS_WALL_TIMEOUT_MS", "600".into()),
            ("MOSETTA_RT_SYSTEM_THREADS", "1".into()),
        ],
    );
    let client = reqwest::Client::new();
    for (path, status, expected) in [
        ("/__mosetta_rt_cap__/store", 403, "Forbidden"),
        ("/cpu", 546, ""),
        ("/ready", 200, "healthy"),
        ("/wall", 546, ""),
        ("/ready", 200, "healthy"),
        ("/a", 200, r#"[true,"/a","public",false]"#),
        ("/unknown", 200, "miss"),
        ("/changed-env", 200, "miss"),
        ("/b", 200, r#"[true,"/b",null,false]"#),
        ("/again", 200, r#"[true,"/a","public",false]"#),
        ("/new", 200, r#"[true,"/new",null,false]"#),
        ("/rollback", 200, r#"[true,"/a","public",false]"#),
    ] {
        let res = client
            .get(format!("http://{}{path}", rt.http_addr))
            .header("host", "platform.mosetta.link")
            .send()
            .await
            .unwrap();
        let code = res.status();
        let text = res.text().await.unwrap();
        assert_eq!(code, status, "{path} {text}");
        if !expected.is_empty() {
            assert_eq!(text, expected, "{path}");
        }
    }
    rt.shutdown().await;
}

#[tokio::test]
async fn loader_uses_live_policy_on_cache_hits_and_preserves_explicit_cache() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().join("bundles");
    let platform = r#"
let calls = 0;
export default { async fetch(req, env) {
  const path = new URL(req.url).pathname;
  const owner = path.startsWith('/restricted') ? 'restricted' : 'demo';
  const contextPolicy = path === '/once' ? 'isolated' : 'reusable';
  const source = `let n=0; export default {async fetch(req, env) {
    const prior = (await env.CACHE.get('public-index')) || 0;
    await env.CACHE.set('public-index', prior+1, 60);
    return Response.json([++n, prior]);
  }}`;
  const modules = path.endsWith('/seed') ? {'index.js': {kind:'esm', source}} : null;
  const projectId = 'palette-' + owner;
  const reply = await env.LOADER.eval({
    workerName:'shared', entry:'index.js', modules, projectId, ownerProjectId:owner,
    dbNamespace:'app_'+projectId, contextPolicy,
  }, req);
  return Response.json([++calls, ...(await reply.json())]);
}}"#;
    write_verified_bundle_set(&dir, platform, platform, platform);
    let rt = SpawnedRt::spawn(
        tmp.path(),
        &["--bundles-dir", dir.to_str().unwrap()],
        &[
            ("MOSETTA_RT_SYSTEM_THREADS", "1".into()),
            ("MOSETTA_RT_ISOLATED_PROJECTS", r#"["restricted"]"#.into()),
            ("MOSETTA_RT_PROJECT_CONTEXT_POLICY", "reusable".into()),
            ("MOSETTA_RT_CONTEXT_MODE", "warm".into()),
        ],
    );
    let client = reqwest::Client::new();
    for (path, expected) in [
        ("/seed", "[1,1,0]"),
        ("/reuse", "[2,2,1]"),
        ("/once", "[3,1,2]"),
        ("/once", "[4,1,3]"),
        ("/reuse", "[5,3,4]"),
        ("/restricted/seed", "[6,1,0]"),
        ("/restricted/reuse", "[7,1,1]"),
    ] {
        let res = client
            .get(format!("http://{}{path}", rt.http_addr))
            .header("host", "platform.mosetta.link")
            .header("x-mosetta-context-policy", "reusable")
            .send()
            .await
            .unwrap();
        let status = res.status();
        let text = res.text().await.unwrap();
        assert_eq!(status, 200, "{path} {text}");
        assert_eq!(text, expected, "{path}");
    }
    rt.shutdown().await;
}

#[tokio::test]
async fn replica_reads_signed_objects_without_a_local_copy_or_write_access() {
    use mosetta_host_api::{
        GrantSpec, HostOpRequest as Op, HostOpResponse as Output, HostOps, InvocationGrant,
    };
    use mosetta_host_ops::{PrimaryObjects, RealHostOps, RealHostOpsConfig};
    use mosetta_sql::{SqlEngine, SqlEngineConfig};
    use mosetta_storage::{
        ObjectStore, ObjectStoreConfig, PutOptions, S3Credentials, S3GatewayConfig, StorageLayout,
    };
    use std::sync::Arc;
    let primary = TempDir::new().unwrap();
    let replica = TempDir::new().unwrap();
    let open = |dir: &TempDir| {
        ObjectStore::open(
            ObjectStoreConfig::new(dir.path().join("storage")).with_layout(StorageLayout::Digest),
        )
        .unwrap()
    };
    let key = "tenant/a + %/café?doc.txt";
    {
        let store = open(&primary);
        for file in [key, "tenant/z.txt"] {
            store
                .put_bytes("code-private", file, b"body", PutOptions::default())
                .await
                .unwrap();
        }
    }
    let node = SpawnedRt::spawn(
        primary.path(),
        &[],
        &[
            ("S3_ACCESS_KEY_ID", "fixture".into()),
            ("S3_SECRET_ACCESS_KEY", "fixture-secret".into()),
            ("S3_REGION", "auto".into()),
            ("S3_BUCKET_CODE_PRIVATE", "code-private".into()),
        ],
    );
    let auth = |secret: &str| S3GatewayConfig {
        credentials: S3Credentials {
            access_key_id: "fixture".into(),
            secret_access_key: secret.into(),
        },
        region: "auto".into(),
        read_only_credentials: None,
    };
    let addr = node.internal_addr.parse().unwrap();
    assert!(PrimaryObjects::new("192.0.2.1:9001".parse().unwrap(), auth("x")).is_err());
    assert!(
        !PrimaryObjects::new(addr, auth("wrong"))
            .unwrap()
            .probe("code-private")
            .await
    );
    let reader = Arc::new(PrimaryObjects::new(addr, auth("fixture-secret")).unwrap());
    assert!(reader.probe("code-private").await);
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(replica.path().join("sql"))).unwrap();
    let local = open(&replica);
    let ops = RealHostOps::new(
        sql,
        local.clone(),
        RealHostOpsConfig {
            replica: true,
            primary_objects: Some(reader),
            ..Default::default()
        },
    )
    .unwrap();
    let spec = GrantSpec {
        default_bucket: "code-private".into(),
        allowed_bindings: vec!["STORE".into()],
        ..Default::default()
    };
    let guest = InvocationGrant::new(spec.clone());
    let grant = InvocationGrant::new_system(spec);
    let get = || Op::StoreGet {
        bucket: None,
        key: key.into(),
    };
    assert!(ops.invoke(&guest, get()).await.is_err());
    assert!(ops
        .invoke(
            &grant,
            Op::StoreGet {
                bucket: Some("unknown".into()),
                key: key.into()
            }
        )
        .await
        .is_err());
    assert!(ops
        .invoke(
            &grant,
            Op::StoreDelete {
                bucket: None,
                key: key.into()
            }
        )
        .await
        .is_err());
    let head = ops
        .invoke(
            &grant,
            Op::StoreHead {
                bucket: None,
                key: key.into(),
            },
        )
        .await
        .unwrap();
    assert!(matches!(head,Output::Json(v) if v["found"]==true && v["size"]==4));
    let value = ops.invoke(&grant, get()).await.unwrap();
    assert!(matches!(value,Output::Json(v) if v["body"]=="body"));
    let list = ops
        .invoke(
            &grant,
            Op::StoreList {
                bucket: None,
                prefix: "tenant/".into(),
                limit: 1,
            },
        )
        .await
        .unwrap();
    assert!(matches!(list,Output::Json(v) if v["items"][0]["key"]==key && v["isTruncated"]==true));
    let missing = ops
        .invoke(
            &grant,
            Op::StoreGet {
                bucket: None,
                key: "missing".into(),
            },
        )
        .await
        .unwrap();
    assert!(matches!(missing,Output::Json(v) if v["found"]==false));
    assert_eq!(local.total_indexed_bytes(), 0);
    node.shutdown().await;
    assert!(ops.invoke(&grant, get()).await.is_err());
}

#[tokio::test]
async fn shared_js_sources_do_not_share_deployment_scope_permissions_or_js_state() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().join("shared");
    let platform = r#"
export default { async fetch(req, env) {
    const q = new URL(req.url).searchParams;
    const owner = q.get('owner');
    const entry = owner + '/index.js';
    const action = req.method === 'POST';
    const source = '/*' + 'x'.repeat(5000) + '*/' + `
       let n=0;
       export default { async fetch(request, bindings) {
         const owner = new URL(request.url).searchParams.get('owner');
         if (globalThis.last && globalThis.last !== owner) throw Error('shared state');
         globalThis.last=owner;
         const count=++n;
         let wrote=false;
         if(request.method==='POST'){
           try {
             await bindings.DATABASE.query('CREATE TABLE IF NOT EXISTS entries(id TEXT)');
             await bindings.DATABASE.query('INSERT INTO entries VALUES (?)',[owner]);
             wrote=true;
           } catch {}
         }
         return Response.json({owner,count,wrote,version:${q.get('version') || '1'}});
       }}
       //# sourceMappingURL=main.mjs.map
    `;
    const response=await env.LOADER.eval({
        workerName: action?'action':'ssr',
        ownerProjectId:owner, projectId:owner, entry,
        dbNamespace:'app_'+owner,dbReadOnly:q.has('readonly'),
        contextPolicy:q.has('isolated')?'isolated':'reusable',
        modules:q.has('warm')?null:{[entry]:{kind:'esm',source}},
    },req);
    return response.cacheMiss ? new Response('miss',{status:404}) : response;
}};
"#;
    let common = "export default { fetch(){ return new Response('ok'); } };";
    write_verified_bundle_set(&dir, platform, common, common);
    for enabled in [false, true] {
        let rt = SpawnedRt::spawn(
            &tmp.path().join(format!("data-{enabled}")),
            &["--bundles-dir", dir.to_str().unwrap()],
            &[("MOSETTA_RT_SHARE_JS_SOURCES", u8::from(enabled).to_string())],
        );
        let client = reqwest::Client::new();
        let invoke = |query: &str, action: bool| {
            let url = format!("http://{}/?{query}", rt.http_addr);
            let req = if action {
                client.post(url)
            } else {
                client.get(url)
            };
            req.header("host", "platform.mosetta.link")
        };
        let load = |query: &str, action: bool| {
            let req = invoke(query, action);
            async move {
                let resp = req.send().await.unwrap();
                let status = resp.status();
                let body = resp.text().await.unwrap();
                assert_eq!(status, 200, "{body}");
                serde_json::from_str::<JsonValue>(&body).unwrap()
            }
        };
        assert_eq!(load("owner=a", false).await["count"], 1);
        // Existing physical bytes cannot authorize another owner's empty graph.
        assert_eq!(
            invoke("owner=b&warm", false).send().await.unwrap().status(),
            404
        );
        assert_eq!(load("owner=b", false).await["count"], 1);
        assert_eq!(load("owner=a&warm&isolated", false).await["count"], 1);
        assert_eq!(load("owner=a&version=2", false).await["version"], 2);
        assert_eq!(load("owner=b&warm", false).await["version"], 1);
        assert_eq!(load("owner=a&version=1", false).await["version"], 1);
        assert_eq!(load("owner=a", true).await["wrote"], true);
        assert_eq!(load("owner=b&readonly", true).await["wrote"], false);
        assert_eq!(load("owner=a&readonly&warm", true).await["wrote"], false);
        assert_eq!(load("owner=b&warm&isolated", true).await["count"], 1);

        let health = client
            .get(format!(
                "http://{}/__mosetta_vps_health__",
                rt.internal_addr
            ))
            .send()
            .await
            .unwrap();
        let health: JsonValue = serde_json::from_str(&health.text().await.unwrap()).unwrap();
        let pool = &health["js_sources"];
        assert_eq!(pool["enabled"], enabled);
        assert_eq!(pool["hits"].as_u64().unwrap() >= 4, enabled);
        rt.shutdown().await;
    }
}

#[test]
fn shared_js_sources_require_integrity_of_each_copy_even_when_loaded() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().join("integrity");
    let good = format!("/*{}*/ export default {{}};", "x".repeat(5000));
    let bad = good.replacen('x', "y", 1);
    write_verified_bundle_set(&dir, &good, &bad, &good);
    // The second artifact now matches the already loaded platform source,
    // but no longer matches its own signed manifest.
    std::fs::write(dir.join("api.mjs"), &good).unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_mosetta-rt"))
        .env("MOSETTA_RT_SHARE_JS_SOURCES", "1")
        .args([
            "serve",
            "--profile",
            "stage",
            "--public",
            "127.0.0.1:0",
            "--internal",
            "127.0.0.1:0",
            "--data-dir",
            tmp.path().to_str().unwrap(),
            "--bundles-dir",
            dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    let message = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success());
    assert!(
        message.contains("SHA-256 mismatch for 'api.mjs'"),
        "{message}"
    );
}

#[tokio::test]
async fn pm0182_resources_endpoint_e2e_v8_sql_initiator_isolation_and_auth() {
    use mosetta_host_api::{MockEngine, MockHostOps};
    use mosetta_ingress::{
        ControlEventLog, ControlPlaneContext, DynamicModuleResolver, IngressConfig, IngressServer,
        IngressState,
    };
    use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
    use mosetta_sql::{SqlEngine, SqlEngineConfig};
    use mosetta_storage::{ObjectStore, ObjectStoreConfig};
    use serde_json::json;
    use std::sync::Arc;
    use tokio_util::sync::CancellationToken;

    let tmp = TempDir::new().unwrap();
    let bundles_dir = tmp.path().join("bundles");
    // Keep each JS role comfortably above Windows' 15.6 ms GetThreadTimes tick even after V8 JIT
    // warmup, cap per-round dt so OS preemptions cannot end the loop early, and stay well under
    // the child worker's 500 ms CPU / 5000 ms wall limits.
    const BURN_JS: &str = r#"
function burn(seed) {
  let x = (seed ^ 0x9e3779b9) >>> 0;
  let active = 0;
  const start = performance.now();
  for (let round = 0; round < 20000 && active < 60; round++) {
    const t0 = performance.now();
    if (t0 - start >= 1500) break;
    for (let i = 0; i < 16384; i++) {
      x = (Math.imul(x ^ (x >>> 15), 2246822519) + i) >>> 0;
      x = Math.imul(x ^ (x >>> 13), 3266489917) >>> 0;
    }
    active += Math.min(1.5, performance.now() - t0);
  }
  return x;
}
"#;
    let platform_js = r#"
__BURN_JS__
const childSrc = `
__BURN_JS__
export default { async fetch(req, env) {
  const s = burn(req.url.length + 5);
  await env.DATABASE.query('CREATE TABLE IF NOT EXISTS kv(v TEXT)');
  await env.DATABASE.query('INSERT INTO kv VALUES (?)', ['SECRET_SQL_PAYLOAD_777']);
  await env.DATABASE.query('SELECT count(*) FROM kv');
  const auth = await env.INVOKE.fetch('https://auth.internal/verify', { headers: { 'x-mosetta-target-worker': 'sys:auth' } });
  return Response.json({ s, auth: await auth.json() });
}};`;
export default { async fetch(req, env) {
  const p = burn(req.url.length + 3);
  const res = await env.LOADER.eval({
    workerName: 'prj:palette-db-owner:main', projectId: 'palette-db-owner',
    dbNamespace: 'app_palette-db-owner', invokeTargets: ['sys:auth'],
    entry: 'index.js', modules: { 'index.js': { kind: 'esm', source: childSrc } },
  }, req);
  return Response.json({ p, body: await res.json() });
}};"#
    .replace("__BURN_JS__", BURN_JS);
    let auth_js = r#"__BURN_JS__
export default { async fetch(req, env) {
  const s = burn(req.url.length + 7);
  await env.DATABASE.query('SELECT 1');
  return Response.json({ s, ok: (await env.SECRETS.get('AUTH_SECRET')) === 'TOP_SECRET_AUTH_999' });
}};"#
    .replace("__BURN_JS__", BURN_JS);
    let api_js = r#"__BURN_JS__
export default { async fetch(req, env) {
  const s = burn(req.url.length + 11);
  await env.DATABASE.query('SELECT 2');
  return Response.json({ s, sys: true });
}};"#
    .replace("__BURN_JS__", BURN_JS);
    write_verified_bundle_set(&bundles_dir, &platform_js, &api_js, &auth_js);
    let rt = SpawnedRt::spawn(&tmp.path().join("data"), &["--bundles-dir", bundles_dir.to_str().unwrap()], &[]);
    let client = reqwest::Client::new();
    let bearer = format!("Bearer {}", rt.control_token);
    let post_ctrl = |path: &str, body: JsonValue| {
        let req = client.post(format!("http://{}/__mosetta_rt_control__{path}", rt.internal_addr))
            .header("authorization", &bearer).header("content-type", "application/json")
            .body(serde_json::to_vec(&body).unwrap());
        async move { assert_eq!(req.send().await.unwrap().status(), 200); }
    };
    for (host, pid) in [("alpha.mosetta.link", "proj-alpha"), ("alpha-alias.example", "proj-alpha"), ("beta.mosetta.link", "proj-beta")] {
        post_ctrl("/routes/register", json!({ "host": host, "target": { "kind": "project", "projectId": pid } })).await;
    }
    post_ctrl("/secrets/set", json!({ "projectId": "sys:auth", "name": "AUTH_SECRET", "value": "TOP_SECRET_AUTH_999" })).await;

    let hit = |host: &str| {
        let req = client.get(format!("http://{}/page", rt.http_addr))
            .header("host", host).header("authorization", "Bearer SECRET_HEADER_888");
        async move {
            let r = req.send().await.unwrap();
            let st = r.status();
            let txt = r.text().await.unwrap();
            assert_eq!(st, 200, "{txt}");
            serde_json::from_str::<JsonValue>(&txt).unwrap()
        }
    };
    let resources = || async {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let r = client.get(format!("http://{}/__mosetta_rt_control__/resources", rt.internal_addr))
                    .header("authorization", &bearer).send().await.unwrap();
                assert_eq!(r.status(), 200);
                let txt = r.text().await.unwrap();
                let v: JsonValue = serde_json::from_str(&txt).unwrap();
                if v["accounting"]["total"]["active_invocations"].as_u64() == Some(0) {
                    return (v, txt);
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.unwrap()
    };
    let proj = |v: &JsonValue, id: &str| -> JsonValue {
        v["accounting"]["projects"].as_array().unwrap().iter()
            .find(|p| p["project_id"].as_str() == Some(id))
            .unwrap_or_else(|| panic!("missing {id} in {v}"))["usage"].clone()
    };

    // 1. Guest proj-alpha via sys:platform -> LOADER(app_palette-db-owner) -> sys:auth(registry)
    assert_eq!(hit("alpha.mosetta.link").await["body"]["auth"]["ok"], true);
    let (s1, _) = resources().await;
    assert_eq!(s1["accounting"]["tracked_projects"], 1);
    assert_eq!(s1["accounting"]["node"]["root_invocations_total"], 0);
    let a1 = proj(&s1, "proj-alpha");
    assert_eq!((&a1["root_invocations_total"], &a1["nested_invocations_total"], &a1["sql"]["ops"]), (&json!(1), &json!(2), &json!(4)));
    assert!(a1["cpu"]["project_executor_us"].as_u64().unwrap() > 0 && a1["cpu"]["system_executor_us"].as_u64().unwrap() > 0);
    assert_eq!(a1["cpu"]["total_us"].as_u64().unwrap(), a1["cpu"]["project_executor_us"].as_u64().unwrap() + a1["cpu"]["system_executor_us"].as_u64().unwrap());

    // 2. Alias -> same proj-alpha; 3. proj-beta -> independent; 4. sys:api -> node only
    assert_eq!(hit("alpha-alias.example").await["body"]["auth"]["ok"], true);
    let (s2, _) = resources().await;
    assert_eq!(s2["accounting"]["tracked_projects"], 1);
    let a2 = proj(&s2, "proj-alpha");
    assert_eq!((&a2["root_invocations_total"], &a2["nested_invocations_total"], &a2["sql"]["ops"]), (&json!(2), &json!(4), &json!(8)));
    assert!(a2["cpu"]["project_executor_us"].as_u64().unwrap() > a1["cpu"]["project_executor_us"].as_u64().unwrap());
    assert!(a2["cpu"]["system_executor_us"].as_u64().unwrap() > a1["cpu"]["system_executor_us"].as_u64().unwrap());

    assert_eq!(hit("beta.mosetta.link").await["body"]["auth"]["ok"], true);
    let (s3, _) = resources().await;
    assert_eq!(proj(&s3, "proj-alpha"), a2);
    let b3 = proj(&s3, "proj-beta");
    assert_eq!((&b3["root_invocations_total"], &b3["nested_invocations_total"], &b3["sql"]["ops"]), (&json!(1), &json!(2), &json!(4)));
    assert!(b3["cpu"]["project_executor_us"].as_u64().unwrap() > 0 && b3["cpu"]["system_executor_us"].as_u64().unwrap() > 0);

    assert_eq!(hit("api.mosetta.link").await["sys"], true);
    let (s4, raw_res) = resources().await;
    assert_eq!((proj(&s4, "proj-alpha"), proj(&s4, "proj-beta"), &s4["accounting"]["tracked_projects"]), (a2, b3, &json!(2)));
    let node = &s4["accounting"]["node"];
    assert_eq!((&node["root_invocations_total"], &node["nested_invocations_total"], &node["sql"]["ops"], &node["cpu"]["project_executor_us"]), (&json!(1), &json!(0), &json!(1), &json!(0)));
    assert!(node["cpu"]["system_executor_us"].as_u64().unwrap() > 0 && s4["connections"]["active"].is_u64());

    // Exact sum conservation without double counting across projects + overflow + node == total.
    let acc = &s4["accounting"];
    for g in [
        (|u: &JsonValue| u["cpu"]["total_us"].as_u64().unwrap()) as fn(&JsonValue) -> u64,
        |u| u["cpu"]["project_executor_us"].as_u64().unwrap(),
        |u| u["cpu"]["system_executor_us"].as_u64().unwrap(),
        |u| u["cpu"]["turns_total"].as_u64().unwrap(),
        |u| u["sql"]["ops"].as_u64().unwrap(),
        |u| u["root_invocations_total"].as_u64().unwrap(),
        |u| u["nested_invocations_total"].as_u64().unwrap(),
    ] {
        let sum: u64 = acc["projects"].as_array().unwrap().iter().map(|p| g(&p["usage"])).sum::<u64>() + g(&acc["overflow"]) + g(&acc["node"]);
        assert_eq!(sum, g(&acc["total"]));
    }

    // No secret/SQL/DB-owner leakage and strict access control (public, unauth, forwarded, tokenless).
    let health_txt = client.get(format!("http://{}/__mosetta_vps_health__", rt.internal_addr)).send().await.unwrap().text().await.unwrap();
    for forbidden in ["TOP_SECRET_AUTH_999", "SECRET_SQL_PAYLOAD_777", "SECRET_HEADER_888", "AUTH_SECRET", "INSERT INTO", "palette-db-owner"] {
        assert!(!raw_res.contains(forbidden) && !health_txt.contains(forbidden), "leaked {forbidden}");
    }
    assert!(!health_txt.contains("proj-alpha"));
    assert!(!client.get(format!("http://{}/__mosetta_rt_control__/resources", rt.http_addr)).header("host", "platform.mosetta.link").header("authorization", &bearer).send().await.unwrap().text().await.unwrap().contains("\"accounting\""));
    assert_eq!(client.get(format!("http://{}/__mosetta_rt_control__/resources", rt.internal_addr)).send().await.unwrap().status(), 401);
    assert_eq!(client.get(format!("http://{}/__mosetta_rt_control__/resources", rt.internal_addr)).header("authorization", "Bearer wrong").send().await.unwrap().status(), 401);
    assert_eq!(client.get(format!("http://{}/__mosetta_rt_control__/resources", rt.internal_addr)).header("authorization", &bearer).header("x-forwarded-for", "1.2.3.4").send().await.unwrap().status(), 403);
    rt.shutdown().await;

    let d2 = tmp.path().join("tokenless");
    let resolver = DynamicModuleResolver::new();
    let ctrl = Arc::new(ControlPlaneContext {
        control_token: None, resolver: resolver.clone(), event_log: Arc::new(ControlEventLog::new()),
        shutdown_trigger: CancellationToken::new(), public_addr: Default::default(), internal_addr: Default::default(),
        data_dir: None, secret_setter: None, backup_metrics: None, project_weight_setter: None,
    });
    let state = IngressState::new_with_control_plane(
        IngressConfig::default(), SqlEngine::open_primary(SqlEngineConfig::new(d2.join("sql"))).unwrap(),
        ObjectStore::open(ObjectStoreConfig::new(d2.join("store"))).unwrap(),
        Orchestrator::new(Arc::new(MockEngine::new()), MockHostOps::new(), OrchestratorConfig { lru_sweep_interval: None, ..Default::default() }),
        resolver, Some(ctrl),
    );
    let srv = IngressServer::bind("127.0.0.1:0".parse().unwrap(), "127.0.0.1:0".parse().unwrap(), state).await.unwrap();
    assert_eq!(client.get(format!("http://{}/__mosetta_rt_control__/status", srv.internal_addr)).send().await.unwrap().status(), 200);
    assert_eq!(client.get(format!("http://{}/__mosetta_rt_control__/resources", srv.internal_addr)).send().await.unwrap().status(), 404);
    srv.shutdown().await;
}

#[tokio::test]
async fn loader_rotation_retires_only_the_superseded_context() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().join("rotation");
    let platform = r#"
export default { async fetch(req, env) {
    const q = new URL(req.url).searchParams;
    const owner = q.get('owner');
    const version = Number(q.get('v'));
    const source = '/*' + 'a'.repeat(65536) + '*/' + `
        let calls=0;
        export default {fetch(){
          globalThis.n=(globalThis.n||0)+1;
          return Response.json([${version},++calls,globalThis.n]);
        }}`;
    const r=await env.LOADER.eval({workerName:'same',entry:'main.js',
        projectId:owner, ownerProjectId:owner, contextPolicy:'reusable',
        modules:q.has('warm')?null:{'main.js':{kind:'esm',source}}},req);
    return r.cacheMiss?new Response('miss',{status:404}):r;
}}"#;
    let common = "export default {}";
    write_verified_bundle_set(&dir, platform, common, common);
    for enabled in [false, true] {
        let rt = SpawnedRt::spawn(
            &tmp.path().join(format!("data-{enabled}")),
            &["--bundles-dir", dir.to_str().unwrap()],
            &[
                ("MOSETTA_RT_SHARE_JS_SOURCES", u8::from(enabled).to_string()),
                // Keep exactly one project lane so reuse assertions are deterministic.
                ("MOSETTA_RT_SYSTEM_THREADS", "3".into()),
            ],
        );
        let client = reqwest::Client::new();
        let call = |query: &str| {
            let request = client
                .get(format!("http://{}/?{query}", rt.http_addr))
                .header("host", "platform.mosetta.link");
            async move {
                let response = request.send().await.unwrap().error_for_status().unwrap();
                serde_json::from_str::<[u32; 3]>(&response.text().await.unwrap()).unwrap()
            }
        };
        assert_eq!(call("owner=b&v=1").await, [1, 1, 1]);
        assert_eq!(call("owner=a&v=1").await, [1, 1, 1]);
        assert_eq!(call("owner=a&v=1").await, [1, 2, 2]);
        // Cross the 32-context lane capacity without displacing the idle neighbor.
        for version in 2..=40 {
            assert_eq!(call(&format!("owner=a&v={version}")).await, [version, 1, 1]);
        }
        assert_eq!(call("owner=a&v=39").await, [39, 1, 1]);
        assert_eq!(call("owner=b&warm").await, [1, 2, 2]);
        let health = client
            .get(format!(
                "http://{}/__mosetta_vps_health__",
                rt.internal_addr
            ))
            .send()
            .await
            .unwrap();
        let health: JsonValue = serde_json::from_str(&health.text().await.unwrap()).unwrap();
        if enabled {
            let live = health["js_sources"]["live_bytes"].as_u64().unwrap();
            assert!(
                (131072..135168).contains(&live),
                "live source bytes: {live}"
            );
        }
        rt.shutdown().await;
    }
}

#[tokio::test]
async fn shutdown_exit_reports_whether_background_work_drained() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().join("shutdown");
    let platform = r#"
export default { fetch(req, env, ctx) {
    ctx.waitUntil(new Promise(resolve => setTimeout(resolve, 900)));
    return new Response("accepted");
}}"#;
    write_verified_bundle_set(&dir, platform, platform, platform);
    for (grace, clean) in [("5000", true), ("25", false)] {
        let mut rt = SpawnedRt::spawn(
            &tmp.path().join(grace),
            &["--bundles-dir", dir.to_str().unwrap()],
            &[("MOSETTA_RT_DRAIN_MS", grace.into())],
        );
        let client = reqwest::Client::new();
        let response = client
            .get(format!("http://{}/", rt.http_addr))
            .header("host", "platform.mosetta.link")
            .send()
            .await
            .unwrap();
        assert_eq!(response.text().await.unwrap(), "accepted");
        client
            .post(format!(
                "http://{}/__mosetta_rt_control__/shutdown",
                rt.internal_addr
            ))
            .bearer_auth(&rt.control_token)
            .body("{}")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        drop(client);
        let status = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(status) = rt.child.try_wait().unwrap() {
                    return status;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("shutdown must finish");
        let mut stderr = String::new();
        std::io::Read::read_to_string(&mut rt.child.stderr.take().unwrap(), &mut stderr).unwrap();
        assert_eq!(stderr.contains("drain incomplete"), !clean);
        assert_eq!(
            status.success(),
            clean,
            "shutdown after {grace} ms: {status}"
        );
    }
}

#[tokio::test]
async fn peer_routing_starts_paused_until_explicitly_opened() {
    let tmp = TempDir::new().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let peers = format!("peer=worker@http://{address}|http://{address}");
    let client = reqwest::Client::new();
    for _ in 0..2 {
        let rt = SpawnedRt::spawn(
            tmp.path(),
            &[],
            &[
                ("MOSETTA_RT_PEERS_START_PAUSED", "1".into()),
                ("MOSETTA_BALANCER_PEERS", peers.clone()),
            ],
        );
        let url = format!(
            "http://{}/__mosetta_rt_control__/peer-routing",
            rt.internal_addr
        );
        for (request, expected) in [
            (client.get(&url), false),
            (client.post(&url).body(r#"{"enabled":true}"#), true),
            (client.get(&url), true),
        ] {
            let res = request
                .bearer_auth(&rt.control_token)
                .header("content-type", "application/json")
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            let body: JsonValue = serde_json::from_str(&res.text().await.unwrap()).unwrap();
            assert_eq!(body["ok"], true);
            assert_eq!(body["enabled"], expected);
            assert_eq!(body["inflight"], 0);
        }
        rt.shutdown().await;
    }
}

#[tokio::test]
async fn only_platform_receives_collector_configuration() {
    let tmp = TempDir::new().unwrap();
    let bundles = tmp.path().join("bundles");
    let source = r#"export default {
        async fetch(_request, env) {
            return Response.json({
                address: Boolean(await env.SECRETS.get('TELEMETRY_INGEST_URL')),
                credential: Boolean(await env.SECRETS.get('TELEMETRY_INGEST_SECRET')),
            });
        }
    }"#;
    write_verified_bundle_set(&bundles, source, source, source);
    let rt = SpawnedRt::spawn(
        &tmp.path().join("data"),
        &["--bundles-dir", bundles.to_str().unwrap()],
        &[
            (
                "TELEMETRY_INGEST_URL",
                format!("http://127.0.0.1:{}", free_port()),
            ),
            ("TELEMETRY_INGEST_SECRET", "fixture-key".into()),
        ],
    );
    let client = reqwest::Client::new();
    for role in ["platform", "api", "auth"] {
        let response = client
            .get(format!("http://{}/", rt.http_addr))
            .header("host", format!("{role}.mosetta.link"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let body: JsonValue = serde_json::from_str(&response.text().await.unwrap()).unwrap();
        let permitted = role == "platform";
        assert_eq!(
            body,
            serde_json::json!({"credential": permitted, "address": permitted}),
            "{role}"
        );
    }
    rt.shutdown().await;
}

#[tokio::test]
async fn loader_returns_only_current_bounded_guest_events_without_affecting_the_response() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().join("bundles");
    let platform = r#"
const source = `
  let saved;
  export default { async fetch(req,env,ctx){
    const emit = ctx.props.bindings.TELEMETRY?.emit;
    const prior=!!saved;
    if(saved) saved([{name:'stale'}]);
    saved=emit;
    if(emit) {
      const cycle={};cycle.ref=cycle;
      emit([cycle,{name:'я'.repeat(40000)}, {name:new URL(req.url).pathname}]);
      emit(Array.from({length:200},(_,i)=>({name:String(i)})));
      ctx.waitUntil(new Promise(resolve=>setTimeout(()=>{emit([{name:'late'}]);resolve()},20)));
    }
    return Response.json({prior, emitter:!!emit, secret:!!env.SECRETS});
  }}
`;
export default { async fetch(req,env){
  const path = new URL(req.url).pathname;
  const events=[];
  const bindings = path === '/revoked' ? {} : { TELEMETRY: {__mosettaCap:'telemetry',returnToLoader:true} };
  const result = await env.LOADER.eval({
    workerName:'reporting',entry:'main.js',projectId:'site',contextPolicy:'reusable',
    modules:path==='/seed'?{'main.js':{kind:'esm',source}}:null,
    propsJson:JSON.stringify({bindings}),
    onTelemetry(batch) {
      if(path==='/fail') throw Error('unavailable');
      for(const event of batch) events.push(event.name);
    },
  },req);
  return Response.json({events,body:await result.json()});
}}"#;
    write_verified_bundle_set(&dir, platform, platform, platform);
    let rt = SpawnedRt::spawn(
        tmp.path(),
        &["--bundles-dir", dir.to_str().unwrap()],
        &[
            ("MOSETTA_RT_SYSTEM_THREADS", "3".into()),
            ("MOSETTA_RT_CONTEXT_MODE", "warm".into()),
        ],
    );
    let client = reqwest::Client::new();
    for path in ["/seed", "/warm", "/fail", "/revoked", "/restored"] {
        let res = client
            .get(format!("http://{}{path}", rt.http_addr))
            .header("host", "platform.mosetta.link")
            .send()
            .await
            .unwrap();
        let status = res.status();
        let text = res.text().await.unwrap();
        assert_eq!(status, 200, "{path} {text}");
        let data: JsonValue = serde_json::from_str(&text).unwrap();
        assert_eq!(data["body"]["secret"], false);
        assert_eq!(data["body"]["emitter"], path != "/revoked");
        if path == "/warm" {
            assert_eq!(data["body"]["prior"], true);
        }
        let events = data["events"].as_array().unwrap();
        if matches!(path, "/fail" | "/revoked") {
            assert!(events.is_empty());
        } else {
            assert_eq!(events.len(), 62, "{path}: {events:?}");
            assert_eq!(events[0], path);
            assert_eq!(events[61], "60");
        }
    }
    rt.shutdown().await;
}
#[tokio::test]
async fn only_issued_platform_caller_reads_survive_one_callback_in_a_warm_graph() {
    let tmp = TempDir::new().unwrap();
    let dir = tmp.path().join("bundles");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sink = format!("http://{}", listener.local_addr().unwrap());
    let app = r#"
const service = 'https://site.test/__mosetta__/bindings/collector/schema';
const props = {
  binding:{palette:'@mosetta/telemetry',projectId:'site'},
  destinations:[{origin:'https://site.test', paths:[{path:'/__mosetta__/bindings/collector/',prefix:true,methods:['GET','POST']}]}],
  credential:null, expiresAtMs:null,
};
const descriptor = {__mosettaCap:'fetcher', service:'CallerOutbound', target:'sys:platform', props};
const guest = `export default { async fetch(req,env,ctx){
  const caller=ctx.props.bindings.CALLER_OUTBOUND;
  const headers={'x-mosetta-target-worker':'sys:platform','x-mosetta-cap-kind':'CallerOutbound',
    'x-mosetta-cap-orig-url':'${service}','x-mosetta-cap-props':${JSON.stringify(JSON.stringify(props))}};
  if(caller) return caller.fetch('${service}',{headers:{'x-test':new URL(req.url).pathname}});
  return env.INVOKE.fetch('https://cap.internal/__mosetta_rt_cap__/fetcher',{headers});
}}`;
export default {async fetch(req,env){
  const url=new URL(req.url);
  if(url.host==='cap.internal'){
    if(req.headers.get('x-test')==='/forward'){
      return env.INVOKE.fetch(req.url,{headers:{'x-mosetta-target-worker':'sys:platform'}});
    }
    const base=await env.SECRETS.get('TELEMETRY_INGEST_URL');
    const secret=await env.SECRETS.get('TELEMETRY_INGEST_SECRET');
    try{
      return await fetch(base+'/v1/palette/schema',{headers:{
        'x-mosetta-ingest-secret':secret,'x-mosetta-project-id':'site'
      }});
    }catch{return new Response('denied',{status:403});}
  }
  const key=url.pathname;
  const bindings=key==='/absent'?{}:{[key==='/wrong-slot'?'OTHER':'CALLER_OUTBOUND']:descriptor};
  const database=key==='/db';
  return env.LOADER.eval({
    workerName:'one-site',entry:'action.js',contextPolicy:'reusable',
    modules:['/absent','/wrong-slot','/forward','/again'].includes(key)?null:{'action.js':{kind:'esm',source:guest}},
    projectId:database?'palette-abc':'site', dbNamespace:database?'app_palette-abc':null,
    ownerProjectId:key==='/missing'?null:key==='/other'?'other':'site',
    invokeTargets:['sys:platform'],propsJson:JSON.stringify({bindings})
  },req);
}}"#;
    write_verified_bundle_set(&dir, app, app, app);
    let rt = SpawnedRt::spawn(
        tmp.path(),
        &["--bundles-dir", dir.to_str().unwrap()],
        &[
            ("TELEMETRY_INGEST_URL", sink),
            ("TELEMETRY_INGEST_SECRET", "only-local".into()),
            ("MOSETTA_RT_CONTEXT_MODE", "warm".into()),
        ],
    );
    let client = reqwest::Client::new();
    for (role, path, allowed) in [
        ("platform", "ok", true),
        ("platform", "absent", false),
        ("platform", "wrong-slot", false),
        ("platform", "forward", false),
        ("platform", "missing", false),
        ("platform", "other", false),
        ("api", "ok", false),
        ("platform", "db", true),
        ("platform", "again", true),
    ] {
        let send = client
            .get(format!("http://{}/{path}", rt.http_addr))
            .header("host", format!("{role}.mosetta.link"))
            .send();
        if allowed {
            let accept = async {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = vec![];
                while !bytes.ends_with(b"\r\n\r\n") {
                    let n = socket.read_buf(&mut bytes).await.unwrap();
                    assert!(n > 0 && bytes.len() < 4096);
                }
                let text = String::from_utf8(bytes).unwrap().to_ascii_lowercase();
                assert!(text.starts_with("get /v1/palette/schema http/1.1"));
                assert!(text.contains("x-mosetta-project-id: site"));
                assert!(text.contains("x-mosetta-ingest-secret: only-local"));
                socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                    )
                    .await
                    .unwrap();
            };
            let (out, ()) =
                tokio::time::timeout(Duration::from_secs(6), async { tokio::join!(send, accept) })
                    .await
                    .expect(path);
            let response = out.unwrap();
            assert_eq!(response.status(), 200, "{role}/{path}");
            assert_eq!(response.text().await.unwrap(), "{}");
        } else {
            let response = tokio::time::timeout(Duration::from_secs(4), send)
                .await
                .expect(path)
                .unwrap();
            let status = response.status();
            let text = response.text().await.unwrap();
            assert_eq!(status, 403, "{role}/{path}: {text}");
            assert_eq!(text, "denied");
            assert!(
                tokio::time::timeout(Duration::from_millis(45), listener.accept())
                    .await
                    .is_err()
            );
        }
    }
    rt.shutdown().await;
}
