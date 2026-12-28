use crate::bindings::{
    ActiveInvocation, ContextState, LoopCommand, RuntimeCallbacks, install_web_api,
    make_uint8_array,
};
use crate::code_cache::{CacheMetrics, CodeCache};
use crate::host_budget::{HostBudget, PreparedReply, Reservation};
use crate::limits::{
    IsolateLimitState, LaneWatchdog, NearHeapLimitContext, TerminationReason,
    make_bounded_allocator, near_heap_limit_callback,
};
use crate::load::{LaneTicket, PoolLoad};
use crate::modules::{ModuleRegistry, dynamic_import_callback, format_tc_error, load_entrypoint};
use crate::platform::ensure_v8_initialized;
use crate::wasm_cache::{WasmCache, WasmScope};
use crate::{V8EngineConfig, V8EngineOptions};
use mosetta_host_api::{
    AgingConfig, AgingPriorityQueue, BodyStream, BoxFuture, ContextPolicy, CpuTurnKind,
    EngineError, EngineStats, ExecutionLimits, HostOps, HttpResponseHead, InvocationGrant,
    InvocationRequest, InvocationResponse, InvocationStats, JsEngine, Priority, ResponseBody,
};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::collections::{HashMap, VecDeque};
use std::ffi::c_void;
use std::hash::{Hash, Hasher};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};
use tokio::task::AbortHandle;
use tokio_util::sync::CancellationToken;

enum WorkerMessage {
    Invoke(Box<PendingInvoke>),
    Evict {
        module_id: String,
        version: Option<u64>,
    },
    #[cfg(feature = "heap-diagnostics")]
    Sample(oneshot::Sender<Option<crate::HeapSample>>),
    Shutdown,
}

struct PendingInvoke {
    req: InvocationRequest,
    submitted: Instant,
    ticket: LaneTicket,
    deadline: Instant,
    host_ops: Arc<dyn HostOps>,
    reply: oneshot::Sender<Result<InvocationResponse, EngineError>>,
}

type ActiveProject = Arc<Mutex<Option<(bool, String)>>>;

struct WorkerLane {
    tx: mpsc::Sender<WorkerMessage>,
    in_flight: Arc<AtomicUsize>,
    active_project: ActiveProject,
}

/// Separate realms when host authority changes, without keeping any live grant in the
/// context cache. The digest is only a reuse key. Every HostOp still needs the live grant.
fn authority_key(grant: &InvocationGrant) -> [u8; 32] {
    let spec = grant.spec();
    let scope = grant.scope();
    let mut hash = Sha256::new();
    // The same system module can serve several admission quotas. A storage
    // capability, unlike a scheduling quota, changes its authority boundary.
    let cache_enabled = spec.allowed_bindings.iter().any(|name| name == "CACHE");
    let quota = if scope.system && !cache_enabled {
        None
    } else {
        scope.quota.as_deref()
    };
    serde_json::to_writer(
        &mut hash,
        &(
            &spec.project_id,
            &spec.db_namespace,
            &spec.default_bucket,
            &spec.allowed_bindings,
            spec.allow_outbound_fetch,
            spec.max_subrequests,
            scope.system,
            scope.builder,
            quota,
            scope.delegations.as_ref(),
            scope.cache_scope.as_deref(),
        ),
    )
    .expect("serializing access scope into an in-memory digest");
    hash.finalize().into()
}

/// Both the LRU and every active invocation hold this lease. The last lease releases all
/// strong module handles, even if the cached version was replaced during a dynamic import.
struct CachedContext {
    registry: Rc<ModuleRegistry>,
    callbacks: RuntimeCallbacks,
    authority: [u8; 32],
    reusable: Cell<bool>,
    context: v8::Global<v8::Context>,
    state: Rc<ContextState>,
}

struct ManagedIsolate {
    #[cfg(feature = "heap-diagnostics")]
    isolate_id: u64,
    contexts: VecDeque<Rc<CachedContext>>,
    isolate: v8::OwnedIsolate,
    limit_state: Arc<IsolateLimitState>,
    _near_heap_ctx: Box<NearHeapLimitContext>,
    heap_max_mb: usize,
    max_array_buffer_mb: usize,
    max_cached_contexts: usize,
    eviction_epoch: u64,
}

impl ManagedIsolate {
    fn create(
        heap_initial_mb: usize,
        heap_max_mb: usize,
        max_array_buffer_mb: usize,
        max_cached_contexts: usize,
        code_cache: Option<Arc<CacheMetrics>>,
    ) -> Self {
        let limit_state = IsolateLimitState::new(heap_max_mb, max_array_buffer_mb);
        let allocator = make_bounded_allocator(limit_state.clone());
        let params = v8::CreateParams::default()
            .heap_limits(
                heap_initial_mb.saturating_mul(1024 * 1024),
                heap_max_mb.saturating_mul(1024 * 1024),
            )
            .array_buffer_allocator(allocator);
        let mut isolate = v8::Isolate::new(params);
        if let Some(metrics) = code_cache {
            isolate.set_slot(Rc::new(CodeCache::new(metrics)));
        }
        isolate.set_microtasks_policy(v8::MicrotasksPolicy::Explicit);
        isolate.set_host_import_module_dynamically_callback(dynamic_import_callback);

        let near_heap_ctx = Box::new(NearHeapLimitContext {
            state: limit_state.clone(),
            handle: isolate.thread_safe_handle(),
        });
        let raw_ctx_ptr = &*near_heap_ctx as *const NearHeapLimitContext as *mut c_void;
        isolate.add_near_heap_limit_callback(near_heap_limit_callback, raw_ctx_ptr);

        #[cfg(feature = "heap-diagnostics")]
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        Self {
            #[cfg(feature = "heap-diagnostics")]
            isolate_id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
            isolate,
            limit_state,
            _near_heap_ctx: near_heap_ctx,
            contexts: VecDeque::new(),
            heap_max_mb,
            max_array_buffer_mb,
            max_cached_contexts,
            eviction_epoch: 0,
        }
    }

    fn matches_memory_limits(&self, limits: &ExecutionLimits) -> bool {
        self.heap_max_mb == limits.heap_max_mb
            && self.max_array_buffer_mb == limits.max_array_buffer_mb
    }

    fn evict(&mut self, module_id: &str, version: Option<u64>) -> usize {
        let before = self.contexts.len();
        self.contexts.retain(|c| {
            let graph = &c.registry.graph;
            graph.id != module_id || version.is_some_and(|v| graph.version != v)
        });
        before - self.contexts.len()
    }

    fn find_cached(
        &mut self,
        req: &InvocationRequest,
        authority: [u8; 32],
    ) -> Option<Rc<CachedContext>> {
        let pos = self.contexts.iter().position(|entry| {
            entry.reusable.get()
                && entry.authority == authority
                && (Arc::ptr_eq(&entry.registry.graph, &req.module)
                    || entry.registry.graph == req.module)
        })?;
        let entry = self.contexts.remove(pos)?;
        self.contexts.push_back(entry.clone());
        Some(entry)
    }

    fn insert_cached(&mut self, context: Rc<CachedContext>, metrics: &SharedEngineMetrics) {
        if self.max_cached_contexts == 0 {
            return;
        }
        if self.contexts.len() == self.max_cached_contexts {
            self.contexts.pop_front();
        } else {
            metrics.cached_contexts.fetch_add(1, Ordering::Relaxed);
        }
        self.contexts.push_back(context);
    }

    fn prune_invalid(&mut self, metrics: &SharedEngineMetrics) {
        let before = self.contexts.len();
        self.contexts.retain(|entry| entry.reusable.get());
        if self.contexts.len() < before {
            metrics
                .cached_contexts
                .fetch_sub(before - self.contexts.len(), Ordering::Relaxed);
        }
    }
}

struct SharedEngineMetrics {
    total_invocations: AtomicU64,
    total_errors: AtomicU64,
    context_cache_hits: AtomicU64,
    context_cache_misses: AtomicU64,
    cached_contexts: AtomicUsize,
    eviction_epoch: AtomicU64,
    code: Arc<CacheMetrics>,
    wasm: Arc<WasmCache>,
    load: Arc<Mutex<PoolLoad>>,
}

/// Multi-threaded upstream `denoland/rusty_v8` execution engine implementing [`JsEngine`].
pub struct V8EngineInner {
    lanes: Vec<WorkerLane>,
    max_concurrent_per_thread: usize,
    metrics: Arc<SharedEngineMetrics>,
    system_threads: Option<usize>,
}

impl V8EngineInner {
    pub fn start(config: V8EngineConfig, options: V8EngineOptions) -> Result<Self, EngineError> {
        let platform = ensure_v8_initialized();
        let worker_threads = config.worker_threads.max(1);
        if options
            .system_threads
            .is_some_and(|count| count >= worker_threads)
        {
            return Err(EngineError::EngineUnavailable(
                "the fixed V8 split must leave at least one project lane".into(),
            ));
        }
        let max_cached = if options.fresh_context {
            0
        } else {
            config.max_cached_contexts_per_thread.max(1)
        };
        let max_concurrent = config.max_concurrent_per_thread.max(1);
        let metrics = Arc::new(SharedEngineMetrics {
            total_invocations: AtomicU64::new(0),
            total_errors: AtomicU64::new(0),
            context_cache_hits: AtomicU64::new(0),
            context_cache_misses: AtomicU64::new(0),
            cached_contexts: AtomicUsize::new(0),
            eviction_epoch: AtomicU64::new(0),
            code: Arc::default(),
            wasm: Arc::default(),
            load: Arc::new(Mutex::new(PoolLoad::new(worker_threads))),
        });

        let mut lanes = Vec::with_capacity(worker_threads);
        for idx in 0..worker_threads {
            let (tx, rx) = mpsc::channel::<WorkerMessage>(512);
            let in_flight = Arc::new(AtomicUsize::new(0));
            let active_project = Arc::new(Mutex::new(None));
            let in_flight_bg = in_flight.clone();
            let active_project_bg = active_project.clone();
            let metrics_bg = metrics.clone();
            let platform_bg = platform.clone();
            let watchdog = LaneWatchdog::spawn(idx).map_err(|e| {
                EngineError::EngineUnavailable(format!("V8 watchdog unavailable: {e}"))
            })?;
            std::thread::Builder::new()
                .name(format!("mosetta-v8-{idx}"))
                .spawn(move || {
                    worker_thread_main(
                        watchdog,
                        rx,
                        in_flight_bg,
                        active_project_bg,
                        metrics_bg,
                        max_cached,
                        options.code_cache,
                        max_concurrent,
                        platform_bg,
                    );
                })
                .map_err(|e| EngineError::Internal(format!("Failed to spawn V8 thread: {e}")))?;
            lanes.push(WorkerLane {
                tx,
                in_flight,
                active_project,
            });
        }

        Ok(Self {
            lanes,
            max_concurrent_per_thread: max_concurrent,
            metrics,
            system_threads: options.system_threads,
        })
    }

