use std::ffi::c_void;
use std::mem::MaybeUninit;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// Reason an isolate's execution was forcibly terminated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum TerminationReason {
    None = 0,
    StartupCpuLimit = 1,
    RequestCpuLimit = 2,
    WallTimeout = 3,
    MemoryLimit = 4,
    Cancelled = 5,
    ArrayBufferLimit = 6,
}

impl TerminationReason {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::StartupCpuLimit,
            2 => Self::RequestCpuLimit,
            3 => Self::WallTimeout,
            4 => Self::MemoryLimit,
            5 => Self::Cancelled,
            6 => Self::ArrayBufferLimit,
            _ => Self::None,
        }
    }
}

/// Per-isolate shared limit/termination state accessed from allocator, heap callback, and watchdog.
pub struct IsolateLimitState {
    pub allocated_array_buffer_bytes: AtomicUsize,
    pub max_array_buffer_bytes: usize,
    memory_failure: AtomicU8,
    pub termination_reason: AtomicU8,
    pub last_cpu_us: AtomicU64,
}

impl IsolateLimitState {
    pub fn new(_heap_max_mb: usize, max_array_buffer_mb: usize) -> Arc<Self> {
        Arc::new(Self {
            allocated_array_buffer_bytes: AtomicUsize::new(0),
            max_array_buffer_bytes: max_array_buffer_mb.saturating_mul(1024 * 1024),
            memory_failure: AtomicU8::new(TerminationReason::None as u8),
            termination_reason: AtomicU8::new(TerminationReason::None as u8),
            last_cpu_us: AtomicU64::new(0),
        })
    }

