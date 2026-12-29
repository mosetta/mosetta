use crate::bindings::{
    ActiveInvocation, ContextState, LoopCommand, RuntimeCallbacks, install_web_api,
    make_uint8_array,
};
use crate::code_cache::{CacheMetrics, CodeCache};
use crate::fair_pool::{
    FairPool, FairTurn, LaneCompatKey, LeaseGuard, PoolEnqueueError, fair_project_id,
};
use crate::fair_queue::{
    FairQueueConfig, FairQueueError, MAX_WEIGHT, MIN_WEIGHT, RejectReason, TurnTicket,
};
use crate::host_budget::{HostBudget, PreparedReply, Reservation};
use crate::limits::{
    IsolateLimitState, LaneWatchdog, NearHeapLimitContext, TerminationReason,
    make_bounded_allocator, near_heap_limit_callback,
};
use crate::load::{LaneTicket, PoolLoad};
use crate::modules::{ModuleRegistry, dynamic_import_callback, format_tc_error, load_entrypoint};
use crate::platform::ensure_v8_initialized;
use crate::wasm_cache::{
    Fingerprint, WasmCache, WasmScope, grant_owner_fingerprint, owner_fingerprint,
};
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
        owner: Option<Fingerprint>,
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

// Publish availability before sending a terminal reply. A caller awakened by
// completion can immediately submit another project. A stale busy slot would
// send it behind an unrelated request waiting for that very caller.
fn release_lane_slot(in_flight: &AtomicUsize, active_project: &ActiveProject, idle: bool) {
    if idle {
        *active_project.lock() = None;
    }
    in_flight.fetch_sub(1, Ordering::AcqRel);
}
type EngineFairPool = FairPool<PendingInvoke>;
type EngineFairTurn = FairTurn<PendingInvoke>;
type EngineLeaseGuard<'a> = LeaseGuard<'a, PendingInvoke>;

struct FairTicketGuard<'a> {
    pool: &'a EngineFairPool,
    ticket: Option<TurnTicket>,
}