    #[cfg(feature = "heap-diagnostics")]
    pub async fn sample_heap(&self) -> Option<crate::HeapSample> {
        let (tx, rx) = oneshot::channel();
        self.lanes[0]
            .tx
            .send(WorkerMessage::Sample(tx))
            .await
            .ok()?;
        rx.await.ok()?
    }

    fn select_lane(&self, module_id: &str, grant: &InvocationGrant) -> usize {
        let n = self.lanes.len();
        let system = grant.is_system();
        let dynamic = self.system_threads == Some(0);
        let project_id = &grant.spec().project_id;
        let (start, count) = lane_range(n, self.system_threads, system);
        let mut h = std::collections::hash_map::DefaultHasher::new();
        module_id.hash(&mut h);
        let preferred = start + ((h.finish() as usize) % count);

        // 1. Fast path: preferred affinity lane is completely idle
        if self.lanes[preferred].in_flight.load(Ordering::Acquire) == 0 {
            return preferred;
        }

        // 2. Next best: any completely idle lane in this pool partition
        for offset in 1..count {
            let idx = start + ((preferred - start + offset) % count);
            if self.lanes[idx].in_flight.load(Ordering::Acquire) == 0 {
                return idx;
            }
        }

        // 3. Cooperative I/O multiplexing: pick the least-loaded lane already running the same
        //    project below `max_concurrent_per_thread` so tenants never share an active isolate
        //    while same-project I/O calls batch cleanly into SQL Group Commit.
        let mut best_same: Option<(usize, usize)> = None;
        for offset in 0..count {
            let idx = start + ((preferred - start + offset) % count);
            let load = self.lanes[idx].in_flight.load(Ordering::Acquire);
            if load >= self.max_concurrent_per_thread && !needs_continuation_slot(grant) {
                continue;
            }
            let same_proj = self.lanes[idx]
                .active_project
                .lock()
                .as_ref()
                .is_some_and(|(class, id)| *class == system && (system || id == project_id));
            if same_proj {
                match best_same {
                    None => best_same = Some((idx, load)),
                    Some((_, best_load)) if load < best_load => best_same = Some((idx, load)),
                    _ => {}
                }
            }
        }
        if let Some((idx, _)) = best_same {
            return idx;
        }

        // A continuation must never queue behind the suspended parent class. In shared
        // mode only the two anchors cannot have been borrowed by the other class.
        if dynamic && grant.is_nested() {
            return if system { 0 } else { n - 1 };
        }

        // 4. Fallback: overall least-loaded lane in this partition
        let mut best = preferred;
        let mut best_load = self.lanes[preferred].in_flight.load(Ordering::Acquire);
        for offset in 1..count {
            let idx = start + ((preferred - start + offset) % count);
            let load = self.lanes[idx].in_flight.load(Ordering::Acquire);
            if load < best_load {
                best = idx;
                best_load = load;
            }
        }
        best
    }
}

/// Fixed splits pin lanes. In shared mode the middle lanes can execute either class once
/// idle; a single dedicated lane on each side prevents cross-class circular queue waits.
fn lane_range(n: usize, system_threads: Option<usize>, system: bool) -> (usize, usize) {
    if n < 2 {
        return (0, 1);
    }
    match (system_threads.unwrap_or(n / 2), system) {
        (0, true) => (0, n - 1),
        (0, false) => (1, n - 1),
        (split, true) => (0, split),
        (split, false) => (split, n - split),
    }
}

impl JsEngine for V8EngineInner {
    fn name(&self) -> &'static str {
        "v8"
    }

    fn invoke(
        &self,
        req: InvocationRequest,
        host_ops: Arc<dyn HostOps>,
    ) -> BoxFuture<'_, Result<InvocationResponse, EngineError>> {
        Box::pin(async move {
            self.metrics
                .total_invocations
                .fetch_add(1, Ordering::Relaxed);
            let lane_idx = self.select_lane(&req.module.id, &req.grant);
            let lane = &self.lanes[lane_idx];
            let mut req = req;
            let submitted = Instant::now();
            let limit_ms = req.limits.wall_timeout_ms;
            let deadline = submitted
                .checked_add(Duration::from_millis(limit_ms))
                .map(|d| req.grant.deadline().map_or(d, |parent| parent.min(d)))
                .ok_or_else(|| EngineError::EngineUnavailable("invalid V8 deadline".into()))?;
            let grant = req.grant.clone();
            req.cancel = req.cancel.child_token();
            let cancelled = req.cancel.clone();
            // Dropping invoke before receiving the response must also stop V8/HostOps.
            // Once headers are delivered BodyStream and waitUntil own their lifetimes.
            let guard = cancelled.clone().drop_guard();
            let ticket = LaneTicket::enqueue(&self.metrics.load, lane_idx);
            let submit = async {
                let permit = lane.tx.reserve().await.map_err(|_| {
                    EngineError::EngineUnavailable("V8 worker thread stopped".into())
                })?;
                let (reply, reply_rx) = oneshot::channel();
                lane.in_flight.fetch_add(1, Ordering::AcqRel);
                permit.send(WorkerMessage::Invoke(Box::new(PendingInvoke {
                    req,
                    host_ops,
                    reply,
                    submitted,
                    deadline,
                    ticket,
                })));
                reply_rx
                    .await
                    .map_err(|_| EngineError::Internal("V8 worker dropped reply channel".into()))?
            };
            let result = tokio::select! {
                biased;
                response = submit => response,
                _ = cancelled.cancelled() => Err(EngineError::Cancelled),
                _ = tokio::time::sleep_until(deadline.into()) => Err(EngineError::WallTimeoutExceeded { limit_ms }),
            };
            if result.is_ok() {
                guard.disarm();
            } else {
                grant.revoke("V8 invocation stopped");
                self.metrics.total_errors.fetch_add(1, Ordering::Relaxed);
            }
            result
        })
    }

    fn evict_module(&self, module_id: &str, version: Option<u64>) {
        self.metrics.wasm.evict(module_id, version);
        for lane in &self.lanes {
            if lane
                .tx
                .try_send(WorkerMessage::Evict {
                    module_id: module_id.to_string(),
                    version,
                })
                .is_err()
            {
                // Invalidation must not disappear when the bounded channel is full.
                // Fall back to a coarse LRU reset before the next admission.
                self.metrics.eviction_epoch.fetch_add(1, Ordering::Release);
                break;
            }
        }
    }

    fn stats(&self) -> EngineStats {
        let mut stats = EngineStats {
            engine_name: "v8".to_string(),
            worker_threads: self.lanes.len(),
            total_invocations: self.metrics.total_invocations.load(Ordering::Relaxed),
            total_errors: self.metrics.total_errors.load(Ordering::Relaxed),
            context_cache_hits: self.metrics.context_cache_hits.load(Ordering::Relaxed),
            context_cache_misses: self.metrics.context_cache_misses.load(Ordering::Relaxed),
            cached_contexts: self.metrics.cached_contexts.load(Ordering::Relaxed),
            code_cache_hits: self.metrics.code.hits.load(Ordering::Relaxed),
            code_cache_misses: self.metrics.code.misses.load(Ordering::Relaxed),
            code_cache_bytes: self.metrics.code.bytes.load(Ordering::Relaxed),
            ..Default::default()
        };
        self.metrics.wasm.snapshot(&mut stats);
        self.metrics.load.lock().snapshot(&mut stats);
        stats
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            for lane in &self.lanes {
                let _ = lane.tx.send(WorkerMessage::Shutdown).await;
            }
            self.metrics.wasm.shutdown();
        })
    }
}

enum AsyncEvent {
    FireTimer {
        inv_id: u64,
        timer_id: u64,
    },
    HostOpDone {
        inv_id: u64,
        op_id: u64,
        result: Result<PreparedReply, EngineError>,
        reservation: Reservation,
    },
    StreamWriteDone {
        inv_id: u64,
        write_id: u64,
        ok: bool,
    },
    RequestCancelled(u64),
    StreamCancelled(u64),
}

struct LiveInvocation {
    _ticket: LaneTicket,
    inv_id: u64,
    project_id: String,
    priority: Priority,
    limits: ExecutionLimits,
    grant: Arc<InvocationGrant>,
    host_ops: Arc<dyn HostOps>,
    cancel: CancellationToken,
    stream_cancel: CancellationToken,
    stream_cancel_notified: bool,
    realm: Rc<CachedContext>,
    host_tasks: HashMap<u64, AbortHandle>,
    cache_hit: bool,
    wall_start: Instant,
    wall_deadline: Instant,
    cpu_used_us: u64,
    reply_opt: Option<oneshot::Sender<Result<InvocationResponse, EngineError>>>,
    completion_tx_opt: Option<oneshot::Sender<Result<InvocationStats, EngineError>>>,
    stream_tx_opt: Option<mpsc::Sender<Result<Vec<u8>, EngineError>>>,
    buffered_head: Option<HttpResponseHead>,
    buffered_bytes: Vec<u8>,
    is_streaming: bool,
    timers: HashMap<u64, (AbortHandle, bool)>,
    stream_writes: HashMap<u64, AbortHandle>,
    watchers: Vec<AbortHandle>,
    done: Option<(bool, String)>,
}

