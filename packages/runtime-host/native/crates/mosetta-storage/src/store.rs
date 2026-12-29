use crate::error::StorageError;
use crate::index::{ObjectIndex, ObjectMeta};
use crate::key::{
    StorageLayout, bytes_to_hex, etag_matches, is_part_filename, normalize_etag, validate_bucket,
    validate_key,
};
use base64::Engine as _;
use dashmap::DashMap;
use md5::Md5;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt};
use uuid::Uuid;

#[cfg(test)]
pub(crate) mod pressure;

const STREAM_CHUNK_SIZE: usize = 64 * 1024;

/// Configuration for [`ObjectStore`].
#[derive(Debug, Clone)]
pub struct ObjectStoreConfig {
    pub root: PathBuf,
    pub layout: StorageLayout,
    pub max_cache_bytes: Option<u64>,
    pub origin: Option<String>,
}

impl ObjectStoreConfig {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            layout: StorageLayout::Path,
            max_cache_bytes: None,
            origin: None,
        }
    }

    pub fn with_layout(mut self, layout: StorageLayout) -> Self {
        self.layout = layout;
        self
    }

    pub fn with_max_cache_bytes(mut self, bytes: u64) -> Self {
        self.max_cache_bytes = Some(bytes);
        self
    }
}

/// Write options for `PutObject`, including CAS preconditions and checksum verification.
#[derive(Debug, Clone, Default)]
pub struct PutOptions {
    pub content_type: Option<String>,
    pub cache_control: Option<String>,
    pub content_length: Option<u64>,
    pub if_match: Option<String>,
    pub if_none_match: Option<String>,
    pub expected_sha256_hex: Option<String>,
    pub expected_checksum_sha256_b64: Option<String>,
    pub expected_content_md5_b64: Option<String>,
    pub metadata: BTreeMap<String, String>,
}

/// Read options for `GetObject` / `HeadObject`.
#[derive(Debug, Clone, Default)]
pub struct ReadOptions {
    pub if_match: Option<String>,
    pub if_none_match: Option<String>,
    pub range: Option<String>,
    pub head_only: bool,
}

/// Parsed byte range (inclusive `[start, end]`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
}

impl ByteRange {
    pub fn parse(header: &str, total_size: u64) -> Option<Self> {
        let rest = header.trim().strip_prefix("bytes=")?;
        if rest.contains(',') || total_size == 0 {
            return None;
        }
        let (a, b) = rest.split_once('-')?;
        if a.is_empty() && b.is_empty() {
            return None;
        }
        let start = if a.is_empty() {
            let suffix: u64 = b.parse().ok()?;
            if suffix == 0 {
                return None;
            }
            total_size.saturating_sub(suffix)
        } else {
            a.parse().ok()?
        };
        let end = if !a.is_empty() && !b.is_empty() {
            let parsed: u64 = b.parse().ok()?;
            parsed.min(total_size - 1)
        } else {
            total_size - 1
        };
        if start <= end && start < total_size {
            Some(Self { start, end })
        } else {
            None
        }
    }

    pub fn length(self) -> u64 {
        self.end - self.start + 1
    }
}

/// Streaming read handle returned by [`ObjectStore::get_stream`].
///
/// The underlying file descriptor is opened and pinned BEFORE returning so concurrent
/// overwrites, deletions, or evictions cannot corrupt an in-flight download.
pub struct StreamingObject {
    pub meta: ObjectMeta,
    pub status: u16,
    pub range: Option<ByteRange>,
    pub content_length: u64,
    body: Option<tokio::io::Take<tokio::fs::File>>,
}

impl StreamingObject {
    /// Take the bounded `AsyncRead` stream (`None` for `HEAD` responses).
    pub fn into_reader(self) -> Option<tokio::io::Take<tokio::fs::File>> {
        self.body
    }

    /// Collect all bytes from the stream (convenience helper for small objects / HostOps).
    pub async fn collect_bytes(mut self) -> Result<Vec<u8>, StorageError> {
        let Some(mut reader) = self.body.take() else {
            return Ok(Vec::new());
        };
        let mut buf = Vec::with_capacity(self.content_length.min(1024 * 1024) as usize);
        reader.read_to_end(&mut buf).await?;
        Ok(buf)
    }
}

