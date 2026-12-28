//! Isolated V8 JavaScript execution engine for Mosetta runtime host.
//!
//! This is the ONLY crate in the workspace that depends on upstream `v8` (`denoland/rusty_v8`).
//! When built without the `v8` feature, [`V8Engine`] compiles cleanly as a stub returning
//! [`mosetta_host_api::EngineError::EngineUnavailable`], allowing the entire workspace to build
//! and run tests against [`mosetta_host_api::MockEngine`] without linking V8.

#[cfg(feature = "v8")]
mod bindings;
#[cfg(feature = "v8")]
mod code_cache;
#[cfg(feature = "v8")]
mod crypto;
#[cfg(feature = "v8")]
mod encoding;
#[cfg(feature = "v8")]
mod fair_pool;
#[cfg(feature = "v8")]
mod fair_queue;
#[cfg(feature = "v8")]
mod host_budget;
#[cfg(feature = "v8")]
mod native_resources;
#[cfg(feature = "v8")]
mod limits;
#[cfg(feature = "v8")]
mod load;
#[cfg(feature = "v8")]
mod modules;
#[cfg(feature = "v8")]
mod platform;
#[cfg(feature = "v8")]
mod structured_clone;
#[cfg(feature = "v8")]
mod wasm_cache;
#[cfg(feature = "v8")]
mod worker;

#[cfg(feature = "v8")]
pub use fair_queue::{
    DEFAULT_WEIGHT, FairQueueConfig, FairQueueError, MAX_WEIGHT, MIN_WEIGHT,
};
use mosetta_host_api::{
    BoxFuture, EngineError, EngineStats, HostOps, InvocationRequest, InvocationResponse, JsEngine,
};
use std::sync::Arc;

/// Test-only heap sample after an explicit collection. Never enabled by default.
#[cfg(feature = "heap-diagnostics")]
#[derive(Debug, Clone, Copy)]
pub struct HeapSample {
    pub isolate_id: u64,
    pub native_contexts: usize,
    pub used_bytes: usize,
    pub decoders: usize,
    pub codecs: usize,
    pub crypto_keys: usize,
    pub native_handle_bytes: usize,
}

/// Configuration for [`V8Engine`].
#[derive(Debug, Clone)]
pub struct V8EngineConfig {
    /// Number of dedicated OS worker threads (each owning an isolated V8 isolate + context cache).
    pub worker_threads: usize,
    /// Maximum number of warm cached V8 contexts retained per worker thread (LRU eviction).
    pub max_cached_contexts_per_thread: usize,
    /// Maximum number of concurrent I/O-multiplexed invocations per worker thread for the same
    /// project (keeps SQL Group Commit batches dense on 4-6 vCPU hosts without multiplying V8
    /// isolates or RSS).
    pub max_concurrent_per_thread: usize,
}

impl Default for V8EngineConfig {
    fn default() -> Self {
        Self {
            worker_threads: 2,
            max_cached_contexts_per_thread: 32,
            max_concurrent_per_thread: 8,
        }
    }
}

/// Deployment policy. The host owns classification and grants; the engine only schedules them.
#[derive(Debug, Clone, Copy, Default)]
pub struct V8EngineOptions {
    /// None keeps the even split. A positive count pins that many lanes to host work.
    /// Zero shares all but one anchor lane per class, so nested calls can make progress.
    pub system_threads: Option<usize>,
    /// Create a new JS realm for every invocation, including overlapping calls and waitUntil.
    pub fresh_context: bool,
    /// Retain process-local V8 compilation data only, never instances or invocation state.
    pub code_cache: bool,
}

/// Multi-threaded upstream `denoland/rusty_v8` execution engine.
pub struct V8Engine {
    #[cfg(feature = "v8")]
    inner: worker::V8EngineInner,
    #[cfg(not(feature = "v8"))]
    config: V8EngineConfig,
}

impl V8Engine {
    pub fn new(config: V8EngineConfig) -> Result<Self, EngineError> {
        Self::with_options(config, V8EngineOptions::default())
    }

