//! Portable fallback memory sampler for non-Linux targets.
//!
//! On macOS, queries live process RSS via `proc_pid_rusage(RUSAGE_INFO_V2)` and
//! total physical RAM via POSIX `sysconf`, using only already-linked `libc` (no
//! shell calls, no extra dependencies, no peak `ru_maxrss`). On other non-Linux
//! targets where live RSS is unavailable, leaves RSS as `None`.

use super::MemorySample;

pub(crate) fn sample_fallback() -> MemorySample {
    MemorySample {
        process_rss_bytes: query_process_rss(),
        host_total_bytes: query_total_physical_memory(),
        host_available_bytes: None,
        cgroup: None,
        source: "fallback",
    }
}

#[cfg(target_os = "macos")]
fn query_process_rss() -> Option<u64> {
    let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
    // SAFETY: macOS `proc_pid_rusage` expects `(rusage_info_t *)&info` (pointer to the
    // `rusage_info_v2` struct itself) and writes `sizeof(rusage_info_v2)` bytes for `RUSAGE_INFO_V2`.
    let rc = unsafe {
        libc::proc_pid_rusage(
            std::process::id() as libc::c_int,
            libc::RUSAGE_INFO_V2,
            (&raw mut info).cast::<libc::rusage_info_t>(),
        )
    };
    if rc != 0 {
        return None;
    }
    (info.ri_resident_size > 0).then_some(info.ri_resident_size)
}

#[cfg(not(target_os = "macos"))]
fn query_process_rss() -> Option<u64> {
    None
}

#[cfg(unix)]
fn query_total_physical_memory() -> Option<u64> {
    // SAFETY: `sysconf` with scalar constants performs read-only kernel queries.
    let pages = unsafe { libc::sysconf(libc::_SC_PHYS_PAGES) };
    let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if pages <= 0 || page_size <= 0 {
        return None;
    }
    (pages as u64).checked_mul(page_size as u64)
}

#[cfg(not(unix))]
fn query_total_physical_memory() -> Option<u64> {
    None
}