    pub fn set_termination(&self, reason: TerminationReason) {
        // Memory failure poisons this isolate even if the watchdog reports
        // cancellation concurrently. Preserve the first failing allocator.
        let slot = match reason {
            TerminationReason::MemoryLimit | TerminationReason::ArrayBufferLimit => {
                &self.memory_failure
            }
            _ => &self.termination_reason,
        };
        let _ = slot.compare_exchange(
            TerminationReason::None as u8,
            reason as u8,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
    }

    pub fn termination(&self) -> TerminationReason {
        match TerminationReason::from_u8(self.memory_failure.load(Ordering::Acquire)) {
            TerminationReason::None => {
                TerminationReason::from_u8(self.termination_reason.load(Ordering::Acquire))
            }
            reason => reason,
        }
    }

    pub fn clear_termination(&self) {
        self.termination_reason
            .store(TerminationReason::None as u8, Ordering::Release);
    }

    pub fn is_poisoned(&self) -> bool {
        matches!(
            self.termination(),
            TerminationReason::MemoryLimit
                | TerminationReason::ArrayBufferLimit
                | TerminationReason::StartupCpuLimit
                | TerminationReason::RequestCpuLimit
                | TerminationReason::WallTimeout
        )
    }

    fn try_reserve_array_buffer(&self, n: usize) -> bool {
        if n > self.max_array_buffer_bytes {
            self.set_termination(TerminationReason::ArrayBufferLimit);
            return false;
        }
        let mut cur = self.allocated_array_buffer_bytes.load(Ordering::Acquire);
        loop {
            let Some(next) = cur.checked_add(n) else {
                self.set_termination(TerminationReason::ArrayBufferLimit);
                return false;
            };
            if next > self.max_array_buffer_bytes {
                self.set_termination(TerminationReason::ArrayBufferLimit);
                return false;
            }
            match self.allocated_array_buffer_bytes.compare_exchange_weak(
                cur,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return true,
                Err(actual) => cur = actual,
            }
        }
    }

    fn release_array_buffer(&self, n: usize) {
        self.allocated_array_buffer_bytes
            .fetch_sub(n, Ordering::AcqRel);
    }
}

/// Build a bounded `v8::ArrayBuffer::Allocator` enforcing `max_array_buffer_bytes` per isolate.
pub fn make_bounded_allocator(state: Arc<IsolateLimitState>) -> v8::UniqueRef<v8::Allocator> {
    unsafe extern "C" fn allocate(state: &IsolateLimitState, n: usize) -> *mut c_void {
        if n == 0 {
            let store = Vec::<u8>::new().into_boxed_slice();
            return Box::into_raw(store) as *mut c_void;
        }
        if !state.try_reserve_array_buffer(n) {
            return std::ptr::null_mut();
        }
        let store = vec![0u8; n].into_boxed_slice();
        Box::into_raw(store) as *mut c_void
    }

    unsafe extern "C" fn allocate_uninitialized(
        state: &IsolateLimitState,
        n: usize,
    ) -> *mut c_void {
        if n == 0 {
            let store = Vec::<u8>::new().into_boxed_slice();
            return Box::into_raw(store) as *mut c_void;
        }
        if !state.try_reserve_array_buffer(n) {
            return std::ptr::null_mut();
        }
        let mut store: Vec<MaybeUninit<u8>> = Vec::with_capacity(n);
        // SAFETY: V8 initializes or treats bytes as uninitialized buffer memory per Allocator contract.
        unsafe { store.set_len(n) };
        Box::into_raw(store.into_boxed_slice()) as *mut [u8] as *mut c_void
    }

    unsafe extern "C" fn free(state: &IsolateLimitState, data: *mut c_void, n: usize) {
        if data.is_null() {
            return;
        }
        // SAFETY: `data` was allocated by `allocate`/`allocate_uninitialized` with length `n`.
        let _ = unsafe {
            Box::from_raw(std::ptr::slice_from_raw_parts_mut(data as *mut u8, n))
        };
        if n > 0 {
            state.release_array_buffer(n);
        }
    }

    unsafe extern "C" fn drop_state(state: *const IsolateLimitState) {
        // SAFETY: matches `Arc::into_raw` below.
        let _ = unsafe { Arc::from_raw(state) };
    }

    unsafe extern "C" fn max_allocation_size(state: &IsolateLimitState) -> usize {
        state.max_array_buffer_bytes
    }

    static VTABLE: v8::RustAllocatorVtable<IsolateLimitState> = v8::RustAllocatorVtable {
        allocate,
        allocate_uninitialized,
        free,
        drop: drop_state,
        max_allocation_size: Some(max_allocation_size),
    };

    // SAFETY: VTABLE callbacks uphold V8's ArrayBuffer::Allocator invariants and drop the Arc once.
    unsafe { v8::new_rust_allocator(Arc::into_raw(state), &VTABLE) }
}

/// Near-heap-limit callback installed on each isolate.
///
/// Marks OOM, requests execution termination, and grants a tiny temporary headroom so V8 can
/// unwind cleanly instead of aborting the host process via `FatalProcessOutOfMemory`.
pub struct NearHeapLimitContext {
    pub state: Arc<IsolateLimitState>,
    pub handle: v8::IsolateHandle,
}

pub unsafe extern "C" fn near_heap_limit_callback(
    data: *mut c_void,
    current_heap_limit: usize,
    _initial_heap_limit: usize,
) -> usize {
    if !data.is_null() {
        // SAFETY: `data` points to a heap-allocated `NearHeapLimitContext` kept alive with the isolate.
        let ctx = unsafe { &*(data as *const NearHeapLimitContext) };
        ctx.state.set_termination(TerminationReason::MemoryLimit);
        ctx.handle.terminate_execution();
    }
    // Give 16 MiB temporary headroom so V8 unwinds terminate_execution() instead of process abort.
    current_heap_limit.saturating_add(16 * 1024 * 1024)
}

/// Platform-specific thread handle capable of reading another OS thread's CPU time.
#[derive(Clone, Copy)]
pub struct ThreadCpuHandle {
    #[cfg(target_os = "macos")]
    mach_thread: u32,
    #[cfg(target_os = "linux")]
    pthread: libc::pthread_t,
    #[cfg(target_os = "windows")]
    thread_id: u32,
}

// SAFETY: OS thread handles are numeric identifiers safe to pass to the watchdog thread
// while the target worker thread remains alive for the lifetime of the watchdog guard.
unsafe impl Send for ThreadCpuHandle {}

#[cfg(target_os = "macos")]
mod macos_cpu {
    #[repr(C)]
    #[derive(Default)]
    struct TimeValue {
        seconds: i32,
        microseconds: i32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct ThreadBasicInfo {
        user_time: TimeValue,
        system_time: TimeValue,
        cpu_usage: i32,
        policy: i32,
        run_state: i32,
        flags: i32,
        suspend_count: i32,
        sleep_time: i32,
    }

    const THREAD_BASIC_INFO: u32 = 3;
    const THREAD_BASIC_INFO_COUNT: u32 =
        (std::mem::size_of::<ThreadBasicInfo>() / std::mem::size_of::<u32>()) as u32;

    unsafe extern "C" {
        fn thread_info(
            target_act: u32,
            flavor: u32,
            thread_info_out: *mut ThreadBasicInfo,
            thread_info_out_cnt: *mut u32,
        ) -> i32;
    }

    pub fn current_mach_thread() -> u32 {
        // SAFETY: borrow the current pthread's port for the lifetime of the worker.
        // mach_thread_self() would leak a new send right on every watchdog arm.
        unsafe { libc::pthread_mach_thread_np(libc::pthread_self()) }
    }

