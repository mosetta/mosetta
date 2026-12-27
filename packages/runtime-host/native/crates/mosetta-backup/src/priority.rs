use std::io;

/// Apply soft low OS scheduling priority (`nice` on Linux, `QOS_CLASS_BACKGROUND` on macOS)
/// strictly to the **calling background thread** without pinning CPUs or altering the process
/// priority of foreground HTTP/V8/SQL threads.
pub fn apply_background_thread_priority() {
    #[cfg(target_os = "linux")]
    unsafe {
        // On Linux, `setpriority(PRIO_PROCESS, 0, nice)` adjusts only the calling thread (TID).
        let _ = libc::setpriority(libc::PRIO_PROCESS, 0, 10);
    }

    #[cfg(target_os = "macos")]
    unsafe {
        // On macOS, `setpriority(PRIO_PROCESS, 0, ...)` would lower the ENTIRE process's nice
        // value; `pthread_set_qos_class_self_np(QOS_CLASS_BACKGROUND, 0)` scopes low priority
        // strictly to this background worker thread.
        let _ = libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_BACKGROUND, 0);
    }
}

/// Run a blocking background backup job on a dedicated OS thread with low OS scheduling priority
/// so Tokio's shared `spawn_blocking` pool (used by SQL WAL readers) never inherits low priority.
pub async fn spawn_background_blocking<F, T>(name: &str, f: F) -> io::Result<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name(name.to_string())
        .spawn(move || {
            apply_background_thread_priority();
            let out = f();
            let _ = tx.send(out);
        })?;
    rx.await
        .map_err(|_| io::Error::other("background backup thread panicked"))
}