impl LiveInvocation {
    fn is_foreground(&self) -> bool {
        self.reply_opt.is_some() || self.stream_tx_opt.is_some()
    }

    fn remaining_cpu_ms(&self) -> u64 {
        let budget_us = self.limits.request_cpu_ms.saturating_mul(1_000);
        let rem_us = budget_us.saturating_sub(self.cpu_used_us);
        rem_us.div_ceil(1_000).max(1)
    }

    fn remaining_wall_ms(&self) -> u64 {
        let now = Instant::now();
        if now >= self.wall_deadline {
            0
        } else {
            (self.wall_deadline - now).as_millis().max(1) as u64
        }
    }

    fn stop_reason(&self, now: Instant) -> Option<EngineError> {
        if self.cpu_used_us > self.limits.request_cpu_ms.saturating_mul(1_000) {
            Some(EngineError::CpuLimitExceeded {
                limit_ms: self.limits.request_cpu_ms,
                used_ms: self.cpu_used_us.div_ceil(1_000),
            })
        } else if now >= self.wall_deadline {
            Some(EngineError::WallTimeoutExceeded {
                limit_ms: self.limits.wall_timeout_ms,
            })
        } else if self.cancel.is_cancelled() || !self.grant.is_active() {
            Some(EngineError::Cancelled)
        } else {
            None
        }
    }

    fn cleanup_handles(&mut self) {
        if !self.host_tasks.is_empty() || !self.timers.is_empty() {
            // The JS callbacks for aborted, unawaited operations will never be resolved.
            self.realm.reusable.set(false);
        }
        for (_, h) in self.host_tasks.drain() {
            h.abort();
        }
        for (_, (h, _)) in self.timers.drain() {
            h.abort();
        }
        for (_, h) in self.stream_writes.drain() {
            h.abort();
        }
        for w in self.watchers.drain(..) {
            w.abort();
        }
        self.realm.state.active.borrow_mut().remove(&self.inv_id);
    }

    fn finish_with_error(mut self, err: EngineError) {
        // A stopped invocation may have installed an unresolved promise in module scope.
        // Retire just that realm. Other active users keep their leases until completion.
        self.realm.reusable.set(false);
        tracing::debug!(
            cpu_us = self.cpu_used_us,
            elapsed_us = self.wall_start.elapsed().as_micros() as u64,
            outstanding_ops = self.host_tasks.len(),
            context_hit = self.cache_hit,
            cpu_limit_ms = self.limits.request_cpu_ms,
            wall_limit_ms = self.limits.wall_timeout_ms,
            status = err.http_status(),
            "V8 invocation aborted"
        );
        self.cleanup_handles();
        self.grant.revoke(err.to_string());
        if let Some(tx) = self.stream_tx_opt.take() {
            let _ = tx.try_send(Err(err.clone()));
        }
        if let Some(rep) = self.reply_opt.take() {
            let _ = rep.send(Err(err.clone()));
        }
        if let Some(comp) = self.completion_tx_opt.take() {
            let _ = comp.send(Err(err));
        }
    }

    fn finish_done(mut self) {
        self.cleanup_handles();
        let subrequests_used = self.grant.subrequests_used();
        match self.done.take() {
            Some((true, wait_count_str)) => {
                self.grant.revoke("completed");
                let stats = InvocationStats {
                    cpu_time_us: self.cpu_used_us,
                    wall_time_us: self.wall_start.elapsed().as_micros() as u64,
                    context_cache_hit: self.cache_hit,
                    subrequests_used,
                    wait_until_count: wait_count_str.parse::<u32>().unwrap_or(0),
                };
                if let Some(comp) = self.completion_tx_opt.take() {
                    let _ = comp.send(Ok(stats));
                }
            }
            Some((false, err_msg)) => {
                let err = EngineError::JsException(err_msg);
                self.grant.revoke("js exception");
                if let Some(tx) = self.stream_tx_opt.take() {
                    let _ = tx.try_send(Err(err.clone()));
                }
                if let Some(rep) = self.reply_opt.take() {
                    let _ = rep.send(Err(err.clone()));
                }
                if let Some(comp) = self.completion_tx_opt.take() {
                    let _ = comp.send(Err(err));
                }
            }
            None => {
                let err = EngineError::Internal("Invocation exited without completion".into());
                self.grant.revoke("aborted");
                if let Some(rep) = self.reply_opt.take() {
                    let _ = rep.send(Err(err.clone()));
                }
                if let Some(comp) = self.completion_tx_opt.take() {
                    let _ = comp.send(Err(err));
                }
            }
        }
    }
}

fn termination_to_error(
    reason: TerminationReason,
    limits: &ExecutionLimits,
    used_us: u64,
    fallback: String,
) -> EngineError {
    match reason {
        TerminationReason::StartupCpuLimit => EngineError::StartupCpuLimitExceeded {
            limit_ms: limits.startup_cpu_ms,
        },
        TerminationReason::RequestCpuLimit => EngineError::CpuLimitExceeded {
            limit_ms: limits.request_cpu_ms,
            used_ms: used_us / 1_000,
        },
        TerminationReason::WallTimeout => EngineError::WallTimeoutExceeded {
            limit_ms: limits.wall_timeout_ms,
        },
        TerminationReason::MemoryLimit => EngineError::MemoryLimitExceeded {
            limit_mb: limits.heap_max_mb.min(limits.max_array_buffer_mb),
        },
        TerminationReason::Cancelled => EngineError::Cancelled,
        TerminationReason::None => EngineError::JsException(fallback),
    }
}

