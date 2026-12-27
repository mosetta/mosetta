use bytes::Bytes;
use http::header::{HeaderName, HeaderValue};
use http::{Request, Response, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto;
use mosetta_host_api::{BodyStream, MockEngine, MockHostOps};
use mosetta_ingress::{
    AcmeConfig, AcmeManager, AcmeMode, IngressBody, IngressConfig, IngressServer, IngressState,
    StaticModuleResolver, bind_tls_listeners, parse_upstream_routes,
};
use mosetta_orchestrator::{Orchestrator, OrchestratorConfig};
use mosetta_sql::{SqlEngine, SqlEngineConfig};
use mosetta_storage::{ObjectStore, ObjectStoreConfig};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use serde_json::json;
use std::convert::Infallible;
use std::io::Cursor;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio_rustls::TlsConnector;
use tokio_util::sync::CancellationToken;

struct MockUpstreamServer {
    addr: SocketAddr,
    shutdown: CancellationToken,
    sse_release_tx: tokio::sync::Mutex<Option<oneshot::Sender<()>>>,
}

impl MockUpstreamServer {
    async fn start(label: &'static str) -> Arc<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shutdown = CancellationToken::new();
        let (sse_tx, sse_rx) = oneshot::channel::<()>();
        let sse_rx_slot = Arc::new(tokio::sync::Mutex::new(Some(sse_rx)));

        let srv = Arc::new(Self {
            addr,
            shutdown: shutdown.clone(),
            sse_release_tx: tokio::sync::Mutex::new(Some(sse_tx)),
        });

        tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    _ = shutdown.cancelled() => break,
                    r = listener.accept() => r,
                };
                let Ok((stream, _)) = accepted else { continue };
                let rx_slot = sse_rx_slot.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let service = service_fn(move |req: Request<Incoming>| {
                        let rx_slot = rx_slot.clone();
                        async move {
                            let path = req.uri().path().to_string();
                            let query = req.uri().query().unwrap_or("").to_string();
                            if path == "/sse" {
                                let (tx, rx) = mpsc::channel(8);
                                let gate = rx_slot.lock().await.take();
                                tokio::spawn(async move {
                                    let _ = tx.send(Ok(b"data: chunk-1\n\n".to_vec())).await;
                                    if let Some(g) = gate {
                                        let _ = tokio::time::timeout(Duration::from_secs(5), g).await;
                                    }
                                    let _ = tx.send(Ok(b"data: chunk-2\n\n".to_vec())).await;
                                });
                                let mut resp = Response::builder()
                                    .status(StatusCode::OK)
                                    .body(IngressBody::from_engine_stream(BodyStream::new(
                                        rx,
                                        CancellationToken::new(),
                                    )))
                                    .unwrap();
                                resp.headers_mut().insert(
                                    HeaderName::from_static("content-type"),
                                    HeaderValue::from_static("text/event-stream"),
                                );
                                resp.headers_mut().insert(
                                    HeaderName::from_static("cache-control"),
                                    HeaderValue::from_static("no-cache"),
                                );
                                return Ok::<Response<IngressBody>, Infallible>(resp);
                            }

                            if path == "/redirect" {
                                let mut resp = Response::builder()
                                    .status(StatusCode::FOUND)
                                    .body(IngressBody::empty())
                                    .unwrap();
                                resp.headers_mut().insert(
                                    http::header::LOCATION,
                                    HeaderValue::from_static("/login/passkey"),
                                );
                                return Ok(resp);
                            }

                            let host = req
                                .headers()
                                .get(http::header::HOST)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_string();
                            let xfh = req
                                .headers()
                                .get("x-forwarded-host")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_string();
                            let xfp = req
                                .headers()
                                .get("x-forwarded-proto")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_string();
                            let xff = req
                                .headers()
                                .get("x-forwarded-for")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_string();
                            let cookie = req
                                .headers()
                                .get(http::header::COOKIE)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_string();
                            let body_bytes = req
                                .into_body()
                                .collect()
                                .await
                                .map(|c| c.to_bytes().to_vec())
                                .unwrap_or_default();

                            let payload = serde_json::to_vec(&json!({
                                "upstream": label,
                                "path": path,
                                "query": query,
                                "host": host,
                                "xForwardedHost": xfh,
                                "xForwardedProto": xfp,
                                "xForwardedFor": xff,
                                "cookie": cookie,
                                "body": String::from_utf8_lossy(&body_bytes),
                            }))
                            .unwrap();

                            let mut resp = Response::builder()
                                .status(StatusCode::OK)
                                .body(IngressBody::from_bytes(payload))
                                .unwrap();
                            resp.headers_mut().insert(
                                http::header::CONTENT_TYPE,
                                HeaderValue::from_static("application/json"),
                            );
                            resp.headers_mut().append(
                                http::header::SET_COOKIE,
                                HeaderValue::from_static("sid=abc123; Path=/; HttpOnly; Secure"),
                            );
                            resp.headers_mut().append(
                                http::header::SET_COOKIE,
                                HeaderValue::from_static("csrf=xyz789; Path=/; SameSite=Lax"),
                            );
                            Ok(resp)
                        }
                    });
                    let mut builder = auto::Builder::new(TokioExecutor::new());
                    builder.http1().keep_alive(true);
                    let _ = builder.serve_connection(io, service).await;
                });
            }
        });

        srv
    }

    async fn release_sse(&self) {
        if let Some(tx) = self.sse_release_tx.lock().await.take() {
            let _ = tx.send(());
        }
    }
}

