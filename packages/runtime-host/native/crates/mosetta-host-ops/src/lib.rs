//! `mosetta-host-ops` — production [`HostOps`] implementation backed by:
//! - [`mosetta_sql::SqlEngine`] (`DATABASE`)
//! - [`mosetta_storage::ObjectStore`] (`STORE`)
//! - per-project `SECRETS`
//! - SSRF-hardened [`reqwest::Client`] (`Fetch`) with DNS-time IP validation (`PM-0131`),
//!   `redirect::Policy::none()`, timeouts, and streaming response body cap.
//!
//! Strictly zero dependencies on `v8`.

mod cache;
mod telemetry;
pub use telemetry::TelemetryIngest;
mod primary_objects;
pub use primary_objects::PrimaryObjects;
mod delegations;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use dashmap::DashMap;
use mosetta_host_api::{
    BoxFuture, CallScope, DynamicModuleInput, EngineError, FetchOpUsage, HostOpRequest,
    HostOpResponse, HostOps, HttpRequest, HttpResponseData, InvocationGrant, LogLevel,
    SqlOpOutcome, SqlOpUsage, StorageOpUsage, validate_outbound_url, validate_resolved_ips,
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
use std::time::{Duration, Instant};

/// Payload passed to the registered dynamic isolate execution callback (`FactoryGate` `IWorkerLoader`).
#[derive(Debug, Clone)]
pub struct EvalDynamicCall {
    /// Taken from the live host grant, never from the loader payload.
    pub issuer: String,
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
    /// Optional write-only collector for the platform request handler.
    pub telemetry_ingest: Option<TelemetryIngest>,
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
            telemetry_ingest: None,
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
        if let Some(sink) = self.config.telemetry_ingest.as_ref()
            && sink.matches(&req)
        {
            return sink.send(req, grant, self).await;
        }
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

fn sql_outcome(error: &mosetta_sql::SqlError) -> SqlOpOutcome {
    use mosetta_sql::SqlError;
    match error {
        SqlError::Cancelled => SqlOpOutcome::Cancelled,
        SqlError::Capacity => SqlOpOutcome::Capacity,
        SqlError::Denied => SqlOpOutcome::Denied,
        _ => SqlOpOutcome::Error,
    }
}

const JSON_ESTIMATE_INLINE_DEPTH: usize = 16;

/// Estimate serialized byte footprint of an arbitrary JSON value without inspecting PII.
/// Uses zero heap allocations up to depth 16 and an iterator stack proportional strictly to
/// nesting depth (never container width) beyond that.
fn estimate_json_bytes(root: &JsonValue) -> u64 {
    estimate_json_bytes_inline(root, JSON_ESTIMATE_INLINE_DEPTH)
}

#[inline]
fn estimate_json_primitive(v: &JsonValue) -> Option<u64> {
    match v {
        JsonValue::Null => Some(4),
        JsonValue::Bool(b) => Some(if *b { 4 } else { 5 }),
        JsonValue::Number(_) => Some(8),
        JsonValue::String(s) => Some((s.len() as u64).saturating_add(2)),
        JsonValue::Array(_) | JsonValue::Object(_) => None,
    }
}

fn estimate_json_bytes_inline(v: &JsonValue, remaining_depth: usize) -> u64 {
    if let Some(n) = estimate_json_primitive(v) {
        return n;
    }
    if remaining_depth == 0 {
        return estimate_json_bytes_deep(v);
    }
    match v {
        JsonValue::Array(items) => {
            let mut total = 2u64.saturating_add(items.len().saturating_sub(1) as u64);
            for item in items {
                total = total.saturating_add(estimate_json_bytes_inline(item, remaining_depth - 1));
            }
            total
        }
        JsonValue::Object(map) => {
            let mut total = 2u64.saturating_add(map.len().saturating_sub(1) as u64);
            for (k, val) in map {
                total = total
                    .saturating_add((k.len() as u64).saturating_add(3))
                    .saturating_add(estimate_json_bytes_inline(val, remaining_depth - 1));
            }
            total
        }
        _ => 0,
    }
}

fn estimate_json_bytes_deep(root: &JsonValue) -> u64 {
    enum Frame<'a> {
        Array(std::slice::Iter<'a, JsonValue>),
        Object(serde_json::map::Iter<'a>),
    }
    fn push_container<'a>(v: &'a JsonValue, total: &mut u64, stack: &mut Vec<Frame<'a>>) {
        match v {
            JsonValue::Array(items) => {
                *total = total
                    .saturating_add(2u64.saturating_add(items.len().saturating_sub(1) as u64));
                stack.push(Frame::Array(items.iter()));
            }
            JsonValue::Object(map) => {
                *total =
                    total.saturating_add(2u64.saturating_add(map.len().saturating_sub(1) as u64));
                stack.push(Frame::Object(map.iter()));
            }
            _ => {}
        }
    }
    let mut total = 0u64;
    let mut stack: Vec<Frame<'_>> = Vec::with_capacity(8);
    push_container(root, &mut total, &mut stack);
    while let Some(frame) = stack.last_mut() {
        let next = match frame {
            Frame::Array(it) => it.next(),
            Frame::Object(it) => it.next().map(|(k, v)| {
                total = total.saturating_add((k.len() as u64).saturating_add(3));
                v
            }),
        };
        match next {
            Some(val) => {
                if let Some(n) = estimate_json_primitive(val) {
                    total = total.saturating_add(n);
                } else {
                    push_container(val, &mut total, &mut stack);
                }
            }
            None => {
                stack.pop();
            }
        }
    }
    total
}

/// Zero-allocation byte estimate for SQL bind parameters (O(1) on byte-array BLOB params).
fn estimate_sql_params_bytes(params: &[JsonValue]) -> u64 {
    let mut total = 0u64;
    for v in params {
        let n = if let Some(prim) = estimate_json_primitive(v) {
            prim
        } else if let JsonValue::Array(arr) = v
            && arr.first().is_some_and(JsonValue::is_number)
        {
            // SQL BLOB parameters are serialized as byte arrays; count raw byte length in O(1).
            arr.len() as u64
        } else {
            estimate_json_bytes(v)
        };
        total = total.saturating_add(n);
    }
    total
}

/// Extract `(output_bytes, rows_read, rows_written)` from a `mosetta-sql` query JSON object
/// with zero heap allocations and O(1) BLOB cell accounting.
fn summarize_sql_result(qr: &JsonValue) -> (u64, u64, u64) {
    let Some(obj) = qr.as_object() else {
        return (estimate_json_bytes(qr), 0, 0);
    };
    let rows_read = obj.get("rowsRead").and_then(JsonValue::as_u64).unwrap_or(0);
    let rows_written = obj
        .get("rowsWritten")
        .and_then(JsonValue::as_u64)
        .unwrap_or(0);
    let mut bytes = 80u64; // fixed envelope keys & numeric fields
    if let Some(cols) = obj.get("columns").and_then(JsonValue::as_array) {
        for c in cols {
            if let Some(s) = c.as_str() {
                bytes = bytes.saturating_add((s.len() as u64).saturating_add(3));
            }
        }
    }
    if let Some(rows) = obj.get("rows").and_then(JsonValue::as_array) {
        for row in rows {
            if let Some(cells) = row.as_array() {
                bytes = bytes.saturating_add(2);
                for cell in cells {
                    let cell_bytes = if let Some(prim) = estimate_json_primitive(cell) {
                        prim
                    } else if let JsonValue::Array(blob) = cell
                        && blob.first().is_some_and(JsonValue::is_number)
                    {
                        // `SqlValue::Blob` encodes raw bytes as a JSON number array.
                        blob.len() as u64
                    } else {
                        estimate_json_bytes(cell)
                    };
                    bytes = bytes.saturating_add(cell_bytes);
                }
            } else {
                bytes = bytes.saturating_add(estimate_json_bytes(row));
            }
        }
    }
    (bytes, rows_read, rows_written)
}

struct SqlOpGuard<'a> {
    grant: &'a InvocationGrant,
    started: Instant,
    statements: u64,
    input_bytes: u64,
    finished: bool,
}

impl<'a> SqlOpGuard<'a> {
    fn new(grant: &'a InvocationGrant, statements: u64, input_bytes: u64) -> Self {
        Self {
            grant,
            started: Instant::now(),
            statements,
            input_bytes,
            finished: false,
        }
    }

    fn finish_ok(mut self, output_bytes: u64, rows_read: u64, rows_written: u64) {
        self.finished = true;
        self.grant.record_sql_op(SqlOpUsage {
            statements: self.statements,
            duration_us: self.started.elapsed().as_micros() as u64,
            input_bytes: self.input_bytes,
            output_bytes,
            rows_read,
            rows_written,
            outcome: SqlOpOutcome::Ok,
        });
    }

    fn finish_err(mut self, outcome: SqlOpOutcome) {
        self.finished = true;
        self.grant.record_sql_op(SqlOpUsage {
            statements: self.statements,
            duration_us: self.started.elapsed().as_micros() as u64,
            input_bytes: self.input_bytes,
            output_bytes: 0,
            rows_read: 0,
            rows_written: 0,
            outcome,
        });
    }
}

impl Drop for SqlOpGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.grant.record_sql_op(SqlOpUsage {
                statements: self.statements,
                duration_us: self.started.elapsed().as_micros() as u64,
                input_bytes: self.input_bytes,
                output_bytes: 0,
                rows_read: 0,
                rows_written: 0,
                outcome: SqlOpOutcome::Cancelled,
            });
        }
    }
}