/// Request parameters for `ListObjectsV2`.
#[derive(Debug, Clone, Default)]
pub struct ListObjectsV2Request {
    pub prefix: String,
    pub delimiter: Option<String>,
    pub continuation_token: Option<String>,
    pub start_after: Option<String>,
    pub max_keys: usize,
}

/// Result of `ListObjectsV2` (supports both structured consumption and S3 XML serialization).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListObjectsV2Response {
    pub is_truncated: bool,
    pub next_continuation_token: Option<String>,
    pub contents: Vec<ObjectMeta>,
    pub common_prefixes: Vec<String>,
}

impl ListObjectsV2Response {
    /// Render as S3-compatible `<ListBucketResult>` XML matching `packages/fs-media/src/objectResponse.ts`.
    pub fn to_s3_xml(&self) -> String {
        let mut xml = String::from("<ListBucketResult><IsTruncated>");
        xml.push_str(if self.is_truncated { "true" } else { "false" });
        xml.push_str("</IsTruncated>");
        if let Some(ref token) = self.next_continuation_token {
            xml.push_str("<NextContinuationToken>");
            xml.push_str(&escape_xml(token));
            xml.push_str("</NextContinuationToken>");
        }
        for item in &self.contents {
            xml.push_str("<Contents><Key>");
            xml.push_str(&escape_xml(&item.key));
            xml.push_str("</Key><LastModified>");
            xml.push_str(&format_iso_time(item.last_modified));
            xml.push_str("</LastModified><Size>");
            xml.push_str(&item.size.to_string());
            xml.push_str("</Size><ETag>");
            xml.push_str(&escape_xml(&item.etag));
            xml.push_str("</ETag></Contents>");
        }
        for pfx in &self.common_prefixes {
            xml.push_str("<CommonPrefixes><Prefix>");
            xml.push_str(&escape_xml(pfx));
            xml.push_str("</Prefix></CommonPrefixes>");
        }
        xml.push_str("</ListBucketResult>");
        xml
    }
}

/// Options for `operator gc`.
#[derive(Debug, Clone)]
pub struct GcOptions {
    pub now: SystemTime,
    /// Minimum age before an unreferenced `.part-*` file is deleted.
    pub part_grace: Duration,
    /// Delete objects whose `expires` metadata header is in the past.
    pub purge_expired: bool,
    /// Optional `(bucket, prefix)` pairs to purge (e.g. retired projects).
    pub purge_prefixes: Vec<(String, String)>,
}

impl Default for GcOptions {
    fn default() -> Self {
        Self {
            now: SystemTime::now(),
            part_grace: Duration::from_secs(0),
            purge_expired: true,
            purge_prefixes: Vec::new(),
        }
    }
}

/// Report returned by [`ObjectStore::operator_gc`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GcReport {
    pub orphan_parts_removed: u64,
    pub orphan_files_removed: u64,
    pub expired_objects_removed: u64,
    pub prefix_objects_removed: u64,
    pub bytes_reclaimed: u64,
}

/// Thread-safe, streaming local S3-compatible object store backed by `.objects.sqlite`.
pub struct ObjectStore {
    root: PathBuf,
    layout: StorageLayout,
    index: Arc<Mutex<ObjectIndex>>,
    key_locks: DashMap<(String, String), Arc<tokio::sync::Mutex<()>>>,
}

