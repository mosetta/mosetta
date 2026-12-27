use crate::V8EngineConfig;
use crate::bindings::{ActiveInvocation, ContextState, LoopCommand, install_web_api, make_uint8_array};
use crate::limits::{
    IsolateLimitState, LaneWatchdog, NearHeapLimitContext, TerminationReason,
    make_bounded_allocator, near_heap_limit_callback,
};
use crate::modules::{dynamic_import_callback, format_tc_error, load_entrypoint};
use crate::platform::ensure_v8_initialized;
use mosetta_host_api::{
    AgingConfig, AgingPriorityQueue, BodyStream, BoxFuture, EngineError, EngineStats,
    ExecutionLimits, HostOpResponse, HostOps, HttpResponseHead, InvocationGrant, InvocationRequest,
    InvocationResponse, InvocationStats, JsEngine, Priority, ResponseBody,
};
use parking_lot::Mutex;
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
    Shutdown,
}

struct PendingInvoke {
    req: InvocationRequest,
    host_ops: Arc<dyn HostOps>,
    reply: oneshot::Sender<Result<InvocationResponse, EngineError>>,
}

struct WorkerLane {
    tx: mpsc::Sender<WorkerMessage>,
    in_flight: Arc<AtomicUsize>,
    active_project: Arc<Mutex<Option<String>>>,
}

struct CachedContext {
    key: (String, u64),
    context: v8::Global<v8::Context>,
    state: Rc<ContextState>,
}

struct ManagedIsolate {
    isolate: v8::OwnedIsolate,
    limit_state: Arc<IsolateLimitState>,
    _near_heap_ctx: Box<NearHeapLimitContext>,
    contexts: VecDeque<CachedContext>,
    heap_max_mb: usize,
    max_array_buffer_mb: usize,
    max_cached_contexts: usize,
}

impl ManagedIsolate {
    fn create(
        heap_initial_mb: usize,
        heap_max_mb: usize,
        max_array_buffer_mb: usize,
        max_cached_contexts: usize,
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
        isolate.set_microtasks_policy(v8::MicrotasksPolicy::Explicit);
        isolate.set_host_import_module_dynamically_callback(dynamic_import_callback);

        let near_heap_ctx = Box::new(NearHeapLimitContext {
            state: limit_state.clone(),
            handle: isolate.thread_safe_handle(),
        });
        let raw_ctx_ptr = &*near_heap_ctx as *const NearHeapLimitContext as *mut c_void;
        isolate.add_near_heap_limit_callback(near_heap_limit_callback, raw_ctx_ptr);

        Self {
            isolate,
            limit_state,
            _near_heap_ctx: near_heap_ctx,
            contexts: VecDeque::new(),
            heap_max_mb,
            max_array_buffer_mb,
            max_cached_contexts: max_cached_contexts.max(1),
        }
    }

    fn matches_memory_limits(&self, limits: &ExecutionLimits) -> bool {
        self.heap_max_mb == limits.heap_max_mb
            && self.max_array_buffer_mb == limits.max_array_buffer_mb
    }

    fn evict(&mut self, module_id: &str, version: Option<u64>) -> usize {
        let before = self.contexts.len();
        self.contexts.retain(|c| {
            if c.key.0 != module_id {
                return true;
            }
            match version {
                Some(v) => c.key.1 != v,
                None => false,
            }
        });
        before - self.contexts.len()
    }

    fn find_cached(
        &mut self,
        key: &(String, u64),
    ) -> Option<(v8::Global<v8::Context>, Rc<ContextState>)> {
        let pos = self.contexts.iter().position(|c| &c.key == key)?;
        let entry = self.contexts.remove(pos)?;
        let res = (entry.context.clone(), entry.state.clone());
        self.contexts.push_back(entry);
        Some(res)
    }

    fn insert_cached(
        &mut self,
        key: (String, u64),
        context: v8::Global<v8::Context>,
        state: Rc<ContextState>,
    ) -> isize {
        let mut delta = 0isize;
        if let Some(pos) = self.contexts.iter().position(|c| c.key == key) {
            self.contexts.remove(pos);
            delta -= 1;
        }
        while self.contexts.len() >= self.max_cached_contexts {
            self.contexts.pop_front();
            delta -= 1;
        }
        self.contexts.push_back(CachedContext {
            key,
            context,
            state,
        });
        delta + 1
    }
}

