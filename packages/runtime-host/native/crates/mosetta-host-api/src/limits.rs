use serde::{Deserialize, Serialize};

/// Resource limits enforced on every JS module evaluation and request invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExecutionLimits {
    /// Maximum thread CPU time allowed while evaluating module startup code (milliseconds).
    pub startup_cpu_ms: u64,
    /// Maximum thread CPU time allowed for a single request invocation (milliseconds).
    pub request_cpu_ms: u64,
    /// Maximum wall-clock duration for a single invocation including async waits (milliseconds).
    pub wall_timeout_ms: u64,
    /// Initial V8 heap size hint (MiB).
    pub heap_initial_mb: usize,
    /// Maximum V8 heap size before OOM termination (MiB).
    pub heap_max_mb: usize,
    /// Maximum external ArrayBuffer allocation budget per isolate (MiB).
    pub max_array_buffer_mb: usize,
    /// Maximum number of outbound `fetch()` subrequests per invocation.
    pub max_subrequests: u32,
    /// Maximum buffered response body size when collecting non-streaming responses (bytes).
    pub max_response_bytes: usize,
}

impl Default for ExecutionLimits {
    fn default() -> Self {
        Self {
            startup_cpu_ms: 500,
            request_cpu_ms: 500,
            wall_timeout_ms: 5_000,
            heap_initial_mb: 8,
            heap_max_mb: 128,
            max_array_buffer_mb: 64,
            max_subrequests: 50,
            max_response_bytes: 32 * 1024 * 1024,
        }
    }
}
