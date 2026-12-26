use crate::V8EngineConfig;
use crate::bindings::{ActiveInvocation, ContextState, LoopCommand, install_web_api, make_uint8_array};
use crate::limits::{
    IsolateLimitState, LaneWatchdog, NearHeapLimitContext, TerminationReason,
    make_bounded_allocator, near_heap_limit_callback,
};
use crate::modules::{dynamic_import_callback, format_tc_error, load_entrypoint};
use crate::platform::ensure_v8_initialized;
use mosetta_host_api::{
    BodyStream, BoxFuture, EngineError, EngineStats, ExecutionLimits, HostOpResponse, HostOps,
    HttpResponseHead, InvocationRequest, InvocationResponse, InvocationStats, JsEngine,
    ResponseBody,
};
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
    Invoke {
        req: InvocationRequest,
        host_ops: Arc<dyn HostOps>,
        reply: oneshot::Sender<Result<InvocationResponse, EngineError>>,
    },
    Evict {
        module_id: String,
        version: Option<u64>,
    },
    Shutdown,
}

struct WorkerLane {
    tx: mpsc::Sender<WorkerMessage>,
    in_flight: Arc<AtomicUsize>,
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

    fn find_cached(&mut self, key: &(String, u64)) -> Option<(v8::Global<v8::Context>, Rc<ContextState>)> {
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
    metrics: Arc<SharedEngineMetrics>,
}

impl V8EngineInner {
    pub fn start(config: V8EngineConfig) -> Result<Self, EngineError> {
        let platform = ensure_v8_initialized();
        let worker_threads = config.worker_threads.max(1);
        let max_cached = config.max_cached_contexts_per_thread.max(1);
        let metrics = Arc::new(SharedEngineMetrics {
            total_invocations: AtomicU64::new(0),
            total_errors: AtomicU64::new(0),
            context_cache_hits: AtomicU64::new(0),
            context_cache_misses: AtomicU64::new(0),
            cached_contexts: AtomicUsize::new(0),
        });

        let mut lanes = Vec::with_capacity(worker_threads);
        for idx in 0..worker_threads {
            let (tx, rx) = mpsc::channel::<WorkerMessage>(256);
            let in_flight = Arc::new(AtomicUsize::new(0));
            let in_flight_bg = in_flight.clone();
            let metrics_bg = metrics.clone();
            let platform_bg = platform.clone();
            std::thread::Builder::new()
                .name(format!("mosetta-v8-{idx}"))
                .spawn(move || {
                    worker_thread_main(idx, rx, in_flight_bg, metrics_bg, max_cached, platform_bg);
                })
                .map_err(|e| EngineError::Internal(format!("Failed to spawn V8 thread: {e}")))?;
            lanes.push(WorkerLane { tx, in_flight });
        }

        Ok(Self { lanes, metrics })
    }