fn build_tls_client(ca_pem: &[u8]) -> TlsConnector {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut root_store = RootCertStore::empty();
    let mut cursor = Cursor::new(ca_pem);
    for cert in rustls_pemfile::certs(&mut cursor) {
        root_store.add(cert.unwrap()).unwrap();
    }
    let mut cfg = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(root_store)
        .with_no_client_auth();
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    TlsConnector::from(Arc::new(cfg))
}

async fn send_https_request(
    addr: SocketAddr,
    sni: &str,
    connector: &TlsConnector,
    req: Request<Full<Bytes>>,
) -> Response<Incoming> {
    let tcp = TcpStream::connect(addr).await.unwrap();
    let server_name = ServerName::try_from(sni.to_string()).unwrap();
    let tls = connector.connect(server_name, tcp).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tls))
        .await
        .unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });
    sender.send_request(req).await.unwrap()
}

#[tokio::test]
async fn upstream_proxy_supports_acme_tls_multiple_hosts_cookies_sse_308_and_zero_unknown_orders() {
    let tmp = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(tmp.path().join("sql"))).unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(tmp.path().join("storage"))).unwrap();
    let engine = Arc::new(MockEngine::new());
    let host_ops = MockHostOps::new();
    let orchestrator = Orchestrator::new(engine.clone(), host_ops, OrchestratorConfig::default());
    let resolver = StaticModuleResolver::new();

    let idp_upstream = MockUpstreamServer::start("pocket-id").await;
    let extra_upstream = MockUpstreamServer::start("extra-service").await;

    let raw_routes = format!(
        "idp.mosetta.link=http://{}, extra.mosetta.link=http://{}",
        idp_upstream.addr, extra_upstream.addr
    );
    let upstream_routes = parse_upstream_routes(&raw_routes).unwrap();
    assert_eq!(upstream_routes.len(), 2);

    let mut cfg = IngressConfig {
        platform_domain: "mosetta.link".to_string(),
        projects_domain: "mosetta.link".to_string(),
        upstream_routes,
        ..IngressConfig::default()
    };
    cfg.rate_limit.enabled = false;

    let state = IngressState::new(cfg, sql.clone(), storage, orchestrator.clone(), resolver);
    let running = IngressServer::bind(
        "127.0.0.1:0".parse().unwrap(),
        "127.0.0.1:0".parse().unwrap(),
        state.clone(),
    )
    .await
    .unwrap();

    let acme_cfg = AcmeConfig {
        mode: AcmeMode::LocalCa,
        certs_dir: Some(tmp.path().join("certs")),
        ..AcmeConfig::default()
    };
    let acme_mgr = AcmeManager::new(acme_cfg, Some(sql.clone())).unwrap();
    acme_mgr.init_storage().await.unwrap();
    state.set_acme_manager(acme_mgr.clone());

    let tls = bind_tls_listeners(
        "127.0.0.1:0".parse().unwrap(),
        Some("127.0.0.1:0".parse().unwrap()),
        state.clone(),
        acme_mgr.clone(),
    )
    .await
    .unwrap();

    let ca_pem = acme_mgr.local_ca_cert_pem().unwrap();
    let connector = build_tls_client(ca_pem);

    // 1. Verify HostRegistry automatically allowlists upstream hosts (both idp and extra) and rejects unknown
    assert!(state.registry.check_tls_ask("idp.mosetta.link").await.unwrap());
    assert!(state.registry.check_tls_ask("extra.mosetta.link").await.unwrap());
    assert!(!state.registry.check_tls_ask("rogue-unknown.invalid").await.unwrap());

    // 2. HTTPS request to idp.mosetta.link: Host, X-Forwarded-Proto/Host/For, Cookie + multiple Set-Cookie
    let req = Request::builder()
        .method("POST")
        .uri("/api/oidc/token?grant=code")
        .header("host", "idp.mosetta.link")
        .header("cookie", "client_session=hello")
        .body(Full::new(Bytes::from_static(b"code=123")))
        .unwrap();
    let resp = send_https_request(tls.https_addr, "idp.mosetta.link", &connector, req).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let set_cookies: Vec<String> = resp
        .headers()
        .get_all(http::header::SET_COOKIE)
        .iter()
        .map(|v| v.to_str().unwrap().to_string())
        .collect();
    assert_eq!(set_cookies.len(), 2, "must preserve multiple Set-Cookie headers");
    assert!(set_cookies[0].starts_with("sid=abc123"));
    assert!(set_cookies[1].starts_with("csrf=xyz789"));

    let body = resp.into_body().collect().await.unwrap().to_bytes();
    let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(parsed["upstream"], "pocket-id");
    assert_eq!(parsed["path"], "/api/oidc/token");
    assert_eq!(parsed["query"], "grant=code");
    assert_eq!(parsed["host"], "idp.mosetta.link");
    assert_eq!(parsed["xForwardedHost"], "idp.mosetta.link");
    assert_eq!(parsed["xForwardedProto"], "https");
    assert!(!parsed["xForwardedFor"].as_str().unwrap().is_empty());
    assert_eq!(parsed["cookie"], "client_session=hello");
    assert_eq!(parsed["body"], "code=123");

    // 3. Second upstream host (extra.mosetta.link) works independently over ACME/LocalCA TLS
    let req2 = Request::builder()
        .method("GET")
        .uri("/health")
        .header("host", "extra.mosetta.link")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let resp2 = send_https_request(tls.https_addr, "extra.mosetta.link", &connector, req2).await;
    assert_eq!(resp2.status(), StatusCode::OK);
    let body2: serde_json::Value =
        serde_json::from_slice(&resp2.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body2["upstream"], "extra-service");
    assert_eq!(body2["host"], "extra.mosetta.link");

    // 4. 302 redirect from upstream is forwarded as-is (proxy never follows redirects)
    let redir_req = Request::builder()
        .method("GET")
        .uri("/redirect")
        .header("host", "idp.mosetta.link")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let redir_resp =
        send_https_request(tls.https_addr, "idp.mosetta.link", &connector, redir_req).await;
    assert_eq!(redir_resp.status(), StatusCode::FOUND);
    assert_eq!(
        redir_resp.headers().get(http::header::LOCATION).unwrap(),
        "/login/passkey"
    );

    // 5. Streaming SSE delivers chunk-1 BEFORE upstream even produces chunk-2 (zero buffering!)
    let sse_req = Request::builder()
        .method("GET")
        .uri("/sse")
        .header("host", "idp.mosetta.link")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let sse_resp =
        send_https_request(tls.https_addr, "idp.mosetta.link", &connector, sse_req).await;
    assert_eq!(sse_resp.status(), StatusCode::OK);
    let mut sse_body = sse_resp.into_body();
    let first_frame = tokio::time::timeout(Duration::from_secs(2), sse_body.frame())
        .await
        .expect("chunk-1 must arrive immediately before upstream closes stream")
        .unwrap()
        .unwrap();
    assert_eq!(first_frame.into_data().unwrap(), Bytes::from_static(b"data: chunk-1\n\n"));
    idp_upstream.release_sse().await;
    let second_frame = tokio::time::timeout(Duration::from_secs(2), sse_body.frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(second_frame.into_data().unwrap(), Bytes::from_static(b"data: chunk-2\n\n"));

    // 6. Port :80 performs 308 redirect to https://idp.mosetta.link AND serves HTTP-01 challenge
    let http_addr = tls.http_addr.unwrap();
    {
        let tcp = TcpStream::connect(http_addr).await.unwrap();
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tcp))
            .await
            .unwrap();
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let req80 = Request::builder()
            .method("GET")
            .uri("/login?next=%2F")
            .header("host", "idp.mosetta.link")
            .body(Full::new(Bytes::new()))
            .unwrap();
        let r80 = sender.send_request(req80).await.unwrap();
        assert_eq!(r80.status(), StatusCode::PERMANENT_REDIRECT);
        assert_eq!(
            r80.headers().get(http::header::LOCATION).unwrap(),
            "https://idp.mosetta.link/login?next=%2F"
        );
    }
    acme_mgr
        .http01_store()
        .insert("tok-upstream-1", "tok-upstream-1.thumbprint");
    {
        let tcp = TcpStream::connect(http_addr).await.unwrap();
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tcp))
            .await
            .unwrap();
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let chall = Request::builder()
            .method("GET")
            .uri("/.well-known/acme-challenge/tok-upstream-1")
            .header("host", "idp.mosetta.link")
            .body(Full::new(Bytes::new()))
            .unwrap();
        let r_chall = sender.send_request(chall).await.unwrap();
        assert_eq!(r_chall.status(), StatusCode::OK);
        let txt = r_chall.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(txt, Bytes::from_static(b"tok-upstream-1.thumbprint"));
    }

    // 7. Unknown host fails closed with ZERO extra ACME orders
    let orders_before = acme_mgr.metrics().orders_started;
    let tcp_unknown = TcpStream::connect(tls.https_addr).await.unwrap();
    let unknown_sni = ServerName::try_from("rogue-unknown.invalid".to_string()).unwrap();
    assert!(
        connector.connect(unknown_sni, tcp_unknown).await.is_err(),
        "unknown host TLS handshake must fail closed"
    );
    let metrics_after = acme_mgr.metrics();
    assert_eq!(
        metrics_after.orders_started, orders_before,
        "unknown host must trigger ZERO ACME orders"
    );
    assert!(metrics_after.denied_unregistered >= 1);

    // 8. Upstream proxy invoked ZERO V8/JS engine executions
    assert_eq!(orchestrator.engine_stats().total_invocations, 0);

    idp_upstream.shutdown.cancel();
    extra_upstream.shutdown.cancel();
    tls.shutdown().await;
    running.shutdown().await;
    orchestrator.shutdown().await;
    sql.shutdown();
}
