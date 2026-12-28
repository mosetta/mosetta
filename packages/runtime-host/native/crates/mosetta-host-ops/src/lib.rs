//! `mosetta-host-ops` — production [`HostOps`] implementation backed by:
//! - [`mosetta_sql::SqlEngine`] (`DATABASE`)
//! - [`mosetta_storage::ObjectStore`] (`STORE`)
//! - per-project `SECRETS`
//! - SSRF-hardened [`reqwest::Client`] (`Fetch`) with DNS-time IP validation (`PM-0131`),
//!   `redirect::Policy::none()`, timeouts, and streaming response body cap.
//!
//! Strictly zero dependencies on `v8`.

mod cache;
mod primary_objects;
pub use primary_objects::PrimaryObjects;
mod delegations;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use dashmap::DashMap;
use mosetta_host_api::{
    BoxFuture, CallScope, DynamicModuleInput, EngineError, HostOpRequest, HostOpResponse, HostOps,
    HttpRequest, HttpResponseData, InvocationGrant, LogLevel, validate_outbound_url,
    validate_resolved_ips,
};
use mosetta_sql::SqlEngine;
use mosetta_storage::{
    ListObjectsV2Request, ObjectStore, PutOptions, ReadOptions, SqlMutableObjects, StorageError,
    WriteMutableObject,
};
use parking_lot::Mutex;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde_json::{Value as JsonValue, json};
use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

/// Payload passed to the registered dynamic isolate execution callback (`FactoryGate` `IWorkerLoader`).
#[derive(Debug, Clone)]
pub struct EvalDynamicCall {
    pub context_policy: mosetta_host_api::ContextPolicy,
    pub parent: CallScope,
    pub worker_name: String,
    pub entry: String,
    pub modules: Option<BTreeMap<String, DynamicModuleInput>>,
    pub static_env_json: Option<String>,
    pub props_json: Option<String>,
    pub project_id: Option<String>,
    pub db_namespace: Option<String>,
    pub db_read_only: bool,
    pub invoke_targets: Vec<String>,
    pub owner_project_id: Option<String>,
    pub allow_outbound_fetch: bool,
    pub request: HttpRequest,
}

/// Optional dynamic sub-isolate execution callback (wired by `mosetta-rt` orchestrator).
pub type EvalDynamicCallback =
    Arc<dyn Fn(EvalDynamicCall) -> BoxFuture<'static, Result<HostOpResponse, EngineError>> + Send + Sync>;

/// Optional nested worker invocation callback (wired by Stage 3 orchestrator).
pub type InvokeWorkerCallback = Arc<
    dyn Fn(
            &str,
            u64,
            &HttpRequest,
            CallScope,
        ) -> BoxFuture<'static, Result<HttpResponseData, EngineError>>
        + Send
        + Sync,
>;

/// Optional structured log sink callback (wired by `mosetta-rt` control plane).
pub type LogSinkCallback = Arc<dyn Fn(&str, LogLevel, &str) + Send + Sync>;

/// Optional custom DNS resolver hook (primarily for deterministic SSRF DNS-rebinding tests).
pub type DnsLookupFn = Arc<dyn Fn(&str) -> Result<Vec<IpAddr>, std::io::Error> + Send + Sync>;

/// Configuration for [`RealHostOps`].
#[derive(Clone)]
pub struct RealHostOpsConfig {
    /// A replica never owns files. Only a trusted system grant may read the primary.
    pub primary_objects: Option<Arc<PrimaryObjects>>,
    pub replica: bool,
    pub fetch_timeout: Duration,
    pub fetch_connect_timeout: Duration,
    pub max_fetch_response_bytes: usize,
    pub custom_dns_lookup: Option<DnsLookupFn>,
    /// Route mutable pointers (`index.json`, `manifest.json`, `releases/bindings/*`, etc.)
    /// coherently through `vps_mutable_objects` in `registry.sqlite`.
    pub mutable_objects_sql: bool,
    pub registry_namespace: String,
    pub code_bucket: String,
    pub code_private_bucket: String,
    pub cdn_bucket: String,
    pub projects_bucket: String,
    /// Host -> upstream base URL rewrites allowed strictly for trusted `sys:*` roles
    /// (e.g. `idp.mosetta.link -> http://pocket-id:1411` to avoid Docker hairpin NAT).
    pub trusted_internal_rewrites: BTreeMap<String, String>,
    /// Explicit private origin prefixes allowed strictly for trusted `sys:*` roles
    /// (e.g. `http://clickhouse:8123`). Never honored for guest project isolates.
    pub trusted_internal_origins: Vec<String>,
    /// Explicit build-broker origin prefixes allowed strictly for trusted `sys:api` builds
    /// with extended wall/body limits (`trusted_builder_fetch_timeout`,
    /// `trusted_builder_max_response_bytes`). Never honored for guest project isolates.
    pub trusted_builder_origins: Vec<String>,
    /// Outbound HTTP timeout for trusted `sys:api -> build-broker` requests (default 600 s).
    pub trusted_builder_fetch_timeout: Duration,
    /// Maximum response body size for trusted `sys:api -> build-broker` requests (default 64 MiB).
    pub trusted_builder_max_response_bytes: usize,
}