#[allow(clippy::too_many_arguments)]
fn worker_thread_main(
    watchdog: LaneWatchdog,
    mut rx: mpsc::Receiver<WorkerMessage>,
    in_flight: Arc<AtomicUsize>,
    active_project: ActiveProject,
    metrics: Arc<SharedEngineMetrics>,
    max_cached_contexts: usize,
    code_cache: bool,
    max_concurrent: usize,
    platform: v8::SharedRef<v8::Platform>,
) {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("v8 worker tokio runtime");
    let local = tokio::task::LocalSet::new();

    local.block_on(&rt, async move {
        let mut managed: Option<ManagedIsolate> = None;
        let mut active: HashMap<u64, LiveInvocation> = HashMap::new();
        let mut pending: AgingPriorityQueue<PendingInvoke> =
            AgingPriorityQueue::new(AgingConfig::default());
        let mut event_queue: AgingPriorityQueue<AsyncEvent> =
            AgingPriorityQueue::new(AgingConfig::default());
        let mut next_inv_id: u64 = 1;
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<LoopCommand>();
        let (evt_tx, mut evt_rx) = mpsc::unbounded_channel::<AsyncEvent>();
        let mut platform_pump = tokio::time::interval(Duration::from_millis(2));
        platform_pump.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            // Do not let an always-ready event queue starve the deadline or admit another
            // caller into a stale realm before processing a cancellation.
            if !active.is_empty() {
                let now = Instant::now();
                let expired: Vec<_> = active.iter().filter_map(|(&id, inv)| {
                    inv.stop_reason(now).map(|err| (id, err))
                }).collect();
                for (id, err) in expired {
                    if let Some(inv) = active.remove(&id) {
                        inv.finish_with_error(err);
                        in_flight.fetch_sub(1, Ordering::AcqRel);
                    }
                }
                if active.is_empty() {
                    *active_project.lock() = None;
                }
            }
            if let Some(m) = &mut managed {
                m.prune_invalid(&metrics);
            }
            // 1. Drain any pending invocations that can now enter the isolate in P0 > P1 > P2 order
            while let Some(queued) = pending.pop_matching(Instant::now(), |item| {
                item.reply.is_closed() || !item.req.grant.is_active()
                    || can_accept_now(&managed, &active, max_concurrent, &item.req)
            }) {
                let inv_id = next_inv_id;
                next_inv_id = next_inv_id.wrapping_add(1).max(1);
                start_invocation(
                    inv_id,
                    queued.item,
                    &mut managed,
                    &mut active,
                    &in_flight,
                    &active_project,
                    &metrics,
                    max_cached_contexts,
                    code_cache,
                    &platform,
                    &watchdog,
                    &cmd_tx,
                    &mut cmd_rx,
                    &evt_tx,
                );
            }

            // 2. If completely idle, block on channel recv (zero idle wakeups)
            if active.is_empty() {
                event_queue.drain_all();
                let Some(msg) = rx.recv().await else {
                    break;
                };
                match msg {
                    #[cfg(feature = "heap-diagnostics")]
                    WorkerMessage::Sample(reply) => {
                        let _ = reply.send(managed.as_mut().map(|m| {
                            m.isolate.low_memory_notification();
                            let stats = m.isolate.get_heap_statistics();
                            let live = crate::native_resources::LaneBudget::read(&m.isolate);
                            crate::HeapSample {
                                isolate_id: m.isolate_id,
                                native_contexts: stats.number_of_native_contexts(),
                                used_bytes: stats.used_heap_size(),
                                decoders: live.decoders,
                                codecs: live.codecs,
                                crypto_keys: live.keys,
                                native_handle_bytes: live.bytes,
                            }
                        }));
                    }
                    WorkerMessage::Shutdown => {
                        if let Some(m) = managed.take() {
                            metrics
                                .cached_contexts
                                .fetch_sub(m.contexts.len(), Ordering::Relaxed);
                            drop(m);
                        }
                        break;
                    }
                    WorkerMessage::Evict { module_id, version } => {
                        if let Some(m) = managed.as_mut() {
                            let removed = m.evict(&module_id, version);
                            metrics
                                .cached_contexts
                                .fetch_sub(removed, Ordering::Relaxed);
                        }
                    }
                    WorkerMessage::Invoke(item) => {
                        let prio = item.req.priority;
                        pending.push(prio, *item);
                    }
                }
                continue;
            }

            // 3. Drain all immediately ready `await` wakeups into the aging priority queue and
            //    dispatch the highest-effective-priority wakeup first (`P0 > P1 > P2` with aging).
            while let Ok(evt) = evt_rx.try_recv() {
                let prio = async_event_priority(&evt, &active);
                event_queue.push(prio, evt);
            }
            if let Some(queued_evt) = event_queue.pop() {
                handle_async_event(
                    queued_evt.item,
                    &mut managed,
                    &mut active,
                    &in_flight,
                    &active_project,
                    &metrics,
                    &platform,
                    &watchdog,
                    &mut cmd_rx,
                    &evt_tx,
                );
                continue;
            }

            // 4. Active invocations present: multiplex I/O completions, new same-project
            //    invocations, wall-clock deadlines, and V8 platform tasks.
            let earliest_deadline = active
                .values()
                .map(|inv| inv.wall_deadline)
                .min()
                .unwrap_or_else(Instant::now);

            tokio::select! {
                biased;
                Some(evt) = evt_rx.recv() => {
                    let prio = async_event_priority(&evt, &active);
                    event_queue.push(prio, evt);
                    while let Ok(more) = evt_rx.try_recv() {
                        let p = async_event_priority(&more, &active);
                        event_queue.push(p, more);
                    }
                    if let Some(queued_evt) = event_queue.pop() {
                        handle_async_event(
                            queued_evt.item,
                            &mut managed,
                            &mut active,
                            &in_flight,
                            &active_project,
                            &metrics,
                            &platform,
                            &watchdog,
                            &mut cmd_rx,
                            &evt_tx,
                        );
                    }
                }
                maybe_msg = rx.recv() => {
                    match maybe_msg {
                        None | Some(WorkerMessage::Shutdown) => {
                            for (_, inv) in active.drain() {
                                inv.finish_with_error(EngineError::EngineUnavailable("V8 worker shutting down".into()));
                                in_flight.fetch_sub(1, Ordering::AcqRel);
                            }
                            for queued in pending.drain_all() {
                                let item = queued.item;
                                item.req.grant.revoke("worker shutting down");
                                let _ = item.reply.send(Err(EngineError::EngineUnavailable("V8 worker shutting down".into())));
                                in_flight.fetch_sub(1, Ordering::AcqRel);
                            }
                            *active_project.lock() = None;
                            if let Some(m) = managed.take() {
                                metrics.cached_contexts.fetch_sub(m.contexts.len(), Ordering::Relaxed);
                                drop(m);
                            }
                            break;
                        }
                        #[cfg(feature = "heap-diagnostics")]
                        Some(WorkerMessage::Sample(reply)) => {
                            let _ = reply.send(None);
                        }
                        Some(WorkerMessage::Evict { module_id, version }) => {
                            if let Some(m) = managed.as_mut() {
                                let removed = m.evict(&module_id, version);
                                metrics.cached_contexts.fetch_sub(removed, Ordering::Relaxed);
                            }
                        }
                        Some(WorkerMessage::Invoke(item)) => {
                            if can_accept_now(&managed, &active, max_concurrent, &item.req)
                                && (pending.is_empty() || item.req.grant.is_nested() || item.req.priority == Priority::Critical)
                            {
                                let inv_id = next_inv_id;
                                next_inv_id = next_inv_id.wrapping_add(1).max(1);
                                start_invocation(
                                    inv_id,
                                    *item,
                                    &mut managed,
                                    &mut active,
                                    &in_flight,
                                    &active_project,
                                    &metrics,
                                    max_cached_contexts,
                                    code_cache,
                                    &platform,
                                    &watchdog,
                                    &cmd_tx,
                                    &mut cmd_rx,
                                    &evt_tx,
                                );
                            } else if pending.len() >= 256
                                || nested_wait_would_block(&active, &item.req.grant)
                            {
                                // Never queue a dependent invocation behind its own suspended
                                // parent if concurrent admission would cross tenant/heap bounds.
                                let reason = "no compatible V8 lane available";
                                item.req.grant.revoke(reason);
                                let _ = item.reply.send(Err(EngineError::EngineUnavailable(reason.into())));
                                in_flight.fetch_sub(1, Ordering::AcqRel);
                            } else {
                                let prio = item.req.priority;
                                pending.push(prio, *item);
                            }
                        }
                    }
                }
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(earliest_deadline)) => {
                    // Expire before the next admission.
                }
                _ = platform_pump.tick() => {
                    // A platform task (e.g. WebAssembly.compile) may resolve untrusted JS.
                    // Charge the checkpoint just like an ordinary async continuation.
                    let active_ids: Vec<u64> = active.keys().copied().collect();
                    for inv_id in active_ids {
                        let Some(m) = managed.as_mut() else { break; };
                        let Some(inv) = active.get_mut(&inv_id) else { continue; };
                        let wd = watchdog.arm(
                            m.isolate.thread_safe_handle(),
                            m.limit_state.clone(),
                            inv.remaining_cpu_ms(),
                            inv.remaining_wall_ms(),
                            TerminationReason::RequestCpuLimit,
                            (inv.cancel.clone(), inv.grant.cancel_token()),
                        );
                        inv.realm.state.current_inv.set(Some(inv_id));
                        while v8::Platform::pump_message_loop(&platform, &m.isolate, false) {}
                        {
                            v8::scope!(let handle_scope, &mut m.isolate);
                            let ctx = v8::Local::new(handle_scope, &inv.realm.context);
                            let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                            scope.perform_microtask_checkpoint();
                        }
                        inv.realm.state.current_inv.set(None);
                        let used_us = wd.disarm();
                        inv.cpu_used_us = inv.cpu_used_us.saturating_add(used_us);
                        if used_us > 0 {
                            inv.grant.record_cpu_turn(CpuTurnKind::Turn, used_us);
                        }
                        check_after_slice(inv_id, &mut managed, &mut active, &in_flight,
                            &active_project, &metrics, &mut cmd_rx, &evt_tx);
                    }
                }
            }
        }
    });
}

fn async_event_priority(evt: &AsyncEvent, active: &HashMap<u64, LiveInvocation>) -> Priority {
    match evt {
        AsyncEvent::RequestCancelled(_) | AsyncEvent::StreamCancelled(_) => Priority::Critical,
        AsyncEvent::FireTimer { inv_id, .. }
        | AsyncEvent::HostOpDone { inv_id, .. }
        | AsyncEvent::StreamWriteDone { inv_id, .. } => active
            .get(inv_id)
            .map(|inv| inv.priority)
            .unwrap_or(Priority::Normal),
    }
}

fn needs_continuation_slot(grant: &InvocationGrant) -> bool {
    grant.is_nested() && (grant.is_system() || grant.scope().has_project_ancestor)
}

/// A first project call from the system pool may wait its turn on a project lane.
/// Waiting behind an ancestor (possibly at another depth) would form a cycle.
fn nested_wait_would_block(active: &HashMap<u64, LiveInvocation>, grant: &InvocationGrant) -> bool {
    needs_continuation_slot(grant)
        || (grant.is_nested() && active.values().any(|inv| inv.grant.is_system()))
}

fn can_accept_now(
    managed: &Option<ManagedIsolate>,
    active: &HashMap<u64, LiveInvocation>,
    max_concurrent: usize,
    req: &InvocationRequest,
) -> bool {
    if active.is_empty() {
        return true;
    }
    // A parent's foreground slot must not prevent its own child from running. A bounded
    // overflow for host-authorized children preserves progress without trusting JS hints.
    let foreground = active.values().filter(|inv| inv.is_foreground()).count();
    let max_total = max_concurrent.saturating_mul(8).max(128);
    if (foreground >= max_concurrent && !needs_continuation_slot(&req.grant))
        || active.len() >= max_total
    {
        return false;
    }
    let Some(m) = managed.as_ref() else {
        return false;
    };
    if m.limit_state.is_poisoned() || !m.matches_memory_limits(&req.limits) {
        return false;
    }
    let incoming_proj = &req.grant.spec().project_id;
    active.values().all(|inv| {
        inv.grant.is_system() == req.grant.is_system()
            && (req.grant.is_system() || &inv.project_id == incoming_proj)
    })
}

