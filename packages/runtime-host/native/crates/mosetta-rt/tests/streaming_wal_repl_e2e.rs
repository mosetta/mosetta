#![cfg(feature = "v8")]

use rcgen::{BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair};
use serde_json::Value as JsonValue;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tempfile::TempDir;

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn write_mtls_pems(primary_tls_dir: &Path, replica_tls_dir: &Path) {
    std::fs::create_dir_all(primary_tls_dir).unwrap();
    std::fs::create_dir_all(replica_tls_dir).unwrap();

    let mut ca_params = CertificateParams::default();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Mosetta Test SQL CA");
    let ca_key = KeyPair::generate().unwrap();
    let ca_cert = ca_params.self_signed(&ca_key).unwrap();
    let ca_pem = ca_cert.pem();

    let mut srv_params = CertificateParams::new(vec!["sqld".to_string()]).unwrap();
    srv_params
        .distinguished_name
        .push(DnType::CommonName, "sqld");
    srv_params
        .extended_key_usages
        .push(ExtendedKeyUsagePurpose::ServerAuth);
    let srv_key = KeyPair::generate().unwrap();
    let srv_cert = srv_params.signed_by(&srv_key, &ca_cert, &ca_key).unwrap();

    let mut cli_params = CertificateParams::new(vec!["worker".to_string()]).unwrap();
    cli_params
        .distinguished_name
        .push(DnType::CommonName, "worker");
    cli_params
        .extended_key_usages
        .push(ExtendedKeyUsagePurpose::ClientAuth);
    let cli_key = KeyPair::generate().unwrap();
    let cli_cert = cli_params.signed_by(&cli_key, &ca_cert, &ca_key).unwrap();

    // Match real stage-vps `/opt/mosetta/vps-sql-tls/{ca,cert,key}.pem` naming!
    std::fs::write(primary_tls_dir.join("ca.pem"), &ca_pem).unwrap();
    std::fs::write(primary_tls_dir.join("cert.pem"), srv_cert.pem()).unwrap();
    std::fs::write(primary_tls_dir.join("key.pem"), srv_key.serialize_pem()).unwrap();

    std::fs::write(replica_tls_dir.join("ca.pem"), &ca_pem).unwrap();
    std::fs::write(replica_tls_dir.join("cert.pem"), cli_cert.pem()).unwrap();
    std::fs::write(replica_tls_dir.join("key.pem"), cli_key.serialize_pem()).unwrap();
}

struct SpawnedRt {
    child: Child,
    http_addr: String,
    internal_addr: String,
    control_token: String,
    ready: JsonValue,
}

