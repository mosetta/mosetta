use crate::config::{S3AddressingStyle, S3BackupConfig};
use crate::crypto::{BoxByteStream, DEFAULT_CHUNK_SIZE, file_to_byte_stream};
use crate::error::BackupError;
use bytes::Bytes;
use futures::StreamExt;
use mosetta_storage::sigv4::{
    EMPTY_SHA256_HEX, SIGV4_UNSIGNED_PAYLOAD, rfc3986_encode, sha256_hex, sign_request,
};
use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::time::{Duration, SystemTime};
use tokio::io::AsyncWriteExt;
use url::Url;
use uuid::Uuid;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Abstract object store backend for disaster-recovery backups (`S3BackupStore` or `FsBackupStore`).
pub trait BackupStore: Send + Sync {
    fn put_bytes<'a>(
        &'a self,
        key: &'a str,
        data: Vec<u8>,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), BackupError>>;

    fn put_stream<'a>(
        &'a self,
        key: &'a str,
        content_length: u64,
        content_type: &'a str,
        stream: BoxByteStream,
    ) -> BoxFuture<'a, Result<(), BackupError>>;

    fn get_bytes<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Vec<u8>>, BackupError>>;

    fn get_stream<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<BoxByteStream>, BackupError>>;

    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, BackupError>>;

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), BackupError>>;

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, BackupError>>;
}

/// Pure-Rust streaming S3 client using AWS SigV4 (`mosetta-storage::sigv4`) and `reqwest`.
///
/// Supports AWS S3, Cloudflare R2, Garage v2, MinIO, and local S3 servers in both path-style
/// and virtual-host-style addressing without buffering large objects in RAM.
pub struct S3BackupStore {
    config: S3BackupConfig,
    client: reqwest::Client,
}

impl S3BackupStore {
    pub fn new(config: S3BackupConfig) -> Result<Self, BackupError> {
        let parsed = Url::parse(&config.endpoint)
            .map_err(|_| BackupError::InvalidConfig("invalid S3 endpoint URL".into()))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(BackupError::InvalidConfig(
                "S3 endpoint scheme must be http or https".into(),
            ));
        }
        if config.bucket.trim().is_empty() {
            return Err(BackupError::InvalidConfig("S3 bucket must not be empty".into()));
        }
        if config.access_key_id.trim().is_empty() || config.secret_access_key.trim().is_empty() {
            return Err(BackupError::InvalidConfig(
                "S3 access credentials must not be empty".into(),
            ));
        }

        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(config.request_timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| BackupError::S3Transport(format!("failed to build HTTP client: {e}")))?;

        Ok(Self { config, client })
    }

    pub fn config(&self) -> &S3BackupConfig {
        &self.config
    }

    /// Build the target URL for an object key using configured path-style or virtual-host-style addressing.
    pub fn build_object_url(&self, key: &str) -> Result<Url, BackupError> {
        validate_backup_key(key)?;
        let mut url = self.base_bucket_url()?;
        let encoded_key = key
            .split('/')
            .map(rfc3986_encode)
            .collect::<Vec<_>>()
            .join("/");
        let base_path = url.path().trim_end_matches('/');
        let full_path = if base_path.is_empty() {
            format!("/{encoded_key}")
        } else {
            format!("{base_path}/{encoded_key}")
        };
        url.set_path(&full_path);
        Ok(url)
    }

    /// Build the `ListObjectsV2` URL for a prefix and optional continuation token.
    pub fn build_list_url(
        &self,
        prefix: &str,
        continuation_token: Option<&str>,
    ) -> Result<Url, BackupError> {
        let mut url = self.base_bucket_url()?;
        if url.path().is_empty() {
            url.set_path("/");
        }
        {
            let mut qp = url.query_pairs_mut();
            qp.append_pair("list-type", "2");
            if !prefix.is_empty() {
                qp.append_pair("prefix", prefix);
            }
            if let Some(tok) = continuation_token {
                qp.append_pair("continuation-token", tok);
            }
        }
        Ok(url)
    }

    fn base_bucket_url(&self) -> Result<Url, BackupError> {
        let mut url = Url::parse(&self.config.endpoint)
            .map_err(|_| BackupError::InvalidConfig("invalid S3 endpoint URL".into()))?;
        url.set_query(None);
        url.set_fragment(None);

        match self.config.addressing_style {
            S3AddressingStyle::PathStyle => {
                let encoded_bucket = rfc3986_encode(&self.config.bucket);
                let base_path = url.path().trim_end_matches('/');
                let next_path = if base_path.is_empty() {
                    format!("/{encoded_bucket}")
                } else {
                    format!("{base_path}/{encoded_bucket}")
                };
                url.set_path(&next_path);
            }
            S3AddressingStyle::VirtualHostStyle => {
                let host = url
                    .host_str()
                    .ok_or_else(|| BackupError::InvalidConfig("S3 endpoint missing host".into()))?
                    .to_string();
                let vhost = format!("{}.{host}", self.config.bucket);
                url.set_host(Some(&vhost))
                    .map_err(|_| BackupError::InvalidConfig("invalid virtual-host bucket URL".into()))?;
            }
        }
        Ok(url)
    }

    fn signed_builder(
        &self,
        method: reqwest::Method,
        url: &Url,
        payload_hash: &str,
    ) -> Result<reqwest::RequestBuilder, BackupError> {
        let creds = self.config.credentials();
        let extra = BTreeMap::new();
        let signed = sign_request(
            method.as_str(),
            url.as_str(),
            &creds,
            &self.config.region,
            payload_hash,
            &extra,
            SystemTime::now(),
        )?;

        Ok(self
            .client
            .request(method, url.clone())
            .header("x-amz-date", signed.x_amz_date)
            .header("x-amz-content-sha256", signed.x_amz_content_sha256)
            .header("authorization", signed.authorization))
    }
}

