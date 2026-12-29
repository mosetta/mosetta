//! Pure, serializable host/engine boundary for Mosetta runtime host.
//!
//! This crate intentionally has **zero** dependency on V8 or any specific JS engine.
//! All payloads crossing the [`JsEngine`] and [`HostOps`] boundaries are `Serialize + Deserialize`
//! with no raw pointers, enabling both in-process execution and future subprocess IPC.

pub mod accounting;
pub mod error;
pub mod grant;
pub mod limits;
pub mod mock;
pub mod module;
pub mod priority;
pub mod ssrf;
pub mod traits;
pub mod types;

pub use accounting::{
    CacheOpUsage, CpuTurnKind, ExecutorKind, FetchOpUsage, ResourceUsageSink, SqlOpOutcome,
    SqlOpUsage, StorageOpUsage,
};
pub use error::EngineError;
pub use grant::{CallScope, CollectorRead, Delegations, GrantSpec, InvocationGrant};
pub use limits::{ContextPolicy, ExecutionLimits};
pub use mock::{MockEngine, MockHandler, MockHostOps};
pub use module::{ModuleEntry, ModuleFormat, ModuleGraph};
pub use priority::{
    AgingConfig, AgingPriorityQueue, Priority, PriorityPermit, PrioritySemaphore,
    PrioritySemaphoreClosed, QueuedItem,
};
pub use ssrf::{ValidatedUrl, is_blocked_host, is_blocked_ip, validate_outbound_url, validate_resolved_ips};
pub use traits::{BoxFuture, DynamicModuleInput, EngineStats, HostOpRequest, HostOpResponse, HostOps, JsEngine};
pub use types::{
    BodyStream, HeaderPair, HttpRequest, HttpResponse, HttpResponseData, HttpResponseHead,
    InvocationRequest, InvocationResponse, InvocationStats, LogLevel, ResponseBody, ResponseFrame,
    SqlMigration, SqlStatement,
};
