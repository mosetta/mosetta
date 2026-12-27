use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Serializable error returned across the `JsEngine` and `HostOps` boundaries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Error)]
#[serde(tag = "code", content = "detail", rename_all = "snake_case")]
pub enum EngineError {
    #[error("CPU time limit exceeded ({used_ms} ms > {limit_ms} ms)")]
    CpuLimitExceeded { limit_ms: u64, used_ms: u64 },

    #[error("Startup CPU time limit exceeded ({limit_ms} ms)")]
    StartupCpuLimitExceeded { limit_ms: u64 },

    #[error("Memory limit exceeded ({limit_mb} MiB)")]
    MemoryLimitExceeded { limit_mb: usize },

    #[error("Wall-clock timeout exceeded ({limit_ms} ms)")]
    WallTimeoutExceeded { limit_ms: u64 },

    #[error("Outbound subrequest limit exceeded ({limit})")]
    SubrequestLimitExceeded { limit: u32 },

    #[error("Response body size limit exceeded ({actual_bytes} bytes > {limit_bytes} bytes)")]
    ResponseSizeLimitExceeded { limit_bytes: usize, actual_bytes: usize },

    #[error("Outbound request blocked by SSRF policy ({host}): {reason}")]
    SsrfBlocked { host: String, reason: String },

    #[error("Invocation capability revoked: {reason}")]
    CapabilityRevoked { reason: String },

    #[error("Invocation cancelled")]
    Cancelled,

    #[error("Module load error: {0}")]
    ModuleLoadError(String),

    #[error("JavaScript exception: {0}")]
    JsException(String),

    #[error("Host operation error: {0}")]
    HostOpError(String),

    #[error("Engine unavailable: {0}")]
    EngineUnavailable(String),

    #[error("Internal engine error: {0}")]
    Internal(String),
}

impl EngineError {
    /// Suggested HTTP status code when surfacing an engine error on an ingress boundary.
    pub fn http_status(&self) -> u16 {
        match self {
            Self::CpuLimitExceeded { .. }
            | Self::StartupCpuLimitExceeded { .. }
            | Self::MemoryLimitExceeded { .. }
            | Self::WallTimeoutExceeded { .. }
            | Self::SubrequestLimitExceeded { .. } => 546,
            Self::ResponseSizeLimitExceeded { .. } => 502,
            Self::SsrfBlocked { .. } | Self::CapabilityRevoked { .. } => 403,
            Self::Cancelled => 499,
            Self::EngineUnavailable(_) => 503,
            Self::ModuleLoadError(_)
            | Self::JsException(_)
            | Self::HostOpError(_)
            | Self::Internal(_) => 500,
        }
    }
}
