use mosetta_host_api::{
    CallScope, GrantSpec, HostOpRequest, HostOpResponse, HostOps, HttpRequest, InvocationGrant,
};
use mosetta_host_ops::{RealHostOps, RealHostOpsConfig, TelemetryIngest};
use mosetta_sql::{SqlEngine, SqlEngineConfig};
use mosetta_storage::{ObjectStore, ObjectStoreConfig};
use std::{sync::Arc, time::Duration};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const KEY: &str = "TELEMETRY_INGEST_SECRET";
const TEST_KEY: &str = "test-only-collector-key";

fn platform() -> GrantSpec {
    GrantSpec {
        project_id: "sys:platform".into(),
        ..Default::default()
    }
}

fn packet(endpoint: &str) -> HttpRequest {
    let mut req = HttpRequest::post(endpoint, br#"{"events":[]}"#.to_vec());
    req.headers
        .push(("X-Mosetta-Ingest-Secret".into(), TEST_KEY.into()));
    req
}

fn fetch(request: HttpRequest) -> HostOpRequest {
    HostOpRequest::Fetch {
        request,
        redirect_manual: false,
    }
}

fn setup(dir: &TempDir, base: &str) -> Arc<RealHostOps> {
    setup_with_transport(dir, TelemetryIngest::loopback(base).unwrap())
}

fn setup_with_transport(
    dir: &TempDir,
    telemetry_ingest: Option<TelemetryIngest>,
) -> Arc<RealHostOps> {
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    RealHostOps::new(
        sql,
        storage,
        RealHostOpsConfig {
            telemetry_ingest,
            ..Default::default()
        },
    )
    .unwrap()
}

#[tokio::test]
async fn private_transport_accepts_only_an_explicit_loopback_port_and_server_path() {
    for base in [
        "http://127.0.0.1:9100",
        "http://[::1]:9100/",
        "http://127.0.0.1:9100/v1/server/",
    ] {
        assert!(TelemetryIngest::loopback(base).unwrap().is_some());
    }
    for base in [
        "",
        "http://127.0.0.1",
        "http://127.0.0.1:0",
        "http://localhost:9100",
        "http://collector.invalid:9100",
        "http://10.1.1.1:9100",
        "http://user@127.0.0.1:9100",
        "http://127.0.0.1:9100/other",
        "http://127.0.0.1:9100?x=1",
        "http://127.0.0.1:9100/#foo",
    ] {
        assert!(TelemetryIngest::loopback(base).unwrap().is_none());
    }
}

#[tokio::test]
async fn deny_other_grants_and_malformed_packets_before_connecting() {
    let dir = TempDir::new().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let endpoint = format!("{base}/v1/server");
    let host = setup(&dir, &base);
    let allowed = InvocationGrant::new_system(platform());
    assert!(
        host.invoke(&allowed, fetch(packet(&endpoint)))
            .await
            .is_err()
    );
    host.set_secret("sys:platform", KEY, TEST_KEY);
    let revoked = InvocationGrant::new_system(platform());
    revoked.revoke("test");
    for g in [
        revoked,
        InvocationGrant::new(platform()),
        InvocationGrant::new_system(GrantSpec {
            project_id: "sys:api".into(),
            ..platform()
        }),
        InvocationGrant::new_system(GrantSpec {
            allowed_bindings: vec![],
            ..platform()
        }),
        InvocationGrant::new_system(GrantSpec {
            allow_outbound_fetch: false,
            ..platform()
        }),
        InvocationGrant::new_system(GrantSpec {
            max_subrequests: 0,
            ..platform()
        }),
        InvocationGrant::scoped(
            platform(),
            CallScope {
                system: true,
                depth: 1,
                ..Default::default()
            },
        ),
        InvocationGrant::scoped(
            platform(),
            CallScope {
                system: true,
                has_project_ancestor: true,
                ..Default::default()
            },
        ),
    ] {
        assert!(host.invoke(&g, fetch(packet(&endpoint))).await.is_err());
    }
    for suffix in [
        "/v1/palette/query",
        "/v1/server?x=1",
        "/v1/server/",
        "/v1/server/extra",
    ] {
        assert!(
            host.invoke(&allowed, fetch(packet(&format!("{base}{suffix}"))))
                .await
                .is_err()
        );
    }
    let mut wrong = packet(&endpoint);
    wrong.headers[0].1 = "different".into();
    let mut duplicate = packet(&endpoint);
    duplicate
        .headers
        .push(("x-mosetta-ingest-secret".into(), TEST_KEY.into()));
    let mut oversized = packet(&endpoint);
    oversized.body = vec![0; 512 * 1024 + 1];
    let mut get = packet(&endpoint);
    get.method = "GET".into();
    for request in [
        get,
        wrong,
        duplicate,
        oversized,
        HttpRequest::post(&endpoint, "{}"),
    ] {
        assert!(host.invoke(&allowed, fetch(request)).await.is_err());
    }
    host.remove_secret("sys:platform", KEY);
    assert!(
        host.invoke(&allowed, fetch(packet(&endpoint)))
            .await
            .is_err()
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn send_only_events_and_credentials_and_never_follow_redirects() {
    let dir = TempDir::new().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1/server", listener.local_addr().unwrap());
    let host = setup(&dir, &endpoint);
    host.set_secret("sys:platform", KEY, TEST_KEY);
    let grant = InvocationGrant::scoped(
        platform(),
        CallScope {
            system: true,
            initiator_project_id: Some(Arc::from("docs")),
            ..Default::default()
        },
    );
    for status in [200, 307, 503] {
        let mut req = packet(&endpoint);
        req.headers
            .push(("Authorization".into(), "unrelated".into()));
        req.headers.push(("Cookie".into(), "unrelated".into()));
        let reply = async {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            while !bytes.ends_with(br#"{"events":[]}"#) {
                let n = socket.read_buf(&mut bytes).await.unwrap();
                assert!(n > 0 && bytes.len() < 4096);
            }
            let text = String::from_utf8(bytes).unwrap().to_ascii_lowercase();
            assert!(text.starts_with("post /v1/server http/1.1"));
            assert!(text.contains(&format!("x-mosetta-ingest-secret: {TEST_KEY}")));
            assert!(!text.contains("unrelated"));
            socket.write_all(format!("HTTP/1.1 {status} Reply\r\nLocation: {endpoint}\r\nX-Private: hidden\r\nContent-Length: 6\r\nConnection: close\r\n\r\nhidden").as_bytes()).await.unwrap();
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(4), async {
            tokio::join!(host.invoke(&grant, fetch(req)), reply)
        })
        .await
        .unwrap();
        if status == 307 {
            assert!(result.is_err());
        } else {
            let HostOpResponse::Http(out) = result.unwrap() else {
                panic!()
            };
            assert_eq!(out.status, status);
            assert!(out.headers.is_empty() && out.body.is_empty());
        }
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(50), listener.accept())
            .await
            .is_err()
    );
}

#[test]
fn an_explicit_socket_requires_a_local_url_and_a_dedicated_path() {
    use std::path::Path;
    let base = "http://127.0.0.1:9100";
    for path in [
        "",
        "events.sock",
        "/var/run/docker.sock",
        "/tmp/../events.sock",
    ] {
        assert!(TelemetryIngest::configured(base, Some(Path::new(path))).is_err());
    }
    let valid = Some(Path::new("/run/ingest/events.sock"));
    for other in ["", "https://example.com", "http://127.0.0.1:9100/other"] {
        assert!(TelemetryIngest::configured(other, valid).is_err());
    }
    #[cfg(not(unix))]
    assert!(TelemetryIngest::configured(base, valid).is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn reconnects_to_replaced_socket_without_tcp_fallback() {
    use tokio::net::UnixListener;
    let dir = TempDir::new().unwrap();
    let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1/server", tcp.local_addr().unwrap());
    let socket = dir.path().join("events.sock");
    let host = setup_with_transport(
        &dir,
        TelemetryIngest::configured(&endpoint, Some(&socket)).unwrap(),
    );
    host.set_secret("sys:platform", KEY, TEST_KEY);
    let grant = InvocationGrant::new_system(platform());
    for _ in 0..2 {
        assert!(host.invoke(&grant, fetch(packet(&endpoint))).await.is_err());
        let listener = UnixListener::bind(&socket).unwrap();
        let project = InvocationGrant::new(platform());
        assert!(
            host.invoke(&project, fetch(packet(&endpoint)))
                .await
                .is_err()
        );
        let reply = async {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut bytes = vec![];
            while !bytes.ends_with(br#"{"events":[]}"#) {
                let n = stream.read_buf(&mut bytes).await.unwrap();
                assert!(n > 0 && bytes.len() < 4096);
            }
            let headers = String::from_utf8(bytes).unwrap().to_ascii_lowercase();
            assert!(headers.starts_with("post /v1/server http/1.1"));
            assert!(headers.contains(&format!("x-mosetta-ingest-secret: {TEST_KEY}")));
            stream
                .write_all(
                    b"HTTP/1.1 202 Accepted\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                )
                .await
                .unwrap();
        };
        let (out, ()) = tokio::time::timeout(Duration::from_secs(4), async {
            tokio::join!(host.invoke(&grant, fetch(packet(&endpoint))), reply)
        })
        .await
        .unwrap();
        let HostOpResponse::Http(response) = out.unwrap() else {
            panic!("expected HTTP response")
        };
        assert_eq!(response.status, 202);
        drop(listener);
        std::fs::remove_file(&socket).unwrap();
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(50), tcp.accept())
            .await
            .is_err()
    );
}