// The object-store adapter sends bare ETags, while HTTP callers use quoted ETags.
// Only a single strong validator or the existence wildcard is a supported PUT guard.
fn put_if_match(
    if_match: Option<String>,
    if_none_match: Option<&str>,
) -> Result<Option<String>, EngineError> {
    let invalid = || EngineError::HostOpError("Invalid object write precondition".into());
    if if_none_match.is_some_and(|tag| tag != "*" || if_match.is_some()) {
        return Err(invalid());
    }
    let Some(tag) = if_match else {
        return Ok(None);
    };
    if tag == "*" {
        return Ok(Some(tag));
    }
    if tag.starts_with("W/") || tag.contains(',') || !tag.bytes().all(|c| c.is_ascii_graphic()) {
        return Err(invalid());
    }
    mosetta_storage::normalize_etag(&tag).map(Some).map_err(|_| invalid())
}

struct StorageOpGuard<'a> {
    grant: &'a InvocationGrant,
    started: Instant,
    write_bytes: u64,
    finished: bool,
}

impl<'a> StorageOpGuard<'a> {
    fn precondition_failed(self) -> HostOpResponse {
        self.finish_err();
        HostOpResponse::Json(json!({"ok": false, "preconditionFailed": true, "size": 0}))
    }

    fn new(grant: &'a InvocationGrant, write_bytes: u64) -> Self {
        Self {
            grant,
            started: Instant::now(),
            write_bytes,
            finished: false,
        }
    }

