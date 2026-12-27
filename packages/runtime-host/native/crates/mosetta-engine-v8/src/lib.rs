//! Isolated V8 JavaScript execution engine for Mosetta runtime host.
//!
//! This is the ONLY crate in the workspace that depends on upstream `v8` (`denoland/rusty_v8`).
//! When built without the `v8` feature, [`V8Engine`] compiles cleanly as a stub returning
//! [`mosetta_host_api::EngineError::EngineUnavailable`], allowing the entire workspace to build
//! and run tests against [`mosetta_host_api::MockEngine`] without linking V8.

#[cfg(feature = "v8")]
mod bindings;
#[cfg(feature = "v8")]
mod crypto;
#[cfg(feature = "v8")]
mod encoding;
#[cfg(feature = "v8")]
mod limits;
#[cfg(feature = "v8")]
mod modules;
#[cfg(feature = "v8")]
mod platform;
#[cfg(feature = "v8")]
mod structured_clone;
#[cfg(feature = "v8")]
mod worker;

use mosetta_host_api::{
    BoxFuture, EngineError, EngineStats, HostOps, InvocationRequest, InvocationResponse, JsEngine,
};
use std::sync::Arc;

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

/// Multi-threaded upstream `denoland/rusty_v8` execution engine.
pub struct V8Engine {
    #[cfg(feature = "v8")]
    inner: worker::V8EngineInner,
    #[cfg(not(feature = "v8"))]
    config: V8EngineConfig,
}

impl V8Engine {
    pub fn new(config: V8EngineConfig) -> Result<Self, EngineError> {
        #[cfg(feature = "v8")]
        {
            Ok(Self {
                inner: worker::V8EngineInner::start(config)?,
            })
        }
        #[cfg(not(feature = "v8"))]
        {
            let _ = &config;
            Err(EngineError::EngineUnavailable(
                "mosetta-engine-v8 was compiled without the `v8` feature".to_string(),
            ))
        }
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
