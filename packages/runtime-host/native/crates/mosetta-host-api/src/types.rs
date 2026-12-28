use crate::{EngineError, ExecutionLimits, InvocationGrant, ModuleGraph, Priority};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

/// Single HTTP header key/value pair (preserves repeated headers such as `Set-Cookie`).
pub type HeaderPair = (String, String);

/// Serializable HTTP request passed into a JS worker or outbound `fetch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<HeaderPair>,
    pub body: Vec<u8>,
}

impl HttpRequest {
    pub fn get(url: impl Into<String>) -> Self {
        Self {
            method: "GET".to_string(),
            url: url.into(),
            headers: Vec::new(),
            body: Vec::new(),
        }
    }

    pub fn post(url: impl Into<String>, body: impl Into<Vec<u8>>) -> Self {
        Self {
            method: "POST".to_string(),
            url: url.into(),
            headers: Vec::new(),
            body: body.into(),
        }
    }

    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Serializable HTTP response head (status + headers).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HttpResponseHead {
    pub status: u16,
    pub headers: Vec<HeaderPair>,
}

impl HttpResponseHead {
    pub fn ok() -> Self {
        Self {
            status: 200,
            headers: Vec::new(),
        }
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub fn headers_all(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
            .collect()
    }
}

/// Serializable complete HTTP response payload (for HostOps and buffered responses).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HttpResponseData {
    pub status: u16,
    pub headers: Vec<HeaderPair>,
    pub body: Vec<u8>,
}

/// Streaming body handle with cancellation propagation to the underlying isolate.
pub struct BodyStream {
    rx: mpsc::Receiver<Result<Vec<u8>, EngineError>>,
    cancel: CancellationToken,
}

impl BodyStream {
    pub fn new(
        rx: mpsc::Receiver<Result<Vec<u8>, EngineError>>,
        cancel: CancellationToken,
    ) -> Self {
        Self { rx, cancel }
    }

    pub async fn next_chunk(&mut self) -> Option<Result<Vec<u8>, EngineError>> {
        self.rx.recv().await
    }

    /// Explicitly cancel reading the response stream and signal the producer isolate.
    pub fn cancel(mut self) {
        self.cancel.cancel();
        self.rx.close();
    }
}

impl Drop for BodyStream {
    fn drop(&mut self) {
        // Closing the receiver before EOF signals cancellation if the stream was not drained.
        if !self.rx.is_closed() {
            self.cancel.cancel();
        }
    }
}

impl std::fmt::Debug for BodyStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BodyStream").finish_non_exhaustive()
    }
}

/// Response body returned by [`crate::JsEngine::invoke`].
#[derive(Debug)]
pub enum ResponseBody {
    Empty,
    Bytes(Vec<u8>),
    Stream(BodyStream),
}

impl ResponseBody {
    /// Collect all chunks into a contiguous buffer.
    pub async fn collect_bytes(self) -> Result<Vec<u8>, EngineError> {
        match self {
            Self::Empty => Ok(Vec::new()),
            Self::Bytes(b) => Ok(b),
            Self::Stream(mut stream) => {
                let mut out = Vec::new();
                while let Some(chunk) = stream.next_chunk().await {
                    out.extend_from_slice(&chunk?);
                }
                Ok(out)
            }
        }
    }

    pub async fn collect_text(self) -> Result<String, EngineError> {
        let bytes = self.collect_bytes().await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
}

/// Complete HTTP response returned from an invocation.
#[derive(Debug)]
pub struct HttpResponse {
    pub head: HttpResponseHead,
    pub body: ResponseBody,
}

/// Serializable streaming frame for future subprocess IPC transport.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "frame", content = "payload", rename_all = "snake_case")]
pub enum ResponseFrame {
    Head(HttpResponseHead),
    Chunk(Vec<u8>),
    End(InvocationStats),
    Error(EngineError),
}

/// Execution telemetry for one invocation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct InvocationStats {
    pub cpu_time_us: u64,
    pub wall_time_us: u64,
    pub context_cache_hit: bool,
    pub subrequests_used: u32,
    pub wait_until_count: u32,
}

/// Complete input to [`crate::JsEngine::invoke`].
pub struct InvocationRequest {
    pub module: Arc<ModuleGraph>,
    pub request: HttpRequest,
    pub grant: Arc<InvocationGrant>,
    pub limits: ExecutionLimits,
    pub cancel: CancellationToken,
    pub priority: Priority,
    /// Optional JSON-serialized static `env` properties merged into `env` on dispatch.
    pub static_env_json: Option<String>,
    /// Optional JSON-serialized `ctx.props` object injected per invocation.
    pub props_json: Option<String>,
}

impl InvocationRequest {
    pub fn new(module: Arc<ModuleGraph>, request: HttpRequest) -> Self {
        let limits = ExecutionLimits::default();
        let grant = InvocationGrant::new(crate::GrantSpec {
            allowed_bindings: module.bindings.clone(),
            max_subrequests: limits.max_subrequests,
            ..Default::default()
        });
        Self {
            module,
            request,
            grant,
            limits,
            cancel: CancellationToken::new(),
            priority: Priority::Normal,
            static_env_json: None,
            props_json: None,
        }
    }

    pub fn with_grant(mut self, grant: Arc<InvocationGrant>) -> Self {
        self.grant = grant;
        self
    }

    pub fn with_limits(mut self, limits: ExecutionLimits) -> Self {
        self.limits = limits;
        self
    }

    pub fn with_cancel(mut self, cancel: CancellationToken) -> Self {
        self.cancel = cancel;
        self
    }

    pub fn with_priority(mut self, priority: Priority) -> Self {
        self.priority = priority;
        self
    }

    pub fn with_static_env_json(mut self, json: Option<String>) -> Self {
        self.static_env_json = json;
        self
    }

    pub fn with_props_json(mut self, json: Option<String>) -> Self {
        self.props_json = json;
        self
    }
}

/// Result of [`crate::JsEngine::invoke`]: response head/body plus an async completion handle
/// that resolves once the response body and all `ctx.waitUntil` tasks have settled.
pub struct InvocationResponse {
    pub head: HttpResponseHead,
    pub body: ResponseBody,
    pub completion: oneshot::Receiver<Result<InvocationStats, EngineError>>,
}

impl InvocationResponse {
    pub async fn into_buffered(self) -> Result<(HttpResponseHead, Vec<u8>, InvocationStats), EngineError> {
        let bytes = self.body.collect_bytes().await?;
        let stats = match self.completion.await {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => return Err(e),
            Err(_) => InvocationStats::default(),
        };
        Ok((self.head, bytes, stats))
    }
}

/// Console log severity emitted by a worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Debug,
    Log,
    Info,
    Warn,
    Error,
}

/// Single parameterized SQL statement for `db.batch`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SqlStatement {
    pub sql: String,
    #[serde(default)]
    pub params: Vec<serde_json::Value>,
}

/// Single SQL schema migration entry for `db.migrate` (matches Layer 2 `IMigration`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlMigration {
    #[serde(alias = "id")]
    pub name: String,
    pub sql: String,
}