impl BackupStore for S3BackupStore {
    fn put_bytes<'a>(
        &'a self,
        key: &'a str,
        data: Vec<u8>,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), BackupError>> {
        Box::pin(async move {
            let url = self.build_object_url(key)?;
            let payload_hash = sha256_hex(&data);
            let content_len = data.len();
            let resp = self
                .signed_builder(reqwest::Method::PUT, &url, &payload_hash)?
                .header("content-type", content_type)
                .header("content-length", content_len.to_string())
                .body(data)
                .send()
                .await
                .map_err(|e| BackupError::S3Transport(sanitize_reqwest_err(&e)))?;

            let status = resp.status().as_u16();
            if !(200..300).contains(&status) {
                return Err(BackupError::S3Http {
                    status,
                    operation: "PutObject".into(),
                    key: key.to_string(),
                });
            }
            Ok(())
        })
    }

    fn put_stream<'a>(
        &'a self,
        key: &'a str,
        content_length: u64,
        content_type: &'a str,
        stream: BoxByteStream,
    ) -> BoxFuture<'a, Result<(), BackupError>> {
        Box::pin(async move {
            let url = self.build_object_url(key)?;
            let mapped = stream.map(|res| res.map_err(|e| std::io::Error::other(e.to_string())));
            let body = reqwest::Body::wrap_stream(mapped);
            let resp = self
                .signed_builder(reqwest::Method::PUT, &url, SIGV4_UNSIGNED_PAYLOAD)?
                .header("content-type", content_type)
                .header("content-length", content_length.to_string())
                .body(body)
                .send()
                .await
                .map_err(|e| BackupError::S3Transport(sanitize_reqwest_err(&e)))?;

            let status = resp.status().as_u16();
            if !(200..300).contains(&status) {
                return Err(BackupError::S3Http {
                    status,
                    operation: "PutObject".into(),
                    key: key.to_string(),
                });
            }
            Ok(())
        })
    }

    fn get_bytes<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Vec<u8>>, BackupError>> {
        Box::pin(async move {
            let url = self.build_object_url(key)?;
            let resp = self
                .signed_builder(reqwest::Method::GET, &url, EMPTY_SHA256_HEX)?
                .send()
                .await
                .map_err(|e| BackupError::S3Transport(sanitize_reqwest_err(&e)))?;

            let status = resp.status().as_u16();
            if status == 404 {
                return Ok(None);
            }
            if !(200..300).contains(&status) {
                return Err(BackupError::S3Http {
                    status,
                    operation: "GetObject".into(),
                    key: key.to_string(),
                });
            }
            let bytes = resp
                .bytes()
                .await
                .map_err(|e| BackupError::S3Transport(sanitize_reqwest_err(&e)))?;
            Ok(Some(bytes.to_vec()))
        })
    }

    fn get_stream<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<BoxByteStream>, BackupError>> {
        Box::pin(async move {
            let url = self.build_object_url(key)?;
            let resp = self
                .signed_builder(reqwest::Method::GET, &url, EMPTY_SHA256_HEX)?
                .send()
                .await
                .map_err(|e| BackupError::S3Transport(sanitize_reqwest_err(&e)))?;

            let status = resp.status().as_u16();
            if status == 404 {
                return Ok(None);
            }
            if !(200..300).contains(&status) {
                return Err(BackupError::S3Http {
                    status,
                    operation: "GetObject".into(),
                    key: key.to_string(),
                });
            }

            let stream: BoxByteStream = Box::pin(
                resp.bytes_stream()
                    .map(|res| res.map_err(|e| BackupError::S3Transport(sanitize_reqwest_err(&e)))),
            );
            Ok(Some(stream))
        })
    }

    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, BackupError>> {
        Box::pin(async move {
            let url = self.build_object_url(key)?;
            let resp = self
                .signed_builder(reqwest::Method::HEAD, &url, EMPTY_SHA256_HEX)?
                .send()
                .await
                .map_err(|e| BackupError::S3Transport(sanitize_reqwest_err(&e)))?;

            let status = resp.status().as_u16();
            if status == 404 {
                return Ok(None);
            }
            if !(200..300).contains(&status) {
                return Err(BackupError::S3Http {
                    status,
                    operation: "HeadObject".into(),
                    key: key.to_string(),
                });
            }
            let size = resp
                .headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            Ok(Some(size))
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), BackupError>> {
        Box::pin(async move {
            let url = self.build_object_url(key)?;
            let resp = self
                .signed_builder(reqwest::Method::DELETE, &url, EMPTY_SHA256_HEX)?
                .send()
                .await
                .map_err(|e| BackupError::S3Transport(sanitize_reqwest_err(&e)))?;

            let status = resp.status().as_u16();
            if status == 404 || (200..300).contains(&status) {
                return Ok(());
            }
            Err(BackupError::S3Http {
                status,
                operation: "DeleteObject".into(),
                key: key.to_string(),
            })
        })
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, BackupError>> {
        Box::pin(async move {
            let mut all_keys = Vec::new();
            let mut continuation_token: Option<String> = None;

            loop {
                let url = self.build_list_url(prefix, continuation_token.as_deref())?;
                let resp = self
                    .signed_builder(reqwest::Method::GET, &url, EMPTY_SHA256_HEX)?
                    .send()
                    .await
                    .map_err(|e| BackupError::S3Transport(sanitize_reqwest_err(&e)))?;

                let status = resp.status().as_u16();
                if !(200..300).contains(&status) {
                    return Err(BackupError::S3Http {
                        status,
                        operation: "ListObjectsV2".into(),
                        key: prefix.to_string(),
                    });
                }
                let xml = resp
                    .text()
                    .await
                    .map_err(|e| BackupError::S3Transport(sanitize_reqwest_err(&e)))?;

                let page = parse_list_objects_v2_xml(&xml)?;
                all_keys.extend(page.keys);

                if page.is_truncated {
                    match page.next_continuation_token {
                        Some(tok) if !tok.is_empty() => continuation_token = Some(tok),
                        _ => break,
                    }
                } else {
                    break;
                }
            }

            all_keys.sort();
            all_keys.dedup();
            Ok(all_keys)
        })
    }
}

/// Local filesystem implementation of [`BackupStore`] (atomic `.part -> rename`, streaming I/O).
pub struct FsBackupStore {
    root: PathBuf,
}

impl FsBackupStore {
    pub fn open(root: impl Into<PathBuf>) -> Result<Self, BackupError> {
        let root = root.into();
        std::fs::create_dir_all(&root)?;
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn resolve_key_path(&self, key: &str) -> Result<PathBuf, BackupError> {
        validate_backup_key(key)?;
        let mut path = self.root.clone();
        for seg in key.split('/') {
            path.push(seg);
        }
        Ok(path)
    }
}

/// Holds exclusive ownership of a newly created upload. In particular, a late
/// flush error and a cancelled upload both leave the previous artifact intact.
struct StagedUpload(PathBuf);
impl Drop for StagedUpload {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

impl BackupStore for FsBackupStore {
    fn put_bytes<'a>(
        &'a self,
        key: &'a str,
        data: Vec<u8>,
        _content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), BackupError>> {
        Box::pin(async move {
            let len = data.len() as u64;
            let stream: BoxByteStream = Box::pin(futures::stream::once(async move {
                Ok::<Bytes, BackupError>(Bytes::from(data))
            }));
            self.put_stream(key, len, "application/octet-stream", stream)
                .await
        })
    }

    fn put_stream<'a>(
        &'a self,
        key: &'a str,
        content_length: u64,
        _content_type: &'a str,
        mut stream: BoxByteStream,
    ) -> BoxFuture<'a, Result<(), BackupError>> {
        Box::pin(async move {
            let final_path = self.resolve_key_path(key)?;
            if let Some(parent) = final_path.parent() {
                tokio::fs::create_dir_all(parent).await?;
                crate::space::check(parent, content_length)?;
            }
            let path = final_path.with_file_name(format!(".part-{}", Uuid::new_v4()));
            let opened = tokio::fs::OpenOptions::new().create_new(true).write(true).open(&path).await?;
            let part = StagedUpload(path);
            let mut file = opened;
            let mut written = 0u64;
            while let Some(chunk) = stream.next().await {
                let bytes = chunk?;
                if bytes.len() as u64 > content_length - written {
                    return Err(BackupError::Integrity("upload exceeds declared size".into()));
                }
                file.write_all(&bytes).await?;
                written += bytes.len() as u64;
            }
            if written != content_length {
                return Err(BackupError::Integrity(format!(
                    "upload byte count mismatch for '{key}': expected {content_length}, wrote {written}"
                )));
            }
            file.flush().await?;
            file.sync_data().await?;
            drop(file);
            #[cfg(test)]
            pressure::before_rename(key)?;
            tokio::task::spawn_blocking(move || -> std::io::Result<()> {
                mosetta_sql::wal::replace_file_atomic(&part.0, &final_path)?;
                #[cfg(unix)]
                if let Some(dir) = final_path.parent() {
                    std::fs::File::open(dir)?.sync_all()?;
                }
                Ok(())
            })
            .await
            .map_err(|e| BackupError::Io(std::io::Error::other(format!("rename join: {e}"))))??;
            Ok(())
        })
    }

    fn get_bytes<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Vec<u8>>, BackupError>> {
        Box::pin(async move {
            let path = self.resolve_key_path(key)?;
            match tokio::fs::read(&path).await {
                Ok(data) => Ok(Some(data)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(BackupError::Io(e)),
            }
        })
    }

    fn get_stream<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<BoxByteStream>, BackupError>> {
        Box::pin(async move {
            let path = self.resolve_key_path(key)?;
            match tokio::fs::File::open(&path).await {
                Ok(file) => Ok(Some(file_to_byte_stream(file))),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(BackupError::Io(e)),
            }
        })
    }

    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, BackupError>> {
        Box::pin(async move {
            let path = self.resolve_key_path(key)?;
            match tokio::fs::metadata(&path).await {
                Ok(m) if m.is_file() => Ok(Some(m.len())),
                Ok(_) => Ok(None),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(BackupError::Io(e)),
            }
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), BackupError>> {
        Box::pin(async move {
            let path = self.resolve_key_path(key)?;
            match tokio::fs::remove_file(&path).await {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(BackupError::Io(e)),
            }
        })
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, BackupError>> {
        Box::pin(async move {
            let root = self.root.clone();
            let prefix = prefix.to_string();
            tokio::task::spawn_blocking(move || {
                let mut out = Vec::new();
                walk_fs_keys(&root, &root, &prefix, &mut out)?;
                out.sort();
                Ok::<Vec<String>, BackupError>(out)
            })
            .await
            .map_err(|e| BackupError::Io(std::io::Error::other(format!("list task join: {e}"))))?
        })
    }
}

fn walk_fs_keys(
    root: &Path,
    current: &Path,
    prefix: &str,
    out: &mut Vec<String>,
) -> Result<(), BackupError> {
    if !current.exists() {
        return Ok(());
    }
    for entry in std::fs::read_dir(current)? {
        let entry = entry?;
        let name = entry.file_name();
        if let Some(s) = name.to_str()
            && s.starts_with(".part-")
        {
            continue;
        }
        let path = entry.path();
        let ft = entry.file_type()?;
        if ft.is_dir() {
            walk_fs_keys(root, &path, prefix, out)?;
        } else if ft.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|_| BackupError::InvalidConfig("invalid relative path".into()))?;
            let key = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            if key.starts_with(prefix) {
                out.push(key);
            }
        }
    }
    Ok(())
}

/// Download a remote object stream to a local file in constant memory.
pub async fn download_stream_to_file(
    store: &dyn BackupStore,
    key: &str,
    dst_path: &Path,
) -> Result<u64, BackupError> {
    let mut stream = store
        .get_stream(key)
        .await?
        .ok_or_else(|| BackupError::NotFound(key.to_string()))?;
    let mut file = tokio::fs::File::create(dst_path).await?;
    let mut total = 0u64;
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res?;
        if !chunk.is_empty() {
            file.write_all(&chunk).await?;
            total += chunk.len() as u64;
        }
    }
    file.flush().await?;
    file.sync_data().await?;
    Ok(total)
}

/// Upload a local file to `BackupStore` via constant-memory streaming.
pub async fn upload_file_streaming(
    store: &dyn BackupStore,
    key: &str,
    src_path: &Path,
    content_type: &str,
) -> Result<u64, BackupError> {
    let meta = tokio::fs::metadata(src_path).await?;
    let size = meta.len();
    let file = tokio::fs::File::open(src_path).await?;
    let stream = file_to_byte_stream(file);
    store.put_stream(key, size, content_type, stream).await?;
    Ok(size)
}

pub fn validate_backup_key(key: &str) -> Result<(), BackupError> {
    if key.is_empty() || key.starts_with('/') || key.ends_with('/') {
        return Err(BackupError::InvalidConfig(format!(
            "invalid backup object key '{key}'"
        )));
    }
    for seg in key.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains('\\') || seg.contains('\0') {
            return Err(BackupError::InvalidConfig(format!(
                "unsafe segment in backup object key '{key}'"
            )));
        }
    }
    Ok(())
}

/// Parsed page from S3 `ListObjectsV2` XML response.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedListPage {
    pub is_truncated: bool,
    pub next_continuation_token: Option<String>,
    pub keys: Vec<String>,
}

