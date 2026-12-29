use crate::{
    ContextPolicy, EngineError, HttpRequest, HttpResponseData, InvocationGrant, InvocationRequest,
    InvocationResponse, LogLevel, SqlMigration, SqlStatement,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

/// Dynamic module payload passed via [`HostOpRequest::EvalDynamic`] from a trusted system host
/// (such as `FactoryGate` inside `sys:platform`) into the native isolate loader.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DynamicModuleInput {
    Esm { source: String },
    Wasm { bytes_base64: String },
}

/// Boxed `Send` future alias used across engine and host traits.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Serializable request sent from a JS isolate to the host runtime.
///
/// Every variant is pure data (`Serialize + Deserialize`) with zero raw pointers so the
/// exact same protocol can run in-process now and over subprocess IPC later.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", content = "payload", rename_all = "snake_case")]
pub enum HostOpRequest {
    Cache {
        operation: String,
        url: String,
        response: Option<HttpResponseData>,
    },
    DbQuery {
        sql: String,
        #[serde(default)]
        params: Vec<serde_json::Value>,
        /// Optional explicit namespace override (strictly restricted to trusted `sys:*` grants).
        #[serde(default)]
        namespace: Option<String>,
    },
    DbBatch {
        statements: Vec<SqlStatement>,
        /// Optional explicit namespace override (strictly restricted to trusted `sys:*` grants).
        #[serde(default)]
        namespace: Option<String>,
    },
    DbMigrate {
        migrations: Vec<SqlMigration>,
        /// Optional explicit namespace override (strictly restricted to trusted `sys:*` grants).
        #[serde(default)]
        namespace: Option<String>,
    },
    StoreGet {
        bucket: Option<String>,
        key: String,
    },
    StorePut {
        bucket: Option<String>,
        key: String,
        body: Vec<u8>,
        content_type: Option<String>,
        #[serde(default)]
        if_match: Option<String>,
        #[serde(default)]
        if_none_match: Option<String>,
        #[serde(default)]
        cache_control: Option<String>,
    },
    StoreHead {
        bucket: Option<String>,
        key: String,
    },
    StoreDelete {
        bucket: Option<String>,
        key: String,
    },
    StoreList {
        bucket: Option<String>,
        prefix: String,
        limit: usize,
    },
    SecretGet {
        name: String,
    },
    InvokeWorker {
        target_worker: String,
        target_version: u64,
        request: HttpRequest,
    },
    /// Execute a dynamically composed multi-module isolate (used by `FactoryGate` `IWorkerLoader`).
    /// Strictly restricted to trusted `sys:*` roles holding the `"LOADER"` binding.
    EvalDynamic {
        worker_name: String,
        /// Selected by the trusted loader on every call, even if modules are cached.
        #[serde(default)]
        context_policy: ContextPolicy,
        entry: String,
        /// When `None`, executes from the host's warm dynamic module cache or returns `{ "cacheMiss": true }`.
        #[serde(default)]
        modules: Option<BTreeMap<String, DynamicModuleInput>>,
        #[serde(default)]
        static_env_json: Option<String>,
        #[serde(default)]
        props_json: Option<String>,
        #[serde(default)]
        project_id: Option<String>,
        #[serde(default)]
        db_namespace: Option<String>,
        #[serde(default)]
        db_read_only: bool,
        #[serde(default)]
        invoke_targets: Vec<String>,
        #[serde(default)]
        owner_project_id: Option<String>,
        #[serde(default)]
        allow_outbound_fetch: bool,
        request: HttpRequest,
    },
    Fetch {
        request: HttpRequest,
        /// Always enforced as manual redirect on the host to prevent SSRF redirect bypasses.
        redirect_manual: bool,
    },
    Log {
        level: LogLevel,
        message: String,
    },
}

/// Serializable response returned by the host runtime to a JS isolate.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum HostOpResponse {
    Json(serde_json::Value),
    Bytes(Option<Vec<u8>>),
    Http(HttpResponseData),
    Loaded {
        response: HttpResponseData,
        events: String,
    },
    Ok,
}

/// Host capability surface invoked by any [`JsEngine`] implementation.
pub trait HostOps: Send + Sync + 'static {
    fn invoke<'a>(
        &'a self,
        grant: &'a InvocationGrant,
        op: HostOpRequest,
    ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>>;

    fn log(&self, _grant: &InvocationGrant, _level: LogLevel, _message: String) {}
}

/// Runtime telemetry snapshot exposed by a [`JsEngine`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct EngineStats {
    pub engine_name: String,
    pub worker_threads: usize,
    pub total_invocations: u64,
    pub total_errors: u64,
    pub context_cache_hits: u64,
    pub context_cache_misses: u64,
    pub cached_contexts: usize,
    /// Calls waiting for the engine, including channel backpressure.
    pub queued_invocations: usize,
    pub peak_queued_invocations: usize,
    /// No live invocations on these lanes (I/O and waitUntil count as active).
    pub idle_lanes: usize,
    /// Sum of idle lane time while any call is queued, including incompatible lanes.
    pub idle_while_queued_us: u64,
    /// Sum of queued time over all calls, including calls cancelled before admission.
    pub queue_wait_us: u64,
    /// V8 accepted the cached compilation data for one ESM script.
    pub code_cache_hits: u64,
    pub code_cache_misses: u64,
    /// Bytes of serialized compilation data currently retained by all isolates.
    pub code_cache_bytes: usize,
    pub wasm_cache_hits: u64,
    pub wasm_cache_misses: u64,
    pub wasm_cache_evictions: u64,
    pub wasm_cache_entries: usize,
    /// Retained wire bytes only. Machine code and live instances are accounted for by process RSS.
    pub wasm_cache_wire_bytes: usize,
}

/// Abstract JavaScript execution engine.
///
/// The rest of the Mosetta runtime depends exclusively on this trait and never imports V8.
pub trait JsEngine: Send + Sync + 'static {
    fn name(&self) -> &'static str;

    fn invoke(
        &self,
        req: InvocationRequest,
        host_ops: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>>;

    fn evict_module(&self, module_id: &str, version: Option<u64>);

    /// Evict cached contexts and compiled artifacts only for a single `(system, owner)` of
    /// `module_id` (used by LRU/TTL and per-project invalidation when multiple projects share a
    /// wildcard `ModuleGraph` such as `prj:*:main`).
    fn evict_module_for_owner(
        &self,
        module_id: &str,
        version: Option<u64>,
        _system: bool,
        _owner: &str,
    ) {
        self.evict_module(module_id, version);
    }

    fn stats(&self) -> EngineStats;

    fn shutdown(&self) -> BoxFuture<'_, ()>;
}