impl ObjectStore {
    pub fn open(config: ObjectStoreConfig) -> Result<Arc<Self>, StorageError> {
        let index = ObjectIndex::open(
            &config.root,
            config.layout,
            config.max_cache_bytes,
            config.origin.as_deref(),
        )?;
        Ok(Arc::new(Self {
            root: config.root,
            layout: config.layout,
            index: Arc::new(Mutex::new(index)),
            key_locks: DashMap::new(),
        }))
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn layout(&self) -> StorageLayout {
        self.layout
    }

    fn key_lock(&self, bucket: &str, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.key_locks
            .entry((bucket.to_string(), key.to_string()))
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// A legacy file is visible only until the first SQL row, including a tombstone.
    /// Keep the same key lock as file PUT/DELETE through the conditional SQL commit.
    pub async fn put_mutable(
        &self,
        pointers: &crate::SqlMutableObjects,
        bucket: &str,
        key: &str,
        data: crate::WriteMutableObject,
    ) -> Result<Option<crate::MutableObject>, StorageError> {
        validate_bucket(bucket)?;
        validate_key(key)?;
        let lock = self.key_lock(bucket, key);
        let _guard = lock.lock().await;
        let legacy = if data.if_match.is_some() || data.if_none_match.is_some() {
            self.index.lock().find(bucket, key)?.map(|(meta, _)| meta.etag)
        } else {
            None
        };
        let written = pointers
            .write_with_legacy_etag(bucket, key, data, legacy.as_deref())
            .await?;
        if written.is_some() {
            // SQL is now authoritative. Do not acquire this key lock again via delete().
            let _ = self.index.lock().remove(bucket, key);
        }
        Ok(written)
    }

    /// Stream an object from any `AsyncRead` into a `.part-<uuid>` file while computing SHA-256
    /// (and optional MD5) on the fly with constant ~64 KiB memory usage, `sync_data()`, check CAS
    /// preconditions (`If-Match`/`If-None-Match`), and atomically commit via `.objects.sqlite` + `rename`.
    pub async fn put_stream<R: AsyncRead + Unpin + Send>(
        &self,
        bucket: &str,
        key: &str,
        mut reader: R,
        options: PutOptions,
    ) -> Result<ObjectMeta, StorageError> {
        validate_bucket(bucket)?;
        validate_key(key)?;
        if let Some(ref inm) = options.if_none_match
            && inm != "*"
        {
            return Err(StorageError::BadRequest(
                "If-None-Match on PUT only supports '*'".into(),
            ));
        }

        // Fast fail pre-check before streaming if CAS already fails (will be re-checked under key lock!)
        let lock = self.key_lock(bucket, key);

        let part_name = format!(".part-{}", Uuid::new_v4());
        let part_path = self.root.join(&part_name);
        let mut cleanup_guard = PartCleanupGuard {
            path: part_path.clone(),
            committed: false,
        };

        // Open exclusive staging file with mode 0600
        let mut std_file = create_part_file(&part_path)?;
        let mut sha = Sha256::new();
        let mut md5 = options.expected_content_md5_b64.as_ref().map(|_| Md5::new());
        let mut total_size: u64 = 0;
        let mut buf = vec![0u8; STREAM_CHUNK_SIZE];

        loop {
            let n = reader.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            total_size = total_size
                .checked_add(n as u64)
                .ok_or_else(|| StorageError::BadRequest("object size overflow".into()))?;
            if let Some(limit) = options.content_length
                && total_size > limit
            {
                return Err(StorageError::BadRequest(
                    "object exceeds declared Content-Length".into(),
                ));
            }
            let slice = &buf[..n];
            sha.update(slice);
            if let Some(ref mut m) = md5 {
                m.update(slice);
            }
            std_file.write_all(slice)?;
        }

        std_file.sync_data()?;
        drop(std_file);

        // Verify declared Content-Length and digests
        if let Some(expected_len) = options.content_length
            && total_size != expected_len
        {
            return Err(StorageError::BadRequest(format!(
                "content length mismatch: expected {expected_len}, got {total_size}"
            )));
        }

        let sha_bytes = sha.finalize();
        let sha_hex = bytes_to_hex(&sha_bytes);

        if let Some(ref expected_hex) = options.expected_sha256_hex
            && !expected_hex.eq_ignore_ascii_case(&sha_hex)
        {
            return Err(StorageError::BadRequest("SHA-256 digest mismatch".into()));
        }
        if let Some(ref expected_b64) = options.expected_checksum_sha256_b64 {
            let actual_b64 = base64::engine::general_purpose::STANDARD.encode(sha_bytes);
            if &actual_b64 != expected_b64 {
                return Err(StorageError::BadRequest(
                    "x-amz-checksum-sha256 mismatch".into(),
                ));
            }
        }
        if let (Some(expected_md5), Some(m)) = (&options.expected_content_md5_b64, md5) {
            let actual_md5 = base64::engine::general_purpose::STANDARD.encode(m.finalize());
            if &actual_md5 != expected_md5 {
                return Err(StorageError::BadRequest("Content-MD5 mismatch".into()));
            }
        }

        let etag = normalize_etag(&sha_hex)?;
        let content_type = options
            .content_type
            .unwrap_or_else(|| "application/octet-stream".to_string());
        let cache_control = options.cache_control.unwrap_or_default();

        // Serialize per-key CAS check + index commit + atomic rename!
        let _guard = lock.lock().await;
        let mut idx = self.index.lock();
        let existing = idx.find(bucket, key)?.map(|(m, _)| m);
        if cas_condition_failed(existing.as_ref(), options.if_match.as_deref(), options.if_none_match.as_deref()) {
            return Err(StorageError::PreconditionFailed);
        }

        let result = idx.commit_staged(
            bucket,
            key,
            total_size,
            &etag,
            &content_type,
            &cache_control,
            &options.metadata,
            &part_name,
        );
        cleanup_guard.committed = result.is_ok() || idx.owns_part(bucket, key, &part_name);
        result
    }

    /// Convenience helper for in-memory byte slices (`HostOpRequest::StorePut`).
    pub async fn put_bytes(
        &self,
        bucket: &str,
        key: &str,
        bytes: &[u8],
        options: PutOptions,
    ) -> Result<ObjectMeta, StorageError> {
        let cursor = std::io::Cursor::new(bytes);
        self.put_stream(bucket, key, cursor, options).await
    }

    /// Open a streaming read for `(bucket, key)` supporting `Range` (`206`/`416`),
    /// `If-Match` (`412`), `If-None-Match` (`304`), and `HEAD`.
    pub async fn get_stream(
        &self,
        bucket: &str,
        key: &str,
        options: ReadOptions,
    ) -> Result<StreamingObject, StorageError> {
        validate_bucket(bucket)?;
        validate_key(key)?;
        let lock = self.key_lock(bucket, key);
        let _guard = lock.lock().await;

        let (meta, path) = {
            let mut idx = self.index.lock();
            let Some((meta, path)) = idx.find(bucket, key)? else {
                return Err(StorageError::NotFound);
            };

            if let Some(ref im) = options.if_match
                && !etag_matches(&meta.etag, im, false)
            {
                return Err(StorageError::PreconditionFailed);
            }
            if let Some(ref inm) = options.if_none_match
                && etag_matches(&meta.etag, inm, true)
            {
                return Err(StorageError::NotModified { etag: meta.etag });
            }

            idx.touch(bucket, key)?;
            (meta, path)
        };

        let range = if let Some(ref hdr) = options.range {
            if options.head_only {
                None
            } else {
                match ByteRange::parse(hdr, meta.size) {
                    Some(r) => Some(r),
                    None => {
                        return Err(StorageError::RangeNotSatisfiable { size: meta.size });
                    }
                }
            }
        } else {
            None
        };

        let content_length = range.map(ByteRange::length).unwrap_or(meta.size);
        let status = if range.is_some() { 206 } else { 200 };

        if options.head_only {
            return Ok(StreamingObject {
                meta,
                status,
                range,
                content_length,
                body: None,
            });
        }

        // Open and pin the inode before dropping the per-key lock!
        let std_file = open_readonly_nofollow(&path)?;
        let mut file = tokio::fs::File::from_std(std_file);
        if let Some(r) = range {
            file.seek(std::io::SeekFrom::Start(r.start)).await?;
        }
        let limited = file.take(content_length);

        Ok(StreamingObject {
            meta,
            status,
            range,
            content_length,
            body: Some(limited),
        })
    }

    pub async fn head(
        &self,
        bucket: &str,
        key: &str,
        options: ReadOptions,
    ) -> Result<ObjectMeta, StorageError> {
        let res = self
            .get_stream(
                bucket,
                key,
                ReadOptions {
                    head_only: true,
                    ..options
                },
            )
            .await?;
        Ok(res.meta)
    }

    /// Delete `(bucket, key)`. Returns `true` if an object existed and was deleted.
    pub async fn delete(&self, bucket: &str, key: &str) -> Result<bool, StorageError> {
        validate_bucket(bucket)?;
        validate_key(key)?;
        let lock = self.key_lock(bucket, key);
        let _guard = lock.lock().await;
        let mut idx = self.index.lock();
        let existed = idx.find(bucket, key)?.is_some();
        if existed {
            idx.remove(bucket, key)?;
        }
        Ok(existed)
    }

    /// S3-compatible `ListObjectsV2` with `prefix`, `delimiter`, `continuation-token`, `start-after`, `max-keys`.
    pub fn list_v2(
        &self,
        bucket: &str,
        req: ListObjectsV2Request,
    ) -> Result<ListObjectsV2Response, StorageError> {
        validate_bucket(bucket)?;
        let max_keys = if req.max_keys == 0 {
            1000
        } else {
            req.max_keys.min(1000)
        };
        let after = if let Some(ref token) = req.continuation_token {
            let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(token)
                .map_err(|_| StorageError::BadRequest("invalid continuation-token".into()))?;
            String::from_utf8(decoded)
                .map_err(|_| StorageError::BadRequest("non-UTF8 continuation-token".into()))?
        } else {
            req.start_after.unwrap_or_default()
        };

        let idx = self.index.lock();
        // One lookahead row detects truncation without stat-ing the whole bucket.
        // With a delimiter, multiple keys may fold into a single result.
        let rows = if req.delimiter.as_deref().is_none_or(str::is_empty) {
            idx.list_page(bucket, &req.prefix, &after, max_keys + 1)?
        } else {
            idx.list(bucket, &req.prefix, &after)?
        };

        let mut contents = Vec::new();
        let mut common_prefixes = Vec::new();
        let mut previous = String::new();
        let mut next_token = None;
        let mut emitted = 0usize;

        for row in rows {
            let split_idx = req
                .delimiter
                .as_deref()
                .filter(|d| !d.is_empty())
                .and_then(|delim| row.key[req.prefix.len()..].find(delim).map(|i| req.prefix.len() + i + delim.len()));

            let name = match split_idx {
                Some(end) => row.key[..end].to_string(),
                None => row.key.clone(),
            };
            if name == previous || name == after {
                continue;
            }
            if emitted >= max_keys {
                next_token = Some(
                    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(previous.as_bytes()),
                );
                break;
            }
            previous = name.clone();
            emitted += 1;
            if split_idx.is_some() {
                common_prefixes.push(name);
            } else {
                contents.push(row);
            }
        }

        Ok(ListObjectsV2Response {
            is_truncated: next_token.is_some(),
            next_continuation_token: next_token,
            contents,
            common_prefixes,
        })
    }

    /// Run `operator gc`: remove orphaned `.part-*` files, orphaned disk files not in `.objects.sqlite`,
    /// expired objects (`expires` header in the past), and explicitly retired prefixes.
    pub fn operator_gc(&self, options: GcOptions) -> Result<GcReport, StorageError> {
        let mut report = GcReport::default();
        let mut idx = self.index.lock();

        // 1. Purge expired objects and retired prefixes
        let entries = idx.all_entries()?;
        let mut live_paths: HashSet<PathBuf> = HashSet::with_capacity(entries.len());

        for (meta, path) in entries {
            let mut should_remove_expired = false;
            if options.purge_expired
                && let Some(exp_str) = meta.metadata.get("expires")
                && let Ok(exp_time) = httpdate::parse_http_date(exp_str)
                && exp_time <= options.now
            {
                should_remove_expired = true;
            }
            let should_remove_prefix = options
                .purge_prefixes
                .iter()
                .any(|(b, pfx)| b == &meta.bucket && meta.key.starts_with(pfx));

            if should_remove_expired || should_remove_prefix {
                idx.remove(&meta.bucket, &meta.key)?;
                report.bytes_reclaimed += meta.size;
                if should_remove_expired {
                    report.expired_objects_removed += 1;
                } else {
                    report.prefix_objects_removed += 1;
                }
            } else {
                live_paths.insert(path);
            }
        }

        // 2. Remove unreferenced `.part-*` staging files older than `part_grace`
        let active_parts = idx.active_staged_parts()?;
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let fname = entry.file_name();
            let Some(name_str) = fname.to_str() else {
                continue;
            };
            if is_part_filename(name_str) && !active_parts.contains(name_str) {
                let meta = entry.metadata()?;
                let age = meta
                    .modified()
                    .ok()
                    .and_then(|m| options.now.duration_since(m).ok())
                    .unwrap_or(Duration::MAX);
                if age >= options.part_grace {
                    let len = meta.len();
                    if fs::remove_file(entry.path()).is_ok() {
                        report.orphan_parts_removed += 1;
                        report.bytes_reclaimed += len;
                    }
                }
            }
        }

        // 3. Walk bucket subdirectories and remove orphaned files not indexed in `.objects.sqlite`
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let fname = entry.file_name();
            let Some(name_str) = fname.to_str() else {
                continue;
            };
            if name_str.starts_with('.') {
                continue;
            }
            if entry.file_type()?.is_dir() {
                walk_and_clean_orphans(&entry.path(), &live_paths, &mut report)?;
            }
        }

        Ok(report)
    }

