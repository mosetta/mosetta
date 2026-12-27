//! `mosetta-host-ops` — production [`HostOps`] implementation backed by:
//! - [`mosetta_sql::SqlEngine`] (`DATABASE`)
//! - [`mosetta_storage::ObjectStore`] (`STORE`)
//! - per-project `SECRETS`
//! - SSRF-hardened [`reqwest::Client`] (`Fetch`) with DNS-time IP validation (`PM-0131`),
//!   `redirect::Policy::none()`, timeouts, and streaming response body cap.
//!
//! Strictly zero dependencies on `v8`.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use dashmap::DashMap;
use mosetta_host_api::{
    BoxFuture, EngineError, HostOpRequest, HostOpResponse, HostOps, HttpRequest, HttpResponseData,
    InvocationGrant, LogLevel, validate_outbound_url, validate_resolved_ips,
};
use mosetta_sql::SqlEngine;
use mosetta_storage::{
    ListObjectsV2Request, ObjectStore, PutOptions, ReadOptions, StorageError,
};
use parking_lot::Mutex;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde_json::{Value as JsonValue, json};
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

/// Optional nested worker invocation callback (wired by Stage 3 orchestrator).
pub type InvokeWorkerCallback =
    Arc<dyn Fn(&str, u64, &HttpRequest) -> BoxFuture<'static, Result<HttpResponseData, EngineError>> + Send + Sync>;

/// Optional structured log sink callback (wired by `mosetta-rt` control plane).
pub type LogSinkCallback = Arc<dyn Fn(&str, LogLevel, &str) + Send + Sync>;

/// Optional custom DNS resolver hook (primarily for deterministic SSRF DNS-rebinding tests).
pub type DnsLookupFn = Arc<dyn Fn(&str) -> Result<Vec<IpAddr>, std::io::Error> + Send + Sync>;

/// Configuration for [`RealHostOps`].
#[derive(Clone)]
pub struct RealHostOpsConfig {
    pub fetch_timeout: Duration,
    pub fetch_connect_timeout: Duration,
    pub max_fetch_response_bytes: usize,
    pub custom_dns_lookup: Option<DnsLookupFn>,
}

impl Default for RealHostOpsConfig {
    fn default() -> Self {
        Self {
            fetch_timeout: Duration::from_secs(10),
            fetch_connect_timeout: Duration::from_secs(5),
            max_fetch_response_bytes: 16 * 1024 * 1024,
            custom_dns_lookup: None,
        }
    }
}

/// DNS resolver wrapped around `tokio::net::lookup_host` that rejects ANY resolved IP belonging to
/// loopback, RFC 1918, CGNAT `100.64.0.0/10`, IPv6 link-local `fe80::/10`, ULA `fc00::/7`,
/// NAT64 `64:ff9b::/96`, or IPv4-mapped `::ffff:0:0/96` (`PM-0131`).
///
/// Because `reqwest` connects ONLY to the `SocketAddr`s returned by this resolver, DNS rebinding
/// between validation and connect is structurally eliminated.
struct SsrfSafeResolver {
    custom_lookup: Option<DnsLookupFn>,
}

impl Resolve for SsrfSafeResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        let custom = self.custom_lookup.clone();
        Box::pin(async move {
            let ips: Vec<IpAddr> = if let Some(lookup) = custom {
                lookup(&host)?
            } else {
                let addrs = tokio::net::lookup_host((host.as_str(), 0)).await?;
                addrs.map(|sa| sa.ip()).collect()
            };

            validate_resolved_ips(&host, &ips)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e.to_string()))?;

            let socket_addrs: Vec<SocketAddr> = ips
                .into_iter()
                .map(|ip| SocketAddr::new(ip, 0))
                .collect();
            let iter: Addrs = Box::new(socket_addrs.into_iter());
            Ok(iter)
        })
    }
}

/// Production [`HostOps`] implementation backed by real disk SQLite (`mosetta-sql`),
/// real streaming object storage (`mosetta-storage`), scoped secrets, and SSRF-safe `reqwest`.
pub struct RealHostOps {
    sql: Arc<SqlEngine>,
    storage: Arc<ObjectStore>,
    secrets: DashMap<(String, String), String>,
    http_client: reqwest::Client,
    max_fetch_response_bytes: usize,
    invoke_handler: Mutex<Option<InvokeWorkerCallback>>,
    log_sink: Mutex<Option<LogSinkCallback>>,
}

impl RealHostOps {
    pub fn new(
        sql: Arc<SqlEngine>,
        storage: Arc<ObjectStore>,
        config: RealHostOpsConfig,
    ) -> Result<Arc<Self>, EngineError> {
        let resolver = Arc::new(SsrfSafeResolver {
            custom_lookup: config.custom_dns_lookup,
        });
        let http_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(config.fetch_timeout)
            .connect_timeout(config.fetch_connect_timeout)
            .dns_resolver(resolver)
            .build()
            .map_err(|e| EngineError::Internal(format!("failed to build HTTP client: {e}")))?;

        Ok(Arc::new(Self {
            sql,
            storage,
            secrets: DashMap::new(),
            http_client,
            max_fetch_response_bytes: config.max_fetch_response_bytes,
            invoke_handler: Mutex::new(None),
            log_sink: Mutex::new(None),
        }))
    }