    pub fn thread_cpu_micros(port: u32) -> Option<u64> {
        let mut info = ThreadBasicInfo::default();
        let mut count = THREAD_BASIC_INFO_COUNT;
        // SAFETY: `info` has exact size `THREAD_BASIC_INFO_COUNT * 4` bytes.
        let kr = unsafe { thread_info(port, THREAD_BASIC_INFO, &mut info, &mut count) };
        if kr != 0 {
            return None;
        }
        let user_us = (info.user_time.seconds.max(0) as u64) * 1_000_000
            + (info.user_time.microseconds.max(0) as u64);
        let sys_us = (info.system_time.seconds.max(0) as u64) * 1_000_000
            + (info.system_time.microseconds.max(0) as u64);
        Some(user_us.saturating_add(sys_us))
    }
}

#[cfg(target_os = "windows")]
mod windows_cpu {
    use core::ffi::c_void;

    #[repr(C)]
    #[derive(Default)]
    struct FileTime {
        low_date_time: u32,
        high_date_time: u32,
    }

    const THREAD_QUERY_LIMITED_INFORMATION: u32 = 0x0800;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentThreadId() -> u32;
        fn OpenThread(desired_access: u32, inherit_handle: i32, thread_id: u32) -> *mut c_void;
        fn GetThreadTimes(
            thread: *mut c_void,
            creation_time: *mut FileTime,
            exit_time: *mut FileTime,
            kernel_time: *mut FileTime,
            user_time: *mut FileTime,
        ) -> i32;
        fn CloseHandle(object: *mut c_void) -> i32;
    }

    pub fn current_thread_id() -> u32 {
        // SAFETY: `GetCurrentThreadId` has no preconditions and always succeeds.
        unsafe { GetCurrentThreadId() }
    }

    pub fn thread_cpu_micros(thread_id: u32) -> Option<u64> {
        // SAFETY: standard Win32 handle lifecycle (open -> query -> close).
        let handle = unsafe { OpenThread(THREAD_QUERY_LIMITED_INFORMATION, 0, thread_id) };
        if handle.is_null() {
            return None;
        }
        let mut creation = FileTime::default();
        let mut exit = FileTime::default();
        let mut kernel = FileTime::default();
        let mut user = FileTime::default();
        let ok = unsafe {
            GetThreadTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user)
        };
        unsafe {
            CloseHandle(handle);
        }
        if ok == 0 {
            return None;
        }
        // Win32 FILETIME measures 100-nanosecond intervals; divide by 10 for microseconds.
        let kernel_100ns = (u64::from(kernel.high_date_time) << 32) | u64::from(kernel.low_date_time);
        let user_100ns = (u64::from(user.high_date_time) << 32) | u64::from(user.low_date_time);
        Some(kernel_100ns.saturating_add(user_100ns) / 10)
    }
}