    fn finish_ok(mut self, read_bytes: u64) {
        self.finished = true;
        self.grant.record_storage_op(StorageOpUsage {
            duration_us: self.started.elapsed().as_micros() as u64,
            read_bytes,
            write_bytes: self.write_bytes,
            ok: true,
        });
    }

    fn finish_err(mut self) {
        self.finished = true;
        self.grant.record_storage_op(StorageOpUsage {
            duration_us: self.started.elapsed().as_micros() as u64,
            read_bytes: 0,
            write_bytes: self.write_bytes,
            ok: false,
        });
    }
}

impl Drop for StorageOpGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.grant.record_storage_op(StorageOpUsage {
                duration_us: self.started.elapsed().as_micros() as u64,
                read_bytes: 0,
                write_bytes: self.write_bytes,
                ok: false,
            });
        }
    }
}

struct FetchOpGuard<'a> {
    grant: &'a InvocationGrant,
    started: Instant,
    tx_bytes: u64,
    finished: bool,
}

impl<'a> FetchOpGuard<'a> {
    fn new(grant: &'a InvocationGrant, tx_bytes: u64) -> Self {
        Self {
            grant,
            started: Instant::now(),
            tx_bytes,
            finished: false,
        }
    }

    fn finish_ok(mut self, rx_bytes: u64) {
        self.finished = true;
        self.grant.record_fetch_op(FetchOpUsage {
            duration_us: self.started.elapsed().as_micros() as u64,
            tx_bytes: self.tx_bytes,
            rx_bytes,
            ok: true,
        });
    }