impl SpawnedRt {
    fn spawn(
        role: &str,
        data_dir: &Path,
        extra_args: &[&str],
        envs: &[(&str, String)],
    ) -> Self {
        let bin = env!("CARGO_BIN_EXE_mosetta-rt");
        let control_token = format!("tok-{}-{}", role, free_port());
        let mut cmd = Command::new(bin);
        cmd.args([
            "serve",
            "--role",
            role,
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
            "2",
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
                panic!("mosetta-rt ({role}) exited before ready. stderr={err_buf}");
            }
            if let Ok(v) = serde_json::from_str::<JsonValue>(line.trim())
                && v.get("event").and_then(|e| e.as_str()) == Some("ready")
            {
                break v;
            }
            assert!(Instant::now() < deadline, "timed out waiting for mosetta-rt ({role})");
        };

        let http_addr = ready["httpAddr"].as_str().unwrap().to_string();
        let internal_addr = ready["internalAddr"].as_str().unwrap().to_string();
        Self {
            child,
            http_addr,
            internal_addr,
            control_token,
            ready,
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

async fn get_json(client: &reqwest::Client, url: &str, host: &str) -> JsonValue {
    let resp = client
        .get(url)
        .header("host", host)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let bytes = resp.bytes().await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn two_process_mtls_streaming_wal_batch_replicates_live_inserts_and_updates_without_restart() {
    let tmp = TempDir::new().unwrap();
    let primary_dir = tmp.path().join("primary");
    let replica_dir = tmp.path().join("replica");
    let primary_tls = tmp.path().join("tls-primary");
    let replica_tls = tmp.path().join("tls-replica");
    let bundles_dir = tmp.path().join("bundles");
    std::fs::create_dir_all(&bundles_dir).unwrap();
    write_mtls_pems(&primary_tls, &replica_tls);

    // Auto-loaded startup bundle (verifies `--bundles-dir` auto-load at the same time!)
    std::fs::write(
        bundles_dir.join("platform.mjs"),
        r#"
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/init') {
      await env.DATABASE.query('CREATE TABLE IF NOT EXISTS repl_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
      await env.DATABASE.query('INSERT OR REPLACE INTO repl_items (id, label) VALUES (?, ?)', [1, 'initial-snapshot']);
      return Response.json({ ok: true });
    }
    if (url.pathname === '/insert') {
      const id = Number(url.searchParams.get('id'));
      const label = url.searchParams.get('label') || '';
      await env.DATABASE.query('INSERT INTO repl_items (id, label) VALUES (?, ?)', [id, label]);
      return Response.json({ ok: true, id, label });
    }
    if (url.pathname === '/update') {
      const id = Number(url.searchParams.get('id'));
      const label = url.searchParams.get('label') || '';
      await env.DATABASE.query('UPDATE repl_items SET label = ? WHERE id = ?', [label, id]);
      return Response.json({ ok: true, id, label });
    }
    if (url.pathname === '/list') {
      const res = await env.DATABASE.query('SELECT id, label FROM repl_items ORDER BY id');
      return Response.json({ rows: res.rows });
    }
    return new Response('not found', { status: 404 });
  },
};
"#,
    )
    .unwrap();

    let repl_port = free_port();
    let repl_addr = format!("127.0.0.1:{repl_port}");
    let bundles_str = bundles_dir.to_str().unwrap();

    let primary = SpawnedRt::spawn(
        "primary",
        &primary_dir,
        &["--bundles-dir", bundles_str],
        &[
            ("MOSETTA_SQL_REPL_LISTEN", repl_addr.clone()),
            (
                "MOSETTA_SQL_TLS_CA",
                primary_tls.join("ca.pem").display().to_string(),
            ),
            (
                "MOSETTA_SQL_TLS_CERT",
                primary_tls.join("cert.pem").display().to_string(),
            ),
            (
                "MOSETTA_SQL_TLS_KEY",
                primary_tls.join("key.pem").display().to_string(),
            ),
        ],
    );
    assert_eq!(primary.ready["walCaptureEnabled"], serde_json::json!(true));
    assert_eq!(primary.ready["startupBundlesLoaded"], serde_json::json!(1));

    let client = reqwest::Client::new();

    // 1. Seed initial row id=1 on primary BEFORE replica connects
    let init_json = get_json(
        &client,
        &format!("http://{}/init", primary.http_addr),
        "platform.mosetta.link",
    )
    .await;
    assert_eq!(init_json["ok"], serde_json::json!(true));

    // 2. Start replica process over mTLS with `{ca,cert,key}.pem`
    let replica = SpawnedRt::spawn(
        "replica",
        &replica_dir,
        &["--bundles-dir", bundles_str],
        &[
            ("MOSETTA_SQL_REPL_PRIMARY", repl_addr),
            ("MOSETTA_SQL_REPL_SERVER_NAME", "sqld".to_string()),
            (
                "MOSETTA_SQL_TLS_CA",
                replica_tls.join("ca.pem").display().to_string(),
            ),
            (
                "MOSETTA_SQL_TLS_CERT",
                replica_tls.join("cert.pem").display().to_string(),
            ),
            (
                "MOSETTA_SQL_TLS_KEY",
                replica_tls.join("key.pem").display().to_string(),
            ),
        ],
    );

    // 3. Verify replica received id=1 via initial CRC32C Snapshot
    let snap_rows = get_json(
        &client,
        &format!("http://{}/list", replica.http_addr),
        "platform.mosetta.link",
    )
    .await;
    assert_eq!(
        snap_rows["rows"],
        serde_json::json!([[1, "initial-snapshot"]])
    );

    // 4. Write NEW rows id=2, 3, 4 and UPDATE id=2 on primary while replica stays running
    for (id, label) in [(2, "streamed-two"), (3, "streamed-three"), (4, "streamed-four")] {
        let r = get_json(
            &client,
            &format!("http://{}/insert?id={id}&label={label}", primary.http_addr),
            "platform.mosetta.link",
        )
        .await;
        assert_eq!(r["ok"], serde_json::json!(true));
    }
    let upd = get_json(
        &client,
        &format!(
            "http://{}/update?id=2&label=updated-two",
            primary.http_addr
        ),
        "platform.mosetta.link",
    )
    .await;
    assert_eq!(upd["ok"], serde_json::json!(true));

    // 5. Wait for live streaming WalBatch delivery on replica (NO restart!)
    let expected = serde_json::json!([
        [1, "initial-snapshot"],
        [2, "updated-two"],
        [3, "streamed-three"],
        [4, "streamed-four"],
    ]);
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut last_rows = serde_json::json!([]);
    loop {
        let body = get_json(
            &client,
            &format!("http://{}/list", replica.http_addr),
            "platform.mosetta.link",
        )
        .await;
        last_rows = body["rows"].clone();
        if last_rows == expected {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "streaming WalBatch did not arrive on replica in time; last_rows={last_rows}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    replica.shutdown().await;
    primary.shutdown().await;
}