impl ThreadCpuHandle {
    pub fn current() -> Self {
        #[cfg(target_os = "macos")]
        {
            Self {
                mach_thread: macos_cpu::current_mach_thread(),
            }
        }
        #[cfg(target_os = "linux")]
        {
            Self {
                // SAFETY: `pthread_self` has no preconditions.
                pthread: unsafe { libc::pthread_self() },
            }
        }
        #[cfg(target_os = "windows")]
        {
            Self {
                thread_id: windows_cpu::current_thread_id(),
            }
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
        {
            Self {}
        }
    }

    pub fn cpu_time_us(&self) -> Option<u64> {
        #[cfg(target_os = "macos")]
        {
            macos_cpu::thread_cpu_micros(self.mach_thread)
        }
        #[cfg(target_os = "linux")]
        {
            let mut clk: libc::clockid_t = 0;
            // SAFETY: target thread is alive for the duration of the watchdog guard.
            if unsafe { libc::pthread_getcpuclockid(self.pthread, &mut clk) } != 0 {
                return None;
            }
            let mut ts = libc::timespec {
                tv_sec: 0,
                tv_nsec: 0,
            };
            if unsafe { libc::clock_gettime(clk, &mut ts) } != 0 {
                return None;
            }
            Some(
                (ts.tv_sec.max(0) as u64)
                    .saturating_mul(1_000_000)
                    .saturating_add((ts.tv_nsec.max(0) as u64) / 1_000),
            )
        }
        #[cfg(target_os = "windows")]
        {
            windows_cpu::thread_cpu_micros(self.thread_id)
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
        {
            None
        }
    }
}

use parking_lot::{Condvar, Mutex};

struct ArmedWatchdog {
    isolate_handle: v8::IsolateHandle,
    state: Arc<IsolateLimitState>,
    thread_handle: ThreadCpuHandle,
    start_cpu_us: u64,
    cpu_limit_us: u64,
    wall_start: Instant,
    wall_limit: Duration,
    cpu_reason: TerminationReason,
    cancel: (CancellationToken, CancellationToken),
}

struct SharedWatchdog {
    armed: Mutex<Option<ArmedWatchdog>>,
    shutdown: AtomicBool,
    cv: Condvar,
}

/// Persistent per-worker-thread watchdog eliminating per-request OS thread creation and join latency.
///
/// Arming and disarming are lock-protected memory writes (~100 ns) with zero 2 ms teardown wait.
pub struct LaneWatchdog {
    shared: Arc<SharedWatchdog>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl LaneWatchdog {
    pub fn spawn(lane_idx: usize) -> std::io::Result<Self> {
        let shared = Arc::new(SharedWatchdog {
            armed: Mutex::new(None),
            shutdown: AtomicBool::new(false),
            cv: Condvar::new(),
        });
        let bg = shared.clone();
        let join = std::thread::Builder::new()
            .name(format!("mosetta-v8-wd-{lane_idx}"))
            .spawn(move || {
                let mut guard = bg.armed.lock();
                loop {
                    if bg.shutdown.load(Ordering::Acquire) {
                        return;
                    }
                    if let Some(active) = guard.as_ref() {
                        let tripped = if active.cancel.0.is_cancelled() || active.cancel.1.is_cancelled() {
                            active.state.set_termination(TerminationReason::Cancelled);
                            active.isolate_handle.terminate_execution();
                            true
                        } else if let Some(now_cpu) = active.thread_handle.cpu_time_us() {
                            let used = now_cpu.saturating_sub(active.start_cpu_us);
                            active.state.last_cpu_us.store(used, Ordering::Release);
                            if used >= active.cpu_limit_us {
                                active.state.set_termination(active.cpu_reason);
                                active.isolate_handle.terminate_execution();
                                true
                            } else if active.wall_start.elapsed() >= active.wall_limit {
                                active.state.set_termination(TerminationReason::WallTimeout);
                                active.isolate_handle.terminate_execution();
                                true
                            } else {
                                false
                            }
                        } else if active.wall_start.elapsed() >= active.wall_limit {
                            active.state.set_termination(TerminationReason::WallTimeout);
                            active.isolate_handle.terminate_execution();
                            true
                        } else {
                            false
                        };
                        if tripped {
                            *guard = None;
                            continue;
                        }
                        bg.cv.wait_for(&mut guard, Duration::from_millis(2));
                    } else {
                        bg.cv.wait(&mut guard);
                    }
                }
            })?;
        Ok(Self { shared, join: Some(join) })
    }

    pub fn arm(
        &self,
        isolate_handle: v8::IsolateHandle,
        state: Arc<IsolateLimitState>,
        cpu_limit_ms: u64,
        wall_limit_ms: u64,
        cpu_reason: TerminationReason,
        cancel: (CancellationToken, CancellationToken),
    ) -> WatchdogGuard<'_> {
        let thread_handle = ThreadCpuHandle::current();
        let start_cpu_us = thread_handle.cpu_time_us().unwrap_or(0);
        {
            let mut lock = self.shared.armed.lock();
            *lock = Some(ArmedWatchdog {
                isolate_handle,
                state: state.clone(),
                thread_handle,
                start_cpu_us,
                cpu_limit_us: cpu_limit_ms.max(1).saturating_mul(1_000),
                wall_start: Instant::now(),
                wall_limit: Duration::from_millis(wall_limit_ms.max(1)),
                cpu_reason,
                cancel,
            });
            self.shared.cv.notify_one();
        }
        WatchdogGuard {
            shared: &self.shared,
            start_cpu_us,
            thread_handle,
            state,
            disarmed: false,
        }
    }
}

impl Drop for LaneWatchdog {
    fn drop(&mut self) {
        self.shared.shutdown.store(true, Ordering::Release);
        {
            let mut lock = self.shared.armed.lock();
            *lock = None;
            self.shared.cv.notify_all();
        }
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

/// Scoped guard for an armed [`LaneWatchdog`]; disarms immediately in nanoseconds with zero sleep.
pub struct WatchdogGuard<'a> {
    shared: &'a SharedWatchdog,
    start_cpu_us: u64,
    thread_handle: ThreadCpuHandle,
    state: Arc<IsolateLimitState>,
    disarmed: bool,
}

impl WatchdogGuard<'_> {
    pub fn elapsed_cpu_us(&self) -> u64 {
        let now = self.thread_handle.cpu_time_us().unwrap_or(self.start_cpu_us);
        let used = now.saturating_sub(self.start_cpu_us);
        self.state.last_cpu_us.store(used, Ordering::Release);
        used
    }

    pub fn disarm(mut self) -> u64 {
        if !self.disarmed {
            self.disarmed = true;
            *self.shared.armed.lock() = None;
        }
        self.elapsed_cpu_us()
    }
}

impl Drop for WatchdogGuard<'_> {
    fn drop(&mut self) {
        if !self.disarmed {
            self.disarmed = true;
            *self.shared.armed.lock() = None;
        }
    }
}
