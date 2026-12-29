use crate::{
    BoxFuture, EngineError, EngineStats, HostOpRequest, HostOpResponse, HostOps, HttpRequest,
    HttpResponseData, HttpResponseHead, InvocationGrant, InvocationRequest, InvocationResponse,
    InvocationStats, JsEngine, LogLevel, ResponseBody, validate_outbound_url,
};
use parking_lot::Mutex;
use serde_json::{Value as JsonValue, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::oneshot;

/// Type alias for a mock SQL query handler.
pub type MockSqlHandler =
    Arc<dyn Fn(&str, &str, &[JsonValue]) -> Result<JsonValue, EngineError> + Send + Sync>;

/// Type alias for a mock outbound HTTP handler.
pub type MockFetchHandler =
    Arc<dyn Fn(&HttpRequest) -> Result<HttpResponseData, EngineError> + Send + Sync>;

/// Type alias for a mock nested worker invoke handler.
pub type MockInvokeHandler =
    Arc<dyn Fn(&str, u64, &HttpRequest) -> Result<HttpResponseData, EngineError> + Send + Sync>;

type ObjectKey = (String, String);
type StoredObject = (Vec<u8>, String);
type RecordedSqlQuery = (String, String, Vec<JsonValue>);

/// In-memory `HostOps` implementation used for unit tests, self-tests, and mock engine verification.
#[derive(Default)]
pub struct MockHostOps {
    secrets: Mutex<BTreeMap<ObjectKey, String>>,
    objects: Mutex<BTreeMap<ObjectKey, StoredObject>>,
    logs: Mutex<Vec<(LogLevel, String)>>,
    sql_queries: Mutex<Vec<RecordedSqlQuery>>,
    sql_handler: Mutex<Option<MockSqlHandler>>,
    fetch_handler: Mutex<Option<MockFetchHandler>>,
    invoke_handler: Mutex<Option<MockInvokeHandler>>,
}

impl MockHostOps {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn set_secret(&self, project_id: &str, name: &str, value: &str) {
        self.secrets
            .lock()
            .insert((project_id.to_string(), name.to_string()), value.to_string());
    }

    pub fn put_object(&self, bucket: &str, key: &str, body: Vec<u8>, content_type: &str) {
        self.objects.lock().insert(
            (bucket.to_string(), key.to_string()),
            (body, content_type.to_string()),
        );
    }

    pub fn set_sql_handler(&self, handler: MockSqlHandler) {
        *self.sql_handler.lock() = Some(handler);
    }

    pub fn set_fetch_handler(&self, handler: MockFetchHandler) {
        *self.fetch_handler.lock() = Some(handler);
    }

    pub fn set_invoke_handler(&self, handler: MockInvokeHandler) {
        *self.invoke_handler.lock() = Some(handler);
    }

    pub fn recorded_logs(&self) -> Vec<(LogLevel, String)> {
        self.logs.lock().clone()
    }

    pub fn recorded_sql_queries(&self) -> Vec<(String, String, Vec<JsonValue>)> {
        self.sql_queries.lock().clone()
    }
}

impl HostOps for MockHostOps {
    fn invoke<'a>(
        &'a self,
        grant: &'a InvocationGrant,
        op: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
        Box::pin(async move {
            grant.check_active()?;
            match op {
                HostOpRequest::DbQuery {
                    sql,
                    params,
                    namespace,
                } => {
                    grant.check_binding("DATABASE")?;
                    let db_ns = namespace
                        .as_deref()
                        .filter(|_| grant.is_system())
                        .unwrap_or(&grant.spec().db_namespace);
                    self.sql_queries.lock().push((
                        db_ns.to_string(),
                        sql.clone(),
                        params.clone(),
                    ));
                    let handler = self.sql_handler.lock().clone();
                    if let Some(h) = handler {
                        let value = h(db_ns, &sql, &params)?;
                        Ok(HostOpResponse::Json(value))
                    } else {
                        Ok(HostOpResponse::Json(json!({
                            "columns": [],
                            "rows": [],
                            "changes": 0,
                            "lastRowId": 0,
                            "rowsRead": 0,
                            "rowsWritten": 0
                        })))
                    }
                }
                HostOpRequest::DbBatch {
                    statements,
                    namespace,
                } => {
                    grant.check_binding("DATABASE")?;
                    let db_ns = namespace
                        .as_deref()
                        .filter(|_| grant.is_system())
                        .unwrap_or(&grant.spec().db_namespace);
                    let handler = self.sql_handler.lock().clone();
                    let mut results = Vec::with_capacity(statements.len());
                    for stmt in statements {
                        self.sql_queries.lock().push((
                            db_ns.to_string(),
                            stmt.sql.clone(),
                            stmt.params.clone(),
                        ));
                        let value = if let Some(h) = &handler {
                            h(db_ns, &stmt.sql, &stmt.params)?
                        } else {
                            json!({
                                "columns": [],
                                "rows": [],
                                "changes": 0,
                                "lastRowId": 0,
                                "rowsRead": 0,
                                "rowsWritten": 0
                            })
                        };
                        results.push(value);
                    }
                    Ok(HostOpResponse::Json(JsonValue::Array(results)))
                }
                HostOpRequest::DbMigrate { migrations, .. } => {
                    grant.check_binding("DATABASE")?;
                    let applied: Vec<JsonValue> = migrations
                        .into_iter()
                        .map(|m| JsonValue::String(m.name))
                        .collect();
                    Ok(HostOpResponse::Json(JsonValue::Array(applied)))
                }
                HostOpRequest::StoreGet { bucket, key } => {
                    grant.check_binding("STORE")?;
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    let map = self.objects.lock();
                    match map.get(&(b, key)) {
                        Some((bytes, ct)) => Ok(HostOpResponse::Json(json!({
                            "found": true,
                            "body": String::from_utf8_lossy(bytes),
                            "contentType": ct,
                            "size": bytes.len(),
                        }))),
                        None => Ok(HostOpResponse::Json(json!({ "found": false }))),
                    }
                }
                HostOpRequest::StorePut {
                    bucket,
                    key,
                    body,
                    content_type,
                    if_match,
                    if_none_match,
                    ..
                } => {
                    grant.check_binding("STORE")?;
                    if if_match.is_some() || if_none_match.is_some() {
                        return Err(EngineError::HostOpError(
                            "Mock store does not support conditional writes".into(),
                        ));
                    }
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    let size = body.len();
                    self.objects.lock().insert(
                        (b, key),
                        (
                            body,
                            content_type.unwrap_or_else(|| "application/octet-stream".into()),
                        ),
                    );
                    Ok(HostOpResponse::Json(json!({ "ok": true, "size": size })))
                }
                HostOpRequest::StoreHead { bucket, key } => {
                    grant.check_binding("STORE")?;
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    let map = self.objects.lock();
                    match map.get(&(b, key)) {
                        Some((bytes, ct)) => Ok(HostOpResponse::Json(json!({
                            "found": true,
                            "contentType": ct,
                            "size": bytes.len(),
                        }))),
                        None => Ok(HostOpResponse::Json(json!({ "found": false }))),
                    }
                }
                HostOpRequest::StoreDelete { bucket, key } => {
                    grant.check_binding("STORE")?;
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    let deleted = self.objects.lock().remove(&(b, key)).is_some();
                    Ok(HostOpResponse::Json(json!({ "deleted": deleted })))
                }
                HostOpRequest::StoreList {
                    bucket,
                    prefix,
                    limit,
                } => {
                    grant.check_binding("STORE")?;
                    let b = bucket.unwrap_or_else(|| grant.spec().default_bucket.clone());
                    let map = self.objects.lock();
                    let items: Vec<JsonValue> = map
                        .iter()
                        .filter(|((ob, k), _)| ob == &b && k.starts_with(&prefix))
                        .take(limit)
                        .map(|((_, k), (bytes, ct))| {
                            json!({ "key": k, "size": bytes.len(), "contentType": ct })
                        })
                        .collect();
                    Ok(HostOpResponse::Json(json!({ "items": items })))
                }
                HostOpRequest::SecretGet { name } => {
                    grant.check_binding("SECRETS")?;
                    let val = self
                        .secrets
                        .lock()
                        .get(&(grant.spec().project_id.clone(), name))
                        .cloned();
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
                        Some(h) => Ok(HostOpResponse::Http(h(
                            &target_worker,
                            target_version,
                            &request,
                        )?)),
                        None => Err(EngineError::HostOpError(format!(
                            "no invoke handler registered for {target_worker}@{target_version}"
                        ))),
                    }
                }
                HostOpRequest::EvalDynamic { .. } => {
                    grant.check_binding("LOADER")?;
                    Err(EngineError::HostOpError(
                        "EvalDynamic not supported on MockHostOps".into(),
                    ))
                }
                HostOpRequest::Fetch { request, .. } => {
                    grant.consume_subrequest()?;
                    validate_outbound_url(&request.url)?;
                    let handler = self.fetch_handler.lock().clone();
                    match handler {
                        Some(h) => Ok(HostOpResponse::Http(h(&request)?)),
                        None => Ok(HostOpResponse::Http(HttpResponseData {
                            status: 200,
                            headers: vec![("content-type".into(), "text/plain".into())],
                            body: format!("mock-fetch:{}", request.url).into_bytes(),
                        })),
                    }
                }
                HostOpRequest::Cache { .. } => {
                    grant.check_binding("CACHE")?;
                    Ok(HostOpResponse::Ok)
                }
                HostOpRequest::Log { level, message } => {
                    self.logs.lock().push((level, message));
                    Ok(HostOpResponse::Ok)
                }
            }
        })
    }

    fn log(&self, _grant: &InvocationGrant, level: LogLevel, message: String) {
        self.logs.lock().push((level, message));
    }
}

