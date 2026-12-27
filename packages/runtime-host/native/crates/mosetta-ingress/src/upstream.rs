//! Zero-buffer HTTP reverse proxy for declarative external upstream routes
//! (e.g. `MOSETTA_UPSTREAM_ROUTES=idp.mosetta.link=http://pocket-id:1411`).
//!
//! Bypasses V8 completely (`v8_invocations == 0`) while preserving `Host`,
//! `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Forwarded-For`, `X-Real-IP`,
//! cookies (`Cookie` and multiple `Set-Cookie`), `3xx` redirects, and live SSE/streaming.

use crate::body::IngressBody;
use http::header::{HeaderName, HeaderValue};
use http::{HeaderMap, Request, Response, StatusCode, Uri};
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use std::collections::HashSet;
use std::time::Duration;
use tokio::net::TcpStream;
use url::Url;

const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const UPSTREAM_RESPONSE_HEAD_TIMEOUT: Duration = Duration::from_secs(60);

const HOP_BY_HOP_HEADERS: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "trailers",
    "transfer-encoding",
    "upgrade",
];

fn connection_tokens(headers: &HeaderMap) -> HashSet<String> {
    let mut out = HashSet::new();
    for val in headers.get_all(http::header::CONNECTION) {
        if let Ok(s) = val.to_str() {
            for token in s.split(',') {
                let t = token.trim().to_ascii_lowercase();
                if !t.is_empty() {
                    out.insert(t);
                }
            }
        }
    }
    out
}

fn is_hop_by_hop(name: &HeaderName, extra_conn: &HashSet<String>) -> bool {
    let lower = name.as_str();
    HOP_BY_HOP_HEADERS.contains(&lower) || extra_conn.contains(lower)
}

/// Reverse-proxy an incoming public request to a configured upstream HTTP service.
pub async fn proxy_to_upstream(
    target_base: &str,
    req: Request<Incoming>,
    raw_host: &str,
    client_ip: &str,
    is_tls: bool,
    trust_proxy_headers: bool,
) -> Response<IngressBody> {
    let parsed = match Url::parse(target_base) {
        Ok(u) => u,
        Err(e) => {
            tracing::error!(target: "mosetta_ingress", upstream = %target_base, error = %e, "invalid upstream target URL");
            return gateway_error(StatusCode::BAD_GATEWAY, "Invalid upstream configuration");
        }
    };

    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return gateway_error(StatusCode::BAD_GATEWAY, "Unsupported upstream scheme");
    }

    let Some(target_host) = parsed.host_str() else {
        return gateway_error(StatusCode::BAD_GATEWAY, "Upstream URL missing host");
    };
    let target_port = parsed
        .port_or_known_default()
        .unwrap_or(if scheme == "https" { 443 } else { 80 });

    let base_path = parsed.path().trim_end_matches('/');
    let req_path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");
    let joined_path = if base_path.is_empty() || base_path == "/" {
        req_path_and_query.to_string()
    } else if req_path_and_query.starts_with('/') {
        format!("{base_path}{req_path_and_query}")
    } else {
        format!("{base_path}/{req_path_and_query}")
    };

    let forwarded_proto = if is_tls {
        "https".to_string()
    } else if trust_proxy_headers {
        req.headers()
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(',').next())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| s == "https" || s == "http")
            .unwrap_or_else(|| "http".to_string())
    } else {
        "http".to_string()
    };

    let forwarded_for = if trust_proxy_headers {
        match req
            .headers()
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(existing) if existing != client_ip => format!("{existing}, {client_ip}"),
            Some(existing) => existing.to_string(),
            None => client_ip.to_string(),
        }
    } else {
        client_ip.to_string()
    };

    if scheme == "http" {
        proxy_http1_streaming(
            target_host,
            target_port,
            &joined_path,
            req,
            raw_host,
            client_ip,
            &forwarded_proto,
            &forwarded_for,
        )
        .await
    } else {
        proxy_https_streaming(
            target_base,
            &joined_path,
            req,
            raw_host,
            client_ip,
            &forwarded_proto,
            &forwarded_for,
        )
        .await
    }
}