#[allow(clippy::too_many_arguments)]
fn start_invocation(
    inv_id: u64,
    item: PendingInvoke,
    managed: &mut Option<ManagedIsolate>,
    active: &mut HashMap<u64, LiveInvocation>,
    in_flight: &Arc<AtomicUsize>,
    active_project: &ActiveProject,
    metrics: &Arc<SharedEngineMetrics>,
    max_cached_contexts: usize,
    code_cache: bool,
    platform: &v8::SharedRef<v8::Platform>,
    watchdog: &LaneWatchdog,
    cmd_tx: &mpsc::UnboundedSender<LoopCommand>,
    cmd_rx: &mut mpsc::UnboundedReceiver<LoopCommand>,
    evt_tx: &mpsc::UnboundedSender<AsyncEvent>,
) {
    let PendingInvoke {
        req,
        submitted,
        deadline: wall_deadline,
        mut ticket,
        host_ops,
        reply,
    } = item;
    ticket.admit();
    let wall_start = Instant::now();
    let priority = req.priority;
    let limits = req.limits.clone();
    let grant = req.grant.clone();
    let cancel = req.cancel.clone();
    let project_id = grant.spec().project_id.clone();

    if wall_start >= wall_deadline {
        grant.revoke("expired in V8 queue");
        let _ = reply.send(Err(EngineError::WallTimeoutExceeded {
            limit_ms: limits.wall_timeout_ms,
        }));
        in_flight.fetch_sub(1, Ordering::AcqRel);
        return;
    }
    if cancel.is_cancelled() || !grant.is_active() || reply.is_closed() {
        grant.revoke("cancelled before start");
        let _ = reply.send(Err(EngineError::Cancelled));
        in_flight.fetch_sub(1, Ordering::AcqRel);
        return;
    }

    // Ensure isolate exists and matches memory limits (only recreates when active is empty)
    let need_new = match managed.as_ref() {
        None => true,
        Some(m) => m.limit_state.is_poisoned() || !m.matches_memory_limits(&limits),
    };
    if need_new {
        if let Some(old) = managed.take() {
            metrics
                .cached_contexts
                .fetch_sub(old.contexts.len(), Ordering::Relaxed);
            drop(old);
        }
        *managed = Some(ManagedIsolate::create(
            limits.heap_initial_mb,
            limits.heap_max_mb,
            limits.max_array_buffer_mb,
            max_cached_contexts,
            code_cache.then(|| metrics.code.clone()),
        ));
    }

    let m = managed.as_mut().unwrap();
    let epoch = metrics.eviction_epoch.load(Ordering::Acquire);
    if m.eviction_epoch != epoch {
        metrics
            .cached_contexts
            .fetch_sub(m.contexts.len(), Ordering::Relaxed);
        m.contexts.clear();
        m.eviction_epoch = epoch;
    }
    m.limit_state.clear_termination();
    m.isolate.cancel_terminate_execution();

    // 1. Lookup or compile + evaluate module context under startup CPU budget
    // Isolated calls bypass both sides of the LRU. They cannot borrow or
    // displace a reusable realm, even for the same module and grant.
    let cache_key = (m.max_cached_contexts != 0 && limits.context_policy == ContextPolicy::Reusable)
        .then(|| authority_key(&grant));
    let cached = cache_key.and_then(|key| m.find_cached(&req, key));
    let (realm, cache_hit) = if let Some(realm) = cached {
        metrics.context_cache_hits.fetch_add(1, Ordering::Relaxed);
        (realm, true)
    } else {
        metrics.context_cache_misses.fetch_add(1, Ordering::Relaxed);
        let wd = watchdog.arm(
            m.isolate.thread_safe_handle(),
            m.limit_state.clone(),
            limits.startup_cpu_ms,
            wall_deadline
                .saturating_duration_since(Instant::now())
                .as_millis() as u64,
            TerminationReason::StartupCpuLimit,
            (cancel.clone(), grant.cancel_token()),
        );
        let load_res = {
            v8::scope!(let handle_scope, &mut m.isolate);
            let ctx = v8::Context::new(handle_scope, Default::default());
            if req
                .module
                .modules
                .values()
                .any(|m| m.format == mosetta_host_api::ModuleFormat::Wasm)
            {
                ctx.set_slot(Rc::new(WasmScope::new(metrics.wasm.clone(), &grant)));
            }
            let scope = &mut v8::ContextScope::new(handle_scope, ctx);
            match install_web_api(scope) {
                Ok((state, callbacks)) => match load_entrypoint(scope, req.module.clone()) {
                    Ok(registry) => Ok(Rc::new(CachedContext {
                        registry,
                        callbacks,
                        authority: cache_key.unwrap_or_default(),
                        reusable: Cell::new(cache_key.is_some()),
                        context: v8::Global::new(scope, ctx),
                        state,
                    })),
                    Err(e) => Err(e),
                },
                Err(e) => Err(e),
            }
        };
        let used_us = wd.disarm();
        grant.record_cpu_turn(CpuTurnKind::Startup, used_us);
        tracing::debug!(
            startup_cpu_us = used_us,
            startup_wall_us = wall_start.elapsed().as_micros() as u64,
            queue_us = wall_start.duration_since(submitted).as_micros() as u64,
            system = grant.is_system(),
            nested = grant.is_nested(),
            "V8 module initialization"
        );
        let term = m.limit_state.termination();
        let oom = m.limit_state.oom_triggered.load(Ordering::Acquire);
        if oom || term != TerminationReason::None {
            let err = if oom {
                EngineError::MemoryLimitExceeded {
                    limit_mb: limits.heap_max_mb.min(limits.max_array_buffer_mb),
                }
            } else {
                termination_to_error(term, &limits, used_us, "Startup terminated".into())
            };
            grant.revoke("startup terminated");
            let _ = reply.send(Err(err.clone()));
            in_flight.fetch_sub(1, Ordering::AcqRel);
            poison_and_drain(managed, active, in_flight, active_project, metrics, err);
            return;
        }
        if used_us > limits.startup_cpu_ms.saturating_mul(1_000) {
            grant.revoke("startup CPU exhausted");
            let _ = reply.send(Err(EngineError::StartupCpuLimitExceeded {
                limit_ms: limits.startup_cpu_ms,
            }));
            in_flight.fetch_sub(1, Ordering::AcqRel);
            return;
        }
        match load_res {
            Ok(realm) => {
                if realm.reusable.get() {
                    m.insert_cached(realm.clone(), metrics);
                }
                (realm, false)
            }
            Err(e) => {
                grant.revoke("module load failed");
                let _ = reply.send(Err(e.clone()));
                in_flight.fetch_sub(1, Ordering::AcqRel);
                if m.limit_state.is_poisoned() {
                    poison_and_drain(managed, active, in_flight, active_project, metrics, e);
                }
                return;
            }
        }
    };

    // 2. Register active invocation inside ContextState + spawn cancel watchers
    let ctx_state = &realm.state;
    ctx_state.active.borrow_mut().insert(
        inv_id,
        ActiveInvocation {
            cmd_tx: cmd_tx.clone(),
            grant: grant.clone(),
            budget: HostBudget::new(&limits, &grant),
            host_ops: host_ops.clone(),
        },
    );

    let stream_cancel = CancellationToken::new();
    let mut watchers = Vec::with_capacity(2);
    {
        let c = cancel.clone();
        let stopped = grant.cancel_token();
        let tx = evt_tx.clone();
        watchers.push(
            tokio::task::spawn_local(async move {
                tokio::select! { _ = c.cancelled() => {}, _ = stopped.cancelled() => {} }
                let _ = tx.send(AsyncEvent::RequestCancelled(inv_id));
            })
            .abort_handle(),
        );
    }
    {
        let sc = stream_cancel.clone();
        let tx = evt_tx.clone();
        watchers.push(
            tokio::task::spawn_local(async move {
                sc.cancelled().await;
                let _ = tx.send(AsyncEvent::StreamCancelled(inv_id));
            })
            .abort_handle(),
        );
    }

    let mut live = LiveInvocation {
        _ticket: ticket,
        inv_id,
        project_id: project_id.clone(),
        priority,
        limits: limits.clone(),
        grant,
        host_ops,
        cancel: cancel.clone(),
        stream_cancel,
        stream_cancel_notified: false,
        realm: realm.clone(),
        host_tasks: HashMap::new(),
        cache_hit,
        wall_start,
        wall_deadline,
        cpu_used_us: 0,
        reply_opt: Some(reply),
        completion_tx_opt: None,
        stream_tx_opt: None,
        buffered_head: None,
        buffered_bytes: Vec::new(),
        is_streaming: false,
        timers: HashMap::new(),
        stream_writes: HashMap::new(),
        watchers,
        done: None,
    };

    if let Some(err) = live.stop_reason(Instant::now()) {
        live.finish_with_error(err);
        in_flight.fetch_sub(1, Ordering::AcqRel);
        return;
    }
    if active.is_empty() {
        *active_project.lock() = Some((live.grant.is_system(), project_id));
    }

    // 3. Dispatch synchronous slice in V8 under request watchdog
    let req_meta_json = serde_json::json!({
        "method": req.request.method,
        "url": req.request.url,
        "headers": req.request.headers,
    })
    .to_string();
    let bindings_json =
        serde_json::to_string(&req.grant.spec().allowed_bindings).unwrap_or_else(|_| "[]".into());
    let static_env_json = req.static_env_json.unwrap_or_default();
    let props_json = req.props_json.unwrap_or_default();
    let req_body = req.request.body;

    let wd = watchdog.arm(
        m.isolate.thread_safe_handle(),
        m.limit_state.clone(),
        live.remaining_cpu_ms(),
        live.remaining_wall_ms().max(1),
        TerminationReason::RequestCpuLimit,
        (cancel, live.grant.cancel_token()),
    );
    ctx_state.current_inv.set(Some(inv_id));
    let dispatch_err: Option<String> = {
        v8::scope!(let handle_scope, &mut m.isolate);
        let ctx = v8::Local::new(handle_scope, &realm.context);
        let scope = &mut v8::ContextScope::new(handle_scope, ctx);
        v8::tc_scope!(let tc, scope);
        let global = ctx.global(tc);
        let func = v8::Local::new(tc, &realm.callbacks.dispatch);
        let result = {
            let a_id = v8::Number::new(tc, inv_id as f64);
            let a0 = v8::String::new(tc, &req_meta_json).unwrap();
            let a1 = make_uint8_array(tc, req_body);
            let a2 = v8::String::new(tc, &bindings_json).unwrap();
            let a3 = v8::String::new(tc, &static_env_json).unwrap();
            let a4 = v8::String::new(tc, &props_json).unwrap();
            let reusable_adapters = v8::Boolean::new(tc, live.grant.is_system());
            let res = func.call(
                tc,
                global.into(),
                &[
                    a_id.into(),
                    a0.into(),
                    a1.into(),
                    a2.into(),
                    a3.into(),
                    a4.into(),
                    reusable_adapters.into(),
                ],
            );
            tc.perform_microtask_checkpoint();
            if res.is_none() || tc.has_caught() {
                Some(format_tc_error(tc, "Dispatch threw synchronously"))
            } else {
                None
            }
        };
        // Async continuations already captured their own data. The host stack must not
        // retain the dispatch map while selecting the next invocation or JS realm.
        tc.set_continuation_preserved_embedder_data(v8::undefined(tc).into());
        result
    };
    ctx_state.current_inv.set(None);
    while v8::Platform::pump_message_loop(platform, &m.isolate, false) {}
    let used_us = wd.disarm();
    live.cpu_used_us = live.cpu_used_us.saturating_add(used_us);
    live.grant.record_cpu_turn(CpuTurnKind::Turn, used_us);

    let term = m.limit_state.termination();
    let oom = m.limit_state.oom_triggered.load(Ordering::Acquire);
    if oom || term != TerminationReason::None {
        let err = if oom {
            EngineError::MemoryLimitExceeded {
                limit_mb: limits.heap_max_mb.min(limits.max_array_buffer_mb),
            }
        } else {
            termination_to_error(
                term,
                &limits,
                live.cpu_used_us,
                "Execution terminated".into(),
            )
        };
        live.finish_with_error(err.clone());
        in_flight.fetch_sub(1, Ordering::AcqRel);
        poison_and_drain(managed, active, in_flight, active_project, metrics, err);
        while cmd_rx.try_recv().is_ok() {}
        return;
    }

    if let Some(err) = live.stop_reason(Instant::now()) {
        live.finish_with_error(err);
        in_flight.fetch_sub(1, Ordering::AcqRel);
        drain_loop_commands(active, in_flight, active_project, cmd_rx, evt_tx);
        return;
    }
    if let Some(err) = dispatch_err {
        live.realm.reusable.set(false);
        live.done = Some((false, err));
    }
    active.insert(inv_id, live);
    drain_loop_commands(active, in_flight, active_project, cmd_rx, evt_tx);
}

