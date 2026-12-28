use crate::acme::{AcmeCertResolver, AcmeManager, Http01ChallengeStore};
use crate::body::IngressBody;
use crate::config::normalize_host;
use crate::drain::{ConnectionTasks, DEFAULT_DRAIN, stop_background};
use crate::server::{
    AcceptBackoff, IngressState, accept_with_backoff, handle_public_request_with_abort,
};
use crate::slow_client::{
    IdleTimeoutIo, SlowClientConfig, SlowClientLimiter, StreamCancelExecutor, current_stream_abort,
};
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
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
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
        let slow_client = state.slow_client.clone();
        let http_shutdown = shutdown.clone();
        let tasks = connections.clone();
        tokio::spawn(async move {
            http_redirect_accept_loop(listener, store, slow_client, http_shutdown, tasks).await;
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
    let mut backoff = AcceptBackoff::default();
    while let Some((stream, peer_addr)) =
        accept_with_backoff(&listener, &shutdown, &mut backoff, "https").await
    {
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

fn port80_idle_timeout(cfg: &SlowClientConfig) -> Duration {
    match (
        cfg.header_read_timeout.is_zero(),
        cfg.body_read_idle_timeout.is_zero(),
    ) {
        (false, false) => cfg.header_read_timeout.min(cfg.body_read_idle_timeout),
        (false, true) => cfg.header_read_timeout,
        (true, false) => cfg.body_read_idle_timeout,
        (true, true) => cfg.response_write_idle_timeout,
    }
}

/// Bounds idle read waits (initial pre-header silence and keep-alive idle between requests)
/// on port `:80` connections, which never serve SSE or long-lived streams.
struct Port80TimeoutIo<T> {
    inner: T,
    read_idle_timeout: Duration,
    read_deadline: Option<Pin<Box<tokio::time::Sleep>>>,
}

impl<T> Port80TimeoutIo<T> {
    fn new(inner: T, read_idle_timeout: Duration) -> Self {
        Self {
            inner,
            read_idle_timeout,
            read_deadline: None,
        }
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for Port80TimeoutIo<T> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        match Pin::new(&mut this.inner).poll_read(cx, buf) {
            Poll::Ready(Ok(())) => {
                if buf.filled().len() > before {
                    this.read_deadline = None;
                }
                Poll::Ready(Ok(()))
            }
            Poll::Ready(Err(e)) => {
                this.read_deadline = None;
                Poll::Ready(Err(e))
            }
            Poll::Pending => {
                if this.read_idle_timeout.is_zero() {
                    return Poll::Pending;
                }
                let sleep = this
                    .read_deadline
                    .get_or_insert_with(|| Box::pin(tokio::time::sleep(this.read_idle_timeout)));
                match sleep.as_mut().poll(cx) {
                    Poll::Ready(()) => {
                        this.read_deadline = None;
                        Poll::Ready(Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "HTTP redirect connection idle timeout",
                        )))
                    }
                    Poll::Pending => Poll::Pending,
                }
            }
        }
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Port80TimeoutIo<T> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[std::io::IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

async fn http_redirect_accept_loop(
    listener: TcpListener,
    store: Arc<Http01ChallengeStore>,
    slow_client: Arc<SlowClientLimiter>,
    shutdown: CancellationToken,
    tasks: ConnectionTasks,
) {
    let mut backoff = AcceptBackoff::default();
    while let Some((stream, peer_addr)) =
        accept_with_backoff(&listener, &shutdown, &mut backoff, "http-redirect").await
    {
        let _ = stream.set_nodelay(true);
        let Some(conn_guard) = slow_client.try_acquire_connection() else {
            tracing::warn!(
                peer = %peer_addr,
                "HTTP redirect connection rejected: max_connections reached"
            );
            drop(stream);
            continue;
        };
        let conn_store = store.clone();
        let conn_slow_client = slow_client.clone();
        let conn_shutdown = shutdown.clone();
        let executor = tasks.clone();

        tasks.spawn(async move {
            let _conn_guard = conn_guard;
            let slow_cfg = conn_slow_client.config().clone();
            let idle_timeout = port80_idle_timeout(&slow_cfg);
            let write_guarded = IdleTimeoutIo::new(
                stream,
                slow_cfg.response_write_idle_timeout,
                conn_slow_client,
            );
            let io = TokioIo::new(Port80TimeoutIo::new(write_guarded, idle_timeout));
            let mut builder = auto::Builder::new(executor);
            builder.http1().keep_alive(true).timer(TokioTimer::new());
            if !slow_cfg.header_read_timeout.is_zero() {
                builder
                    .http1()
                    .header_read_timeout(slow_cfg.header_read_timeout);
            }
            builder
                .http2()
                .timer(TokioTimer::new())
                .max_concurrent_streams(slow_cfg.max_h2_concurrent_streams)
                .initial_stream_window_size(slow_cfg.h2_initial_stream_window_size)
                .initial_connection_window_size(slow_cfg.h2_initial_connection_window_size);
            if let Some(interval) = slow_cfg.http2_keep_alive_interval {
                builder
                    .http2()
                    .keep_alive_interval(interval)
                    .keep_alive_timeout(slow_cfg.http2_keep_alive_timeout);
            }

            let service = service_fn(move |req: Request<Incoming>| {
                let st = conn_store.clone();
                async move { Ok::<Response<IngressBody>, Infallible>(handle_port80_request(&st, req)) }
            });

            let conn = builder.serve_connection(io, service);
            tokio::pin!(conn);
            tokio::select! {
                res = conn.as_mut() => {
                    if let Err(e) = res {
                        tracing::debug!(error = %e, peer = %peer_addr, "HTTP redirect connection closed");
                    }
                }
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

#[cfg(test)]
mod http_redirect_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    async fn wait_for(timeout: Duration, mut pred: impl FnMut() -> bool) {
        let deadline = tokio::time::Instant::now() + timeout;
        while !pred() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for expected condition"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn read_until_headers_end(stream: &mut TcpStream) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 512];
        loop {
            let n = tokio::time::timeout(Duration::from_secs(2), stream.read(&mut chunk))
                .await
                .expect("timed out reading HTTP response headers")
                .unwrap();
            assert!(n > 0, "connection closed before response headers finished");
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                return String::from_utf8_lossy(&buf).into_owned();
            }
        }
    }

    #[tokio::test]
    async fn http_redirect_enforces_connection_limit_timeouts_and_serves_http01_and_redirects() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let store = Http01ChallengeStore::new();
        store.insert("tok-123", "tok-123.thumbprint");

        let slow_client = SlowClientLimiter::new(SlowClientConfig {
            max_connections: 1,
            header_read_timeout: Duration::from_millis(200),
            body_read_idle_timeout: Duration::from_millis(200),
            response_write_idle_timeout: Duration::from_millis(250),
            ..SlowClientConfig::default()
        });
        let shutdown = CancellationToken::new();
        let tasks = ConnectionTasks::default();

        let loop_task = tokio::spawn(http_redirect_accept_loop(
            listener,
            store.clone(),
            slow_client.clone(),
            shutdown.clone(),
            tasks.clone(),
        ));

        // 1. Small connection limit (1) + header_read_timeout release on slowloris client.
        let mut slowloris = TcpStream::connect(addr).await.unwrap();
        slowloris
            .write_all(b"GET /slow HTTP/1.1\r\nHost: example.test\r\nX-Incomplete: ")
            .await
            .unwrap();
        wait_for(Duration::from_secs(2), || {
            slow_client.metrics().active_connections == 1
        })
        .await;

        let mut excess = TcpStream::connect(addr).await.unwrap();
        wait_for(Duration::from_secs(2), || {
            slow_client.metrics().rejected_connections >= 1
        })
        .await;
        let mut probe = [0u8; 32];
        let excess_res = tokio::time::timeout(Duration::from_secs(2), excess.read(&mut probe))
            .await
            .expect("excess connection must be closed promptly");
        assert!(
            matches!(excess_res, Ok(0) | Err(_)),
            "expected rejected connection EOF/reset, got {excess_res:?}"
        );
        drop(excess);

        // Do not close slowloris: server header/idle timeout must close it and free the slot.
        let slow_res = tokio::time::timeout(Duration::from_secs(2), slowloris.read(&mut probe))
            .await
            .expect("slowloris connection must be closed by timeout");
        assert!(
            matches!(slow_res, Ok(0) | Err(_)),
            "expected slowloris EOF/reset, got {slow_res:?}"
        );
        drop(slowloris);
        wait_for(Duration::from_secs(2), || {
            slow_client.metrics().active_connections == 0
        })
        .await;

        // 2. Silent 0-byte connection is also closed by idle timeout and releases the slot.
        let mut silent = TcpStream::connect(addr).await.unwrap();
        wait_for(Duration::from_secs(2), || {
            slow_client.metrics().active_connections == 1
        })
        .await;
        let silent_res = tokio::time::timeout(Duration::from_secs(2), silent.read(&mut probe))
            .await
            .expect("silent connection must be closed by idle timeout");
        assert!(matches!(silent_res, Ok(0) | Err(_)));
        drop(silent);
        wait_for(Duration::from_secs(2), || {
            slow_client.metrics().active_connections == 0
        })
        .await;

        // 3. Normal HTTP-01 challenge response works cleanly.
        let mut http01 = TcpStream::connect(addr).await.unwrap();
        http01
            .write_all(
                b"GET /.well-known/acme-challenge/tok-123 HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n",
            )
            .await
            .unwrap();
        let mut http01_resp = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), http01.read_to_end(&mut http01_resp))
            .await
            .expect("HTTP-01 response timed out")
            .unwrap();
        let http01_text = String::from_utf8_lossy(&http01_resp);
        assert!(http01_text.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(http01_text.ends_with("tok-123.thumbprint"));
        drop(http01);
        wait_for(Duration::from_secs(2), || {
            slow_client.metrics().active_connections == 0
        })
        .await;

        // 4. Normal 308 redirect works cleanly, and an idle keep-alive socket is reaped by timeout.
        let mut redirect = TcpStream::connect(addr).await.unwrap();
        redirect
            .write_all(
                b"GET /hello?a=1 HTTP/1.1\r\nHost: example.test\r\nConnection: keep-alive\r\n\r\n",
            )
            .await
            .unwrap();
        let redirect_head = read_until_headers_end(&mut redirect).await;
        let redirect_lower = redirect_head.to_ascii_lowercase();
        assert!(redirect_head.starts_with("HTTP/1.1 308 Permanent Redirect\r\n"));
        assert!(redirect_lower.contains("location: https://example.test/hello?a=1\r\n"));

        // Keep the socket open without sending another request -> idle timeout reaps it.
        let idle_res = tokio::time::timeout(Duration::from_secs(2), redirect.read(&mut probe))
            .await
            .expect("idle keep-alive redirect connection must be closed by idle timeout");
        assert!(matches!(idle_res, Ok(0) | Err(_)));
        drop(redirect);
        wait_for(Duration::from_secs(2), || {
            slow_client.metrics().active_connections == 0
        })
        .await;

        shutdown.cancel();
        loop_task.await.unwrap();
        assert!(
            tasks
                .drain_until(tokio::time::Instant::now() + Duration::from_secs(2))
                .await
        );
    }
}