struct SharedEngineMetrics {
    total_invocations: AtomicU64,
    total_errors: AtomicU64,
    context_cache_hits: AtomicU64,
    context_cache_misses: AtomicU64,
    cached_contexts: AtomicUsize,
}

/// Multi-threaded upstream `denoland/rusty_v8` execution engine implementing [`JsEngine`].
pub struct V8EngineInner {
    lanes: Vec<WorkerLane>,
    max_concurrent_per_thread: usize,
    metrics: Arc<SharedEngineMetrics>,
}

impl V8EngineInner {
    pub fn start(config: V8EngineConfig) -> Result<Self, EngineError> {
        let platform = ensure_v8_initialized();
        let worker_threads = config.worker_threads.max(1);
        let max_cached = config.max_cached_contexts_per_thread.max(1);
        let max_concurrent = config.max_concurrent_per_thread.max(1);
        let metrics = Arc::new(SharedEngineMetrics {
            total_invocations: AtomicU64::new(0),
            total_errors: AtomicU64::new(0),
            context_cache_hits: AtomicU64::new(0),
            context_cache_misses: AtomicU64::new(0),
            cached_contexts: AtomicUsize::new(0),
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
            std::thread::Builder::new()
                .name(format!("mosetta-v8-{idx}"))
                .spawn(move || {
                    worker_thread_main(
                        idx,
                        rx,
                        in_flight_bg,
                        active_project_bg,
                        metrics_bg,
                        max_cached,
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
        })
    }

    fn select_lane(&self, module_id: &str, project_id: &str) -> usize {
        let n = self.lanes.len();
        // Partition lanes when `n >= 2` so trusted `sys:*` platform workers never starve
        // guest/project isolates spawned via `EvalDynamic` (`FactoryGate`) and vice versa.
        let (start, count) = if n >= 2 {
            let sys_count = (n / 2).max(1);
            if project_id.starts_with("sys:") {
                (0, sys_count)
            } else {
                (sys_count, n - sys_count)
            }
        } else {
            (0, n)
        };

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
            if load >= self.max_concurrent_per_thread {
                continue;
            }
            let same_proj = self.lanes[idx]
                .active_project
                .lock()
                .as_deref()
                == Some(project_id);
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
            self.metrics.total_invocations.fetch_add(1, Ordering::Relaxed);
            let lane_idx = self.select_lane(&req.module.id, &req.grant.spec().project_id);
            let lane = &self.lanes[lane_idx];
            lane.in_flight.fetch_add(1, Ordering::AcqRel);

            let (reply_tx, reply_rx) = oneshot::channel();
            let msg = WorkerMessage::Invoke(Box::new(PendingInvoke {
                req,
                host_ops,
                reply: reply_tx,
            }));
            if lane.tx.send(msg).await.is_err() {
                lane.in_flight.fetch_sub(1, Ordering::AcqRel);
                self.metrics.total_errors.fetch_add(1, Ordering::Relaxed);
                return Err(EngineError::EngineUnavailable("V8 worker thread stopped".into()));
            }
            match reply_rx.await {
                Ok(Ok(resp)) => Ok(resp),
                Ok(Err(e)) => {
                    self.metrics.total_errors.fetch_add(1, Ordering::Relaxed);
                    Err(e)
                }
                Err(_) => {
                    self.metrics.total_errors.fetch_add(1, Ordering::Relaxed);
                    Err(EngineError::Internal("V8 worker dropped reply channel".into()))
                }
            }
        })
    }

    fn evict_module(&self, module_id: &str, version: Option<u64>) {
        for lane in &self.lanes {
            let _ = lane.tx.try_send(WorkerMessage::Evict {
                module_id: module_id.to_string(),
                version,
            });
        }
    }

    fn stats(&self) -> EngineStats {
        EngineStats {
            engine_name: "v8".to_string(),
            worker_threads: self.lanes.len(),
            total_invocations: self.metrics.total_invocations.load(Ordering::Relaxed),
            total_errors: self.metrics.total_errors.load(Ordering::Relaxed),
            context_cache_hits: self.metrics.context_cache_hits.load(Ordering::Relaxed),
            context_cache_misses: self.metrics.context_cache_misses.load(Ordering::Relaxed),
            cached_contexts: self.metrics.cached_contexts.load(Ordering::Relaxed),
        }
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            for lane in &self.lanes {
                let _ = lane.tx.send(WorkerMessage::Shutdown).await;
            }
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
        result: Result<HostOpResponse, EngineError>,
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
    inv_id: u64,
    project_id: String,
    priority: Priority,
    limits: ExecutionLimits,
    grant: Arc<InvocationGrant>,
    host_ops: Arc<dyn HostOps>,
    cancel: CancellationToken,
    stream_cancel: CancellationToken,
    stream_cancel_notified: bool,
    context_global: v8::Global<v8::Context>,
    ctx_state: Rc<ContextState>,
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
    timers: HashMap<u64, AbortHandle>,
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

    fn cleanup_handles(&mut self) {
        for (_, h) in self.timers.drain() {
            h.abort();
        }
        for (_, h) in self.stream_writes.drain() {
            h.abort();
        }
        for w in self.watchers.drain(..) {
            w.abort();
        }
        self.ctx_state.active.borrow_mut().remove(&self.inv_id);
    }

    fn finish_with_error(mut self, err: EngineError) {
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
    lane_idx: usize,
    mut rx: mpsc::Receiver<WorkerMessage>,
    in_flight: Arc<AtomicUsize>,
    active_project: Arc<Mutex<Option<String>>>,
    metrics: Arc<SharedEngineMetrics>,
    max_cached_contexts: usize,
    max_concurrent: usize,
    platform: v8::SharedRef<v8::Platform>,
) {
    let watchdog = LaneWatchdog::spawn(lane_idx);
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
            // 1. Drain any pending invocations that can now enter the isolate in P0 > P1 > P2 order
            while let Some(queued) = pending.pop_matching(Instant::now(), |item| {
                can_accept_now(&managed, &active, max_concurrent, &item.req)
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
                maybe_msg = rx.recv(), if pending.len() < 256 => {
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
                        Some(WorkerMessage::Evict { module_id, version }) => {
                            if let Some(m) = managed.as_mut() {
                                let removed = m.evict(&module_id, version);
                                metrics.cached_contexts.fetch_sub(removed, Ordering::Relaxed);
                            }
                        }
                        Some(WorkerMessage::Invoke(item)) => {
                            if can_accept_now(&managed, &active, max_concurrent, &item.req)
                                && (pending.is_empty() || item.req.priority == Priority::Critical)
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
                                    &platform,
                                    &watchdog,
                                    &cmd_tx,
                                    &mut cmd_rx,
                                    &evt_tx,
                                );
                            } else {
                                let prio = item.req.priority;
                                pending.push(prio, *item);
                            }
                        }
                    }
                }
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(earliest_deadline)) => {
                    let now = Instant::now();
                    let expired: Vec<u64> = active
                        .iter()
                        .filter(|(_, inv)| now >= inv.wall_deadline)
                        .map(|(id, _)| *id)
                        .collect();
                    for inv_id in expired {
                        if let Some(inv) = active.remove(&inv_id) {
                            let limit_ms = inv.limits.wall_timeout_ms;
                            inv.finish_with_error(EngineError::WallTimeoutExceeded { limit_ms });
                            in_flight.fetch_sub(1, Ordering::AcqRel);
                        }
                    }
                    if active.is_empty() {
                        *active_project.lock() = None;
                    }
                }
                _ = platform_pump.tick() => {
                    if let Some(m) = managed.as_mut() {
                        while v8::Platform::pump_message_loop(&platform, &m.isolate, false) {}
                        // Pump microtasks for active contexts (e.g. WebAssembly.compile resolution)
                        let active_ids: Vec<u64> = active.keys().copied().collect();
                        for inv_id in active_ids {
                            if let Some(inv) = active.get(&inv_id) {
                                inv.ctx_state.current_inv.set(Some(inv_id));
                                {
                                    v8::scope!(let handle_scope, &mut m.isolate);
                                    let ctx = v8::Local::new(handle_scope, &inv.context_global);
                                    let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                                    scope.perform_microtask_checkpoint();
                                }
                                inv.ctx_state.current_inv.set(None);
                            }
                        }
                        drain_loop_commands(&mut active, &in_flight, &active_project, &mut cmd_rx, &evt_tx);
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

fn can_accept_now(
    managed: &Option<ManagedIsolate>,
    active: &HashMap<u64, LiveInvocation>,
    max_concurrent: usize,
    req: &InvocationRequest,
) -> bool {
    if active.is_empty() {
        return true;
    }
    // Count only foreground invocations (still producing HTTP response head/body) against
    // `max_concurrent` so background `ctx.waitUntil` tasks cannot stall incoming HTTP requests
    // or nested `sys:*` calls, while keeping a hard cap on total active tasks for memory safety.
    let foreground = active.values().filter(|inv| inv.is_foreground()).count();
    let max_total = max_concurrent.saturating_mul(8).max(128);
    if foreground >= max_concurrent || active.len() >= max_total {
        return false;
    }
    let Some(m) = managed.as_ref() else {
        return false;
    };
    if m.limit_state.is_poisoned() || !m.matches_memory_limits(&req.limits) {
        return false;
    }
    let incoming_proj = &req.grant.spec().project_id;
    let incoming_sys = incoming_proj.starts_with("sys:");
    active.values().all(|inv| {
        &inv.project_id == incoming_proj || (incoming_sys && inv.project_id.starts_with("sys:"))
    })
}

#[allow(clippy::too_many_arguments)]
fn start_invocation(
    inv_id: u64,
    item: PendingInvoke,
    managed: &mut Option<ManagedIsolate>,
    active: &mut HashMap<u64, LiveInvocation>,
    in_flight: &Arc<AtomicUsize>,
    active_project: &Arc<Mutex<Option<String>>>,
    metrics: &Arc<SharedEngineMetrics>,
    max_cached_contexts: usize,
    platform: &v8::SharedRef<v8::Platform>,
    watchdog: &LaneWatchdog,
    cmd_tx: &mpsc::UnboundedSender<LoopCommand>,
    cmd_rx: &mut mpsc::UnboundedReceiver<LoopCommand>,
    evt_tx: &mpsc::UnboundedSender<AsyncEvent>,
) {
    let PendingInvoke {
        req,
        host_ops,
        reply,
    } = item;
    let wall_start = Instant::now();
    let priority = req.priority;
    let limits = req.limits.clone();
    let grant = req.grant.clone();
    let cancel = req.cancel.clone();
    let project_id = grant.spec().project_id.clone();

    if cancel.is_cancelled() {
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
        ));
    }

    let m = managed.as_mut().unwrap();
    m.limit_state.clear_termination();
    m.isolate.cancel_terminate_execution();

    let cache_key = (req.module.id.clone(), req.module.version);

    // 1. Lookup or compile + evaluate module context under startup CPU budget
    let (context_global, ctx_state, cache_hit) =
        if let Some((ctx, st)) = m.find_cached(&cache_key) {
            metrics.context_cache_hits.fetch_add(1, Ordering::Relaxed);
            (ctx, st, true)
        } else {
            metrics.context_cache_misses.fetch_add(1, Ordering::Relaxed);
            let wd = watchdog.arm(
                m.isolate.thread_safe_handle(),
                m.limit_state.clone(),
                limits.startup_cpu_ms,
                limits.wall_timeout_ms,
                TerminationReason::StartupCpuLimit,
                cancel.clone(),
            );
            let load_res = {
                v8::scope!(let handle_scope, &mut m.isolate);
                let ctx = v8::Context::new(handle_scope, Default::default());
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                match install_web_api(scope) {
                    Ok(state) => match load_entrypoint(scope, req.module.clone()) {
                        Ok(()) => Ok((v8::Global::new(scope, ctx), state)),
                        Err(e) => Err(e),
                    },
                    Err(e) => Err(e),
                }
            };
            let used_us = wd.disarm();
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
            match load_res {
                Ok((ctx, state)) => {
                    let delta = m.insert_cached(cache_key, ctx.clone(), state.clone());
                    if delta > 0 {
                        metrics
                            .cached_contexts
                            .fetch_add(delta as usize, Ordering::Relaxed);
                    } else if delta < 0 {
                        metrics
                            .cached_contexts
                            .fetch_sub((-delta) as usize, Ordering::Relaxed);
                    }
                    (ctx, state, false)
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
    ctx_state.active.borrow_mut().insert(
        inv_id,
        ActiveInvocation {
            cmd_tx: cmd_tx.clone(),
            grant: grant.clone(),
            host_ops: host_ops.clone(),
        },
    );

    let stream_cancel = CancellationToken::new();
    let mut watchers = Vec::with_capacity(2);
    {
        let c = cancel.clone();
        let tx = evt_tx.clone();
        watchers.push(
            tokio::task::spawn_local(async move {
                c.cancelled().await;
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

    let wall_deadline = wall_start + Duration::from_millis(limits.wall_timeout_ms);
    let mut live = LiveInvocation {
        inv_id,
        project_id: project_id.clone(),
        priority,
        limits: limits.clone(),
        grant,
        host_ops,
        cancel: cancel.clone(),
        stream_cancel,
        stream_cancel_notified: false,
        context_global: context_global.clone(),
        ctx_state: ctx_state.clone(),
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

    if active.is_empty() {
        *active_project.lock() = Some(project_id);
    }

    // 3. Dispatch synchronous slice in V8 under request watchdog
    let req_meta_json = serde_json::json!({
        "method": req.request.method,
        "url": req.request.url,
        "headers": req.request.headers,
    })
    .to_string();
    let bindings_json =
        serde_json::to_string(&req.module.bindings).unwrap_or_else(|_| "[]".into());
    let static_env_json = req.static_env_json.unwrap_or_default();
    let props_json = req.props_json.unwrap_or_default();
    let req_body = req.request.body;

    let wd = watchdog.arm(
        m.isolate.thread_safe_handle(),
        m.limit_state.clone(),
        live.remaining_cpu_ms(),
        live.remaining_wall_ms().max(1),
        TerminationReason::RequestCpuLimit,
        cancel,
    );
    ctx_state.current_inv.set(Some(inv_id));
    let dispatch_err: Option<String> = {
        v8::scope!(let handle_scope, &mut m.isolate);
        let ctx = v8::Local::new(handle_scope, &context_global);
        let scope = &mut v8::ContextScope::new(handle_scope, ctx);
        v8::tc_scope!(let tc, scope);
        let global = ctx.global(tc);
        let fn_key = v8::String::new(tc, "__mosettaDispatch").unwrap();
        let dispatch_val = global.get(tc, fn_key.into());
        match dispatch_val.and_then(|v| v8::Local::<v8::Function>::try_from(v).ok()) {
            Some(func) => {
                let a_id = v8::Number::new(tc, inv_id as f64);
                let a0 = v8::String::new(tc, &req_meta_json).unwrap();
                let a1 = make_uint8_array(tc, req_body);
                let a2 = v8::String::new(tc, &bindings_json).unwrap();
                let a3 = v8::String::new(tc, &static_env_json).unwrap();
                let a4 = v8::String::new(tc, &props_json).unwrap();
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
                    ],
                );
                tc.perform_microtask_checkpoint();
                if res.is_none() || tc.has_caught() {
                    Some(format_tc_error(tc, "Dispatch threw synchronously"))
                } else {
                    None
                }
            }
            None => Some("Missing __mosettaDispatch runtime entrypoint".to_string()),
        }
    };
    ctx_state.current_inv.set(None);
    while v8::Platform::pump_message_loop(platform, &m.isolate, false) {}
    let used_us = wd.disarm();
    live.cpu_used_us = live.cpu_used_us.saturating_add(used_us);

    let term = m.limit_state.termination();
    let oom = m.limit_state.oom_triggered.load(Ordering::Acquire);
    if oom || term != TerminationReason::None {
        let err = if oom {
            EngineError::MemoryLimitExceeded {
                limit_mb: limits.heap_max_mb.min(limits.max_array_buffer_mb),
            }
        } else {
            termination_to_error(term, &limits, live.cpu_used_us, "Execution terminated".into())
        };
        live.finish_with_error(err.clone());
        in_flight.fetch_sub(1, Ordering::AcqRel);
        poison_and_drain(managed, active, in_flight, active_project, metrics, err);
        return;
    }

    if let Some(err) = dispatch_err {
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
    active_project: &Arc<Mutex<Option<String>>>,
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
            for (_, h) in inv.stream_writes.drain() {
                h.abort();
            }
            inv.stream_tx_opt = None;
            inv.grant.revoke("response stream cancelled");

            let wd = watchdog.arm(
                m.isolate.thread_safe_handle(),
                m.limit_state.clone(),
                inv.remaining_cpu_ms(),
                inv.remaining_wall_ms().max(1),
                TerminationReason::RequestCpuLimit,
                inv.cancel.clone(),
            );
            inv.ctx_state.current_inv.set(Some(inv_id));
            {
                v8::scope!(let handle_scope, &mut m.isolate);
                let ctx = v8::Local::new(handle_scope, &inv.context_global);
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                let global = ctx.global(scope);
                let key = v8::String::new(scope, "__mosettaCancelActive").unwrap();
                if let Some(func) = global
                    .get(scope, key.into())
                    .and_then(|v| v8::Local::<v8::Function>::try_from(v).ok())
                {
                    let id_v8 = v8::Number::new(scope, inv_id as f64);
                    let reason = v8::String::new(scope, "Response cancelled").unwrap();
                    let _ = func.call(scope, global.into(), &[id_v8.into(), reason.into()]);
                    scope.perform_microtask_checkpoint();
                }
            }
            inv.ctx_state.current_inv.set(None);
            let used_us = wd.disarm();
            inv.cpu_used_us = inv.cpu_used_us.saturating_add(used_us);
            check_after_slice(
                inv_id,
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                platform,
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
            let wd = watchdog.arm(
                m.isolate.thread_safe_handle(),
                m.limit_state.clone(),
                inv.remaining_cpu_ms(),
                inv.remaining_wall_ms().max(1),
                TerminationReason::RequestCpuLimit,
                inv.cancel.clone(),
            );
            inv.ctx_state.current_inv.set(Some(inv_id));
            {
                v8::scope!(let handle_scope, &mut m.isolate);
                let ctx = v8::Local::new(handle_scope, &inv.context_global);
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                let global = ctx.global(scope);
                let key = v8::String::new(scope, "__mosettaFireTimer").unwrap();
                if let Some(func) = global
                    .get(scope, key.into())
                    .and_then(|v| v8::Local::<v8::Function>::try_from(v).ok())
                {
                    let arg = v8::Number::new(scope, timer_id as f64);
                    let _ = func.call(scope, global.into(), &[arg.into()]);
                    scope.perform_microtask_checkpoint();
                }
            }
            inv.ctx_state.current_inv.set(None);
            let used_us = wd.disarm();
            inv.cpu_used_us = inv.cpu_used_us.saturating_add(used_us);
            check_after_slice(
                inv_id,
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                platform,
                cmd_rx,
                evt_tx,
            );
        }
        AsyncEvent::HostOpDone {
            inv_id,
            op_id,
            result,
        } => {
            let Some(m) = managed.as_mut() else {
                return;
            };
            let Some(inv) = active.get_mut(&inv_id) else {
                return;
            };
            let wd = watchdog.arm(
                m.isolate.thread_safe_handle(),
                m.limit_state.clone(),
                inv.remaining_cpu_ms(),
                inv.remaining_wall_ms().max(1),
                TerminationReason::RequestCpuLimit,
                inv.cancel.clone(),
            );
            inv.ctx_state.current_inv.set(Some(inv_id));
            {
                v8::scope!(let handle_scope, &mut m.isolate);
                let ctx = v8::Local::new(handle_scope, &inv.context_global);
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                let global = ctx.global(scope);
                let key = v8::String::new(scope, "__mosettaResolveHostOp").unwrap();
                if let Some(func) = global
                    .get(scope, key.into())
                    .and_then(|v| v8::Local::<v8::Function>::try_from(v).ok())
                {
                    let id_v8 = v8::Number::new(scope, op_id as f64);
                    let (ok_v8, json_v8, bytes_v8) = match result {
                        Ok(HostOpResponse::Json(v)) => (
                            v8::Boolean::new(scope, true),
                            v8::String::new(scope, &v.to_string()).unwrap(),
                            make_uint8_array(scope, Vec::new()),
                        ),
                        Ok(HostOpResponse::Bytes(opt)) => (
                            v8::Boolean::new(scope, true),
                            v8::String::new(scope, "null").unwrap(),
                            make_uint8_array(scope, opt.unwrap_or_default()),
                        ),
                        Ok(HostOpResponse::Http(resp)) => {
                            let meta = serde_json::json!({
                                "status": resp.status,
                                "headers": resp.headers,
                            })
                            .to_string();
                            (
                                v8::Boolean::new(scope, true),
                                v8::String::new(scope, &meta).unwrap(),
                                make_uint8_array(scope, resp.body),
                            )
                        }
                        Ok(HostOpResponse::Ok) => (
                            v8::Boolean::new(scope, true),
                            v8::String::new(scope, "null").unwrap(),
                            make_uint8_array(scope, Vec::new()),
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
            }
            inv.ctx_state.current_inv.set(None);
            let used_us = wd.disarm();
            inv.cpu_used_us = inv.cpu_used_us.saturating_add(used_us);
            check_after_slice(
                inv_id,
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                platform,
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
                inv.cancel.clone(),
            );
            inv.ctx_state.current_inv.set(Some(inv_id));
            {
                v8::scope!(let handle_scope, &mut m.isolate);
                let ctx = v8::Local::new(handle_scope, &inv.context_global);
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                let global = ctx.global(scope);
                let key = v8::String::new(scope, "__mosettaResolveStreamWrite").unwrap();
                if let Some(func) = global
                    .get(scope, key.into())
                    .and_then(|v| v8::Local::<v8::Function>::try_from(v).ok())
                {
                    let id_v8 = v8::Number::new(scope, write_id as f64);
                    let ok_v8 = v8::Boolean::new(scope, ok);
                    let _ = func.call(scope, global.into(), &[id_v8.into(), ok_v8.into()]);
                    scope.perform_microtask_checkpoint();
                }
            }
            inv.ctx_state.current_inv.set(None);
            let used_us = wd.disarm();
            inv.cpu_used_us = inv.cpu_used_us.saturating_add(used_us);
            check_after_slice(
                inv_id,
                managed,
                active,
                in_flight,
                active_project,
                metrics,
                platform,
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
    active_project: &Arc<Mutex<Option<String>>>,
    metrics: &Arc<SharedEngineMetrics>,
    platform: &v8::SharedRef<v8::Platform>,
    cmd_rx: &mut mpsc::UnboundedReceiver<LoopCommand>,
    evt_tx: &mpsc::UnboundedSender<AsyncEvent>,
) {
    if let Some(m) = managed.as_mut() {
        while v8::Platform::pump_message_loop(platform, &m.isolate, false) {}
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
            return;
        }
        // Also enforce cumulative CPU budget across multiple async turns
        if let Some(inv) = active.get(&inv_id) {
            let budget_us = inv.limits.request_cpu_ms.saturating_mul(1_000);
            if inv.cpu_used_us > budget_us {
                let err = EngineError::CpuLimitExceeded {
                    limit_ms: inv.limits.request_cpu_ms,
                    used_ms: inv.cpu_used_us / 1_000,
                };
                if let Some(removed) = active.remove(&inv_id) {
                    removed.finish_with_error(err);
                    in_flight.fetch_sub(1, Ordering::AcqRel);
                }
                if active.is_empty() {
                    *active_project.lock() = None;
                }
            }
        }
    }
    drain_loop_commands(active, in_flight, active_project, cmd_rx, evt_tx);
}

fn drain_loop_commands(
    active: &mut HashMap<u64, LiveInvocation>,
    in_flight: &Arc<AtomicUsize>,
    active_project: &Arc<Mutex<Option<String>>>,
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
                    if let Some(prev) = inv.timers.remove(&id) {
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
                    inv.timers.insert(id, handle.abort_handle());
                }
            }
            LoopCommand::CancelTimer { inv_id, id } => {
                if let Some(inv) = active.get_mut(&inv_id)
                    && let Some(h) = inv.timers.remove(&id)
                {
                    h.abort();
                }
            }
            LoopCommand::StartHostOp { inv_id, id, op } => {
                if let Some(inv) = active.get(&inv_id) {
                    let tx = evt_tx.clone();
                    let host = inv.host_ops.clone();
                    let g = inv.grant.clone();
                    tokio::task::spawn_local(async move {
                        let result = host.invoke(&g, *op).await;
                        let _ = tx.send(AsyncEvent::HostOpDone {
                            inv_id,
                            op_id: id,
                            result,
                        });
                    });
                } else {
                    let _ = evt_tx.send(AsyncEvent::HostOpDone {
                        inv_id,
                        op_id: id,
                        result: Err(EngineError::HostOpError(format!(
                            "host op references inactive invocation {inv_id}"
                        ))),
                    });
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
    active_project: &Arc<Mutex<Option<String>>>,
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
