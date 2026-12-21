use super::guarded;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind, Read, Write},
    os::{
        fd::{AsRawFd, IntoRawFd},
        unix::fs::OpenOptionsExt,
    },
    path::Path,
};

const ROLE: &str = ".mosetta-role";
const FENCE: &str = ".mosetta-fenced";

pub(super) fn acquire(path: &Path) -> Result<File, i32> {
    if !path.is_absolute() {
        return Err(-1);
    }
    let directory = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW)
        .open(path)
        .map_err(|_| -1)?;
    if unsafe { libc::flock(directory.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(-3);
    }
    Ok(directory)
}

fn read(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("invalid ownership marker"));
    }
    let mut value = Vec::new();
    file.take(128).read_to_end(&mut value)?;
    Ok(Some(value))
}

fn publish(directory: &File, path: &Path, value: &[u8]) -> io::Result<()> {
    // A torn marker blocks activation rather than granting another writer access.
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(value)?;
    file.sync_all()?;
    directory.sync_all()
}

fn legacy_compatible(path: &Path, replica: bool) -> io::Result<bool> {
    let dbs = path.join("dbs");
    if !dbs.try_exists()? {
        return Ok(!replica || fs::read_dir(path)?.next().is_none());
    }
    let mut found = false;
    for entry in fs::read_dir(dbs)? {
        let ns = entry?.path();
        if !ns.is_dir() {
            continue;
        }
        let wal = ns.join("wallog").try_exists()?;
        let idx = ns.join("client_wal_index").try_exists()?;
        if (replica && wal) || (!replica && idx) {
            return Ok(false);
        }
        if replica && ns.join("data").try_exists()? && !idx {
            return Ok(false);
        }
        found |= idx;
    }
    Ok(!replica || found)
}

pub(super) fn claim(directory: &File, path: &Path, replica: bool) -> Result<(), i32> {
    if !matches!(fs::symlink_metadata(path.join(FENCE)),Err(e) if e.kind()==ErrorKind::NotFound) {
        return Err(-5);
    }
    let role = if replica { b"replica\n" } else { b"primary\n" };
    let marker = path.join(ROLE);
    match read(&marker).map_err(|_| -4)? {
        Some(current) if current == role => Ok(()),
        None if legacy_compatible(path, replica).map_err(|_| -4)? => {
            publish(directory, &marker, role).map_err(|_| -4)
        }
        _ => Err(-4),
    }
}

fn fence(path: &Path, id: &[u8]) -> Result<i32, i32> {
    let directory = acquire(path)?;
    if read(&path.join(ROLE)).map_err(|_| -4)?.as_deref() != Some(b"primary\n") {
        return Err(-4);
    }
    let marker = path.join(FENCE);
    match read(&marker).map_err(|_| -5)? {
        Some(current) if current == id => directory.sync_all().map_err(|_| -5)?,
        None => publish(&directory, &marker, id).map_err(|_| -5)?,
        _ => return Err(-5),
    }
    Ok(0)
}

#[no_mangle]
pub unsafe extern "C" fn sql_ownership(path: *const u8, len: usize, id: *const u8) -> i32 {
    guarded(-1, || {
        let Ok(path) = std::str::from_utf8(std::slice::from_raw_parts(path, len)) else {
            return -1;
        };
        let path = Path::new(path);
        if id.is_null() {
            acquire(path)
                .map(IntoRawFd::into_raw_fd)
                .unwrap_or_else(|e| e)
        } else {
            fence(path, std::slice::from_raw_parts(id, 36)).unwrap_or_else(|e| e)
        }
    })
}