    pub fn total_indexed_bytes(&self) -> u64 {
        self.index.lock().total_bytes()
    }

    /// Return the persisted `.objects.sqlite` origin tag (`"digest:v1"`, `"local"`, or custom).
    pub fn origin(&self) -> Result<String, StorageError> {
        self.index.lock().origin()
    }

    /// Return all active `(ObjectMeta, disk_path)` records from `.objects.sqlite`.
    pub fn all_entries(&self) -> Result<Vec<(ObjectMeta, PathBuf)>, StorageError> {
        self.index.lock().all_entries()
    }
}

fn walk_and_clean_orphans(
    dir: &Path,
    live_paths: &HashSet<PathBuf>,
    report: &mut GcReport,
) -> Result<(), StorageError> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let ft = entry.file_type()?;
        if ft.is_dir() {
            walk_and_clean_orphans(&path, live_paths, report)?;
        } else if ft.is_file() && !live_paths.contains(&path) {
            let len = entry.metadata().map(|m| m.len()).unwrap_or(0);
            if fs::remove_file(&path).is_ok() {
                report.orphan_files_removed += 1;
                report.bytes_reclaimed += len;
            }
        }
    }
    Ok(())
}

fn cas_condition_failed(
    current: Option<&ObjectMeta>,
    if_match: Option<&str>,
    if_none_match: Option<&str>,
) -> bool {
    if if_none_match.is_some() && current.is_some() {
        return true;
    }
    if let Some(im) = if_match {
        let Some(cur) = current else {
            return true;
        };
        if im != "*" && !etag_matches(&cur.etag, im, false) {
            return true;
        }
    }
    false
}

struct PartCleanupGuard {
    path: PathBuf,
    committed: bool,
}

impl Drop for PartCleanupGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn create_part_file(path: &Path) -> Result<fs::File, StorageError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    Ok(opts.open(path)?)
}

fn open_readonly_nofollow(path: &Path) -> Result<fs::File, StorageError> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        #[cfg(target_os = "macos")]
        opts.custom_flags(0x0000_0100); // O_NOFOLLOW
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        opts.custom_flags(0x0000_8000); // O_NOFOLLOW
        #[cfg(all(target_os = "linux", not(target_arch = "aarch64")))]
        opts.custom_flags(0x0002_0000); // O_NOFOLLOW
    }
    Ok(opts.open(path)?)
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn format_iso_time(t: SystemTime) -> String {
    let dur = t.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default();
    mosetta_sql::migrations::format_unix_ms_iso8601(dur.as_secs(), dur.subsec_millis())
}