    pub fn sql(&self) -> &Arc<SqlEngine> {
        &self.sql
    }

    pub fn storage(&self) -> &Arc<ObjectStore> {
        &self.storage
    }

    pub fn set_secret(&self, project_id: &str, name: &str, value: &str) {
        self.secrets
            .insert((project_id.to_string(), name.to_string()), value.to_string());
    }

    pub fn remove_secret(&self, project_id: &str, name: &str) {
        self.secrets
            .remove(&(project_id.to_string(), name.to_string()));
    }

    pub fn set_invoke_handler(&self, handler: InvokeWorkerCallback) {
        *self.invoke_handler.lock() = Some(handler);
    }

    pub fn set_log_sink(&self, sink: LogSinkCallback) {
        *self.log_sink.lock() = Some(sink);
    }

    async fn execute_fetch(&self, req: HttpRequest) -> Result<HttpResponseData, EngineError> {
        // 1. Pre-DNS URL & IP-literal validation (`PM-0131`)
        let validated = validate_outbound_url(&req.url)?;

        // 2. Build reqwest request (no auto-redirects, DNS validated by SsrfSafeResolver)
        let method = reqwest::Method::from_bytes(req.method.as_bytes())
            .map_err(|e| EngineError::HostOpError(format!("invalid HTTP method: {e}")))?;
        let mut builder = self.http_client.request(method, &validated.url);
        for (name, value) in &req.headers {
            if name.eq_ignore_ascii_case("host") || name.eq_ignore_ascii_case("content-length") {
                continue;
            }
            if let (Ok(hn), Ok(hv)) = (
                reqwest::header::HeaderName::from_bytes(name.as_bytes()),
                reqwest::header::HeaderValue::from_str(value),
            ) {
                builder = builder.header(hn, hv);
            }
        }
        if !req.body.is_empty() {
            builder = builder.body(req.body);
        }

        let mut resp = builder.send().await.map_err(|e| {
            let mut chain = String::new();
            let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(&e);
            while let Some(err) = cur {
                if !chain.is_empty() {
                    chain.push_str(": ");
                }
                chain.push_str(&err.to_string());
                cur = err.source();
            }
            if chain.contains("SSRF")
                || chain.contains("blocked IP")
                || chain.contains("zero addresses")
            {
                EngineError::SsrfBlocked {
                    host: validated.host.clone(),
                    reason: chain,
                }
            } else {
                EngineError::HostOpError(format!("outbound fetch failed: {chain}"))
            }
        })?;

        let status = resp.status().as_u16();
        let mut headers = Vec::new();
        for (k, v) in resp.headers() {
            if let Ok(val) = v.to_str() {
                headers.push((k.as_str().to_string(), val.to_string()));
            }
        }

        // Stream body with strict byte cap to prevent remote-host OOM attacks
        let mut body = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| EngineError::HostOpError(format!("failed reading fetch body: {e}")))?
        {
            if body.len().saturating_add(chunk.len()) > self.max_fetch_response_bytes {
                return Err(EngineError::HostOpError(format!(
                    "outbound fetch response exceeded {} byte limit",
                    self.max_fetch_response_bytes
                )));
            }
            body.extend_from_slice(&chunk);
        }

        Ok(HttpResponseData {
            status,
            headers,
            body,
        })
    }
}