/// Custom handler callback for [`MockEngine`].
pub type MockHandler = Arc<
    dyn Fn(&InvocationRequest, &Arc<dyn HostOps>) -> BoxFuture<'static, Result<HttpResponseData, EngineError>>
        + Send
        + Sync,
>;

/// V8-free mock [`JsEngine`] implementation proving the workspace compiles and tests without V8.
pub struct MockEngine {
    handler: Option<MockHandler>,
    invocations: AtomicU64,
    errors: AtomicU64,
}

impl Default for MockEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl MockEngine {
    pub fn new() -> Self {
        Self {
            handler: None,
            invocations: AtomicU64::new(0),
            errors: AtomicU64::new(0),
        }
    }

    pub fn with_handler(handler: MockHandler) -> Self {
        Self {
            handler: Some(handler),
            invocations: AtomicU64::new(0),
            errors: AtomicU64::new(0),
        }
    }
}

impl JsEngine for MockEngine {
    fn name(&self) -> &'static str {
        "mock"
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        host_ops: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        Box::pin(async move {
            self.invocations.fetch_add(1, Ordering::Relaxed);
            if req.cancel.is_cancelled() {
                req.grant.revoke("cancelled");
                self.errors.fetch_add(1, Ordering::Relaxed);
                return Err(EngineError::Cancelled);
            }
            let data = if let Some(handler) = &self.handler {
                match handler(&req, &host_ops).await {
                    Ok(d) => d,
                    Err(e) => {
                        req.grant.revoke("error");
                        self.errors.fetch_add(1, Ordering::Relaxed);
                        return Err(e);
                    }
                }
            } else {
                let body = serde_json::to_vec(&json!({
                    "engine": "mock",
                    "moduleId": req.module.id,
                    "entry": req.module.entry,
                    "method": req.request.method,
                    "url": req.request.url,
                }))
                .unwrap_or_default();
                HttpResponseData {
                    status: 200,
                    headers: vec![("content-type".into(), "application/json".into())],
                    body,
                }
            };

            let subrequests_used = req.grant.subrequests_used();
            req.grant.revoke("completed");
            let (tx, rx) = oneshot::channel();
            let _ = tx.send(Ok(InvocationStats {
                cpu_time_us: 1,
                wall_time_us: 1,
                context_cache_hit: true,
                subrequests_used,
                wait_until_count: 0,
            }));

            Ok(InvocationResponse {
                head: HttpResponseHead {
                    status: data.status,
                    headers: data.headers,
                },
                body: if data.body.is_empty() {
                    ResponseBody::Empty
                } else {
                    ResponseBody::Bytes(data.body)
                },
                completion: rx,
            })
        })
    }

    fn evict_module(&self, _module_id: &str, _version: Option<u64>) {}

    fn stats(&self) -> EngineStats {
        EngineStats {
            engine_name: "mock".to_string(),
            worker_threads: 1,
            total_invocations: self.invocations.load(Ordering::Relaxed),
            total_errors: self.errors.load(Ordering::Relaxed),
            context_cache_hits: self.invocations.load(Ordering::Relaxed),
            context_cache_misses: 0,
            cached_contexts: 0,
            ..Default::default()
        }
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{GrantSpec, ModuleGraph};

    #[tokio::test]
    async fn mock_engine_and_host_ops_roundtrip() {
        let engine = MockEngine::new();
        let host = MockHostOps::new();
        let module = Arc::new(ModuleGraph::single_esm(
            "demo",
            1,
            "index.mjs",
            "export default { fetch() { return new Response('ok'); } }",
        ));
        let req = InvocationRequest::new(module, HttpRequest::get("https://example.test/hello"));
        let grant = req.grant.clone();
        assert!(grant.is_active());

        let resp = engine.invoke(req, host.clone()).await.expect("invoke ok");
        let (head, body, stats) = resp.into_buffered().await.expect("buffered ok");
        assert_eq!(head.status, 200);
        let parsed: JsonValue = serde_json::from_slice(&body).expect("valid json");
        assert_eq!(parsed["engine"], "mock");
        assert_eq!(parsed["moduleId"], "demo");
        assert!(stats.context_cache_hit);
        assert!(!grant.is_active());

        // Revoked grant rejects subsequent HostOps
        let err = host
            .invoke(
                &grant,
                HostOpRequest::SecretGet {
                    name: "API_KEY".into(),
                },
            )
            .await
            .expect_err("must reject revoked grant");
        assert!(matches!(err, EngineError::CapabilityRevoked { .. }));
    }

    #[tokio::test]
    async fn host_ops_enforces_subrequest_budget_and_ssrf() {
        let host = MockHostOps::new();
        let grant = InvocationGrant::new(GrantSpec {
            max_subrequests: 1,
            ..GrantSpec::default()
        });
        let ok = host
            .invoke(
                &grant,
                HostOpRequest::Fetch {
                    request: HttpRequest::get("https://example.com/a"),
                    redirect_manual: true,
                },
            )
            .await;
        assert!(ok.is_ok());

        let exceeded = host
            .invoke(
                &grant,
                HostOpRequest::Fetch {
                    request: HttpRequest::get("https://example.com/b"),
                    redirect_manual: true,
                },
            )
            .await;
        assert!(matches!(exceeded, Err(EngineError::SubrequestLimitExceeded { limit: 1 })));

        let grant2 = InvocationGrant::for_project("p1", 10);
        let ssrf = host
            .invoke(
                &grant2,
                HostOpRequest::Fetch {
                    request: HttpRequest::get("http://100.64.0.1./meta"),
                    redirect_manual: true,
                },
            )
            .await;
        assert!(matches!(ssrf, Err(EngineError::SsrfBlocked { .. })));
    }
}
