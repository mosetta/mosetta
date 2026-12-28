use crate::acme::{AcmeCertResolver, AcmeManager, Http01ChallengeStore};
use crate::body::IngressBody;
use crate::config::normalize_host;
use crate::drain::{ConnectionTasks, DEFAULT_DRAIN, stop_background};
use crate::server::{IngressState, handle_public_request_with_abort};
use crate::slow_client::{IdleTimeoutIo, StreamCancelExecutor, current_stream_abort};
use http::header::{HeaderName, HeaderValue};
use http::{Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::server::conn::auto;
use rustls::ServerConfig;
use rustls::server::{Acceptor, ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_rustls::LazyConfigAcceptor;
use tokio_util::sync::CancellationToken;

/// Build a `rustls::ServerConfig` using [`AcmeCertResolver`] with TLS 1.3 + safe defaults
/// and HTTP/2 (`h2`) + HTTP/1.1 ALPN negotiation.
pub fn build_acme_server_config(
    resolver: Arc<AcmeCertResolver>,
) -> Result<Arc<ServerConfig>, String> {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut cfg = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("TLS protocol config failed: {e}"))?
        .with_no_client_auth()
        .with_cert_resolver(resolver);
    cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(Arc::new(cfg))
}

#[derive(Debug)]
struct SingleCertResolver(Arc<CertifiedKey>);

impl ResolvesServerCert for SingleCertResolver {
    fn resolve(&self, _client_hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(self.0.clone())
    }
}

fn build_single_cert_server_config(cert: Arc<CertifiedKey>) -> Result<Arc<ServerConfig>, String> {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut cfg = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("TLS protocol config failed: {e}"))?
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(SingleCertResolver(cert)));
    cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(Arc::new(cfg))
}

/// Running HTTPS (`:443`) + optional HTTP-01 / `308` redirect (`:80`) listeners.
pub struct RunningTlsListeners {
    pub https_addr: SocketAddr,
    pub http_addr: Option<SocketAddr>,
    pub acme: Arc<AcmeManager>,
    shutdown: CancellationToken,
    connections: ConnectionTasks,
    https_task: tokio::task::JoinHandle<()>,
    http_task: Option<tokio::task::JoinHandle<()>>,
    renewal_task: tokio::task::JoinHandle<()>,
}

impl RunningTlsListeners {
    pub async fn shutdown(self) {
        self.shutdown_until(tokio::time::Instant::now() + DEFAULT_DRAIN).await;
    }

    pub(crate) async fn shutdown_until(self, deadline: tokio::time::Instant) -> bool {
        self.shutdown.cancel();
        let mut stopped = self.https_task.await.is_ok();
        if let Some(task) = self.http_task {
            stopped &= task.await.is_ok();
        }
        stopped &= self.connections.drain_until(deadline).await;
        stop_background(self.renewal_task, deadline).await && stopped
    }

    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown.clone()
    }
}

/// Bind and launch:
/// - `:443` HTTPS listener (TLS 1.3 + ALPN `h2`/`http/1.1`) with async fail-closed SNI resolution
///   via [`AcmeManager`] + `HostRegistry` (never blocks Tokio worker threads during ACME orders).
/// - Optional `:80` HTTP listener serving `/.well-known/acme-challenge/<token>` (`HTTP-01`) and
///   `308 Permanent Redirect` to `https://` for all other requests.
/// - Background certificate auto-renewal loop.
pub async fn bind_tls_listeners(
    https_bind: SocketAddr,
    http_redirect_bind: Option<SocketAddr>,
    state: Arc<IngressState>,
    acme: Arc<AcmeManager>,
) -> std::io::Result<RunningTlsListeners> {
    let https_listener = TcpListener::bind(https_bind).await?;
    let https_addr = https_listener.local_addr()?;

    let http_listener = match http_redirect_bind {
        Some(addr) => Some(TcpListener::bind(addr).await?),
        None => None,
    };
    let http_addr = match &http_listener {
        Some(l) => Some(l.local_addr()?),
        None => None,
    };

    let shutdown = CancellationToken::new();

    let tls_state = state.clone();
    let tls_acme = acme.clone();
    let tls_shutdown = shutdown.clone();
    let connections = ConnectionTasks::default();
    let tls_tasks = connections.clone();
    let https_task = tokio::spawn(async move {
        tls_accept_loop(https_listener, tls_state, tls_acme, tls_shutdown, tls_tasks).await;
    });

    let http_task = http_listener.map(|listener| {
        let store = acme.http01_store();
        let http_shutdown = shutdown.clone();
        let tasks = connections.clone();
        tokio::spawn(async move {
            http_redirect_accept_loop(listener, store, http_shutdown, tasks).await;
        })
    });

    let renewal_task = acme.spawn_renewal_loop(state.registry.clone(), shutdown.clone());

    Ok(RunningTlsListeners {
        https_addr,
        http_addr,
        acme,
        shutdown,
        connections,
        https_task,
        http_task,
        renewal_task,
    })
}