#[allow(clippy::too_many_arguments)]
async fn proxy_http1_streaming(
    target_host: &str,
    target_port: u16,
    path_and_query: &str,
    req: Request<Incoming>,
    raw_host: &str,
    client_ip: &str,
    forwarded_proto: &str,
    forwarded_for: &str,
) -> Response<IngressBody> {
    let connect_addr = format!("{target_host}:{target_port}");
    let stream = match tokio::time::timeout(UPSTREAM_CONNECT_TIMEOUT, TcpStream::connect(&connect_addr)).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => {
            tracing::warn!(target: "mosetta_ingress", upstream = %connect_addr, error = %e, "upstream connect failed");
            return gateway_error(StatusCode::BAD_GATEWAY, "Bad Gateway");
        }
        Err(_) => {
            tracing::warn!(target: "mosetta_ingress", upstream = %connect_addr, "upstream connect timed out");
            return gateway_error(StatusCode::GATEWAY_TIMEOUT, "Gateway Timeout");
        }
    };
    let _ = stream.set_nodelay(true);

    let io = TokioIo::new(stream);
    let (mut sender, conn) = match hyper::client::conn::http1::handshake(io).await {
        Ok(pair) => pair,
        Err(e) => {
            tracing::warn!(target: "mosetta_ingress", upstream = %connect_addr, error = %e, "upstream HTTP/1 handshake failed");
            return gateway_error(StatusCode::BAD_GATEWAY, "Bad Gateway");
        }
    };

    tokio::spawn(async move {
        if let Err(e) = conn.await {
            tracing::debug!(target: "mosetta_ingress", error = %e, "upstream HTTP/1 connection closed");
        }
    });

    let uri: Uri = match path_and_query.parse() {
        Ok(u) => u,
        Err(_) => return gateway_error(StatusCode::BAD_REQUEST, "Invalid request URI"),
    };

    let (parts, incoming_body) = req.into_parts();
    let conn_tokens = connection_tokens(&parts.headers);
    let mut out_req = Request::builder().method(parts.method).uri(uri);
    let out_headers = out_req.headers_mut().unwrap();

    for (name, val) in &parts.headers {
        if is_hop_by_hop(name, &conn_tokens)
            || name == http::header::HOST
            || name.as_str().eq_ignore_ascii_case("x-forwarded-for")
            || name.as_str().eq_ignore_ascii_case("x-forwarded-proto")
            || name.as_str().eq_ignore_ascii_case("x-forwarded-host")
            || name.as_str().eq_ignore_ascii_case("x-real-ip")
        {
            continue;
        }
        out_headers.append(name.clone(), val.clone());
    }

    if let Ok(hv) = HeaderValue::from_str(raw_host) {
        out_headers.insert(http::header::HOST, hv.clone());
        out_headers.insert(HeaderName::from_static("x-forwarded-host"), hv);
    }
    if let Ok(hv) = HeaderValue::from_str(forwarded_proto) {
        out_headers.insert(HeaderName::from_static("x-forwarded-proto"), hv);
    }
    if let Ok(hv) = HeaderValue::from_str(forwarded_for) {
        out_headers.insert(HeaderName::from_static("x-forwarded-for"), hv);
    }
    if let Ok(hv) = HeaderValue::from_str(client_ip) {
        out_headers.insert(HeaderName::from_static("x-real-ip"), hv);
    }

    let upstream_req = match out_req.body(incoming_body) {
        Ok(r) => r,
        Err(_) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, "Proxy request build failed"),
    };

    let upstream_resp = match tokio::time::timeout(
        UPSTREAM_RESPONSE_HEAD_TIMEOUT,
        sender.send_request(upstream_req),
    )
    .await
    {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => {
            tracing::warn!(target: "mosetta_ingress", upstream = %connect_addr, error = %e, "upstream request failed");
            return gateway_error(StatusCode::BAD_GATEWAY, "Bad Gateway");
        }
        Err(_) => {
            tracing::warn!(target: "mosetta_ingress", upstream = %connect_addr, "upstream response timed out");
            return gateway_error(StatusCode::GATEWAY_TIMEOUT, "Gateway Timeout");
        }
    };

    let (mut resp_parts, resp_body) = upstream_resp.into_parts();
    let resp_conn_tokens = connection_tokens(&resp_parts.headers);
    let keys_to_remove: Vec<HeaderName> = resp_parts
        .headers
        .keys()
        .filter(|k| is_hop_by_hop(k, &resp_conn_tokens))
        .cloned()
        .collect();
    for k in keys_to_remove {
        resp_parts.headers.remove(k);
    }

    Response::from_parts(resp_parts, IngressBody::from_proxy_stream(resp_body, None))
}