/// Parse S3 `<ListBucketResult>` XML produced by AWS S3, R2, Garage, MinIO, or `mosetta-storage`.
pub fn parse_list_objects_v2_xml(xml: &str) -> Result<ParsedListPage, BackupError> {
    let is_truncated = extract_first_tag(xml, "IsTruncated")
        .map(|v| v.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let next_continuation_token = extract_first_tag(xml, "NextContinuationToken")
        .map(|v| unescape_xml(v.trim()))
        .filter(|v| !v.is_empty());

    let mut keys = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<Contents>") {
        let after_start = &rest[start + "<Contents>".len()..];
        let Some(end) = after_start.find("</Contents>") else {
            return Err(BackupError::S3Transport(
                "malformed ListObjectsV2 XML: unclosed <Contents>".into(),
            ));
        };
        let block = &after_start[..end];
        if let Some(raw_key) = extract_first_tag(block, "Key") {
            keys.push(unescape_xml(raw_key));
        }
        rest = &after_start[end + "</Contents>".len()..];
    }

    Ok(ParsedListPage {
        is_truncated,
        next_continuation_token,
        keys,
    })
}

fn extract_first_tag<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)?;
    Some(&xml[start..start + end])
}

fn unescape_xml(s: &str) -> String {
    s.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// Sanitize reqwest errors so query strings or credentials are never echoed verbatim.
fn sanitize_reqwest_err(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        "request timed out".to_string()
    } else if err.is_connect() {
        "connection failed".to_string()
    } else if let Some(status) = err.status() {
        format!("HTTP error {}", status.as_u16())
    } else {
        "HTTP transport failure".to_string()
    }
}

// Keep constant referenced cleanly for tests / diagnostics
#[allow(dead_code)]
const _STREAM_CHUNK: usize = DEFAULT_CHUNK_SIZE;

#[cfg(test)]
mod pressure;
