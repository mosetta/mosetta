use mosetta_host_api::EngineError;
use thiserror::Error;

/// Errors returned by [`crate::Orchestrator`].
#[derive(Debug, Clone, Error)]
pub enum OrchestratorError {
    #[error("project '{project_id}' exceeded fair concurrency/queue cap")]
    FairLimitExceeded {
        project_id: String,
        retry_after_secs: u64,
    },

    #[error("pool '{pool}' queue wait timed out after {waited_ms} ms")]
    QueueTimeout {
        pool: &'static str,
        waited_ms: u64,
        retry_after_secs: u64,
    },

    #[error("orchestrator is shutting down")]
    ShuttingDown,

    #[error(transparent)]
    Engine(#[from] EngineError),
}

impl OrchestratorError {
    /// HTTP status code to surface on the ingress boundary.
    pub fn http_status(&self) -> u16 {
        match self {
            Self::FairLimitExceeded { .. } => 429,
            Self::QueueTimeout { .. } | Self::ShuttingDown => 503,
            Self::Engine(e) => e.http_status(),
        }
    }

    pub fn retry_after_secs(&self) -> Option<u64> {
        match self {
            Self::FairLimitExceeded {
                retry_after_secs, ..
            }
            | Self::QueueTimeout {
                retry_after_secs, ..
            } => Some(*retry_after_secs),
            _ => None,
        }
    }
}