#[allow(clippy::too_many_arguments)]
async fn proxy_https_streaming(
    target_base: &str,
    path_and_query: &str,
    req: Request<Incoming>,
    raw_host: &str,
    client_ip: &str,
    forwarded_proto: &str,
    forwarded_for: &str,
) -> Response<IngressBody> {
    use futures::StreamExt;
    use http_body_util::BodyExt;
    use mosetta_host_api::BodyStream;

    let origin = match Url::parse(target_base) {
        Ok(u) => format!(
            "{}://{}{}",
            u.scheme(),
            u.host_str().unwrap_or_default(),
            u.port().map(|p| format!(":{p}")).unwrap_or_default()
        ),
        Err(_) => return gateway_error(StatusCode::BAD_GATEWAY, "Invalid upstream configuration"),
    };
    let full_url = format!("{origin}{path_and_query}");

    let client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(UPSTREAM_CONNECT_TIMEOUT)
        .build()
    {
        Ok(c) => c,
        Err(_) => return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, "Proxy client error"),
    };

    let (parts, mut body) = req.into_parts();
    let method = match reqwest::Method::from_bytes(parts.method.as_str().as_bytes()) {
        Ok(m) => m,
        Err(_) => return gateway_error(StatusCode::BAD_REQUEST, "Invalid HTTP method"),
    };

    let conn_tokens = connection_tokens(&parts.headers);
    let mut builder = client.request(method, &full_url);
    for (name, val) in &parts.headers {
        if is_hop_by_hop(name, &conn_tokens)
            || name == http::header::HOST
            || name.as_str().eq_ignore_ascii_case("x-forwarded-for")
            || name.as_str().eq_ignore_ascii_case("x-forwarded-proto")
            || name.as_str().eq_ignore_ascii_case("x-forwarded-host")
            || name.as_str().eq_ignore_ascii_case("x-real-ip")
        {
            continue;
        }
        builder = builder.header(name.as_str(), val.as_bytes());
    }
    builder = builder
        .header("host", raw_host)
        .header("x-forwarded-host", raw_host)
        .header("x-forwarded-proto", forwarded_proto)
        .header("x-forwarded-for", forwarded_for)
        .header("x-real-ip", client_ip);

    let mut req_bytes = Vec::new();
    while let Some(frame_res) = body.frame().await {
        if let Ok(frame) = frame_res
            && let Ok(data) = frame.into_data()
        {
            req_bytes.extend_from_slice(&data);
        }
    }
    if !req_bytes.is_empty() {
        builder = builder.body(req_bytes);
    }

    let resp = match builder.send().await {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(target: "mosetta_ingress", upstream = %full_url, error = %e, "HTTPS upstream request failed");
            return gateway_error(StatusCode::BAD_GATEWAY, "Bad Gateway");
        }
    };

    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut out = Response::builder().status(status);
    let out_headers = out.headers_mut().unwrap();
    let resp_conn_tokens = connection_tokens(resp.headers());
    for (name, val) in resp.headers() {
        if is_hop_by_hop(name, &resp_conn_tokens) {
            continue;
        }
        out_headers.append(name.clone(), val.clone());
    }

    let (tx, rx) = tokio::sync::mpsc::channel(16);
    let cancel = tokio_util::sync::CancellationToken::new();
    let cancel_bg = cancel.clone();
    let mut byte_stream = resp.bytes_stream();
    tokio::spawn(async move {
        loop {
            let next = tokio::select! {
                _ = cancel_bg.cancelled() => break,
                chunk = byte_stream.next() => chunk,
            };
            let Some(chunk) = next else { break };
            match chunk {
                Ok(b) => {
                    if tx.send(Ok(b.to_vec())).await.is_err() {
                        break;
                    }
                }
                Err(e) => {
                    let _ = tx
                        .send(Err(mosetta_host_api::EngineError::HostOpError(e.to_string())))
                        .await;
                    break;
                }
            }
        }
    });

    out.body(IngressBody::from_engine_stream(BodyStream::new(rx, cancel)))
        .unwrap()
}

fn gateway_error(status: StatusCode, msg: &str) -> Response<IngressBody> {
    let mut resp = Response::builder()
        .status(status)
        .body(IngressBody::from_bytes(msg.as_bytes().to_vec()))
        .unwrap();
    resp.headers_mut().insert(
        HeaderName::from_static("content-type"),
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    resp.headers_mut().insert(
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static("no-store"),
    );
    resp
}