    pub fn with_options(
        config: V8EngineConfig,
        options: V8EngineOptions,
    ) -> Result<Self, EngineError> {
        #[cfg(feature = "v8")]
        {
            Ok(Self {
                inner: worker::V8EngineInner::start(config, options)?,
            })
        }
        #[cfg(not(feature = "v8"))]
        {
            let _ = (config, options);
            Err(EngineError::EngineUnavailable(
                "mosetta-engine-v8 was compiled without the `v8` feature".to_string(),
            ))
        }
    }

    /// Opt-in constructor enabling experimental weighted CPU fair scheduling
    /// across the fixed project-lane partition.
    ///
    /// Rejects dynamic shared-lane mode (`options.system_threads == Some(0)`).
    #[cfg(feature = "v8")]
    pub fn with_fair_scheduling(
        config: V8EngineConfig,
        options: V8EngineOptions,
        fair_config: FairQueueConfig,
    ) -> Result<Self, EngineError> {
        Ok(Self {
            inner: worker::V8EngineInner::start_with_fair(config, options, Some(fair_config))?,
        })
    }

    /// Update the trusted host CPU scheduling weight for a canonical initiator
    /// project ID without restarting the engine. No-op validation when fair
    /// scheduling is disabled still rejects invalid IDs/weights.
    #[cfg(feature = "v8")]
    pub fn set_project_weight(
        &self,
        project_id: &str,
        weight: u32,
    ) -> Result<(), FairQueueError> {
        self.inner.set_project_weight(project_id, weight)
    }

    /// Reset a project's CPU scheduling weight back to [`DEFAULT_WEIGHT`] (`1`).
    #[cfg(feature = "v8")]
    pub fn reset_project_weight(&self, project_id: &str) {
        self.inner.reset_project_weight(project_id);
    }

    /// For a quiescent one-lane test engine. No production requests trigger a forced GC.
    #[cfg(feature = "heap-diagnostics")]
    pub async fn sample_heap(&self) -> Option<HeapSample> {
        self.inner.sample_heap().await
    }

    pub fn is_v8_enabled() -> bool {
        cfg!(feature = "v8")
    }
}

impl JsEngine for V8Engine {
    fn name(&self) -> &'static str {
        #[cfg(feature = "v8")]
        {
            self.inner.name()
        }
        #[cfg(not(feature = "v8"))]
        {
            "v8-disabled"
        }
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        host_ops: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        #[cfg(feature = "v8")]
        {
            self.inner.invoke(req, host_ops)
        }
        #[cfg(not(feature = "v8"))]
        {
            let _ = (req, host_ops);
            Box::pin(async {
                Err(EngineError::EngineUnavailable(
                    "mosetta-engine-v8 was compiled without the `v8` feature".to_string(),
                ))
            })
        }
    }

    fn evict_module(&self, module_id: &str, version: Option<u64>) {
        #[cfg(feature = "v8")]
        {
            self.inner.evict_module(module_id, version);
        }
        #[cfg(not(feature = "v8"))]
        {
            let _ = (module_id, version);
        }
    }

    fn evict_module_for_owner(
        &self,
        module_id: &str,
        version: Option<u64>,
        system: bool,
        owner: &str,
    ) {
        #[cfg(feature = "v8")]
        {
            self.inner
                .evict_module_for_owner(module_id, version, system, owner);
        }
        #[cfg(not(feature = "v8"))]
        {
            let _ = (module_id, version, system, owner);
        }
    }

    fn stats(&self) -> EngineStats {
        #[cfg(feature = "v8")]
        {
            self.inner.stats()
        }
        #[cfg(not(feature = "v8"))]
        {
            EngineStats {
                engine_name: "v8-disabled".to_string(),
                worker_threads: self.config.worker_threads,
                ..EngineStats::default()
            }
        }
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        #[cfg(feature = "v8")]
        {
            self.inner.shutdown()
        }
        #[cfg(not(feature = "v8"))]
        {
            Box::pin(async {})
        }
    }
}
