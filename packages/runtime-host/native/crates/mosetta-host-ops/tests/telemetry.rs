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

fn delegated_request(operation: &str, project: &str) -> (CallScope, HttpRequest) {
    let props = serde_json::json!({
        "binding": {"palette":"@mosetta/telemetry","projectId":project},
        "destinations":[{"origin":"https://app.test","paths":[{
            "path":"/__mosetta__/bindings/collector/","prefix":true,"methods":["GET","POST"]
        }]}],
        "credential":null,"expiresAtMs":null
    });
    let descriptor = serde_json::json!({
        "target":"sys:platform","service":"CallerOutbound","__mosettaCap":"fetcher","props":props
    });
    let parent = CallScope {
        quota: Some("site".into()),
        initiator_project_id: Some(Arc::from("other")),
        delegations: vec![descriptor].into(),
        ..Default::default()
    };
    let mut req = HttpRequest::get("https://cap.internal/__mosetta_rt_cap__/fetcher");
    if operation == "query" {
        req.method = "POST".into();
        req.body = br#"{"q":"name=test"}"#.to_vec();
    }
    req.headers = vec![
        ("X-Mosetta-Cap-Kind".into(), "CallerOutbound".into()),
        (
            "x-mosetta-cap-orig-url".into(),
            format!("https://app.test/__mosetta__/bindings/collector/{operation}"),
        ),
        ("x-mosetta-cap-props".into(), props.to_string()),
    ];
    (parent, req)
}

#[test]
fn read_requires_a_matching_grant_and_destination_on_the_direct_parent() {
    let can = |parent: &CallScope, req: &HttpRequest| {
        TelemetryIngest::delegated_read(parent, "sys:platform", req).is_some()
    };
    for op in [
        "schema",
        "pipeline",
        "pipeline?from=2026-09-20&q=test",
        "query",
    ] {
        let (parent, req) = delegated_request(op, "site");
        assert!(can(&parent, &req));
        assert!(TelemetryIngest::delegated_read(&parent, "sys:api", &req).is_none());
        for pair in &req.headers {
            let mut dup = req.clone();
            dup.headers
                .push((pair.0.to_ascii_uppercase(), pair.1.clone()));
            assert!(!can(&parent, &dup));
        }
        for i in 0..3 {
            let mut changed = req.clone();
            changed.headers[i].1 = match i {
                0 => "Unauthenticated".into(),
                1 => changed.headers[1].1.replace("app.test", "other.test"),
                _ => changed.headers[2].1.replace("site", "other"),
            };
            assert!(!can(&parent, &changed));
        }
        let mut wrong = req.clone();
        wrong.method = "DELETE".into();
        assert!(!can(&parent, &wrong));
        let mut other = parent.clone();
        other.system = true;
        assert!(!can(&other, &req));
        other = parent.clone();
        other.delegations = Arc::default();
        assert!(!can(&other, &req));
        parent.cancel.cancel();
        assert!(!can(&parent, &req));
    }
    for op in [
        "server",
        "schema/",
        "pipeline?projectId=other",
        "schema?q=a",
        "query?x=1",
        "pipeline#fragment",
    ] {
        let (p, r) = delegated_request(op, "site");
        assert!(!can(&p, &r));
    }
    let (p, r) = delegated_request("schema", "other");
    assert!(!can(&p, &r));
    let (p, mut r) = delegated_request("query", "site");
    r.body = vec![0; 96 * 1024 + 1];
    assert!(!can(&p, &r));
}

fn read_scope(request: &HttpRequest, parent: &CallScope) -> CallScope {
    CallScope {
        system: true,
        depth: 2,
        has_project_ancestor: true,
        collector_read: Some(
            TelemetryIngest::delegated_read(parent, "sys:platform", request).unwrap(),
        ),
        ..Default::default()
    }
}

fn read_packet(origin: &str, op: &str, body: Vec<u8>) -> HttpRequest {
    let mut request = packet(&format!("{origin}/v1/palette/{op}"));
    request
        .headers
        .push(("x-mosetta-project-id".into(), "site".into()));
    request.method = if op == "query" { "POST" } else { "GET" }.into();
    request.body = body;
    request
}