impl Default for RealHostOpsConfig {
    fn default() -> Self {
        Self {
            primary_objects: None,
            replica: false,
            fetch_timeout: Duration::from_secs(10),
            fetch_connect_timeout: Duration::from_secs(5),
            max_fetch_response_bytes: 16 * 1024 * 1024,
            custom_dns_lookup: None,
            mutable_objects_sql: true,
            registry_namespace: "registry".to_string(),
            code_bucket: "code".to_string(),
            code_private_bucket: "code-private".to_string(),
            cdn_bucket: "cdn".to_string(),
            projects_bucket: "projects".to_string(),
            trusted_internal_rewrites: BTreeMap::new(),
            trusted_internal_origins: Vec::new(),
            trusted_builder_origins: Vec::new(),
            trusted_builder_fetch_timeout: Duration::from_secs(600),
            trusted_builder_max_response_bytes: 64 * 1024 * 1024,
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
    cache: cache::ResponseCache,
    sql: Arc<SqlEngine>,
    storage: Arc<ObjectStore>,
    mutable_objects: SqlMutableObjects,
    config: RealHostOpsConfig,
    secrets: DashMap<(String, String), String>,
    http_client: reqwest::Client,
    internal_http_client: reqwest::Client,
    builder_http_client: reqwest::Client,
    max_fetch_response_bytes: usize,
    trusted_builder_max_response_bytes: usize,
    invoke_handler: Mutex<Option<InvokeWorkerCallback>>,
    eval_dynamic_handler: Mutex<Option<EvalDynamicCallback>>,
    log_sink: Mutex<Option<LogSinkCallback>>,
}

impl RealHostOps {
    pub fn new(
        sql: Arc<SqlEngine>,
        storage: Arc<ObjectStore>,
        config: RealHostOpsConfig,
    ) -> Result<Arc<Self>, EngineError> {
        let resolver = Arc::new(SsrfSafeResolver {
            custom_lookup: config.custom_dns_lookup.clone(),
        });
        let http_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(config.fetch_timeout)
            .connect_timeout(config.fetch_connect_timeout)
            .dns_resolver(resolver)
            .build()
            .map_err(|e| EngineError::Internal(format!("failed to build HTTP client: {e}")))?;
        let internal_http_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(config.fetch_timeout)
            .connect_timeout(config.fetch_connect_timeout)
            .build()
            .map_err(|e| EngineError::Internal(format!("failed to build internal HTTP client: {e}")))?;
        let builder_http_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(config.trusted_builder_fetch_timeout)
            .connect_timeout(config.fetch_connect_timeout)
            .build()
            .map_err(|e| EngineError::Internal(format!("failed to build builder HTTP client: {e}")))?;

        let mutable_objects = SqlMutableObjects::new(sql.clone(), &config.registry_namespace);
        let max_fetch_response_bytes = config.max_fetch_response_bytes;
        let trusted_builder_max_response_bytes = config.trusted_builder_max_response_bytes;

        Ok(Arc::new(Self {
            cache: cache::ResponseCache::default(),
            sql,
            storage,
            mutable_objects,
            config,
            secrets: DashMap::new(),
            http_client,
            internal_http_client,
            builder_http_client,
            max_fetch_response_bytes,
            trusted_builder_max_response_bytes,
            invoke_handler: Mutex::new(None),
            eval_dynamic_handler: Mutex::new(None),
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

    pub fn set_eval_dynamic_handler(&self, handler: EvalDynamicCallback) {
        *self.eval_dynamic_handler.lock() = Some(handler);
    }

    pub fn set_log_sink(&self, sink: LogSinkCallback) {
        *self.log_sink.lock() = Some(sink);
    }

    fn is_mutable_key(&self, bucket: &str, key: &str) -> bool {
        if !self.config.mutable_objects_sql {
            return false;
        }
        let is_code_ptr = key.starts_with("projects/")
            && (key.ends_with("/index.json")
                || key.ends_with("/deps/index.json")
                || key.ends_with("/drafts/pool.json"));
        let is_release_binding =
            key.starts_with("projects/") && key.contains("/releases/bindings/");
        let is_priv_ptr = is_code_ptr
            || (key.starts_with("projects/")
                && (key.ends_with("/revisions.json") || key.ends_with("/head.json")));
        let is_content_ptr = key.starts_with("projects/")
            && key.ends_with("/manifest.json")
            && key.matches('/').count() == 2;

        if bucket == self.config.code_bucket {
            return is_code_ptr || is_release_binding;
        }
        if bucket == self.config.code_private_bucket {
            return is_priv_ptr || is_release_binding;
        }
        if bucket == self.config.projects_bucket || bucket == self.config.cdn_bucket {
            return is_content_ptr;
        }
        false
    }

    fn matches_origin_prefix(origins: &[String], raw_url: &str) -> bool {
        for origin in origins {
            let trimmed = origin.trim_end_matches('/');
            if !trimmed.is_empty()
                && (raw_url == trimmed
                    || raw_url
                        .strip_prefix(trimmed)
                        .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('?')))
            {
                return true;
            }
        }
        false
    }

    fn resolve_trusted_internal_fetch(
        &self,
        grant: &InvocationGrant,
        raw_url: &str,
    ) -> Option<(String, Option<String>, bool)> {
        if !grant.is_system() {
            return None;
        }
        if grant.scope().builder
            && Self::matches_origin_prefix(&self.config.trusted_builder_origins, raw_url)
        {
            return Some((raw_url.to_string(), None, true));
        }
        if Self::matches_origin_prefix(&self.config.trusted_internal_origins, raw_url) {
            return Some((raw_url.to_string(), None, false));
        }
        let rest = raw_url
            .strip_prefix("https://")
            .or_else(|| raw_url.strip_prefix("http://"))?;
        let (authority, path_and_query) = match rest.find('/') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, "/"),
        };
        let host = authority
            .split(':')
            .next()
            .unwrap_or(authority)
            .to_ascii_lowercase();
        let target_base = self.config.trusted_internal_rewrites.get(&host)?;
        let rewritten = format!("{}{}", target_base.trim_end_matches('/'), path_and_query);
        Some((rewritten, Some(authority.to_string()), false))
    }

    async fn execute_fetch(
        &self,
        req: HttpRequest,
        grant: &InvocationGrant,
    ) -> Result<HttpResponseData, EngineError> {
        let (target_url, client, max_resp_bytes, override_host, validation_host) =
            if let Some((rewritten, host_hdr, is_builder)) =
                self.resolve_trusted_internal_fetch(grant, &req.url)
            {
                if is_builder {
                    (
                        rewritten,
                        &self.builder_http_client,
                        self.trusted_builder_max_response_bytes,
                        host_hdr,
                        String::new(),
                    )
                } else {
                    (
                        rewritten,
                        &self.internal_http_client,
                        self.max_fetch_response_bytes,
                        host_hdr,
                        String::new(),
                    )
                }
            } else {
                // 1. Pre-DNS URL & IP-literal validation (`PM-0131`)
                let validated = validate_outbound_url(&req.url)?;
                (
                    validated.url,
                    &self.http_client,
                    self.max_fetch_response_bytes,
                    None,
                    validated.host,
                )
            };

        // 2. Build reqwest request (no auto-redirects, DNS validated by SsrfSafeResolver for public calls)
        let method = reqwest::Method::from_bytes(req.method.as_bytes())
            .map_err(|e| EngineError::HostOpError(format!("invalid HTTP method: {e}")))?;
        let mut builder = client.request(method, &target_url);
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
        if let Some(host_hdr) = override_host {
            builder = builder
                .header("host", &host_hdr)
                .header("x-forwarded-host", &host_hdr)
                .header("x-forwarded-proto", "https");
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
                    host: validation_host.clone(),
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
            if body.len().saturating_add(chunk.len()) > max_resp_bytes {
                return Err(EngineError::HostOpError(format!(
                    "outbound fetch response exceeded {max_resp_bytes} byte limit"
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

fn sql_error(error: mosetta_sql::SqlError, system: bool) -> EngineError {
    use mosetta_sql::SqlError;
    match error {
        SqlError::Capacity => EngineError::EngineUnavailable("SQL capacity exhausted".into()),
        SqlError::Cancelled => EngineError::Cancelled,
        SqlError::Denied => EngineError::CapabilityRevoked {
            reason: "SQL operation denied".into(),
        },
        SqlError::Limit(_) | SqlError::ReadOnlyOrFrozen => {
            EngineError::HostOpError(error.to_string())
        }
        _ if system => EngineError::HostOpError(error.to_string()),
        _ => EngineError::HostOpError(error.sqlite_code().unwrap_or("SQL operation failed").into()),
    }
}

/// Resolve access once for every SQL entry point. The grant comes from the host,
/// never from a worker name, the SQL text or a cached module's previous caller.
fn sql_scope(
    grant: &InvocationGrant,
    requested: Option<&str>,
    migration: bool,
) -> Result<(String, mosetta_sql::SqlRequest), EngineError> {
    let denied = || EngineError::CapabilityRevoked {
        reason: "database operation not granted".into(),
    };
    grant.check_active()?;
    let has = |op: &str| grant.spec().allowed_bindings.iter().any(|b| b == op);
    // Existing DATABASE grants cover the project's public database API including migrations.
    let full = has("DATABASE");
    if !(full
        || if migration {
            has("DATABASE_MIGRATE")
        } else {
            has("DATABASE_READ") || has("DATABASE_WRITE")
        })
    {
        return Err(denied());
    }
    let ns = mosetta_sql::normalize_namespace(requested.unwrap_or(&grant.spec().db_namespace))
        .map_err(|_| denied())?;
    let stop = grant.cancel_token();
    let cancelled = move || stop.is_cancelled();
    let req = if grant.is_system() {
        mosetta_sql::SqlRequest::system(grant.deadline(), cancelled)
    } else {
        if requested.is_some() || ns != format!("app_{}", grant.spec().project_id) {
            return Err(denied());
        }
        mosetta_sql::SqlRequest::guest(grant.deadline(), cancelled)
    };
    Ok((
        ns,
        if full || migration || has("DATABASE_WRITE") {
            req
        } else {
            req.read_only()
        },
    ))
}

impl HostOps for RealHostOps {
    fn invoke<'a>(
        &'a self,
        grant: &'a InvocationGrant,
        op: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        Box::pin(async move {
            grant.check_active()?;
            let is_system = grant.is_system();
            match op {
                HostOpRequest::Cache {
                    operation,
                    url,
                    response,
                } => self.cache.op(grant, &operation, url, response).await,
                HostOpRequest::DbQuery {
                    sql,
                    params,
                    namespace,
                } => {
                    let (db_ns, scope) = sql_scope(grant, namespace.as_deref(), false)?;
                    let qr = self
                        .sql
                        .query_response_scoped(&db_ns, &sql, &params, scope)
                        .await
                        .map_err(|e| sql_error(e, is_system))?;
                    Ok(HostOpResponse::Json(qr))
                }
                HostOpRequest::DbBatch {
                    statements,
                    namespace,
                } => {
                    let (db_ns, scope) = sql_scope(grant, namespace.as_deref(), false)?;
                    let qrs = self
                        .sql
                        .batch_response_scoped(&db_ns, &statements, scope)
                        .await
                        .map_err(|e| sql_error(e, is_system))?;
                    Ok(HostOpResponse::Json(qrs))
                }
                HostOpRequest::DbMigrate {
                    migrations,
                    namespace,
                } => {
                    let (db_ns, scope) = sql_scope(grant, namespace.as_deref(), true)?;
                    let applied = self
                        .sql
                        .migrate_scoped(&db_ns, migrations, scope)
                        .await
                        .map_err(|e| sql_error(e, is_system))?;
                    let arr: Vec<JsonValue> = applied.into_iter().map(JsonValue::String).collect();
                    Ok(HostOpResponse::Json(JsonValue::Array(arr)))
                }
                HostOpRequest::StoreGet { bucket, key } => {
                    grant.check_binding("STORE")?;
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    if self.config.replica {
                        let reader = self.config.primary_objects.as_ref().ok_or_else(|| {
                            EngineError::HostOpError("No primary object reader".into())
                        })?;
                        return reader.read(&self.config, grant, &b, primary_objects::Read::Get(&key)).await;
                    }
                    if self.is_mutable_key(&b, &key)
                        && let Ok(Some(rec)) = self.mutable_objects.read(&b, &key).await
                    {
                        return match rec.body {
                            Some(bytes) => Ok(HostOpResponse::Json(json!({
                                "found": true,
                                "body": String::from_utf8_lossy(&bytes),
                                "bodyBase64": BASE64_STD.encode(&bytes),
                                "contentType": rec.content_type.unwrap_or_else(|| "application/json; charset=utf-8".into()),
                                "etag": rec.etag.unwrap_or_default(),
                                "size": bytes.len(),
                            }))),
                            None => Ok(HostOpResponse::Json(json!({ "found": false }))),
                        };
                    }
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
                    if self.config.replica {
                        return Err(EngineError::CapabilityRevoked { reason: "Objects are writable only on primary".into() });
                    }
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    if self.is_mutable_key(&b, &key) {
                        let size = body.len();
                        let written = self
                            .mutable_objects
                            .write(
                                &b,
                                &key,
                                WriteMutableObject {
                                    body: Some(body),
                                    content_type,
                                    cache_control: Some("no-cache".into()),
                                    ..WriteMutableObject::default()
                                },
                            )
                            .await
                            .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                        let _ = self.storage.delete(&b, &key).await;
                        let etag = written.and_then(|w| w.etag).unwrap_or_default();
                        return Ok(HostOpResponse::Json(json!({
                            "ok": true,
                            "size": size,
                            "etag": etag,
                        })));
                    }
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
                    if self.config.replica {
                        let reader = self.config.primary_objects.as_ref().ok_or_else(|| {
                            EngineError::HostOpError("No primary object reader".into())
                        })?;
                        return reader.read(&self.config, grant, &b, primary_objects::Read::Head(&key)).await;
                    }
                    if self.is_mutable_key(&b, &key)
                        && let Ok(Some(rec)) = self.mutable_objects.read(&b, &key).await
                    {
                        return match rec.body {
                            Some(bytes) => Ok(HostOpResponse::Json(json!({
                                "found": true,
                                "contentType": rec.content_type.unwrap_or_else(|| "application/json; charset=utf-8".into()),
                                "etag": rec.etag.unwrap_or_default(),
                                "size": bytes.len(),
                            }))),
                            None => Ok(HostOpResponse::Json(json!({ "found": false }))),
                        };
                    }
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
                    if self.config.replica {
                        return Err(EngineError::CapabilityRevoked { reason: "Objects are writable only on primary".into() });
                    }
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    if self.is_mutable_key(&b, &key) {
                        let _ = self
                            .mutable_objects
                            .write(
                                &b,
                                &key,
                                WriteMutableObject {
                                    body: None,
                                    ..WriteMutableObject::default()
                                },
                            )
                            .await;
                    }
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
                    if self.config.replica {
                        let reader = self.config.primary_objects.as_ref().ok_or_else(|| {
                            EngineError::HostOpError("No primary object reader".into())
                        })?;
                        return reader.read(&self.config, grant, &b, primary_objects::Read::List(&prefix, limit)).await;
                    }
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
                    if !is_system && !delegations::allows(grant, &target_worker, &request) {
                        return Err(EngineError::CapabilityRevoked {
                            reason: "worker call not delegated".into(),
                        });
                    }
                    let handler = self.invoke_handler.lock().clone();
                    match handler {
                        Some(h) => {
                            let resp = h(
                                &target_worker,
                                target_version,
                                &request,
                                grant.scope().clone(),
                            )
                            .await?;
                            Ok(HostOpResponse::Http(resp))
                        }
                        None => Err(EngineError::HostOpError(format!(
                            "no invoke handler registered for {target_worker}@{target_version}"
                        ))),
                    }
                }
                HostOpRequest::EvalDynamic {
                    context_policy,
                    worker_name,
                    entry,
                    modules,
                    static_env_json,
                    props_json,
                    project_id,
                    db_namespace,
                    db_read_only,
                    invoke_targets,
                    owner_project_id,
                    allow_outbound_fetch,
                    request,
                } => {
                    grant.check_binding("LOADER")?;
                    if !is_system {
                        return Err(EngineError::CapabilityRevoked {
                            reason: "LOADER is restricted to trusted system roles".into(),
                        });
                    }
                    let handler = self.eval_dynamic_handler.lock().clone();
                    match handler {
                        Some(h) => {
                            h(EvalDynamicCall {
                                context_policy,
                                parent: grant.scope().clone(),
                                worker_name,
                                entry,
                                modules,
                                static_env_json,
                                props_json,
                                project_id,
                                db_namespace,
                                db_read_only,
                                invoke_targets,
                                owner_project_id,
                                allow_outbound_fetch,
                                request,
                            })
                            .await
                        }
                        None => Err(EngineError::HostOpError(
                            "no dynamic isolate loader handler registered".into(),
                        )),
                    }
                }
                HostOpRequest::Fetch { request, .. } => {
                    grant.consume_subrequest()?;
                    let resp = self.execute_fetch(request, grant).await?;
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
