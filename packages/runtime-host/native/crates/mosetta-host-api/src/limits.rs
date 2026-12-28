use serde::{Deserialize, Serialize};

/// Host-selected JS state lifetime. Isolated calls may reuse compiled code, but
/// never a live module instance, global object, or modified prototype.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContextPolicy {
    #[default]
    Reusable,
    Isolated,
}

/// Resource limits enforced on every JS module evaluation and request invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExecutionLimits {
    /// Reuse is permitted only when the engine also permits it.
    #[serde(default)]
    pub context_policy: ContextPolicy,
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
            context_policy: ContextPolicy::default(),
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{HostOpRequest, HttpRequest};
    use serde_json::json;

    #[test]
    fn context_policy_is_explicit_and_compatible_with_older_invocations() {
        let mut limits = serde_json::to_value(ExecutionLimits::default()).unwrap();
        limits.as_object_mut().unwrap().remove("context_policy");
        let mut call = json!({
            "op": "eval_dynamic",
            "payload": {
                "worker_name": "module",
                "entry": "index.js",
                "request": HttpRequest::get("https://site.invalid/"),
            }
        });
        for policy in [ContextPolicy::Reusable, ContextPolicy::Isolated] {
            if policy == ContextPolicy::Isolated {
                limits["context_policy"] = json!("isolated");
                call["payload"]["context_policy"] = json!("isolated");
            }
            let parsed: ExecutionLimits = serde_json::from_value(limits.clone()).unwrap();
            assert_eq!(parsed.context_policy, policy);
            let parsed: HostOpRequest = serde_json::from_value(call.clone()).unwrap();
            assert!(
                matches!(parsed, HostOpRequest::EvalDynamic { context_policy, .. } if context_policy == policy)
            );
        }
        for invalid in [json!("unknown"), json!(false), json!(null)] {
            limits["context_policy"] = invalid.clone();
            call["payload"]["context_policy"] = invalid;
            assert!(serde_json::from_value::<ExecutionLimits>(limits.clone()).is_err());
            assert!(serde_json::from_value::<HostOpRequest>(call.clone()).is_err());
        }
    }
}