impl Drop for FairTicketGuard<'_> {
    fn drop(&mut self) {
        if let Some(ticket) = self.ticket.take()
            && let Some(FairTurn::Invoke { item, .. }) = self.pool.cancel_turn(ticket)
        {
            item.req.grant.revoke("cancelled in fair queue");
        }
    }
}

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
    owner: Fingerprint,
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

    fn evict(
        &mut self,
        module_id: &str,
        version: Option<u64>,
        owner: Option<Fingerprint>,
    ) -> usize {
        let before = self.contexts.len();
        self.contexts.retain(|c| {
            let graph = &c.registry.graph;
            graph.id != module_id
                || version.is_some_and(|v| graph.version != v)
                || owner.is_some_and(|o| c.owner != o)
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

    fn under_memory_pressure(&mut self, reserve_divisor: usize) -> bool {
        let stats = self.isolate.get_heap_statistics();
        let high = |used: usize, limit: usize| used > limit.saturating_sub(limit / reserve_divisor);
        high(stats.used_heap_size(), stats.heap_size_limit())
            || high(
                self.limit_state
                    .allocated_array_buffer_bytes
                    .load(Ordering::Relaxed),
                self.limit_state.max_array_buffer_bytes,
            )
    }

    /// A bounded number of realms can still keep a large compilation working
    /// set alive during version churn. Collect at two thirds of either budget.
    /// If live data still exceeds half, shed the oldest half of the cache
    /// to leave headroom for startup and avoid collecting on every miss.
    fn reclaim_before_load(&mut self, metrics: &SharedEngineMetrics) {
        if self.contexts.is_empty() || !self.under_memory_pressure(3) {
            return;
        }
        self.isolate.low_memory_notification();
        if self.under_memory_pressure(2) {
            let remove = self.contexts.len().div_ceil(2);
            self.contexts.drain(..remove);
            metrics.cached_contexts.fetch_sub(remove, Ordering::Relaxed);
            self.isolate.low_memory_notification();
        }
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
    fair: Option<Arc<EngineFairPool>>,
}

impl V8EngineInner {
    pub fn start(config: V8EngineConfig, options: V8EngineOptions) -> Result<Self, EngineError> {
        Self::start_with_fair(config, options, None)
    }

    pub fn start_with_fair(
        config: V8EngineConfig,
        options: V8EngineOptions,
        fair_config: Option<FairQueueConfig>,
    ) -> Result<Self, EngineError> {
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
        if fair_config.is_some() && worker_threads < 2 {
            return Err(EngineError::EngineUnavailable(
                "experimental fair scheduling requires at least 2 worker threads for a fixed system/project split"
                    .into(),
            ));
        }
        if fair_config.is_some() && options.system_threads == Some(0) {
            return Err(EngineError::EngineUnavailable(
                "experimental fair scheduling requires a fixed V8 lane split (system_threads != Some(0))"
                    .into(),
            ));
        }
        let (fair_start, fair_count) = lane_range(worker_threads, options.system_threads, false);
        let fair = match fair_config {
            Some(cfg) => Some(Arc::new(FairPool::new(fair_start, fair_count, cfg)?)),
            None => None,
        };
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
            let fair_bg = fair
                .as_ref()
                .filter(|_| idx >= fair_start && idx < fair_start + fair_count)
                .cloned();
            let watchdog = LaneWatchdog::spawn(idx).map_err(|e| {
                EngineError::EngineUnavailable(format!("V8 watchdog unavailable: {e}"))
            })?;
            std::thread::Builder::new()
                .name(format!("mosetta-v8-{idx}"))
                .spawn(move || {
                    worker_thread_main(
                        idx,
                        watchdog,
                        rx,
                        in_flight_bg,
                        active_project_bg,
                        metrics_bg,
                        max_cached,
                        options.code_cache,
                        max_concurrent,
                        platform_bg,
                        fair_bg,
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
            fair,
        })
    }

    pub fn set_project_weight(
        &self,
        project_id: &str,
        weight: u32,
    ) -> Result<(), FairQueueError> {
        if let Some(fair) = &self.fair {
            fair.set_project_weight(project_id, weight)
        } else if project_id.is_empty() {
            Err(FairQueueError::InvalidProjectId)
        } else if !(MIN_WEIGHT..=MAX_WEIGHT).contains(&weight) {
            Err(FairQueueError::InvalidWeight(weight))
        } else {
            Ok(())
        }
    }

    pub fn reset_project_weight(&self, project_id: &str) {
        if let Some(fair) = &self.fair {
            fair.reset_project_weight(project_id);
        }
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

        // 4. Fallback: prefer unbound (`active_project == None`, e.g. still starting up) or
        //    same-project lanes over lanes already bound to a different project/class.
        let mut best: Option<(bool, usize, usize)> = None;
        for offset in 0..count {
            let idx = start + ((preferred - start + offset) % count);
            let load = self.lanes[idx].in_flight.load(Ordering::Acquire);
            let foreign = self.lanes[idx]
                .active_project
                .lock()
                .as_ref()
                .is_some_and(|(class, id)| *class != system || (!system && id != project_id));
            if best.is_none_or(|(bf, bl, _)| (foreign, load) < (bf, bl)) {
                best = Some((foreign, load, idx));
            }
        }
        best.map_or(preferred, |(_, _, idx)| idx)
    }

    fn evict_module_scoped(
        &self,
        module_id: &str,
        version: Option<u64>,
        owner: Option<Fingerprint>,
    ) {
        self.metrics.wasm.evict(module_id, version, owner);
        for lane in &self.lanes {
            if lane
                .tx
                .try_send(WorkerMessage::Evict {
                    module_id: module_id.to_string(),
                    version,
                    owner,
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
            let result = if let Some(fair) = &self.fair
                && !grant.is_system()
            {
                let (start, count) = lane_range(self.lanes.len(), self.system_threads, false);
                let mut h = std::collections::hash_map::DefaultHasher::new();
                req.module.id.hash(&mut h);
                let preferred_lane = start + ((h.finish() as usize) % count);
                let estimated_bytes = req
                    .request
                    .body
                    .len()
                    .saturating_add(req.request.url.len())
                    .saturating_add(256);
                let prio = req.priority;
                let nested_cont = needs_continuation_slot(&grant);
                let compat = LaneCompatKey::from_grant_and_limits(&grant, &req.limits);
                let ticket = LaneTicket::enqueue(&self.metrics.load, preferred_lane);
                let (reply, reply_rx) = oneshot::channel();
                let item = Box::new(PendingInvoke {
                    req,
                    host_ops,
                    reply,
                    submitted,
                    deadline,
                    ticket,
                });
                match fair.enqueue_invoke(
                    compat,
                    prio,
                    preferred_lane,
                    deadline,
                    estimated_bytes,
                    nested_cont,
                    item,
                ) {
                    Ok(fair_ticket) => {
                        let mut cancel_guard = FairTicketGuard {
                            pool: fair,
                            ticket: Some(fair_ticket),
                        };
                        let res = tokio::select! {
                            biased;
                            response = reply_rx => {
                                cancel_guard.ticket = None;
                                response.map_err(|_| {
                                    EngineError::Internal("V8 worker dropped reply channel".into())
                                })?
                            }
                            _ = cancelled.cancelled() => Err(EngineError::Cancelled),
                            _ = tokio::time::sleep_until(deadline.into()) => {
                                Err(EngineError::WallTimeoutExceeded { limit_ms })
                            }
                        };
                        drop(cancel_guard);
                        res
                    }
                    Err(PoolEnqueueError::Closed) => {
                        Err(EngineError::EngineUnavailable("V8 worker thread stopped".into()))
                    }
                    Err(PoolEnqueueError::NoCompatibleLane) => {
                        Err(EngineError::EngineUnavailable("no compatible V8 lane available".into()))
                    }
                    Err(PoolEnqueueError::Rejected(RejectReason::Expired)) => {
                        Err(EngineError::WallTimeoutExceeded { limit_ms })
                    }
                    Err(PoolEnqueueError::Rejected(reason)) => Err(
                        EngineError::EngineUnavailable(format!(
                            "V8 fair queue rejected request: {reason:?}"
                        )),
                    ),
                }
            } else {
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
                tokio::select! {
                    biased;
                    response = submit => response,
                    _ = cancelled.cancelled() => Err(EngineError::Cancelled),
                    _ = tokio::time::sleep_until(deadline.into()) => Err(EngineError::WallTimeoutExceeded { limit_ms }),
                }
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
        self.evict_module_scoped(module_id, version, None);
    }

    fn evict_module_for_owner(
        &self,
        module_id: &str,
        version: Option<u64>,
        system: bool,
        owner: &str,
    ) {
        self.evict_module_scoped(module_id, version, Some(owner_fingerprint(system, owner)));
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
            if let Some(fair) = &self.fair {
                for turn in fair.shutdown() {
                    if let FairTurn::Invoke { item, .. } = turn {
                        item.req.grant.revoke("worker shutting down");
                        let _ = item.reply.send(Err(EngineError::EngineUnavailable(
                            "V8 worker shutting down".into(),
                        )));
                    }
                }
            }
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
            limit_mb: limits.heap_max_mb,
        },
        TerminationReason::ArrayBufferLimit => EngineError::MemoryLimitExceeded {
            limit_mb: limits.max_array_buffer_mb,
        },
        TerminationReason::Cancelled => EngineError::Cancelled,
        TerminationReason::None => EngineError::JsException(fallback),
    }
}

#[allow(clippy::too_many_arguments)]
fn worker_thread_main(
    lane_idx: usize,
    watchdog: LaneWatchdog,
    mut rx: mpsc::Receiver<WorkerMessage>,
    in_flight: Arc<AtomicUsize>,
    active_project: ActiveProject,
    metrics: Arc<SharedEngineMetrics>,
    max_cached_contexts: usize,
    code_cache: bool,
    max_concurrent: usize,
    platform: v8::SharedRef<v8::Platform>,
    fair_pool: Option<Arc<EngineFairPool>>,
) {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("v8 worker tokio runtime");
    let local = tokio::task::LocalSet::new();

    local.block_on(&rt, async move {
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel::<LoopCommand>();
        let (evt_tx, mut evt_rx) = mpsc::unbounded_channel::<AsyncEvent>();
        let mut platform_pump = tokio::time::interval(Duration::from_millis(2));
        platform_pump.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let fair_notify = fair_pool.as_ref().map(|fp| fp.lane_notify(lane_idx));
        let mut w = WorkerLoop {
            lane_idx,
            watchdog,
            in_flight,
            active_project,
            metrics,
            max_cached_contexts,
            code_cache,
            max_concurrent,
            platform,
            fair_pool,
            managed: None,
            active: HashMap::new(),
            pending: AgingPriorityQueue::new(AgingConfig::default()),
            event_queue: AgingPriorityQueue::new(AgingConfig::default()),
            next_inv_id: 1,
            cmd_tx,
            cmd_rx,
            evt_tx,
            fair_expired: Vec::new(),
            local_continuations: HashMap::new(),
            next_cont_id: 1,
            last_fair_project: None,
        };
        let mut turns_since_service: u32 = 0;
        let mut last_service_at = Instant::now();

        loop {
            // Reap expired/revoked invocations and prune invalidated realms before
            // servicing control messages or admitting any new JS turn.
            w.reap_stopped();

            // Bounded control-plane service on fair lanes: never let an always-ready
            // FairPool starve Evict / Sample / Shutdown arriving on `rx`.
            if w.fair_pool.is_some() {
                let mut should_exit = false;
                for _ in 0..16 {
                    match rx.try_recv() {
                        Ok(msg) => {
                            if w.handle_message(msg) {
                                should_exit = true;
                                break;
                            }
                        }
                        Err(mpsc::error::TryRecvError::Empty) => break,
                        Err(mpsc::error::TryRecvError::Disconnected) => {
                            w.shutdown();
                            should_exit = true;
                            break;
                        }
                    }
                }
                if should_exit {
                    break;
                }
            }

            // Drain immediately ready cancellations before admitting new JS turns.
            while let Ok(evt) = evt_rx.try_recv() {
                w.route_event(evt);
            }
            if let Some(queued_evt) = w.event_queue.pop() {
                w.handle_event(queued_evt.item, None);
                continue;
            }
            // 1. Drain any pending invocations that can now enter the isolate in P0 > P1 > P2 order
            while let Some(queued) = w.pending.pop_matching(Instant::now(), |item| {
                item.reply.is_closed()
                    || !item.req.grant.is_active()
                    || can_accept_now(&w.managed, &w.active, w.max_concurrent, &item.req)
            }) {
                w.start_item(queued.item, None);
                w.reap_stopped();
            }

            // 1b. Experimental fair-queue dispatch for project turns (New + Pinned continuations).
            if w.dispatch_one_fair() {
                // Periodically yield back to the current-thread Tokio executor so
                // spawn_local timers, host ops, cancel watchers, and V8 platform tasks
                // make bounded progress even under continuous FairPool CPU saturation.
                turns_since_service += 1;
                let service_due = last_service_at.elapsed() >= Duration::from_millis(2);
                if turns_since_service >= 8 || service_due {
                    if service_due && !w.active.is_empty() {
                        w.pump_platform();
                    }
                    tokio::task::yield_now().await;
                    turns_since_service = 0;
                    last_service_at = Instant::now();
                }
                continue;
            }

            // 2. If completely idle, block on channel recv / fair notify (zero idle wakeups)
            if w.active.is_empty() {
                w.event_queue.drain_all();
                w.local_continuations.clear();
                turns_since_service = 0;
                last_service_at = Instant::now();
                if let Some(fp) = &w.fair_pool
                    && !fp.prepare_sleep(w.lane_idx)
                {
                    continue;
                }
                let msg = if let Some(notify) = &fair_notify {
                    tokio::select! {
                        biased;
                        m = rx.recv() => match m {
                            Some(msg) => msg,
                            None => {
                                w.shutdown();
                                break;
                            }
                        },
                        _ = notify.notified() => continue,
                    }
                } else {
                    let Some(msg) = rx.recv().await else {
                        w.shutdown();
                        break;
                    };
                    msg
                };
                if w.handle_message(msg) {
                    break;
                }
                continue;
            }

            // 3. Active invocations present: multiplex I/O completions, new same-project
            //    invocations, wall-clock deadlines, and V8 platform tasks.
            turns_since_service = 0;
            last_service_at = Instant::now();
            let earliest_deadline = w
                .active
                .values()
                .map(|inv| inv.wall_deadline)
                .min()
                .unwrap_or_else(Instant::now);

            tokio::select! {
                biased;
                Some(evt) = evt_rx.recv() => {
                    w.route_event(evt);
                    while let Ok(more) = evt_rx.try_recv() {
                        w.route_event(more);
                    }
                    if let Some(queued_evt) = w.event_queue.pop() {
                        w.handle_event(queued_evt.item, None);
                    }
                }
                maybe_msg = rx.recv() => {
                    match maybe_msg {
                        None => {
                            w.shutdown();
                            break;
                        }
                        Some(msg) => {
                            if w.handle_message(msg) {
                                break;
                            }
                        }
                    }
                }
                _ = async {
                    if let Some(notify) = &fair_notify {
                        notify.notified().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {}
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(earliest_deadline)) => {
                    // Expire before the next admission.
                }
                _ = platform_pump.tick() => {
                    w.pump_platform();
                }
            }
        }
    });
}

struct WorkerLoop {
    lane_idx: usize,
    watchdog: LaneWatchdog,
    in_flight: Arc<AtomicUsize>,
    active_project: ActiveProject,
    metrics: Arc<SharedEngineMetrics>,
    max_cached_contexts: usize,
    code_cache: bool,
    max_concurrent: usize,
    platform: v8::SharedRef<v8::Platform>,
    fair_pool: Option<Arc<EngineFairPool>>,
    managed: Option<ManagedIsolate>,
    active: HashMap<u64, LiveInvocation>,
    pending: AgingPriorityQueue<PendingInvoke>,
    event_queue: AgingPriorityQueue<AsyncEvent>,
    next_inv_id: u64,
    cmd_tx: mpsc::UnboundedSender<LoopCommand>,
    cmd_rx: mpsc::UnboundedReceiver<LoopCommand>,
    evt_tx: mpsc::UnboundedSender<AsyncEvent>,
    fair_expired: Vec<EngineFairTurn>,
    local_continuations: HashMap<u64, AsyncEvent>,
    next_cont_id: u64,
    last_fair_project: Option<String>,
}

impl WorkerLoop {
    fn reap_stopped(&mut self) {
        if !self.active.is_empty() {
            let now = Instant::now();
            let expired: Vec<_> = self
                .active
                .iter()
                .filter_map(|(&id, inv)| inv.stop_reason(now).map(|err| (id, err)))
                .collect();
            for (id, err) in expired {
                if let Some(inv) = self.active.remove(&id) {
                    cancel_fair_invocation(
                        self.fair_pool.as_deref(),
                        self.lane_idx,
                        &inv.grant,
                        id,
                        &mut self.local_continuations,
                    );
                    release_lane_slot(&self.in_flight, &self.active_project, self.active.is_empty());
                    inv.finish_with_error(err);
                }
            }
            self.sync_fair_lane();
        }
        if let Some(m) = &mut self.managed {
            m.prune_invalid(&self.metrics);
        }
    }

    fn sync_fair_lane(&self) {
        sync_fair_lane_state(self.fair_pool.as_deref(), self.lane_idx, &self.active);
    }

    fn route_event(&mut self, evt: AsyncEvent) {
        route_async_event(
            evt,
            self.lane_idx,
            self.fair_pool.as_deref(),
            &mut self.active,
            &self.in_flight,
            &self.active_project,
            &mut self.event_queue,
            &mut self.local_continuations,
            &mut self.next_cont_id,
        );
    }

    fn start_item(&mut self, item: PendingInvoke, lease: Option<EngineLeaseGuard<'_>>) {
        let inv_id = self.next_inv_id;
        self.next_inv_id = self.next_inv_id.wrapping_add(1).max(1);
        start_invocation(
            inv_id,
            item,
            &mut self.managed,
            &mut self.active,
            &self.in_flight,
            &self.active_project,
            &self.metrics,
            self.max_cached_contexts,
            self.code_cache,
            &self.platform,
            &self.watchdog,
            &self.cmd_tx,
            &mut self.cmd_rx,
            &self.evt_tx,
            lease,
            self.fair_pool.as_deref(),
            self.lane_idx,
            &mut self.local_continuations,
        );
        self.sync_fair_lane();
    }

    fn handle_event(&mut self, evt: AsyncEvent, lease: Option<EngineLeaseGuard<'_>>) {
        handle_async_event(
            evt,
            &mut self.managed,
            &mut self.active,
            &self.in_flight,
            &self.active_project,
            &self.metrics,
            &self.platform,
            &self.watchdog,
            &mut self.cmd_rx,
            &self.evt_tx,
            lease,
            self.fair_pool.as_deref(),
            self.lane_idx,
            &mut self.local_continuations,
        );
        self.sync_fair_lane();
    }

    fn dispatch_one_fair(&mut self) -> bool {
        let Some(fp) = self.fair_pool.clone() else {
            return false;
        };
        let locked_key = self
            .active
            .values()
            .next()
            .map(|inv| LaneCompatKey::from_grant_and_limits(&inv.grant, &inv.limits));
        let foreground = self.active.values().filter(|inv| inv.is_foreground()).count();
        let max_total = self.max_concurrent.saturating_mul(8).max(128);
        let isolate_unready = self
            .managed
            .as_ref()
            .is_none_or(|m| m.limit_state.is_poisoned());
        let pinned_only = !self.active.is_empty()
            && (foreground >= self.max_concurrent
                || self.active.len() >= max_total
                || isolate_unready);
        let popped = fp.pop_for_lane(
            self.lane_idx,
            locked_key.as_ref(),
            self.last_fair_project.as_deref(),
            pinned_only,
            &mut self.fair_expired,
        );
        fail_fair_expired(
            self.lane_idx,
            &mut self.fair_expired,
            &mut self.local_continuations,
        );
        let Some((turn, lease)) = popped else {
            return false;
        };
        match turn {
            FairTurn::Invoke { mut item, .. } => {
                if item.reply.is_closed() || !item.req.grant.is_active() {
                    item.req.grant.revoke("cancelled before start");
                    let _ = item.reply.send(Err(EngineError::Cancelled));
                    lease.finish_cancelled_before_run();
                } else if !can_accept_now(&self.managed, &self.active, self.max_concurrent, &item.req)
                {
                    lease.finish_cancelled_before_run();
                    if self.pending.len() >= 256
                        || nested_wait_would_block(&self.active, &item.req.grant)
                    {
                        let reason = "no compatible V8 lane available";
                        item.req.grant.revoke(reason);
                        let _ = item
                            .reply
                            .send(Err(EngineError::EngineUnavailable(reason.into())));
                    } else {
                        self.in_flight.fetch_add(1, Ordering::AcqRel);
                        let prio = item.req.priority;
                        self.pending.push(prio, *item);
                    }
                } else {
                    item.ticket = LaneTicket::enqueue(&self.metrics.load, self.lane_idx);
                    self.in_flight.fetch_add(1, Ordering::AcqRel);
                    self.last_fair_project = Some(fair_project_id(&item.req.grant).to_owned());
                    self.start_item(*item, Some(lease));
                }
            }
            FairTurn::Continuation { lane, cont_id } => {
                debug_assert_eq!(lane, self.lane_idx);
                if lane == self.lane_idx
                    && let Some(evt) = self.local_continuations.remove(&cont_id)
                {
                    self.handle_event(evt, Some(lease));
                } else {
                    lease.finish_cancelled_before_run();
                }
            }
        }
        self.sync_fair_lane();
        true
    }

    fn shutdown(&mut self) {
        let err = EngineError::EngineUnavailable("V8 worker shutting down".into());
        for (_, inv) in self.active.drain() {
            release_lane_slot(&self.in_flight, &self.active_project, true);
            inv.finish_with_error(err.clone());
        }
        for queued in self.pending.drain_all() {
            let item = queued.item;
            item.req.grant.revoke("worker shutting down");
            release_lane_slot(&self.in_flight, &self.active_project, self.active.is_empty());
            let _ = item.reply.send(Err(err.clone()));
        }
        if let Some(fp) = &self.fair_pool {
            fp.abort_lane(self.lane_idx, 0, &mut self.fair_expired);
            fail_fair_aborted(
                self.lane_idx,
                &mut self.fair_expired,
                &err,
                &mut self.local_continuations,
            );
        }
        self.local_continuations.clear();
        *self.active_project.lock() = None;
        if let Some(m) = self.managed.take() {
            self.metrics
                .cached_contexts
                .fetch_sub(m.contexts.len(), Ordering::Relaxed);
            drop(m);
        }
    }

    /// Unified control/invoke message handler shared by idle recv, active select, and bounded
    /// fair-loop control polling. Returns `true` when the worker loop should exit (`Shutdown`).
    fn handle_message(&mut self, msg: WorkerMessage) -> bool {
        match msg {
            WorkerMessage::Shutdown => {
                self.shutdown();
                true
            }
            #[cfg(feature = "heap-diagnostics")]
            WorkerMessage::Sample(reply) => {
                self.reap_stopped();
                let sample = if self.active.is_empty() {
                    self.managed.as_mut().map(|m| {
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
                    })
                } else {
                    None
                };
                let _ = reply.send(sample);
                false
            }
            WorkerMessage::Evict {
                module_id,
                version,
                owner,
            } => {
                if let Some(m) = self.managed.as_mut() {
                    let removed = m.evict(&module_id, version, owner);
                    self.metrics
                        .cached_contexts
                        .fetch_sub(removed, Ordering::Relaxed);
                }
                false
            }
            WorkerMessage::Invoke(item) => {
                // While `select!` was blocked on `rx`, an active invocation may have
                // expired or been revoked before its timer/watcher event ran. Reap it
                // and prune its retired realm before deciding admission or cache reuse.
                self.reap_stopped();
                if !self.active.is_empty()
                    && can_accept_now(&self.managed, &self.active, self.max_concurrent, &item.req)
                    && (self.pending.is_empty()
                        || item.req.grant.is_nested()
                        || item.req.priority == Priority::Critical)
                {
                    self.start_item(*item, None);
                } else if !self.active.is_empty()
                    && (self.pending.len() >= 256
                        || nested_wait_would_block(&self.active, &item.req.grant))
                {
                    let reason = "no compatible V8 lane available";
                    item.req.grant.revoke(reason);
                    release_lane_slot(&self.in_flight, &self.active_project, self.active.is_empty());
                    let _ = item
                        .reply
                        .send(Err(EngineError::EngineUnavailable(reason.into())));
                } else {
                    let prio = item.req.priority;
                    self.pending.push(prio, *item);
                }
                false
            }
        }
    }

    fn pump_platform(&mut self) {
        // A platform task (e.g. WebAssembly.compile) may resolve untrusted JS.
        // Charge the checkpoint just like an ordinary async continuation.
        let active_ids: Vec<u64> = self.active.keys().copied().collect();
        for inv_id in active_ids {
            let Some(m) = self.managed.as_mut() else {
                break;
            };
            let Some(inv) = self.active.get_mut(&inv_id) else {
                continue;
            };
            let wd = self.watchdog.arm(
                m.isolate.thread_safe_handle(),
                m.limit_state.clone(),
                inv.remaining_cpu_ms(),
                inv.remaining_wall_ms(),
                TerminationReason::RequestCpuLimit,
                (inv.cancel.clone(), inv.grant.cancel_token()),
            );
            inv.realm.state.current_inv.set(Some(inv_id));
            while v8::Platform::pump_message_loop(&self.platform, &m.isolate, false) {}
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
                if let Some(fp) = &self.fair_pool
                    && !inv.grant.is_system()
                {
                    fp.charge_unleased_cpu(fair_project_id(&inv.grant), used_us);
                }
            }
            check_after_slice(
                inv_id,
                &mut self.managed,
                &mut self.active,
                &self.in_flight,
                &self.active_project,
                &self.metrics,
                &mut self.cmd_rx,
                &self.evt_tx,
                self.fair_pool.as_deref(),
                self.lane_idx,
                &mut self.local_continuations,
            );
        }
        self.sync_fair_lane();
    }
}

fn sync_fair_lane_state(
    fair_pool: Option<&EngineFairPool>,
    lane_idx: usize,
    active: &HashMap<u64, LiveInvocation>,
) {
    let Some(fp) = fair_pool else {
        return;
    };
    if let Some(inv) = active.values().next() {
        fp.set_lane_locked(
            lane_idx,
            LaneCompatKey::from_grant_and_limits(&inv.grant, &inv.limits),
        );
    } else {
        fp.set_lane_open(lane_idx);
    }
}

fn cancel_fair_invocation(
    fair_pool: Option<&EngineFairPool>,
    lane_idx: usize,
    grant: &InvocationGrant,
    inv_id: u64,
    local_continuations: &mut HashMap<u64, AsyncEvent>,
) {
    if let Some(fp) = fair_pool
        && !grant.is_system()
    {
        let mut dropped = Vec::new();
        fp.cancel_invocation(lane_idx, fair_project_id(grant), inv_id, &mut dropped);
        drop_fair_continuations(lane_idx, &mut dropped, local_continuations);
    }
}

fn drop_fair_continuations(
    lane_idx: usize,
    turns: &mut Vec<EngineFairTurn>,
    local_continuations: &mut HashMap<u64, AsyncEvent>,
) {
    for turn in turns.drain(..) {
        if let FairTurn::Continuation { lane, cont_id } = turn {
            debug_assert_eq!(lane, lane_idx);
            if lane == lane_idx {
                local_continuations.remove(&cont_id);
            }
        }
    }
}

fn fail_fair_expired(
    lane_idx: usize,
    turns: &mut Vec<EngineFairTurn>,
    local_continuations: &mut HashMap<u64, AsyncEvent>,
) {
    for turn in turns.drain(..) {
        match turn {
            FairTurn::Invoke { item, .. } => {
                item.req.grant.revoke("expired in V8 queue");
                let _ = item.reply.send(Err(EngineError::WallTimeoutExceeded {
                    limit_ms: item.req.limits.wall_timeout_ms,
                }));
            }
            FairTurn::Continuation { lane, cont_id } => {
                debug_assert_eq!(lane, lane_idx);
                if lane == lane_idx {
                    local_continuations.remove(&cont_id);
                }
            }
        }
    }
}

fn fail_fair_aborted(
    lane_idx: usize,
    turns: &mut Vec<EngineFairTurn>,
    err: &EngineError,
    local_continuations: &mut HashMap<u64, AsyncEvent>,
) {
    for turn in turns.drain(..) {
        match turn {
            FairTurn::Invoke { item, .. } => {
                item.req.grant.revoke(err.to_string());
                let _ = item.reply.send(Err(err.clone()));
            }
            FairTurn::Continuation { lane, cont_id } => {
                debug_assert_eq!(lane, lane_idx);
                if lane == lane_idx {
                    local_continuations.remove(&cont_id);
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn route_async_event(
    evt: AsyncEvent,
    lane_idx: usize,
    fair_pool: Option<&EngineFairPool>,
    active: &mut HashMap<u64, LiveInvocation>,
    in_flight: &Arc<AtomicUsize>,
    active_project: &ActiveProject,
    event_queue: &mut AgingPriorityQueue<AsyncEvent>,
    local_continuations: &mut HashMap<u64, AsyncEvent>,
    next_cont_id: &mut u64,
) {
    let prio = async_event_priority(&evt, active);
    let Some(fp) = fair_pool else {
        event_queue.push(prio, evt);
        return;
    };
    let inv_id = match &evt {
        AsyncEvent::RequestCancelled(_) | AsyncEvent::StreamCancelled(_) => {
            event_queue.push(Priority::Critical, evt);
            return;
        }
        AsyncEvent::FireTimer { inv_id, .. }
        | AsyncEvent::HostOpDone { inv_id, .. }
        | AsyncEvent::StreamWriteDone { inv_id, .. } => *inv_id,
    };
    let Some(inv) = active.get(&inv_id) else {
        // Invocation already finished/aborted (e.g. losing branch of Promise.race);
        // drop immediately to release any attached HostOpDone reservation.
        drop(evt);
        return;
    };
    if inv.grant.is_system() {
        event_queue.push(prio, evt);
        return;
    }
    let cont_id = *next_cont_id;
    *next_cont_id = next_cont_id.wrapping_add(1).max(1);
    match fp.enqueue_continuation(
        lane_idx,
        fair_project_id(&inv.grant),
        inv_id,
        inv.priority,
        inv.wall_deadline,
        cont_id,
    ) {
        Ok(()) => {
            local_continuations.insert(cont_id, evt);
        }
        Err(err) => {
            // Never bypass FairPool quotas or leases by falling back into `event_queue`.
            drop(evt);
            if let Some(inv) = active.remove(&inv_id) {
                cancel_fair_invocation(Some(fp), lane_idx, &inv.grant, inv_id, local_continuations);
                let engine_err = match err {
                    PoolEnqueueError::Closed => {
                        EngineError::EngineUnavailable("V8 worker shutting down".into())
                    }
                    PoolEnqueueError::Rejected(RejectReason::Expired) => {
                        EngineError::WallTimeoutExceeded {
                            limit_ms: inv.limits.wall_timeout_ms,
                        }
                    }
                    PoolEnqueueError::NoCompatibleLane | PoolEnqueueError::Rejected(_) => {
                        EngineError::EngineUnavailable(
                            "V8 fair continuation queue overloaded".into(),
                        )
                    }
                };
                release_lane_slot(in_flight, active_project, active.is_empty());
                inv.finish_with_error(engine_err);
                sync_fair_lane_state(Some(fp), lane_idx, active);
            }
        }
    }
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
    mut lease: Option<EngineLeaseGuard<'_>>,
    fair_pool: Option<&EngineFairPool>,
    lane_idx: usize,
    local_continuations: &mut HashMap<u64, AsyncEvent>,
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

    let stop_before_start = |now: Instant| {
        if now >= wall_deadline {
            grant.revoke("expired in V8 queue");
            Some(EngineError::WallTimeoutExceeded {
                limit_ms: limits.wall_timeout_ms,
            })
        } else if cancel.is_cancelled() || !grant.is_active() || reply.is_closed() {
            grant.revoke("cancelled before start");
            Some(EngineError::Cancelled)
        } else {
            None
        }
    };
    if let Some(err) = stop_before_start(wall_start) {
        release_lane_slot(in_flight, active_project, active.is_empty());
        let _ = reply.send(Err(err));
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
    let cache_key = (m.max_cached_contexts != 0
        && limits.context_policy == ContextPolicy::Reusable)
        .then(|| authority_key(&grant));
    let cached = cache_key
        .and_then(|key| m.find_cached(&req, key))
        .and_then(|realm| {
            let now = Instant::now();
            let has_stopped = active
                .values()
                .any(|inv| Rc::ptr_eq(&inv.realm, &realm) && inv.stop_reason(now).is_some());
            if has_stopped {
                realm.reusable.set(false);
                m.prune_invalid(metrics);
                None
            } else {
                Some(realm)
            }
        });
    let (realm, cache_hit) = if let Some(realm) = cached {
        metrics.context_cache_hits.fetch_add(1, Ordering::Relaxed);
        (realm, true)
    } else {
        metrics.context_cache_misses.fetch_add(1, Ordering::Relaxed);
        if active.is_empty() {
            m.reclaim_before_load(metrics);
        }
        // Collection may have consumed the remaining wall budget.
        if let Some(err) = stop_before_start(Instant::now()) {
            release_lane_slot(in_flight, active_project, active.is_empty());
            let _ = reply.send(Err(err));
            return;
        }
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
                        owner: grant_owner_fingerprint(&grant),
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
        if let Some(g) = lease.as_mut() {
            g.add_cpu(used_us);
        } else if let Some(fp) = fair_pool
            && !grant.is_system()
        {
            fp.charge_unleased_cpu(fair_project_id(&grant), used_us);
        }
        tracing::debug!(
            startup_cpu_us = used_us,
            startup_wall_us = wall_start.elapsed().as_micros() as u64,
            queue_us = wall_start.duration_since(submitted).as_micros() as u64,
            system = grant.is_system(),
            nested = grant.is_nested(),
            "V8 module initialization"
        );
        let term = m.limit_state.termination();
        if term != TerminationReason::None {
            if let Some(g) = lease.take() {
                g.finish_err();
            }
            let err = termination_to_error(term, &limits, used_us, "Startup terminated".into());
            grant.revoke("startup terminated");
            release_lane_slot(in_flight, active_project, active.is_empty());
            let _ = reply.send(Err(err.clone()));
            poison_and_drain(
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                err,
                fair_pool,
                lane_idx,
                local_continuations,
            );
            return;
        }
        if used_us > limits.startup_cpu_ms.saturating_mul(1_000) {
            if let Some(g) = lease.take() {
                g.finish_err();
            }
            grant.revoke("startup CPU exhausted");
            release_lane_slot(in_flight, active_project, active.is_empty());
            let _ = reply.send(Err(EngineError::StartupCpuLimitExceeded {
                limit_ms: limits.startup_cpu_ms,
            }));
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
                if let Some(g) = lease.take() {
                    g.finish_err();
                }
                grant.revoke("module load failed");
                release_lane_slot(in_flight, active_project, active.is_empty());
                let _ = reply.send(Err(e.clone()));
                if m.limit_state.is_poisoned() {
                    poison_and_drain(
                        managed,
                        active,
                        in_flight,
                        active_project,
                        metrics,
                        e,
                        fair_pool,
                        lane_idx,
                        local_continuations,
                    );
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
        release_lane_slot(in_flight, active_project, active.is_empty());
        live.finish_with_error(err);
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
    if let Some(g) = lease.as_mut() {
        g.add_cpu(used_us);
    } else if let Some(fp) = fair_pool
        && !live.grant.is_system()
    {
        fp.charge_unleased_cpu(fair_project_id(&live.grant), used_us);
    }

    let term = m.limit_state.termination();
    if term != TerminationReason::None {
        if let Some(g) = lease.take() {
            g.finish_err();
        }
        let err = termination_to_error(term, &limits, live.cpu_used_us, "Execution terminated".into());
        release_lane_slot(in_flight, active_project, active.is_empty());
        live.finish_with_error(err.clone());
        poison_and_drain(
            managed,
            active,
            in_flight,
            active_project,
            metrics,
            err,
            fair_pool,
            lane_idx,
            local_continuations,
        );
        while cmd_rx.try_recv().is_ok() {}
        return;
    }

    if let Some(err) = live.stop_reason(Instant::now()) {
        if let Some(g) = lease.take() {
            g.finish_err();
        }
        release_lane_slot(in_flight, active_project, active.is_empty());
        live.finish_with_error(err);
        drain_loop_commands(
            active,
            in_flight,
            active_project,
            cmd_rx,
            evt_tx,
            fair_pool,
            lane_idx,
            local_continuations,
        );
        return;
    }
    if let Some(err) = dispatch_err {
        if let Some(g) = lease.take() {
            g.finish_err();
        }
        live.realm.reusable.set(false);
        live.done = Some((false, err));
    } else if let Some(g) = lease.take() {
        g.finish_ok();
    }
    active.insert(inv_id, live);
    drain_loop_commands(
        active,
        in_flight,
        active_project,
        cmd_rx,
        evt_tx,
        fair_pool,
        lane_idx,
        local_continuations,
    );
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
    mut lease: Option<EngineLeaseGuard<'_>>,
    fair_pool: Option<&EngineFairPool>,
    lane_idx: usize,
    local_continuations: &mut HashMap<u64, AsyncEvent>,
) {
    match evt {
        AsyncEvent::RequestCancelled(inv_id) => {
            if let Some(inv) = active.remove(&inv_id) {
                cancel_fair_invocation(fair_pool, lane_idx, &inv.grant, inv_id, local_continuations);
                release_lane_slot(in_flight, active_project, active.is_empty());
                inv.finish_with_error(EngineError::Cancelled);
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
            if let Some(fp) = fair_pool
                && !inv.grant.is_system()
            {
                fp.charge_unleased_cpu(fair_project_id(&inv.grant), used_us);
            }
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
                fair_pool,
                lane_idx,
                local_continuations,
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
            settle_slice_lease(&mut lease, used_us, m, inv, fair_pool);
            check_after_slice(
                inv_id,
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                cmd_rx,
                evt_tx,
                fair_pool,
                lane_idx,
                local_continuations,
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
                    cancel_fair_invocation(
                        fair_pool,
                        lane_idx,
                        &inv.grant,
                        inv_id,
                        local_continuations,
                    );
                    release_lane_slot(in_flight, active_project, active.is_empty());
                    inv.finish_with_error(err);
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
            settle_slice_lease(&mut lease, used_us, m, inv, fair_pool);
            check_after_slice(
                inv_id,
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                cmd_rx,
                evt_tx,
                fair_pool,
                lane_idx,
                local_continuations,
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
            settle_slice_lease(&mut lease, used_us, m, inv, fair_pool);
            check_after_slice(
                inv_id,
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                cmd_rx,
                evt_tx,
                fair_pool,
                lane_idx,
                local_continuations,
            );
        }
    }
}

fn settle_slice_lease(
    lease: &mut Option<EngineLeaseGuard<'_>>,
    used_us: u64,
    m: &ManagedIsolate,
    inv: &LiveInvocation,
    fair_pool: Option<&EngineFairPool>,
) {
    let Some(mut g) = lease.take() else {
        if let Some(fp) = fair_pool
            && !inv.grant.is_system()
        {
            fp.charge_unleased_cpu(fair_project_id(&inv.grant), used_us);
        }
        return;
    };
    g.add_cpu(used_us);
    let failed = m.limit_state.termination() != TerminationReason::None
        || inv.stop_reason(Instant::now()).is_some();
    if failed {
        g.finish_err();
    } else {
        g.finish_ok();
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
    fair_pool: Option<&EngineFairPool>,
    lane_idx: usize,
    local_continuations: &mut HashMap<u64, AsyncEvent>,
) {
    if let Some(m) = managed.as_mut() {
        let term = m.limit_state.termination();
        if term != TerminationReason::None {
            let err = if let Some(inv) = active.get(&inv_id) {
                termination_to_error(term, &inv.limits, inv.cpu_used_us, "Execution terminated".into())
            } else {
                EngineError::Internal("Execution terminated".into())
            };
            poison_and_drain(
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                err,
                fair_pool,
                lane_idx,
                local_continuations,
            );
            while cmd_rx.try_recv().is_ok() {}
            return;
        }
        // A cumulative CPU overrun between turns need not terminate the isolate.
        if let Some(err) = active
            .get(&inv_id)
            .and_then(|inv| inv.stop_reason(Instant::now()))
            && let Some(removed) = active.remove(&inv_id)
        {
            cancel_fair_invocation(
                fair_pool,
                lane_idx,
                &removed.grant,
                inv_id,
                local_continuations,
            );
            release_lane_slot(in_flight, active_project, active.is_empty());
            removed.finish_with_error(err);
        }
    }
    drain_loop_commands(
        active,
        in_flight,
        active_project,
        cmd_rx,
        evt_tx,
        fair_pool,
        lane_idx,
        local_continuations,
    );
}

#[allow(clippy::too_many_arguments)]
fn drain_loop_commands(
    active: &mut HashMap<u64, LiveInvocation>,
    in_flight: &Arc<AtomicUsize>,
    active_project: &ActiveProject,
    cmd_rx: &mut mpsc::UnboundedReceiver<LoopCommand>,
    evt_tx: &mpsc::UnboundedSender<AsyncEvent>,
    fair_pool: Option<&EngineFairPool>,
    lane_idx: usize,
    local_continuations: &mut HashMap<u64, AsyncEvent>,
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
                            // spawn_local already defers delivery to another turn. A
                            // zero-delay timeout does not need a clock tick, but it must
                            // still yield to I/O, cancellation and other timers.
                            if delay_ms != 0 {
                                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                            }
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
                    cancel_fair_invocation(
                        fair_pool,
                        lane_idx,
                        &inv.grant,
                        inv_id,
                        local_continuations,
                    );
                    release_lane_slot(in_flight, active_project, active.is_empty());
                    inv.finish_with_error(err);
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
            cancel_fair_invocation(fair_pool, lane_idx, &inv.grant, inv_id, local_continuations);
            release_lane_slot(in_flight, active_project, active.is_empty());
            inv.finish_done();
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn poison_and_drain(
    managed: &mut Option<ManagedIsolate>,
    active: &mut HashMap<u64, LiveInvocation>,
    in_flight: &Arc<AtomicUsize>,
    active_project: &ActiveProject,
    metrics: &Arc<SharedEngineMetrics>,
    err: EngineError,
    fair_pool: Option<&EngineFairPool>,
    lane_idx: usize,
    local_continuations: &mut HashMap<u64, AsyncEvent>,
) {
    for (_, inv) in active.drain() {
        release_lane_slot(in_flight, active_project, true);
        inv.finish_with_error(err.clone());
    }
    if let Some(fp) = fair_pool {
        let mut dropped = Vec::new();
        fp.abort_lane(lane_idx, 0, &mut dropped);
        fail_fair_aborted(lane_idx, &mut dropped, &err, local_continuations);
    }
    local_continuations.clear();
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

#[cfg(test)]
mod lane_completion_tests {
    use super::*;
    use mosetta_host_api::{HostOpRequest, HostOpResponse, HttpRequest, ModuleGraph};

    // Destruction of the host can take arbitrarily long. Inspect the lane
    // synchronously on the worker, after the completion sender wakes its caller.
    struct LastHost {
        load: Arc<AtomicUsize>,
        project: ActiveProject,
        observed: Option<oneshot::Sender<(usize, bool)>>,
    }

    impl Drop for LastHost {
        fn drop(&mut self) {
            let _ = self.observed.take().unwrap().send((
                self.load.load(Ordering::Acquire),
                self.project.lock().is_some(),
            ));
        }
    }

    impl HostOps for LastHost {
        fn invoke<'a>(
            &'a self,
            _grant: &'a InvocationGrant,
            _op: HostOpRequest,
        ) -> BoxFuture<'a, Result<HostOpResponse, EngineError>> {
            panic!("unexpected host call");
        }
    }

    #[tokio::test]
    async fn lane_becomes_available_before_completed_call_drops_its_host() {
        let engine = V8EngineInner::start(
            V8EngineConfig {
                worker_threads: 1,
                ..V8EngineConfig::default()
            },
            V8EngineOptions::default(),
        )
        .unwrap();
        let graph = Arc::new(ModuleGraph::single_esm(
            "prj:a",
            1,
            "index.mjs",
            "export default { fetch() { return new Response('ok'); } }",
        ));
        let (tx, rx) = oneshot::channel();
        let host = Arc::new(LastHost {
            load: engine.lanes[0].in_flight.clone(),
            project: engine.lanes[0].active_project.clone(),
            observed: Some(tx),
        });
        let req = InvocationRequest::new(graph, HttpRequest::get("https://a.invalid/"));
        let response = engine.invoke(req, host).await.unwrap();
        let (_, body, _) = response.into_buffered().await.unwrap();
        assert_eq!(body, b"ok");
        assert_eq!(rx.await.unwrap(), (0, false));
        engine.shutdown().await;
    }
}