    fn finish_err(mut self) {
        self.finished = true;
        self.grant.record_fetch_op(FetchOpUsage {
            duration_us: self.started.elapsed().as_micros() as u64,
            tx_bytes: self.tx_bytes,
            rx_bytes: 0,
            ok: false,
        });
    }
}

impl Drop for FetchOpGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.grant.record_fetch_op(FetchOpUsage {
                duration_us: self.started.elapsed().as_micros() as u64,
                tx_bytes: self.tx_bytes,
                rx_bytes: 0,
                ok: false,
            });
        }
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
                    let tracked = grant.scope().usage_sink.is_some();
                    let input_bytes = if tracked {
                        (sql.len() as u64).saturating_add(estimate_sql_params_bytes(&params))
                    } else {
                        0
                    };
                    let (db_ns, scope) = match sql_scope(grant, namespace.as_deref(), false) {
                        Ok(v) => v,
                        Err(err) => {
                            if tracked {
                                grant.record_sql_op(SqlOpUsage {
                                    statements: 1,
                                    duration_us: 0,
                                    input_bytes,
                                    output_bytes: 0,
                                    rows_read: 0,
                                    rows_written: 0,
                                    outcome: SqlOpOutcome::Denied,
                                });
                            }
                            return Err(err);
                        }
                    };
                    let op_guard = tracked.then(|| SqlOpGuard::new(grant, 1, input_bytes));
                    match self
                        .sql
                        .query_response_scoped(&db_ns, &sql, &params, scope)
                        .await
                    {
                        Ok(qr) => {
                            if let Some(guard) = op_guard {
                                let (output_bytes, rows_read, rows_written) =
                                    summarize_sql_result(&qr);
                                guard.finish_ok(output_bytes, rows_read, rows_written);
                            }
                            Ok(HostOpResponse::Json(qr))
                        }
                        Err(e) => {
                            if let Some(guard) = op_guard {
                                guard.finish_err(sql_outcome(&e));
                            }
                            Err(sql_error(e, is_system))
                        }
                    }
                }
                HostOpRequest::DbBatch {
                    statements,
                    namespace,
                } => {
                    let tracked = grant.scope().usage_sink.is_some();
                    let stmt_count = statements.len() as u64;
                    let input_bytes = if tracked {
                        statements.iter().fold(0u64, |acc, s| {
                            acc.saturating_add(s.sql.len() as u64)
                                .saturating_add(estimate_sql_params_bytes(&s.params))
                        })
                    } else {
                        0
                    };
                    let (db_ns, scope) = match sql_scope(grant, namespace.as_deref(), false) {
                        Ok(v) => v,
                        Err(err) => {
                            if tracked {
                                grant.record_sql_op(SqlOpUsage {
                                    statements: stmt_count,
                                    duration_us: 0,
                                    input_bytes,
                                    output_bytes: 0,
                                    rows_read: 0,
                                    rows_written: 0,
                                    outcome: SqlOpOutcome::Denied,
                                });
                            }
                            return Err(err);
                        }
                    };
                    let op_guard = tracked.then(|| SqlOpGuard::new(grant, stmt_count, input_bytes));
                    match self
                        .sql
                        .batch_response_scoped(&db_ns, &statements, scope)
                        .await
                    {
                        Ok(qrs) => {
                            if let Some(guard) = op_guard {
                                let (mut output_bytes, mut rows_read, mut rows_written) =
                                    (2u64, 0u64, 0u64);
                                if let Some(arr) = qrs.as_array() {
                                    for item in arr {
                                        let (b, r, w) = summarize_sql_result(item);
                                        output_bytes = output_bytes.saturating_add(b);
                                        rows_read = rows_read.saturating_add(r);
                                        rows_written = rows_written.saturating_add(w);
                                    }
                                } else {
                                    output_bytes = estimate_json_bytes(&qrs);
                                }
                                guard.finish_ok(output_bytes, rows_read, rows_written);
                            }
                            Ok(HostOpResponse::Json(qrs))
                        }
                        Err(e) => {
                            if let Some(guard) = op_guard {
                                guard.finish_err(sql_outcome(&e));
                            }
                            Err(sql_error(e, is_system))
                        }
                    }
                }
                HostOpRequest::DbMigrate {
                    migrations,
                    namespace,
                } => {
                    let tracked = grant.scope().usage_sink.is_some();
                    let stmt_count = migrations.len() as u64;
                    let input_bytes = if tracked {
                        migrations.iter().fold(0u64, |acc, m| {
                            acc.saturating_add((m.name.len() + m.sql.len()) as u64)
                        })
                    } else {
                        0
                    };
                    let (db_ns, scope) = match sql_scope(grant, namespace.as_deref(), true) {
                        Ok(v) => v,
                        Err(err) => {
                            if tracked {
                                grant.record_sql_op(SqlOpUsage {
                                    statements: stmt_count,
                                    duration_us: 0,
                                    input_bytes,
                                    output_bytes: 0,
                                    rows_read: 0,
                                    rows_written: 0,
                                    outcome: SqlOpOutcome::Denied,
                                });
                            }
                            return Err(err);
                        }
                    };
                    let op_guard = tracked.then(|| SqlOpGuard::new(grant, stmt_count, input_bytes));
                    match self.sql.migrate_scoped(&db_ns, migrations, scope).await {
                        Ok(applied) => {
                            if let Some(guard) = op_guard {
                                let output_bytes = applied
                                    .iter()
                                    .fold(0u64, |acc, name| acc.saturating_add(name.len() as u64));
                                guard.finish_ok(output_bytes, 0, 0);
                            }
                            let arr: Vec<JsonValue> =
                                applied.into_iter().map(JsonValue::String).collect();
                            Ok(HostOpResponse::Json(JsonValue::Array(arr)))
                        }
                        Err(e) => {
                            if let Some(guard) = op_guard {
                                guard.finish_err(sql_outcome(&e));
                            }
                            Err(sql_error(e, is_system))
                        }
                    }
                }
                HostOpRequest::StoreGet { bucket, key } => {
                    grant.check_binding("STORE")?;
                    let op_guard = StorageOpGuard::new(grant, 0);
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    if self.config.replica {
                        let Some(reader) = self.config.primary_objects.as_ref() else {
                            op_guard.finish_err();
                            return Err(EngineError::HostOpError("No primary object reader".into()));
                        };
                        return match reader
                            .read(&self.config, grant, &b, primary_objects::Read::Get(&key))
                            .await
                        {
                            Ok(resp) => {
                                let read_bytes = match &resp {
                                    HostOpResponse::Json(v) => {
                                        v.get("size").and_then(|s| s.as_u64()).unwrap_or(0)
                                    }
                                    _ => 0,
                                };
                                op_guard.finish_ok(read_bytes);
                                Ok(resp)
                            }
                            Err(e) => {
                                op_guard.finish_err();
                                Err(e)
                            }
                        };
                    }
                    if self.is_mutable_key(&b, &key)
                        && let Ok(Some(rec)) = self.mutable_objects.read(&b, &key).await
                    {
                        return match rec.body {
                            Some(bytes) => {
                                op_guard.finish_ok(bytes.len() as u64);
                                Ok(HostOpResponse::Json(json!({
                                    "found": true,
                                    "body": String::from_utf8_lossy(&bytes),
                                    "bodyBase64": BASE64_STD.encode(&bytes),
                                    "contentType": rec.content_type.unwrap_or_else(|| "application/json; charset=utf-8".into()),
                                    "etag": rec.etag.unwrap_or_default(),
                                    "size": bytes.len(),
                                })))
                            }
                            None => {
                                op_guard.finish_ok(0);
                                Ok(HostOpResponse::Json(json!({ "found": false })))
                            }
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
                            let bytes = match stream.collect_bytes().await {
                                Ok(b) => b,
                                Err(e) => {
                                    op_guard.finish_err();
                                    return Err(EngineError::HostOpError(e.to_string()));
                                }
                            };
                            op_guard.finish_ok(bytes.len() as u64);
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
                            op_guard.finish_ok(0);
                            Ok(HostOpResponse::Json(json!({ "found": false })))
                        }
                        Err(e) => {
                            op_guard.finish_err();
                            Err(EngineError::HostOpError(e.to_string()))
                        }
                    }
                }
                HostOpRequest::StorePut {
                    bucket,
                    key,
                    body,
                    content_type,
                    if_match,
                    if_none_match,
                    cache_control,
                } => {
                    grant.check_binding("STORE")?;
                    if self.config.replica {
                        return Err(EngineError::CapabilityRevoked { reason: "Objects are writable only on primary".into() });
                    }
                    let op_guard = StorageOpGuard::new(grant, body.len() as u64);
                    let if_match = put_if_match(if_match, if_none_match.as_deref())?;
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    if self.is_mutable_key(&b, &key) {
                        let size = body.len();
                        let written = match self
                            .storage
                            .put_mutable(
                                &self.mutable_objects,
                                &b,
                                &key,
                                WriteMutableObject {
                                    body: Some(body),
                                    content_type,
                                    cache_control: cache_control.or_else(|| Some("no-cache".into())),
                                    if_match,
                                    if_none_match,
                                },
                            )
                            .await
                        {
                            Ok(Some(w)) => w,
                            Ok(None) => return Ok(op_guard.precondition_failed()),
                            Err(e) => {
                                op_guard.finish_err();
                                return Err(EngineError::HostOpError(e.to_string()));
                            }
                        };
                        op_guard.finish_ok(0);
                        return Ok(HostOpResponse::Json(json!({
                            "ok": true,
                            "size": size,
                            "etag": written.etag,
                        })));
                    }
                    let meta = match self
                        .storage
                        .put_bytes(
                            &b,
                            &key,
                            &body,
                            PutOptions {
                                content_type,
                                cache_control,
                                if_match,
                                if_none_match,
                                ..PutOptions::default()
                            },
                        )
                        .await
                    {
                        Ok(m) => m,
                        Err(StorageError::PreconditionFailed) => return Ok(op_guard.precondition_failed()),
                        Err(e) => {
                            op_guard.finish_err();
                            return Err(EngineError::HostOpError(e.to_string()));
                        }
                    };
                    op_guard.finish_ok(0);
                    Ok(HostOpResponse::Json(json!({
                        "ok": true,
                        "size": meta.size,
                        "etag": meta.etag,
                    })))
                }
                HostOpRequest::StoreHead { bucket, key } => {
                    grant.check_binding("STORE")?;
                    let op_guard = StorageOpGuard::new(grant, 0);
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    if self.config.replica {
                        let Some(reader) = self.config.primary_objects.as_ref() else {
                            op_guard.finish_err();
                            return Err(EngineError::HostOpError("No primary object reader".into()));
                        };
                        return match reader
                            .read(&self.config, grant, &b, primary_objects::Read::Head(&key))
                            .await
                        {
                            Ok(r) => {
                                op_guard.finish_ok(0);
                                Ok(r)
                            }
                            Err(e) => {
                                op_guard.finish_err();
                                Err(e)
                            }
                        };
                    }
                    if self.is_mutable_key(&b, &key)
                        && let Ok(Some(rec)) = self.mutable_objects.read(&b, &key).await
                    {
                        op_guard.finish_ok(0);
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
                        Ok(meta) => {
                            op_guard.finish_ok(0);
                            Ok(HostOpResponse::Json(json!({
                                "found": true,
                                "contentType": meta.content_type,
                                "etag": meta.etag,
                                "size": meta.size,
                            })))
                        }
                        Err(StorageError::NotFound) => {
                            op_guard.finish_ok(0);
                            Ok(HostOpResponse::Json(json!({ "found": false })))
                        }
                        Err(e) => {
                            op_guard.finish_err();
                            Err(EngineError::HostOpError(e.to_string()))
                        }
                    }
                }
                HostOpRequest::StoreDelete { bucket, key } => {
                    grant.check_binding("STORE")?;
                    if self.config.replica {
                        return Err(EngineError::CapabilityRevoked { reason: "Objects are writable only on primary".into() });
                    }
                    let op_guard = StorageOpGuard::new(grant, 0);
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
                    let deleted = match self.storage.delete(&b, &key).await {
                        Ok(d) => d,
                        Err(e) => {
                            op_guard.finish_err();
                            return Err(EngineError::HostOpError(e.to_string()));
                        }
                    };
                    op_guard.finish_ok(0);
                    Ok(HostOpResponse::Json(json!({ "deleted": deleted })))
                }
                HostOpRequest::StoreList {
                    bucket,
                    prefix,
                    limit,
                } => {
                    grant.check_binding("STORE")?;
                    let op_guard = StorageOpGuard::new(grant, 0);
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    if self.config.replica {
                        let Some(reader) = self.config.primary_objects.as_ref() else {
                            op_guard.finish_err();
                            return Err(EngineError::HostOpError("No primary object reader".into()));
                        };
                        return match reader
                            .read(
                                &self.config,
                                grant,
                                &b,
                                primary_objects::Read::List(&prefix, limit),
                            )
                            .await
                        {
                            Ok(r) => {
                                op_guard.finish_ok(0);
                                Ok(r)
                            }
                            Err(e) => {
                                op_guard.finish_err();
                                Err(e)
                            }
                        };
                    }
                    let listed = match self.storage.list_v2(
                        &b,
                        ListObjectsV2Request {
                            prefix,
                            max_keys: limit,
                            ..ListObjectsV2Request::default()
                        },
                    ) {
                        Ok(l) => l,
                        Err(e) => {
                            op_guard.finish_err();
                            return Err(EngineError::HostOpError(e.to_string()));
                        }
                    };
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
                    op_guard.finish_ok(0);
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
                                issuer: grant.spec().project_id.clone(),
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
                    let op_guard = FetchOpGuard::new(grant, request.body.len() as u64);
                    match self.execute_fetch(request, grant).await {
                        Ok(resp) => {
                            op_guard.finish_ok(resp.body.len() as u64);
                            Ok(HostOpResponse::Http(resp))
                        }
                        Err(e) => {
                            op_guard.finish_err();
                            Err(e)
                        }
                    }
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

#[cfg(test)]
mod accounting_estimate_tests {
    use super::*;

    #[test]
    fn wide_object_deep_nesting_and_wide_sql_result_estimate_cleanly() {
        // 1. Wide object (10,000 keys) stays O(depth) with zero heap stack growth
        let mut wide = serde_json::Map::with_capacity(10_000);
        for i in 0..10_000usize {
            wide.insert(format!("col_{i:05}"), JsonValue::String("payload123".into()));
        }
        let wide_val = JsonValue::Object(wide);
        let wide_est = estimate_json_bytes(&wide_val);
        let wide_exact = serde_json::to_vec(&wide_val).unwrap().len() as u64;
        assert!(
            wide_est >= wide_exact.saturating_sub(wide_exact / 10)
                && wide_est <= wide_exact.saturating_add(wide_exact / 10),
            "wide object estimate drifted: est={wide_est}, exact={wide_exact}"
        );

        // 2. Deeply nested structure (> inline depth 16) falls back to depth-bounded iterator stack
        let mut deep = JsonValue::String("leaf".into());
        for _ in 0..48 {
            deep = JsonValue::Array(vec![deep]);
        }
        assert_eq!(estimate_json_bytes(&deep), 48 * 2 + 6);

        // 3. Wide SQL result (2,000 rows + 32 KiB BLOB cell) summarizes in one pass
        let blob: Vec<JsonValue> = (0..32_768).map(|i| JsonValue::from((i & 0xff) as u8)).collect();
        let mut rows = Vec::with_capacity(2_001);
        for i in 0..2_000u64 {
            rows.push(json!([i, "row-value-text", true, null]));
        }
        rows.push(json!([2_000u64, JsonValue::Array(blob), false, null]));
        let qr = json!({
            "columns": ["id", "body", "flag", "extra"],
            "rows": rows,
            "changes": 0,
            "lastRowId": 0,
            "rowsRead": 2_001,
            "rowsWritten": 0,
        });
        let (bytes, r, w) = summarize_sql_result(&qr);
        assert_eq!(r, 2_001);
        assert_eq!(w, 0);
        assert!(bytes > 2_000 * 25 + 32_768);

        // 4. Primitive params and BLOB params
        let params = vec![
            json!(42),
            json!("abc"),
            json!(true),
            JsonValue::Null,
            JsonValue::Array(vec![json!(1), json!(2), json!(3), json!(4)]),
        ];
        assert_eq!(estimate_sql_params_bytes(&params), 8 + 5 + 4 + 4 + 4);
    }
}
