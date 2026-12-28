//! Advisory admission for optional backup jobs. Check each destination (including
//! scratch) separately. Concurrent writers can still exhaust it after this check.
use crate::BackupError;
use std::path::Path;
#[cfg(unix)]
use std::io;

#[cfg(unix)]
const RESERVE: u64 = 8 * 1024 * 1024;

#[cfg(unix)]
fn available_bytes(path: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes())?;
    let mut raw = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: the path is nul-terminated and valid for the duration of this call.
    // statvfs initializes the entire result on success only.
    let stat = unsafe {
        if libc::statvfs(c.as_ptr(), raw.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error());
        }
        raw.assume_init()
    };
    Ok((u128::from(stat.f_bavail) * u128::from(stat.f_frsize)).min(u128::from(u64::MAX)) as u64)
}

pub(crate) fn check(path: &Path, requested: u64) -> Result<(), BackupError> {
    #[cfg(unix)]
    {
        let free = available_bytes(path)?;
        if free.saturating_sub(requested) < RESERVE {
            tracing::warn!(
                target: "mosetta_backup",
                available_bytes = free,
                requested_bytes = requested,
                reserve_bytes = RESERVE,
                "backup paused: free space below reserve"
            );
            return Err(io::Error::from(io::ErrorKind::StorageFull).into());
        }
    }
    #[cfg(not(unix))]
    let _ = (path, requested);
    Ok(())
}