    fn select_lane(&self, module_id: &str) -> usize {
        let n = self.lanes.len();
        let mut h = std::collections::hash_map::DefaultHasher::new();
        module_id.hash(&mut h);
        let preferred = (h.finish() as usize) % n;
        if self.lanes[preferred].in_flight.load(Ordering::Acquire) == 0 {
            return preferred;
        }
        let mut best = preferred;
        let mut best_load = self.lanes[preferred].in_flight.load(Ordering::Acquire);
        for offset in 1..n {
            let idx = (preferred + offset) % n;
            let load = self.lanes[idx].in_flight.load(Ordering::Acquire);
            if load < best_load {
                best = idx;
                best_load = load;
                if load == 0 {
                    break;
                }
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
            let lane_idx = self.select_lane(&req.module.id);
            let lane = &self.lanes[lane_idx];
            lane.in_flight.fetch_add(1, Ordering::AcqRel);

            let (reply_tx, reply_rx) = oneshot::channel();
            let msg = WorkerMessage::Invoke {
                req,
                host_ops,
                reply: reply_tx,
            };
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
    FireTimer(u64),
    HostOpDone {
        id: u64,
        result: Result<HostOpResponse, EngineError>,
    },
}

fn worker_thread_main(
    lane_idx: usize,
    mut rx: mpsc::Receiver<WorkerMessage>,
    in_flight: Arc<AtomicUsize>,
    metrics: Arc<SharedEngineMetrics>,
    max_cached_contexts: usize,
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

        while let Some(msg) = rx.recv().await {
            match msg {
                WorkerMessage::Shutdown => {
                    if let Some(m) = managed.take() {
                        let count = m.contexts.len();
                        metrics.cached_contexts.fetch_sub(count, Ordering::Relaxed);
                        drop(m);
                    }
                    break;
                }
                WorkerMessage::Evict { module_id, version } => {
                    if let Some(m) = managed.as_mut() {
                        let removed = m.evict(&module_id, version);
                        metrics.cached_contexts.fetch_sub(removed, Ordering::Relaxed);
                    }
                }
                WorkerMessage::Invoke {
                    req,
                    host_ops,
                    reply,
                } => {
                    let limits = req.limits.clone();
                    // Recreate isolate if absent, poisoned by previous OOM/timeout, or memory limits changed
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
                        managed = Some(ManagedIsolate::create(
                            limits.heap_initial_mb,
                            limits.heap_max_mb,
                            limits.max_array_buffer_mb,
                            max_cached_contexts,
                        ));
                    }

                    let m = managed.as_mut().unwrap();
                    let poisoned =
                        run_invocation(m, req, host_ops, reply, &metrics, &platform, &watchdog)
                            .await;
                    if poisoned
                        && let Some(old) = managed.take() {
                            metrics
                                .cached_contexts
                                .fetch_sub(old.contexts.len(), Ordering::Relaxed);
                            drop(old);
                        }
                    in_flight.fetch_sub(1, Ordering::AcqRel);
                }
            }
        }
    });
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

/// Runs a single invocation on `managed`. Returns `true` if the isolate is poisoned and must be recycled.
async fn run_invocation(
    managed: &mut ManagedIsolate,
    req: InvocationRequest,
    host_ops: Arc<dyn HostOps>,
    reply: oneshot::Sender<Result<InvocationResponse, EngineError>>,
    metrics: &Arc<SharedEngineMetrics>,
    platform: &v8::SharedRef<v8::Platform>,
    watchdog: &LaneWatchdog,
) -> bool {
    let wall_start = Instant::now();
    let limits = req.limits.clone();
    let grant = req.grant.clone();
    let cancel = req.cancel.clone();
    let cache_key = (req.module.id.clone(), req.module.version);

    managed.limit_state.clear_termination();
    managed.isolate.cancel_terminate_execution();

    // 1. Lookup or compile + evaluate module context under startup CPU budget
    let (context_global, ctx_state, cache_hit) = if let Some((ctx, st)) = managed.find_cached(&cache_key) {
        metrics.context_cache_hits.fetch_add(1, Ordering::Relaxed);
        (ctx, st, true)
    } else {
        metrics.context_cache_misses.fetch_add(1, Ordering::Relaxed);
        let wd = watchdog.arm(
            managed.isolate.thread_safe_handle(),
            managed.limit_state.clone(),
            limits.startup_cpu_ms,
            limits.wall_timeout_ms,
            TerminationReason::StartupCpuLimit,
            cancel.clone(),
        );
        let load_res = {
            v8::scope!(let handle_scope, &mut managed.isolate);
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
        let term = managed.limit_state.termination();
        let oom = managed.limit_state.oom_triggered.load(Ordering::Acquire);
        if oom || term != TerminationReason::None {
            let err = if oom {
                EngineError::MemoryLimitExceeded {
                    limit_mb: limits.heap_max_mb.min(limits.max_array_buffer_mb),
                }
            } else {
                termination_to_error(term, &limits, used_us, "Startup terminated".into())
            };
            grant.revoke("startup terminated");
            let _ = reply.send(Err(err));
            return true;
        }
        match load_res {
            Ok((ctx, state)) => {
                let delta = managed.insert_cached(cache_key.clone(), ctx.clone(), state.clone());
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
                let _ = reply.send(Err(e));
                return managed.limit_state.is_poisoned();
            }
        }
    };

    // 2. Wire per-invocation command channel and active grant into context state
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<LoopCommand>();
    let (evt_tx, mut evt_rx) = mpsc::unbounded_channel::<AsyncEvent>();

    *ctx_state.active.borrow_mut() = Some(ActiveInvocation {
        cmd_tx,
        grant: grant.clone(),
        host_ops: host_ops.clone(),
    });

    // 3. Arm request watchdog (CPU time + wall-clock timeout + external cancel)
    let wd = watchdog.arm(
        managed.isolate.thread_safe_handle(),
        managed.limit_state.clone(),
        limits.request_cpu_ms,
        limits.wall_timeout_ms,
        TerminationReason::RequestCpuLimit,
        cancel.clone(),
    );

    // 4. Invoke `__mosettaDispatch(reqMetaJson, bodyBytes, bindingNamesJson)`
    let req_meta_json = serde_json::json!({
        "method": req.request.method,
        "url": req.request.url,
        "headers": req.request.headers,
    })
    .to_string();
    let bindings_json = serde_json::to_string(&req.module.bindings).unwrap_or_else(|_| "[]".into());
    let req_body = req.request.body;

    let dispatch_err: Option<String> = {
        v8::scope!(let handle_scope, &mut managed.isolate);
        let ctx = v8::Local::new(handle_scope, &context_global);
        let scope = &mut v8::ContextScope::new(handle_scope, ctx);
        v8::tc_scope!(let tc, scope);
        let global = ctx.global(tc);
        let fn_key = v8::String::new(tc, "__mosettaDispatch").unwrap();
        let dispatch_val = global.get(tc, fn_key.into());
        match dispatch_val.and_then(|v| v8::Local::<v8::Function>::try_from(v).ok()) {
            Some(func) => {
                let a0 = v8::String::new(tc, &req_meta_json).unwrap();
                let a1 = make_uint8_array(tc, req_body);
                let a2 = v8::String::new(tc, &bindings_json).unwrap();
                let res = func.call(tc, global.into(), &[a0.into(), a1.into(), a2.into()]);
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

    // 5. Event loop state
    let mut reply_opt = Some(reply);
    let mut completion_tx_opt: Option<oneshot::Sender<Result<InvocationStats, EngineError>>> = None;
    let mut stream_tx_opt: Option<mpsc::Sender<Result<Vec<u8>, EngineError>>> = None;
    let mut buffered_head: Option<HttpResponseHead> = None;
    let mut buffered_bytes: Vec<u8> = Vec::new();
    let mut is_streaming = false;
    let stream_cancel = CancellationToken::new();
    let mut stream_cancel_notified = false;
    let mut timers: HashMap<u64, AbortHandle> = HashMap::new();
    let mut invocation_done: Option<(bool, String)> = dispatch_err.map(|e| (false, e));
    let mut platform_pump = tokio::time::interval(Duration::from_millis(2));
    platform_pump.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    // Helper closure-style macro/loop to drain synchronous commands emitted by V8
    loop {
        // Pump any V8 foreground tasks (e.g. WebAssembly.compile / instantiate)
        while v8::Platform::pump_message_loop(platform, &managed.isolate, false) {}
        {
            v8::scope!(let handle_scope, &mut managed.isolate);
            let ctx = v8::Local::new(handle_scope, &context_global);
            let scope = &mut v8::ContextScope::new(handle_scope, ctx);
            scope.perform_microtask_checkpoint();
        }
        while let Ok(cmd) = cmd_rx.try_recv() {
            match cmd {
                LoopCommand::ScheduleTimer {
                    id,
                    delay_ms,
                    repeat,
                } => {
                    if let Some(prev) = timers.remove(&id) {
                        prev.abort();
                    }
                    let tx = evt_tx.clone();
                    let handle = tokio::task::spawn_local(async move {
                        if repeat {
                            let mut interval =
                                tokio::time::interval(Duration::from_millis(delay_ms.max(1)));
                            interval.tick().await; // skip immediate first tick
                            loop {
                                interval.tick().await;
                                if tx.send(AsyncEvent::FireTimer(id)).is_err() {
                                    break;
                                }
                            }
                        } else {
                            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                            let _ = tx.send(AsyncEvent::FireTimer(id));
                        }
                    });
                    timers.insert(id, handle.abort_handle());
                }
                LoopCommand::CancelTimer { id } => {
                    if let Some(h) = timers.remove(&id) {
                        h.abort();
                    }
                }
                LoopCommand::StartHostOp { id, op } => {
                    let tx = evt_tx.clone();
                    let host = host_ops.clone();
                    let g = grant.clone();
                    tokio::task::spawn_local(async move {
                        let result = host.invoke(&g, op).await;
                        let _ = tx.send(AsyncEvent::HostOpDone { id, result });
                    });
                }
                LoopCommand::StreamHead { head, is_stream } => {
                    is_streaming = is_stream;
                    if is_stream {
                        let (chunk_tx, chunk_rx) = mpsc::channel::<Result<Vec<u8>, EngineError>>(32);
                        let (comp_tx, comp_rx) = oneshot::channel();
                        stream_tx_opt = Some(chunk_tx);
                        completion_tx_opt = Some(comp_tx);
                        if let Some(rep) = reply_opt.take() {
                            let _ = rep.send(Ok(InvocationResponse {
                                head,
                                body: ResponseBody::Stream(BodyStream::new(
                                    chunk_rx,
                                    stream_cancel.clone(),
                                )),
                                completion: comp_rx,
                            }));
                        }
                    } else {
                        buffered_head = Some(head);
                    }
                }
                LoopCommand::StreamChunk(bytes) => {
                    if is_streaming {
                        if let Some(tx) = &stream_tx_opt
                            && tx.try_send(Ok(bytes)).is_err() {
                                // Channel full or closed — if closed, mark cancelled
                                if tx.is_closed() {
                                    stream_cancel.cancel();
                                }
                            }
                    } else if buffered_bytes.len().saturating_add(bytes.len())
                        <= limits.max_response_bytes
                    {
                        buffered_bytes.extend_from_slice(&bytes);
                    }
                }
                LoopCommand::StreamEnd => {
                    if is_streaming {
                        stream_tx_opt = None; // Drop sender -> EOF on BodyStream
                    } else if let Some(head) = buffered_head.take() {
                        let (comp_tx, comp_rx) = oneshot::channel();
                        completion_tx_opt = Some(comp_tx);
                        let body = if buffered_bytes.is_empty() {
                            ResponseBody::Empty
                        } else {
                            ResponseBody::Bytes(std::mem::take(&mut buffered_bytes))
                        };
                        if let Some(rep) = reply_opt.take() {
                            let _ = rep.send(Ok(InvocationResponse {
                                head,
                                body,
                                completion: comp_rx,
                            }));
                        }
                    }
                }
                LoopCommand::StreamError(msg) => {
                    if let Some(tx) = stream_tx_opt.take() {
                        let _ = tx.try_send(Err(EngineError::JsException(msg)));
                    }
                }
                LoopCommand::InvocationDone { ok, detail } => {
                    invocation_done = Some((ok, detail));
                }
            }
        }

        let term = managed.limit_state.termination();
        let oom = managed.limit_state.oom_triggered.load(Ordering::Acquire);
        if invocation_done.is_some() || term != TerminationReason::None || oom {
            break;
        }

        // Wait for the next async event, stream cancellation, or request cancellation
        tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                managed.limit_state.set_termination(TerminationReason::Cancelled);
                break;
            }
            _ = stream_cancel.cancelled(), if !stream_cancel_notified => {
                stream_cancel_notified = true;
                grant.revoke("response stream cancelled");
                v8::scope!(let handle_scope, &mut managed.isolate);
                let ctx = v8::Local::new(handle_scope, &context_global);
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                let global = ctx.global(scope);
                let key = v8::String::new(scope, "__mosettaCancelActive").unwrap();
                if let Some(func) = global
                    .get(scope, key.into())
                    .and_then(|v| v8::Local::<v8::Function>::try_from(v).ok())
                {
                    let reason = v8::String::new(scope, "Response cancelled").unwrap();
                    let _ = func.call(scope, global.into(), &[reason.into()]);
                    scope.perform_microtask_checkpoint();
                }
            }
            _ = platform_pump.tick() => {
                // Triggers top-of-loop V8 platform message loop pump (Wasm async compile, etc.)
            }
            Some(evt) = evt_rx.recv() => {
                match evt {
                    AsyncEvent::FireTimer(id) => {
                        v8::scope!(let handle_scope, &mut managed.isolate);
                        let ctx = v8::Local::new(handle_scope, &context_global);
                        let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                        let global = ctx.global(scope);
                        let key = v8::String::new(scope, "__mosettaFireTimer").unwrap();
                        if let Some(func) = global
                            .get(scope, key.into())
                            .and_then(|v| v8::Local::<v8::Function>::try_from(v).ok())
                        {
                            let arg = v8::Number::new(scope, id as f64);
                            let _ = func.call(scope, global.into(), &[arg.into()]);
                            scope.perform_microtask_checkpoint();
                        }
                    }
                    AsyncEvent::HostOpDone { id, result } => {
                        v8::scope!(let handle_scope, &mut managed.isolate);
                        let ctx = v8::Local::new(handle_scope, &context_global);
                        let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                        let global = ctx.global(scope);
                        let key = v8::String::new(scope, "__mosettaResolveHostOp").unwrap();
                        if let Some(func) = global
                            .get(scope, key.into())
                            .and_then(|v| v8::Local::<v8::Function>::try_from(v).ok())
                        {
                            let id_v8 = v8::Number::new(scope, id as f64);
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
                }
            }
            else => break,
        }
    }

    // 6. Teardown: abort pending timers, disarm watchdog, detach active state, revoke grant
    for (_, h) in timers.drain() {
        h.abort();
    }
    let cpu_time_us = wd.disarm();
    *ctx_state.active.borrow_mut() = None;

    let term = managed.limit_state.termination();
    let oom = managed.limit_state.oom_triggered.load(Ordering::Acquire);
    let poisoned = managed.limit_state.is_poisoned();
    let subrequests_used = grant.subrequests_used();

    if oom || term != TerminationReason::None {
        let err = if oom {
            EngineError::MemoryLimitExceeded {
                limit_mb: limits.heap_max_mb.min(limits.max_array_buffer_mb),
            }
        } else {
            termination_to_error(term, &limits, cpu_time_us, "Execution terminated".into())
        };
        grant.revoke(err.to_string());
        if let Some(tx) = stream_tx_opt.take() {
            let _ = tx.try_send(Err(err.clone()));
        }
        if let Some(rep) = reply_opt.take() {
            let _ = rep.send(Err(err.clone()));
        }
        if let Some(comp) = completion_tx_opt.take() {
            let _ = comp.send(Err(err));
        }
        return true;
    }

    match invocation_done {
        Some((true, wait_count_str)) => {
            grant.revoke("completed");
            let stats = InvocationStats {
                cpu_time_us,
                wall_time_us: wall_start.elapsed().as_micros() as u64,
                context_cache_hit: cache_hit,
                subrequests_used,
                wait_until_count: wait_count_str.parse::<u32>().unwrap_or(0),
            };
            if let Some(comp) = completion_tx_opt.take() {
                let _ = comp.send(Ok(stats));
            }
        }
        Some((false, err_msg)) => {
            let err = EngineError::JsException(err_msg);
            grant.revoke("js exception");
            if let Some(tx) = stream_tx_opt.take() {
                let _ = tx.try_send(Err(err.clone()));
            }
            if let Some(rep) = reply_opt.take() {
                let _ = rep.send(Err(err.clone()));
            }
            if let Some(comp) = completion_tx_opt.take() {
                let _ = comp.send(Err(err));
            }
        }
        None => {
            let err = EngineError::Internal("Invocation loop exited without completion".into());
            grant.revoke("aborted");
            if let Some(rep) = reply_opt.take() {
                let _ = rep.send(Err(err.clone()));
            }
            if let Some(comp) = completion_tx_opt.take() {
                let _ = comp.send(Err(err));
            }
        }
    }

    poisoned
}