async fn tls_accept_loop(
    listener: TcpListener,
    state: Arc<IngressState>,
    acme: Arc<AcmeManager>,
    shutdown: CancellationToken,
    tasks: ConnectionTasks,
) {
    loop {
        let accept_res = tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            res = listener.accept() => res,
        };
        let (stream, peer_addr) = match accept_res {
            Ok(pair) => pair,
            Err(e) => {
                tracing::warn!(error = %e, "HTTPS TCP accept error");
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let Some(conn_guard) = state.slow_client.try_acquire_connection() else {
            tracing::warn!(peer = %peer_addr, "HTTPS connection rejected: max_connections reached");
            drop(stream);
            continue;
        };
        let conn_state = state.clone();
        let conn_acme = acme.clone();
        let conn_shutdown = shutdown.clone();
        let executor = tasks.clone();

        tasks.spawn(async move {
            let _conn_guard = conn_guard;
            let slow_cfg = conn_state.slow_client.config().clone();
            // 1. Read TLS ClientHello asynchronously before selecting certificate
            let client_hello_fut = async {
                if slow_cfg.tls_handshake_timeout.is_zero() {
                    Ok(LazyConfigAcceptor::new(Acceptor::default(), stream).await)
                } else {
                    tokio::time::timeout(
                        slow_cfg.tls_handshake_timeout,
                        LazyConfigAcceptor::new(Acceptor::default(), stream),
                    )
                    .await
                }
            };
            let start = match conn_shutdown.run_until_cancelled(client_hello_fut).await {
                None => return,
                Some(Err(_)) => {
                    tracing::debug!(peer = %peer_addr, "TLS ClientHello timed out");
                    return;
                }
                Some(Ok(Ok(s))) => s,
                Some(Ok(Err(e))) => {
                    tracing::debug!(error = %e, peer = %peer_addr, "TLS ClientHello failed");
                    return;
                }
            };

            let Some(sni) = start.client_hello().server_name().map(str::to_string) else {
                tracing::debug!(peer = %peer_addr, "TLS handshake rejected: missing SNI");
                return;
            };

            // 2. Fail-closed HostRegistry check + cache / singleflight ACME issuance
            let cert = match conn_shutdown.run_until_cancelled(
                conn_acme.resolve_for_sni(&sni, &conn_state.registry)
            ).await {
                None => return,
                Some(Ok(c)) => c,
                Some(Err(e)) => {
                    tracing::debug!(
                        sni = %sni,
                        peer = %peer_addr,
                        error = %e,
                        "TLS handshake rejected fail-closed"
                    );
                    return;
                }
            };

            let server_cfg = match build_single_cert_server_config(cert.certified_key.clone()) {
                Ok(c) => c,
                Err(e) => {
                    tracing::error!(error = %e, "failed to build TLS ServerConfig");
                    return;
                }
            };

            let handshake_fut = async {
                if slow_cfg.tls_handshake_timeout.is_zero() {
                    Ok(start.into_stream(server_cfg).await)
                } else {
                    tokio::time::timeout(slow_cfg.tls_handshake_timeout, start.into_stream(server_cfg))
                        .await
                }
            };
            let tls_stream = match conn_shutdown.run_until_cancelled(handshake_fut).await {
                None => return,
                Some(Err(_)) => {
                    tracing::debug!(sni = %sni, peer = %peer_addr, "TLS handshake timed out");
                    return;
                }
                Some(Ok(Ok(s))) => s,
                Some(Ok(Err(e))) => {
                    tracing::debug!(sni = %sni, peer = %peer_addr, error = %e, "TLS handshake failed");
                    return;
                }
            };

            // 3. Serve HTTP/1.1 + HTTP/2 over TLS into standard Mosetta public ingress
            let guarded_io = IdleTimeoutIo::new(
                tls_stream,
                slow_cfg.response_write_idle_timeout,
                conn_state.slow_client.clone(),
            );
            let io = TokioIo::new(guarded_io);
            let mut builder = auto::Builder::new(StreamCancelExecutor::new(executor));
            builder.http1().keep_alive(true).timer(TokioTimer::new());
            if !slow_cfg.header_read_timeout.is_zero() {
                builder
                    .http1()
                    .header_read_timeout(slow_cfg.header_read_timeout);
            }
            builder
                .http2()
                .timer(TokioTimer::new())
                .enable_connect_protocol()
                .max_concurrent_streams(slow_cfg.max_h2_concurrent_streams)
                .initial_stream_window_size(slow_cfg.h2_initial_stream_window_size)
                .initial_connection_window_size(slow_cfg.h2_initial_connection_window_size);
            if let Some(interval) = slow_cfg.http2_keep_alive_interval {
                builder
                    .http2()
                    .keep_alive_interval(interval)
                    .keep_alive_timeout(slow_cfg.http2_keep_alive_timeout);
            }

            let conn_abort = CancellationToken::new();
            let svc_abort = conn_abort.clone();
            let service = service_fn(move |req: Request<Incoming>| {
                let st = conn_state.clone();
                let fallback_abort = svc_abort.clone();
                async move {
                    let abort = current_stream_abort().unwrap_or(fallback_abort);
                    let resp = handle_public_request_with_abort(st, req, peer_addr, true, Some(abort)).await;
                    Ok::<Response<IngressBody>, Infallible>(resp)
                }
            });

            let conn = builder.serve_connection(io, service);
            tokio::pin!(conn);
            tokio::select! {
                res = conn.as_mut() => {
                    if let Err(e) = res {
                        tracing::debug!(error = %e, peer = %peer_addr, "HTTPS connection closed");
                    }
                }
                _ = conn_abort.cancelled() => {
                    tracing::debug!(peer = %peer_addr, "HTTPS connection aborted due to slow client timeout");
                }
                _ = conn_shutdown.cancelled() => {
                    conn.as_mut().graceful_shutdown();
                    let _ = conn.await;
                }
            }
        });
    }
}

async fn http_redirect_accept_loop(
    listener: TcpListener,
    store: Arc<Http01ChallengeStore>,
    shutdown: CancellationToken,
    tasks: ConnectionTasks,
) {
    loop {
        let accept_res = tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            res = listener.accept() => res,
        };
        let (stream, _peer_addr) = match accept_res {
            Ok(pair) => pair,
            Err(_) => continue,
        };
        let _ = stream.set_nodelay(true);
        let conn_store = store.clone();
        let conn_shutdown = shutdown.clone();
        let executor = tasks.clone();

        tasks.spawn(async move {
            let io = TokioIo::new(stream);
            let mut builder = auto::Builder::new(executor);
            builder.http1().keep_alive(true);

            let service = service_fn(move |req: Request<Incoming>| {
                let st = conn_store.clone();
                async move { Ok::<Response<IngressBody>, Infallible>(handle_port80_request(&st, req)) }
            });

            let conn = builder.serve_connection(io, service);
            tokio::pin!(conn);
            tokio::select! {
                _ = conn.as_mut() => {}
                _ = conn_shutdown.cancelled() => {
                    conn.as_mut().graceful_shutdown();
                    let _ = conn.await;
                }
            }
        });
    }
}