#[tokio::test]
async fn rejects_rebound_reads_and_stale_credentials_before_opening_a_connection() {
    let dir = TempDir::new().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let host = setup(&dir, &origin);
    host.set_secret("sys:platform", KEY, TEST_KEY);
    let (parent, request) = delegated_request("query", "site");
    let clean = read_packet(&origin, "query", request.body.clone());
    for mut scope in [
        CallScope {
            system: true,
            ..Default::default()
        },
        CallScope {
            depth: 0,
            ..read_scope(&request, &parent)
        },
        CallScope {
            system: false,
            ..read_scope(&request, &parent)
        },
        CallScope {
            has_project_ancestor: false,
            ..read_scope(&request, &parent)
        },
    ] {
        scope.initiator_project_id = Some(Arc::from("site"));
        let grant = InvocationGrant::scoped(platform(), scope);
        assert!(host.invoke(&grant, fetch(clean.clone())).await.is_err());
    }
    let mut wrong = clean.clone();
    wrong.headers[1].1 = "other".into();
    let mut duplicate = clean.clone();
    duplicate
        .headers
        .push(("X-Mosetta-Project-Id".into(), "site".into()));
    let mut method = clean.clone();
    method.method = "GET".into();
    for req in [
        wrong,
        duplicate,
        method,
        read_packet(&origin, "schema", vec![]),
        read_packet(&origin, "query", br#"{"q":"other"}"#.to_vec()),
        packet(&format!("{origin}/v1/server")),
    ] {
        let grant = InvocationGrant::scoped(platform(), read_scope(&request, &parent));
        assert!(host.invoke(&grant, fetch(req)).await.is_err());
    }
    let mut injected = request.clone();
    injected.body = br#"{"projectId":"other","q":"name=test"}"#.to_vec();
    let grant = InvocationGrant::scoped(platform(), read_scope(&injected, &parent));
    assert!(
        host.invoke(&grant, fetch(read_packet(&origin, "query", injected.body)))
            .await
            .is_err()
    );
    let grant = InvocationGrant::scoped(platform(), read_scope(&request, &parent));
    host.set_secret("sys:platform", KEY, "rotated");
    assert!(host.invoke(&grant, fetch(clean)).await.is_err());
    assert!(
        tokio::time::timeout(Duration::from_millis(60), listener.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn delegated_read_is_single_use_filters_headers_and_honors_streaming_limits() {
    let dir = TempDir::new().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
    let host = RealHostOps::new(
        sql,
        storage,
        RealHostOpsConfig {
            telemetry_ingest: TelemetryIngest::loopback(&origin).unwrap(),
            max_fetch_response_bytes: 4,
            ..Default::default()
        },
    )
    .unwrap();
    host.set_secret("sys:platform", KEY, TEST_KEY);
    for (op, status, body, expected) in [
        ("schema", 200, "{}", true),
        ("query", 200, "null", true),
        ("pipeline?q=demo", 200, "false", false),
        ("schema", 307, "{}", false),
    ] {
        let (parent, request) = delegated_request(op, "site");
        let grant = InvocationGrant::scoped(platform(), read_scope(&request, &parent));
        let mut req = read_packet(&origin, op, request.body.clone());
        req.headers.push(("cookie".into(), "unrelated".into()));
        let reply = async {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = vec![];
            loop {
                let n = socket.read_buf(&mut bytes).await.unwrap();
                assert!(n > 0 && bytes.len() < 4096);
                if bytes.windows(4).any(|x| x == b"\r\n\r\n") && bytes.ends_with(&request.body) {
                    break;
                }
            }
            let text = String::from_utf8(bytes).unwrap().to_ascii_lowercase();
            assert!(text.starts_with(&format!(
                "{} /v1/palette/{op} http/1.1",
                request.method.to_ascii_lowercase()
            )));
            assert!(text.contains("x-mosetta-project-id: site"));
            assert!(text.contains(&format!("x-mosetta-ingest-secret: {TEST_KEY}")));
            assert!(!text.contains("unrelated"));
            socket.write_all(format!("HTTP/1.1 {status} Reply\r\nLocation: {origin}/other\r\nX-Private: hidden\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n1\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",&body[..1],body.len()-1,&body[1..]).as_bytes()).await.unwrap();
        };
        let (out, ()) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(host.invoke(&grant, fetch(req.clone())), reply)
        })
        .await
        .unwrap();
        if expected {
            let HostOpResponse::Http(res) = out.unwrap() else {
                panic!("expected response")
            };
            assert_eq!(res.body, body.as_bytes());
            assert_eq!(
                res.headers,
                vec![
                    ("content-type".to_owned(), "application/json".to_owned()),
                    ("cache-control".to_owned(), "no-store".to_owned())
                ]
            );
        } else {
            assert!(out.is_err());
        }
        assert!(host.invoke(&grant, fetch(req)).await.is_err());
        assert_eq!(grant.subrequests_used(), 2);
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(60), listener.accept())
            .await
            .is_err()
    );
}