#[allow(clippy::too_many_arguments)]
fn handle_async_event(
    evt: AsyncEvent,
    managed: &mut Option<ManagedIsolate>,
    active: &mut HashMap<u64, LiveInvocation>,
    in_flight: &Arc<AtomicUsize>,
    active_project: &ActiveProject,
    metrics: &Arc<SharedEngineMetrics>,
    platform: &v8::SharedRef<v8::Platform>,
    watchdog: &LaneWatchdog,
    cmd_rx: &mut mpsc::UnboundedReceiver<LoopCommand>,
    evt_tx: &mpsc::UnboundedSender<AsyncEvent>,
) {
    match evt {
        AsyncEvent::RequestCancelled(inv_id) => {
            if let Some(inv) = active.remove(&inv_id) {
                inv.finish_with_error(EngineError::Cancelled);
                in_flight.fetch_sub(1, Ordering::AcqRel);
                if active.is_empty() {
                    *active_project.lock() = None;
                }
            }
        }
        AsyncEvent::StreamCancelled(inv_id) => {
            let Some(m) = managed.as_mut() else {
                return;
            };
            let Some(inv) = active.get_mut(&inv_id) else {
                return;
            };
            if inv.stream_cancel_notified {
                return;
            }
            inv.stream_cancel_notified = true;
            inv.realm.reusable.set(false);
            for (_, h) in inv.stream_writes.drain() {
                h.abort();
            }
            inv.stream_tx_opt = None;

            let wd = watchdog.arm(
                m.isolate.thread_safe_handle(),
                m.limit_state.clone(),
                inv.remaining_cpu_ms(),
                inv.remaining_wall_ms().max(1),
                TerminationReason::RequestCpuLimit,
                (inv.cancel.clone(), inv.grant.cancel_token()),
            );
            inv.realm.state.current_inv.set(Some(inv_id));
            {
                v8::scope!(let handle_scope, &mut m.isolate);
                let ctx = v8::Local::new(handle_scope, &inv.realm.context);
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                let global = ctx.global(scope);
                let func = v8::Local::new(scope, &inv.realm.callbacks.cancel);
                let id_v8 = v8::Number::new(scope, inv_id as f64);
                let reason = v8::String::new(scope, "Response cancelled").unwrap();
                let _ = func.call(scope, global.into(), &[id_v8.into(), reason.into()]);
                scope.perform_microtask_checkpoint();
            }
            inv.realm.state.current_inv.set(None);
            while v8::Platform::pump_message_loop(platform, &m.isolate, false) {}
            let used_us = wd.disarm();
            inv.cpu_used_us = inv.cpu_used_us.saturating_add(used_us);
            inv.grant.record_cpu_turn(CpuTurnKind::Turn, used_us);
            inv.grant.revoke("response stream cancelled");
            check_after_slice(
                inv_id,
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                cmd_rx,
                evt_tx,
            );
        }
        AsyncEvent::FireTimer { inv_id, timer_id } => {
            let Some(m) = managed.as_mut() else {
                return;
            };
            let Some(inv) = active.get_mut(&inv_id) else {
                return;
            };
            match inv.timers.get(&timer_id) {
                None => return,
                Some((_, false)) => {
                    inv.timers.remove(&timer_id);
                }
                Some((_, true)) => {}
            }
            let wd = watchdog.arm(
                m.isolate.thread_safe_handle(),
                m.limit_state.clone(),
                inv.remaining_cpu_ms(),
                inv.remaining_wall_ms().max(1),
                TerminationReason::RequestCpuLimit,
                (inv.cancel.clone(), inv.grant.cancel_token()),
            );
            inv.realm.state.current_inv.set(Some(inv_id));
            {
                v8::scope!(let handle_scope, &mut m.isolate);
                let ctx = v8::Local::new(handle_scope, &inv.realm.context);
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                let global = ctx.global(scope);
                let func = v8::Local::new(scope, &inv.realm.callbacks.timer);
                let arg = v8::Number::new(scope, timer_id as f64);
                let _ = func.call(scope, global.into(), &[arg.into()]);
                scope.perform_microtask_checkpoint();
            }
            inv.realm.state.current_inv.set(None);
            while v8::Platform::pump_message_loop(platform, &m.isolate, false) {}
            let used_us = wd.disarm();
            inv.cpu_used_us = inv.cpu_used_us.saturating_add(used_us);
            inv.grant.record_cpu_turn(CpuTurnKind::Turn, used_us);
            check_after_slice(
                inv_id,
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                cmd_rx,
                evt_tx,
            );
        }
        AsyncEvent::HostOpDone {
            inv_id,
            op_id,
            result,
            reservation,
        } => {
            drop(reservation);
            if let Err(err @ EngineError::ResponseSizeLimitExceeded { .. }) = result {
                if let Some(inv) = active.remove(&inv_id) {
                    inv.finish_with_error(err);
                    in_flight.fetch_sub(1, Ordering::AcqRel);
                    if active.is_empty() {
                        *active_project.lock() = None;
                    }
                }
                return;
            }
            let Some(m) = managed.as_mut() else {
                return;
            };
            let Some(inv) = active.get_mut(&inv_id) else {
                return;
            };
            inv.host_tasks.remove(&op_id);
            let wd = watchdog.arm(
                m.isolate.thread_safe_handle(),
                m.limit_state.clone(),
                inv.remaining_cpu_ms(),
                inv.remaining_wall_ms().max(1),
                TerminationReason::RequestCpuLimit,
                (inv.cancel.clone(), inv.grant.cancel_token()),
            );
            inv.realm.state.current_inv.set(Some(inv_id));
            {
                v8::scope!(let handle_scope, &mut m.isolate);
                let ctx = v8::Local::new(handle_scope, &inv.realm.context);
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                let global = ctx.global(scope);
                let func = v8::Local::new(scope, &inv.realm.callbacks.host_result);
                let id_v8 = v8::Number::new(scope, op_id as f64);
                let (ok_v8, json_v8, bytes_v8) = match result {
                    Ok(reply) => (
                        v8::Boolean::new(scope, true),
                        v8::String::new(scope, &reply.json).unwrap(),
                        make_uint8_array(scope, reply.body),
                    ),
                    Err(e) => (
                        v8::Boolean::new(scope, false),
                        v8::String::new(scope, &format!("TypeError:{e}")).unwrap(),
                        make_uint8_array(scope, Vec::new()),
                    ),
                };
                let _ = func.call(
                    scope,
                    global.into(),
                    &[id_v8.into(), ok_v8.into(), json_v8.into(), bytes_v8.into()],
                );
                scope.perform_microtask_checkpoint();
            }
            inv.realm.state.current_inv.set(None);
            while v8::Platform::pump_message_loop(platform, &m.isolate, false) {}
            let used_us = wd.disarm();
            inv.cpu_used_us = inv.cpu_used_us.saturating_add(used_us);
            inv.grant.record_cpu_turn(CpuTurnKind::Turn, used_us);
            check_after_slice(
                inv_id,
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                cmd_rx,
                evt_tx,
            );
        }
        AsyncEvent::StreamWriteDone {
            inv_id,
            write_id,
            ok,
        } => {
            let Some(m) = managed.as_mut() else {
                return;
            };
            let Some(inv) = active.get_mut(&inv_id) else {
                return;
            };
            inv.stream_writes.remove(&write_id);
            let wd = watchdog.arm(
                m.isolate.thread_safe_handle(),
                m.limit_state.clone(),
                inv.remaining_cpu_ms(),
                inv.remaining_wall_ms().max(1),
                TerminationReason::RequestCpuLimit,
                (inv.cancel.clone(), inv.grant.cancel_token()),
            );
            inv.realm.state.current_inv.set(Some(inv_id));
            {
                v8::scope!(let handle_scope, &mut m.isolate);
                let ctx = v8::Local::new(handle_scope, &inv.realm.context);
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                let global = ctx.global(scope);
                let func = v8::Local::new(scope, &inv.realm.callbacks.stream_result);
                let id_v8 = v8::Number::new(scope, write_id as f64);
                let ok_v8 = v8::Boolean::new(scope, ok);
                let _ = func.call(scope, global.into(), &[id_v8.into(), ok_v8.into()]);
                scope.perform_microtask_checkpoint();
            }
            inv.realm.state.current_inv.set(None);
            while v8::Platform::pump_message_loop(platform, &m.isolate, false) {}
            let used_us = wd.disarm();
            inv.cpu_used_us = inv.cpu_used_us.saturating_add(used_us);
            inv.grant.record_cpu_turn(CpuTurnKind::Turn, used_us);
            check_after_slice(
                inv_id,
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                cmd_rx,
                evt_tx,
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn check_after_slice(
    inv_id: u64,
    managed: &mut Option<ManagedIsolate>,
    active: &mut HashMap<u64, LiveInvocation>,
    in_flight: &Arc<AtomicUsize>,
    active_project: &ActiveProject,
    metrics: &Arc<SharedEngineMetrics>,
    cmd_rx: &mut mpsc::UnboundedReceiver<LoopCommand>,
    evt_tx: &mpsc::UnboundedSender<AsyncEvent>,
) {
    if let Some(m) = managed.as_mut() {
        let term = m.limit_state.termination();
        let oom = m.limit_state.oom_triggered.load(Ordering::Acquire);
        if oom || term != TerminationReason::None {
            let err = if let Some(inv) = active.get(&inv_id) {
                if oom {
                    EngineError::MemoryLimitExceeded {
                        limit_mb: inv.limits.heap_max_mb.min(inv.limits.max_array_buffer_mb),
                    }
                } else {
                    termination_to_error(
                        term,
                        &inv.limits,
                        inv.cpu_used_us,
                        "Execution terminated".into(),
                    )
                }
            } else {
                EngineError::Internal("Execution terminated".into())
            };
            poison_and_drain(managed, active, in_flight, active_project, metrics, err);
            while cmd_rx.try_recv().is_ok() {}
            return;
        }
        // A cumulative CPU overrun between turns need not terminate the isolate.
        if let Some(err) = active
            .get(&inv_id)
            .and_then(|inv| inv.stop_reason(Instant::now()))
            && let Some(removed) = active.remove(&inv_id)
        {
            removed.finish_with_error(err);
            in_flight.fetch_sub(1, Ordering::AcqRel);
        }
    }
    drain_loop_commands(active, in_flight, active_project, cmd_rx, evt_tx);
}

fn drain_loop_commands(
    active: &mut HashMap<u64, LiveInvocation>,
    in_flight: &Arc<AtomicUsize>,
    active_project: &ActiveProject,
    cmd_rx: &mut mpsc::UnboundedReceiver<LoopCommand>,
    evt_tx: &mpsc::UnboundedSender<AsyncEvent>,
) {
    let mut completed_ids: Vec<u64> = Vec::new();
    while let Ok(cmd) = cmd_rx.try_recv() {
        match cmd {
            LoopCommand::ScheduleTimer {
                inv_id,
                id,
                delay_ms,
                repeat,
            } => {
                if let Some(inv) = active.get_mut(&inv_id) {
                    if let Some((prev, _)) = inv.timers.remove(&id) {
                        prev.abort();
                    }
                    let tx = evt_tx.clone();
                    let handle = tokio::task::spawn_local(async move {
                        if repeat {
                            let mut interval =
                                tokio::time::interval(Duration::from_millis(delay_ms.max(1)));
                            interval.tick().await;
                            loop {
                                interval.tick().await;
                                if tx
                                    .send(AsyncEvent::FireTimer {
                                        inv_id,
                                        timer_id: id,
                                    })
                                    .is_err()
                                {
                                    break;
                                }
                            }
                        } else {
                            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                            let _ = tx.send(AsyncEvent::FireTimer {
                                inv_id,
                                timer_id: id,
                            });
                        }
                    });
                    inv.timers.insert(id, (handle.abort_handle(), repeat));
                }
            }
            LoopCommand::CancelTimer { inv_id, id } => {
                if let Some(inv) = active.get_mut(&inv_id)
                    && let Some((h, _)) = inv.timers.remove(&id)
                {
                    h.abort();
                }
            }
            LoopCommand::StartHostOp {
                inv_id,
                id,
                op,
                mut reservation,
            } => {
                if let Some(inv) = active.get_mut(&inv_id) {
                    let tx = evt_tx.clone();
                    let host = inv.host_ops.clone();
                    let g = inv.grant.clone();
                    let handle = tokio::task::spawn_local(async move {
                        let result = if g.is_active() {
                            host.invoke(&g, *op)
                                .await
                                .and_then(|value| reservation.prepare(value))
                        } else {
                            Err(EngineError::Cancelled)
                        };
                        let _ = tx.send(AsyncEvent::HostOpDone {
                            inv_id,
                            op_id: id,
                            result,
                            reservation,
                        });
                    });
                    if let Some(previous) = inv.host_tasks.insert(id, handle.abort_handle()) {
                        previous.abort();
                    }
                }
            }
            LoopCommand::StreamHead {
                inv_id,
                head,
                is_stream,
            } => {
                if let Some(inv) = active.get_mut(&inv_id) {
                    inv.is_streaming = is_stream;
                    if is_stream {
                        let (chunk_tx, chunk_rx) =
                            mpsc::channel::<Result<Vec<u8>, EngineError>>(32);
                        let (comp_tx, comp_rx) = oneshot::channel();
                        inv.stream_tx_opt = Some(chunk_tx);
                        inv.completion_tx_opt = Some(comp_tx);
                        if let Some(rep) = inv.reply_opt.take() {
                            let _ = rep.send(Ok(InvocationResponse {
                                head,
                                body: ResponseBody::Stream(BodyStream::new(
                                    chunk_rx,
                                    inv.stream_cancel.clone(),
                                )),
                                completion: comp_rx,
                            }));
                        }
                    } else {
                        inv.buffered_head = Some(head);
                    }
                }
            }
            LoopCommand::StreamChunk {
                inv_id,
                write_id,
                bytes,
            } => {
                let mut overflow_err: Option<EngineError> = None;
                if let Some(inv) = active.get_mut(&inv_id) {
                    if inv.is_streaming {
                        if let Some(tx) = &inv.stream_tx_opt {
                            match tx.try_send(Ok(bytes)) {
                                Ok(()) => {
                                    if write_id != 0 {
                                        let _ = evt_tx.send(AsyncEvent::StreamWriteDone {
                                            inv_id,
                                            write_id,
                                            ok: true,
                                        });
                                    }
                                }
                                Err(mpsc::error::TrySendError::Closed(_)) => {
                                    inv.stream_cancel.cancel();
                                    inv.stream_tx_opt = None;
                                    if write_id != 0 {
                                        let _ = evt_tx.send(AsyncEvent::StreamWriteDone {
                                            inv_id,
                                            write_id,
                                            ok: false,
                                        });
                                    }
                                }
                                Err(mpsc::error::TrySendError::Full(item)) => {
                                    // Honest async backpressure: reserve channel capacity on the
                                    // LocalSet without blocking the V8 thread or dropping chunks.
                                    let tx_owned = tx.clone();
                                    let evt_tx_bg = evt_tx.clone();
                                    let stream_cancel = inv.stream_cancel.clone();
                                    let handle = tokio::task::spawn_local(async move {
                                        match tx_owned.reserve_owned().await {
                                            Ok(permit) => {
                                                permit.send(item);
                                                if write_id != 0 {
                                                    let _ = evt_tx_bg.send(
                                                        AsyncEvent::StreamWriteDone {
                                                            inv_id,
                                                            write_id,
                                                            ok: true,
                                                        },
                                                    );
                                                }
                                            }
                                            Err(_) => {
                                                stream_cancel.cancel();
                                                if write_id != 0 {
                                                    let _ = evt_tx_bg.send(
                                                        AsyncEvent::StreamWriteDone {
                                                            inv_id,
                                                            write_id,
                                                            ok: false,
                                                        },
                                                    );
                                                }
                                            }
                                        }
                                    });
                                    if write_id != 0 {
                                        if let Some(prev) = inv
                                            .stream_writes
                                            .insert(write_id, handle.abort_handle())
                                        {
                                            prev.abort();
                                        }
                                    } else {
                                        inv.watchers.push(handle.abort_handle());
                                    }
                                }
                            }
                        } else if write_id != 0 {
                            let _ = evt_tx.send(AsyncEvent::StreamWriteDone {
                                inv_id,
                                write_id,
                                ok: false,
                            });
                        }
                    } else {
                        let actual_bytes = inv.buffered_bytes.len().saturating_add(bytes.len());
                        if actual_bytes > inv.limits.max_response_bytes {
                            inv.buffered_bytes.clear();
                            inv.buffered_head = None;
                            overflow_err = Some(EngineError::ResponseSizeLimitExceeded {
                                limit_bytes: inv.limits.max_response_bytes,
                                actual_bytes,
                            });
                        } else {
                            inv.buffered_bytes.extend_from_slice(&bytes);
                        }
                    }
                }
                if let Some(err) = overflow_err
                    && let Some(inv) = active.remove(&inv_id)
                {
                    inv.finish_with_error(err);
                    in_flight.fetch_sub(1, Ordering::AcqRel);
                }
            }
            LoopCommand::StreamEnd { inv_id } => {
                if let Some(inv) = active.get_mut(&inv_id) {
                    if inv.is_streaming {
                        inv.stream_tx_opt = None;
                    } else if let Some(head) = inv.buffered_head.take() {
                        let (comp_tx, comp_rx) = oneshot::channel();
                        inv.completion_tx_opt = Some(comp_tx);
                        let body = if inv.buffered_bytes.is_empty() {
                            ResponseBody::Empty
                        } else {
                            ResponseBody::Bytes(std::mem::take(&mut inv.buffered_bytes))
                        };
                        if let Some(rep) = inv.reply_opt.take() {
                            let _ = rep.send(Ok(InvocationResponse {
                                head,
                                body,
                                completion: comp_rx,
                            }));
                        }
                    }
                }
            }
            LoopCommand::StreamError { inv_id, msg } => {
                if let Some(inv) = active.get_mut(&inv_id)
                    && let Some(tx) = inv.stream_tx_opt.take()
                {
                    let _ = tx.try_send(Err(EngineError::JsException(msg)));
                }
            }
            LoopCommand::InvocationDone { inv_id, ok, detail } => {
                if let Some(inv) = active.get_mut(&inv_id) {
                    inv.done = Some((ok, detail));
                    completed_ids.push(inv_id);
                }
            }
        }
    }

    // Also collect any invocations whose `done` was set synchronously (e.g. dispatch threw)
    for (&id, inv) in active.iter() {
        if inv.done.is_some() && !completed_ids.contains(&id) {
            completed_ids.push(id);
        }
    }

    for inv_id in completed_ids {
        if let Some(inv) = active.remove(&inv_id) {
            inv.finish_done();
            in_flight.fetch_sub(1, Ordering::AcqRel);
        }
    }

    if active.is_empty() {
        *active_project.lock() = None;
    }
}

fn poison_and_drain(
    managed: &mut Option<ManagedIsolate>,
    active: &mut HashMap<u64, LiveInvocation>,
    in_flight: &Arc<AtomicUsize>,
    active_project: &ActiveProject,
    metrics: &Arc<SharedEngineMetrics>,
    err: EngineError,
) {
    for (_, inv) in active.drain() {
        inv.finish_with_error(err.clone());
        in_flight.fetch_sub(1, Ordering::AcqRel);
    }
    *active_project.lock() = None;
    if let Some(old) = managed.take() {
        metrics
            .cached_contexts
            .fetch_sub(old.contexts.len(), Ordering::Relaxed);
        drop(old);
    }
}

#[cfg(test)]
mod cpu_accounting_tests {
    use super::*;
    use mosetta_host_api::{
        CacheOpUsage, CallScope, ExecutorKind, FetchOpUsage, GrantSpec, HttpRequest, MockHostOps,
        ModuleGraph, ResourceUsageSink, SqlOpUsage, StorageOpUsage,
    };

    #[derive(Debug, Default)]
    struct CpuTurnSpy {
        turns: Mutex<Vec<(ExecutorKind, CpuTurnKind, u64)>>,
    }

    impl ResourceUsageSink for CpuTurnSpy {
        fn record_cpu_turn(&self, executor: ExecutorKind, kind: CpuTurnKind, cpu_us: u64) {
            self.turns.lock().push((executor, kind, cpu_us));
        }
        fn record_sql_op(&self, _executor: ExecutorKind, _usage: SqlOpUsage) {}
        fn record_storage_op(&self, _executor: ExecutorKind, _usage: StorageOpUsage) {}
        fn record_fetch_op(&self, _executor: ExecutorKind, _usage: FetchOpUsage) {}
        fn record_cache_op(&self, _executor: ExecutorKind, _usage: CacheOpUsage) {}
        fn record_buffer_bytes(&self, _bytes: u64) {}
    }

    #[tokio::test]
    async fn v8_reports_startup_dispatch_async_and_terminated_cpu_turns() {
        let engine = V8EngineInner::start(
            V8EngineConfig {
                worker_threads: 2,
                max_cached_contexts_per_thread: 4,
                max_concurrent_per_thread: 4,
            },
            V8EngineOptions::default(),
        )
        .unwrap();
        let host = MockHostOps::new();

        // 1. Cold module with async timer turn (startup + dispatch + timer continuation)
        let module = Arc::new(ModuleGraph::single_esm(
            "prj:acct:async",
            1,
            "index.mjs",
            r#"
            let startupSum = 0;
            for (let i = 0; i < 2000; i++) startupSum += i;
            export default {
                async fetch() {
                    let s = startupSum;
                    for (let i = 0; i < 2000; i++) s += i;
                    await new Promise((r) => setTimeout(r, 5));
                    for (let i = 0; i < 2000; i++) s += i;
                    return new Response(String(s));
                }
            };
            "#,
        ));

        let spy = Arc::new(CpuTurnSpy::default());
        let grant_cold = InvocationGrant::scoped(
            GrantSpec {
                project_id: "acct".into(),
                ..Default::default()
            },
            CallScope {
                initiator_project_id: Some(Arc::from("acct")),
                usage_sink: Some(spy.clone()),
                ..Default::default()
            },
        );
        let req_cold =
            InvocationRequest::new(module.clone(), HttpRequest::get("https://acct.local/"))
                .with_grant(grant_cold.clone());
        let (head, _, stats_cold) = engine
            .invoke(req_cold, host.clone())
            .await
            .unwrap()
            .into_buffered()
            .await
            .unwrap();
        assert_eq!(head.status, 200);
        assert!(grant_cold.has_turn_cpu_accounting());
        assert!(!stats_cold.context_cache_hit);

        let cold_turns = spy.turns.lock().clone();
        assert!(
            cold_turns
                .iter()
                .any(|(e, k, _)| *e == ExecutorKind::Project && *k == CpuTurnKind::Startup),
            "expected startup CPU turn on cold load: {cold_turns:?}"
        );
        let request_turns: Vec<_> = cold_turns
            .iter()
            .filter(|(e, k, _)| *e == ExecutorKind::Project && *k == CpuTurnKind::Turn)
            .collect();
        assert!(
            request_turns.len() >= 2,
            "expected dispatch + timer CPU turns, got {cold_turns:?}"
        );

        // 2. Warm invocation hits cached context (no new Startup turn)
        spy.turns.lock().clear();
        let grant_warm = InvocationGrant::scoped(
            GrantSpec {
                project_id: "acct".into(),
                ..Default::default()
            },
            CallScope {
                initiator_project_id: Some(Arc::from("acct")),
                usage_sink: Some(spy.clone()),
                ..Default::default()
            },
        );
        let req_warm =
            InvocationRequest::new(module.clone(), HttpRequest::get("https://acct.local/"))
                .with_grant(grant_warm.clone());
        let (_, _, stats_warm) = engine
            .invoke(req_warm, host.clone())
            .await
            .unwrap()
            .into_buffered()
            .await
            .unwrap();
        assert!(stats_warm.context_cache_hit);
        let warm_turns = spy.turns.lock().clone();
        assert!(
            !warm_turns.iter().any(|(_, k, _)| *k == CpuTurnKind::Startup),
            "warm hit must not report startup turn: {warm_turns:?}"
        );
        assert!(warm_turns.len() >= 2);

        // 3. System executor working for project initiator attributes to ExecutorKind::System
        let sys_spy = Arc::new(CpuTurnSpy::default());
        let sys_mod = Arc::new(ModuleGraph::single_esm(
            "sys:auth-acct",
            1,
            "index.mjs",
            "export default { fetch() { return new Response('sys-ok'); } };",
        ));
        let sys_grant = InvocationGrant::scoped(
            GrantSpec {
                project_id: "sys:auth".into(),
                ..Default::default()
            },
            CallScope {
                system: true,
                initiator_project_id: Some(Arc::from("acct")),
                usage_sink: Some(sys_spy.clone()),
                ..Default::default()
            },
        );
        let (sys_head, _, _) = engine
            .invoke(
                InvocationRequest::new(sys_mod, HttpRequest::get("https://auth.internal/"))
                    .with_grant(sys_grant),
                host.clone(),
            )
            .await
            .unwrap()
            .into_buffered()
            .await
            .unwrap();
        assert_eq!(sys_head.status, 200);
        let sys_turns = sys_spy.turns.lock().clone();
        assert!(
            sys_turns
                .iter()
                .all(|(e, _, _)| *e == ExecutorKind::System)
                && sys_turns.len() >= 2,
            "system executor turns must carry ExecutorKind::System: {sys_turns:?}"
        );

        // 4. Terminated CPU-limit invocation still reports the actually spent CPU
        let spin_spy = Arc::new(CpuTurnSpy::default());
        let spin_mod = Arc::new(ModuleGraph::single_esm(
            "prj:spin:main",
            1,
            "index.mjs",
            "export default { fetch() { while (true) {} } };",
        ));
        let spin_grant = InvocationGrant::scoped(
            GrantSpec {
                project_id: "spin".into(),
                ..Default::default()
            },
            CallScope {
                initiator_project_id: Some(Arc::from("spin")),
                usage_sink: Some(spin_spy.clone()),
                ..Default::default()
            },
        );
        let limits = ExecutionLimits {
            request_cpu_ms: 25,
            wall_timeout_ms: 2_000,
            ..Default::default()
        };
        let spin_err = engine
            .invoke(
                InvocationRequest::new(spin_mod, HttpRequest::get("https://spin.local/"))
                    .with_grant(spin_grant.clone())
                    .with_limits(limits),
                host,
            )
            .await
            .err()
            .expect("expected CpuLimitExceeded");
        assert!(
            matches!(spin_err, EngineError::CpuLimitExceeded { .. }),
            "expected CpuLimitExceeded, got {spin_err:?}"
        );
        let spin_turns = spin_spy.turns.lock().clone();
        let spin_cpu_us: u64 = spin_turns.iter().map(|(_, _, us)| *us).sum();
        assert!(
            spin_cpu_us >= 10_000,
            "terminated CPU loop must report actual CPU spent: {spin_turns:?}"
        );
        assert!(spin_grant.has_turn_cpu_accounting());

        engine.shutdown().await;
    }
}