/// Port `:80` handler:
/// - `GET /.well-known/acme-challenge/<token>` -> serves HTTP-01 key authorization
/// - Everything else -> `308 Permanent Redirect` to `https://<host><path_and_query>`
pub fn handle_port80_request(
    store: &Http01ChallengeStore,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    let path = req.uri().path();
    if let Some(token) = path.strip_prefix("/.well-known/acme-challenge/") {
        if req.method() != Method::GET && req.method() != Method::HEAD {
            return text_resp(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed");
        }
        if token.is_empty() || token.contains('/') || token.contains("..") {
            return text_resp(StatusCode::NOT_FOUND, "Not Found");
        }
        if let Some(key_auth) = store.get(token) {
            let mut resp = Response::builder()
                .status(StatusCode::OK)
                .body(if req.method() == Method::HEAD {
                    IngressBody::empty()
                } else {
                    IngressBody::from_bytes(key_auth.into_bytes())
                })
                .unwrap();
            resp.headers_mut().insert(
                HeaderName::from_static("content-type"),
                HeaderValue::from_static("text/plain; charset=utf-8"),
            );
            resp.headers_mut().insert(
                HeaderName::from_static("cache-control"),
                HeaderValue::from_static("no-store"),
            );
            return resp;
        }
        return text_resp(StatusCode::NOT_FOUND, "Not Found");
    }

    // 308 Permanent Redirect to HTTPS
    let raw_host = req
        .headers()
        .get(http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let host = normalize_host(raw_host);
    if host.is_empty() || host.contains('/') || host.contains('\r') || host.contains('\n') {
        return text_resp(StatusCode::BAD_REQUEST, "Missing or invalid Host header");
    }
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");
    let location = format!("https://{host}{path_and_query}");
    let mut resp = Response::builder()
        .status(StatusCode::PERMANENT_REDIRECT)
        .body(IngressBody::empty())
        .unwrap();
    if let Ok(hv) = HeaderValue::from_str(&location) {
        resp.headers_mut().insert(http::header::LOCATION, hv);
    }
    resp.headers_mut().insert(
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static("no-store"),
    );
    resp
}

fn text_resp(status: StatusCode, body: &str) -> Response<IngressBody> {
    let mut resp = Response::builder()
        .status(status)
        .body(IngressBody::from_bytes(body.as_bytes().to_vec()))
        .unwrap();
    resp.headers_mut().insert(
        HeaderName::from_static("content-type"),
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    resp
}