impl HostOps for RealHostOps {
    fn invoke<'a>(
        &'a self,
        grant: &'a InvocationGrant,
        op: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        Box::pin(async move {
            grant.check_active()?;
            match op {
                HostOpRequest::DbQuery { sql, params } => {
                    grant.check_binding("DATABASE")?;
                    let qr = self
                        .sql
                        .query_json(&grant.spec().db_namespace, &sql, &params)
                        .await
                        .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                    Ok(HostOpResponse::Json(qr.to_mosetta_json()))
                }
                HostOpRequest::DbBatch { statements } => {
                    grant.check_binding("DATABASE")?;
                    let qrs = self
                        .sql
                        .batch_json(&grant.spec().db_namespace, &statements)
                        .await
                        .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                    let arr: Vec<JsonValue> = qrs.iter().map(|q| q.to_mosetta_json()).collect();
                    Ok(HostOpResponse::Json(JsonValue::Array(arr)))
                }
                HostOpRequest::DbMigrate { migrations } => {
                    grant.check_binding("DATABASE")?;
                    let applied = self
                        .sql
                        .migrate(&grant.spec().db_namespace, migrations)
                        .await
                        .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                    let arr: Vec<JsonValue> =
                        applied.into_iter().map(JsonValue::String).collect();
                    Ok(HostOpResponse::Json(JsonValue::Array(arr)))
                }
                HostOpRequest::StoreGet { bucket, key } => {
                    grant.check_binding("STORE")?;
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    match self
                        .storage
                        .get_stream(&b, &key, ReadOptions::default())
                        .await
                    {
                        Ok(stream) => {
                            let content_type = stream.meta.content_type.clone();
                            let etag = stream.meta.etag.clone();
                            let size = stream.meta.size;
                            let bytes = stream
                                .collect_bytes()
                                .await
                                .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                            Ok(HostOpResponse::Json(json!({
                                "found": true,
                                "body": String::from_utf8_lossy(&bytes),
                                "bodyBase64": BASE64_STD.encode(&bytes),
                                "contentType": content_type,
                                "etag": etag,
                                "size": size,
                            })))
                        }
                        Err(StorageError::NotFound) => {
                            Ok(HostOpResponse::Json(json!({ "found": false })))
                        }
                        Err(e) => Err(EngineError::HostOpError(e.to_string())),
                    }
                }
                HostOpRequest::StorePut {
                    bucket,
                    key,
                    body,
                    content_type,
                } => {
                    grant.check_binding("STORE")?;
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    let meta = self
                        .storage
                        .put_bytes(
                            &b,
                            &key,
                            &body,
                            PutOptions {
                                content_type,
                                ..PutOptions::default()
                            },
                        )
                        .await
                        .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                    Ok(HostOpResponse::Json(json!({
                        "ok": true,
                        "size": meta.size,
                        "etag": meta.etag,
                    })))
                }
                HostOpRequest::StoreHead { bucket, key } => {
                    grant.check_binding("STORE")?;
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    match self.storage.head(&b, &key, ReadOptions::default()).await {
                        Ok(meta) => Ok(HostOpResponse::Json(json!({
                            "found": true,
                            "contentType": meta.content_type,
                            "etag": meta.etag,
                            "size": meta.size,
                        }))),
                        Err(StorageError::NotFound) => {
                            Ok(HostOpResponse::Json(json!({ "found": false })))
                        }
                        Err(e) => Err(EngineError::HostOpError(e.to_string())),
                    }
                }
                HostOpRequest::StoreDelete { bucket, key } => {
                    grant.check_binding("STORE")?;
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    let deleted = self
                        .storage
                        .delete(&b, &key)
                        .await
                        .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                    Ok(HostOpResponse::Json(json!({ "deleted": deleted })))
                }
                HostOpRequest::StoreList {
                    bucket,
                    prefix,
                    limit,
                } => {
                    grant.check_binding("STORE")?;
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    let listed = self
                        .storage
                        .list_v2(
                            &b,
                            ListObjectsV2Request {
                                prefix,
                                max_keys: limit,
                                ..ListObjectsV2Request::default()
                            },
                        )
                        .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                    let items: Vec<JsonValue> = listed
                        .contents
                        .into_iter()
                        .map(|m| {
                            json!({
                                "key": m.key,
                                "size": m.size,
                                "contentType": m.content_type,
                                "etag": m.etag,
                            })
                        })
                        .collect();
                    Ok(HostOpResponse::Json(json!({
                        "items": items,
                        "isTruncated": listed.is_truncated,
                        "nextContinuationToken": listed.next_continuation_token,
                    })))
                }
                HostOpRequest::SecretGet { name } => {
                    grant.check_binding("SECRETS")?;
                    let val = self
                        .secrets
                        .get(&(grant.spec().project_id.clone(), name))
                        .map(|v| v.value().clone());
                    Ok(HostOpResponse::Json(match val {
                        Some(v) => JsonValue::String(v),
                        None => JsonValue::Null,
                    }))
                }
                HostOpRequest::InvokeWorker {
                    target_worker,
                    target_version,
                    request,
                } => {
                    grant.check_binding("INVOKE")?;
                    let handler = self.invoke_handler.lock().clone();
                    match handler {
                        Some(h) => {
                            let resp = h(&target_worker, target_version, &request).await?;
                            Ok(HostOpResponse::Http(resp))
                        }
                        None => Err(EngineError::HostOpError(format!(
                            "no invoke handler registered for {target_worker}@{target_version}"
                        ))),
                    }
                }
                HostOpRequest::Fetch { request, .. } => {
                    grant.consume_subrequest()?;
                    let resp = self.execute_fetch(request).await?;
                    Ok(HostOpResponse::Http(resp))
                }
                HostOpRequest::Log { level, message } => {
                    self.log(grant, level, message);
                    Ok(HostOpResponse::Ok)
                }
            }
        })
    }

    fn log(&self, grant: &InvocationGrant, level: LogLevel, message: String) {
        let project = &grant.spec().project_id;
        if let Some(sink) = self.log_sink.lock().clone() {
            sink(project, level, &message);
        }
        match level {
            LogLevel::Debug => tracing::debug!(project = %project, "{message}"),
            LogLevel::Log | LogLevel::Info => tracing::info!(project = %project, "{message}"),
            LogLevel::Warn => tracing::warn!(project = %project, "{message}"),
            LogLevel::Error => tracing::error!(project = %project, "{message}"),
        }
    }
}
