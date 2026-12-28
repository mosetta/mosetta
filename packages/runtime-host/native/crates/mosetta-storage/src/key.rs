use crate::error::StorageError;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// Storage file layout on disk (matches `@mosetta/fs-media` `layout?: 'path' | 'digest'`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum StorageLayout {
    /// Human-readable `<root>/<bucket>/<key>` layout (`origin = "local"`).
    #[default]
    Path,
    /// Content-hashed `<root>/<bucket>/<sha256(key)[0..2]>/<sha256(key)>` layout (`origin = "digest:v1"`).
    Digest,
}

const RETAINED_HEADERS: &[&str] = &[
    "content-disposition",
    "content-language",
    "content-encoding",
    "expires",
];

/// Validate a bucket name (`^[a-zA-Z0-9][a-zA-Z0-9._-]*$`).
pub fn validate_bucket(bucket: &str) -> Result<(), StorageError> {
    if bucket.is_empty() || bucket.len() > 128 {
        return Err(StorageError::InvalidBucket(bucket.to_string()));
    }
    let bytes = bucket.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return Err(StorageError::InvalidBucket(bucket.to_string()));
    }
    if bucket.contains("..") {
        return Err(StorageError::InvalidBucket(bucket.to_string()));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(StorageError::InvalidBucket(bucket.to_string()));
    }
    Ok(())
}

/// Validate and normalize an object key (matches `safeStoreKey` from `@mosetta/stores`).
pub fn validate_key(key: &str) -> Result<(), StorageError> {
    if key.is_empty() || key.len() > 1024 {
        return Err(StorageError::InvalidKey(key.to_string()));
    }
    if key.starts_with('/') || key.ends_with('/') {
        return Err(StorageError::InvalidKey(key.to_string()));
    }
    if key.bytes().any(|b| b == 0 || b == b'\\' || b < 0x20) {
        return Err(StorageError::InvalidKey(key.to_string()));
    }
    for segment in key.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(StorageError::InvalidKey(key.to_string()));
        }
    }
    Ok(())
}

/// Filter response/upload headers to the exact `@mosetta/fs-media` retained metadata whitelist.
pub fn retained_metadata<'a, I>(headers: I) -> BTreeMap<String, String>
where
    I: IntoIterator<Item = (&'a str, &'a str)>,
{
    let mut out = BTreeMap::new();
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if RETAINED_HEADERS.contains(&lower.as_str()) || lower.starts_with("x-amz-meta-") {
            out.insert(lower, value.to_string());
        }
    }
    out
}

/// Normalize an ETag into quoted `"..."` form (matches `importTag` in `objectMetadata.ts`).
pub fn normalize_etag(raw: &str) -> Result<String, StorageError> {
    let tag = if raw.starts_with('"') {
        raw.to_string()
    } else {
        format!("\"{raw}\"")
    };
    if tag.len() < 3
        || !tag.starts_with('"')
        || !tag.ends_with('"')
        || tag[1..tag.len() - 1]
            .chars()
            .any(|c| c == '"' || c.is_whitespace())
    {
        return Err(StorageError::InvalidMetadata(format!(
            "invalid ETag '{raw}'"
        )));
    }
    Ok(tag)
}

/// Check if an HTTP `If-Match` / `If-None-Match` header matches `etag`.
pub fn etag_matches(etag: &str, header: &str, allow_weak: bool) -> bool {
    let trimmed = header.trim();
    if trimmed == "*" {
        return true;
    }
    trimmed.split(',').any(|part| {
        let mut candidate = part.trim();
        if allow_weak {
            candidate = candidate.strip_prefix("W/").unwrap_or(candidate);
        }
        candidate == etag
    })
}

/// Compute the disk path for `(bucket, key)` under `root`, rejecting symlinks and hardlinks.
pub fn resolve_object_path(
    root: &Path,
    layout: StorageLayout,
    bucket: &str,
    key: &str,
    create_dirs: bool,
) -> Result<PathBuf, StorageError> {
    validate_bucket(bucket)?;
    validate_key(key)?;

    let relative_key = match layout {
        StorageLayout::Path => key.to_string(),
        StorageLayout::Digest => {
            let mut hasher = Sha256::new();
            hasher.update(key.as_bytes());
            let hex = bytes_to_hex(&hasher.finalize());
            format!("{}/{hex}", &hex[0..2])
        }
    };

    let mut parts: Vec<&str> = Vec::new();
    parts.push(bucket);
    parts.extend(relative_key.split('/'));
    let file_name = parts
        .pop()
        .ok_or_else(|| StorageError::InvalidKey(key.to_string()))?;

    let mut current = root.to_path_buf();
    for part in parts {
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if !meta.file_type().is_dir() {
                    return Err(StorageError::UnsafePath(
                        "unsafe object directory (not a real directory)".into(),
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if create_dirs {
                    create_dir_0700(&current)?;
                }
            }
            Err(e) => return Err(StorageError::Io(e)),
        }
    }

    current.push(file_name);
    match fs::symlink_metadata(&current) {
        Ok(meta) => {
            if !meta.file_type().is_file() {
                return Err(StorageError::UnsafePath(
                    "unsafe object file (not a regular file)".into(),
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if meta.nlink() != 1 {
                    return Err(StorageError::UnsafePath(
                        "unsafe object file (hardlink detected)".into(),
                    ));
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(StorageError::Io(e)),
    }

    Ok(current)
}

pub fn create_dir_0700(path: &Path) -> Result<(), StorageError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .mode(0o700)
            .recursive(true)
            .create(path)?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(path)?;
    }
    Ok(())
}

pub fn sync_dir(dir: &Path) {
    let _ = sync_dir_checked(dir);
}

pub(crate) fn sync_dir_checked(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let f = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc_o_directory_nofollow())
            .open(dir)?;
        f.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
    Ok(())
}

#[cfg(unix)]
fn libc_o_directory_nofollow() -> i32 {
    // O_DIRECTORY | O_NOFOLLOW across macOS and Linux
    #[cfg(target_os = "macos")]
    {
        0x0010_0000 | 0x0000_0100
    }
    #[cfg(target_os = "linux")]
    {
        #[cfg(target_arch = "aarch64")]
        {
            0x0000_4000 | 0x0000_8000
        }
        #[cfg(not(target_arch = "aarch64"))]
        {
            0x0001_0000 | 0x0002_0000
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        0
    }
}

pub fn is_part_filename(name: &str) -> bool {
    let Some(rest) = name.strip_prefix(".part-") else {
        return false;
    };
    rest.len() == 36
        && rest
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}
