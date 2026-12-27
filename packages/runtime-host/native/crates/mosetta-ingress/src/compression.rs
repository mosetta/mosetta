//! RFC 9110 HTTP response compression (`zstd > br > gzip > identity`) with a
//! memory-bounded Zero-CPU LRU cache for immutable static assets (`code.*` / `cdn.*`).
//!
//! Strictly zero dependencies on `v8`.

use bytes::Bytes;
use flate2::Compression as GzipCompression;
use flate2::write::GzEncoder;
use http::header::{HeaderMap, HeaderValue};
use http::StatusCode;
use parking_lot::Mutex;
use std::collections::{HashMap, VecDeque};
use std::io::{Cursor, Write};
use std::sync::atomic::{AtomicU64, Ordering};

/// Offload compression to Tokio's blocking pool above this uncompressed size so
/// large assets never stall async HTTP/2 stream polling.
const SPAWN_BLOCKING_THRESHOLD: usize = 128 * 1024;

/// Supported HTTP content encodings negotiated from `Accept-Encoding`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub enum ContentEncoding {
    Identity,
    Gzip,
    Brotli,
    Zstd,
}

impl ContentEncoding {
    /// Wire value for `Content-Encoding` (`None` for `Identity`).
    pub fn header_value(self) -> Option<&'static str> {
        match self {
            Self::Identity => None,
            Self::Gzip => Some("gzip"),
            Self::Brotli => Some("br"),
            Self::Zstd => Some("zstd"),
        }
    }

    /// Suffix appended inside quoted ETags per RFC 9110 representation separation.
    pub fn etag_suffix(self) -> Option<&'static str> {
        self.header_value()
    }
}

/// Configuration for [`ResponseCompressor`] and its bounded immutable-asset LRU cache.
#[derive(Debug, Clone)]
pub struct CompressionConfig {
    /// Master toggle for HTTP response compression (default: `true`).
    pub enabled: bool,
    /// Minimum uncompressed body length in bytes required to compress (default: `512`).
    pub min_bytes: usize,
    /// Maximum total bytes stored in the compressed immutable-asset LRU cache (default: `64 MiB`).
    pub cache_max_bytes: usize,
    /// Maximum number of entries in the compressed immutable-asset LRU cache (default: `8_192`).
    pub cache_max_entries: usize,
    /// Maximum single compressed entry size accepted into the LRU cache (default: `8 MiB`).
    pub max_cache_entry_bytes: usize,
    /// Maximum uncompressed body length eligible for buffered compression (default: `16 MiB`).
    pub max_compress_bytes: usize,
    /// Fast Zstandard compression level (default: `3`).
    pub zstd_level: i32,
    /// Fast Brotli compression quality (default: `4`).
    pub brotli_quality: u32,
    /// Fast Gzip compression level (default: `4`).
    pub gzip_level: u32,
}

impl Default for CompressionConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            min_bytes: 512,
            cache_max_bytes: 64 * 1024 * 1024,
            cache_max_entries: 8_192,
            max_cache_entry_bytes: 8 * 1024 * 1024,
            max_compress_bytes: 16 * 1024 * 1024,
            zstd_level: 3,
            brotli_quality: 4,
            gzip_level: 4,
        }
    }
}

/// Live telemetry snapshot for [`ResponseCompressor`], exposed in `/__mosetta_vps_health__`.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct CompressionStats {
    pub enabled: bool,
    pub cache_entries: usize,
    pub cache_bytes: usize,
    pub compression_cache_hits: u64,
    pub compression_cache_misses: u64,
    pub cache_evictions: u64,
    pub compressed_responses: u64,
    pub zstd_responses: u64,
    pub br_responses: u64,
    pub gzip_responses: u64,
    pub bytes_in: u64,
    pub bytes_out: u64,
}

type CacheKey = (String, ContentEncoding);

struct CompressedCacheInner {
    entries: HashMap<CacheKey, Bytes>,
    order: VecDeque<CacheKey>,
    total_bytes: usize,
}

/// Shared HTTP response compressor + bounded LRU cache for immutable static assets.
pub struct ResponseCompressor {
    config: CompressionConfig,
    cache: Mutex<CompressedCacheInner>,
    cache_hits: AtomicU64,
    cache_misses: AtomicU64,
    cache_evictions: AtomicU64,
    compressed_responses: AtomicU64,
    zstd_responses: AtomicU64,
    br_responses: AtomicU64,
    gzip_responses: AtomicU64,
    bytes_in: AtomicU64,
    bytes_out: AtomicU64,
}

impl ResponseCompressor {
    pub fn new(config: CompressionConfig) -> Self {
        Self {
            config,
            cache: Mutex::new(CompressedCacheInner {
                entries: HashMap::new(),
                order: VecDeque::new(),
                total_bytes: 0,
            }),
            cache_hits: AtomicU64::new(0),
            cache_misses: AtomicU64::new(0),
            cache_evictions: AtomicU64::new(0),
            compressed_responses: AtomicU64::new(0),
            zstd_responses: AtomicU64::new(0),
            br_responses: AtomicU64::new(0),
            gzip_responses: AtomicU64::new(0),
            bytes_in: AtomicU64::new(0),
            bytes_out: AtomicU64::new(0),
        }
    }

    pub fn config(&self) -> &CompressionConfig {
        &self.config
    }

    pub fn is_enabled(&self) -> bool {
        self.config.enabled
    }

    /// Snapshot live compression metrics and immutable cache statistics.
    pub fn stats(&self) -> CompressionStats {
        let inner = self.cache.lock();
        CompressionStats {
            enabled: self.config.enabled,
            cache_entries: inner.entries.len(),
            cache_bytes: inner.total_bytes,
            compression_cache_hits: self.cache_hits.load(Ordering::Relaxed),
            compression_cache_misses: self.cache_misses.load(Ordering::Relaxed),
            cache_evictions: self.cache_evictions.load(Ordering::Relaxed),
            compressed_responses: self.compressed_responses.load(Ordering::Relaxed),
            zstd_responses: self.zstd_responses.load(Ordering::Relaxed),
            br_responses: self.br_responses.load(Ordering::Relaxed),
            gzip_responses: self.gzip_responses.load(Ordering::Relaxed),
            bytes_in: self.bytes_in.load(Ordering::Relaxed),
            bytes_out: self.bytes_out.load(Ordering::Relaxed),
        }
    }

    /// Check whether a response with the given status, content-type, cache-control,
    /// existing content-encoding, range flag, and uncompressed size is eligible for compression.
    pub fn is_eligible(
        &self,
        status: StatusCode,
        content_type: Option<&str>,
        cache_control: Option<&str>,
        has_content_encoding: bool,
        has_range: bool,
        body_len: u64,
    ) -> bool {
        if !self.config.enabled || has_range || has_content_encoding {
            return false;
        }
        if !is_compressible_status(status) {
            return false;
        }
        if body_len < self.config.min_bytes as u64 || body_len > self.config.max_compress_bytes as u64
        {
            return false;
        }
        if let Some(cc) = cache_control
            && cache_control_has_directive(cc, "no-transform")
        {
            return false;
        }
        let Some(ct) = content_type else {
            return false;
        };
        is_compressible_content_type(ct)
    }

    /// Look up a pre-compressed immutable asset in the bounded LRU cache.
    pub fn get_cached(&self, content_key: &str, encoding: ContentEncoding) -> Option<Bytes> {
        if !self.config.enabled || encoding == ContentEncoding::Identity || self.config.cache_max_bytes == 0 {
            return None;
        }
        let lookup_key = (content_key.to_string(), encoding);
        let mut inner = self.cache.lock();
        if let Some(bytes) = inner.entries.get(&lookup_key).cloned() {
            touch_lru(&mut inner.order, &lookup_key);
            drop(inner);
            self.cache_hits.fetch_add(1, Ordering::Relaxed);
            return Some(bytes);
        }
        drop(inner);
        self.cache_misses.fetch_add(1, Ordering::Relaxed);
        None
    }

    /// Store a compressed immutable asset in the bounded LRU cache, evicting oldest entries as needed.
    pub fn put_cached(&self, content_key: String, encoding: ContentEncoding, compressed: Bytes) {
        if !self.config.enabled
            || encoding == ContentEncoding::Identity
            || self.config.cache_max_bytes == 0
            || self.config.cache_max_entries == 0
            || compressed.len() > self.config.max_cache_entry_bytes
            || compressed.len() > self.config.cache_max_bytes
        {
            return;
        }

        let key = (content_key, encoding);
        let entry_len = compressed.len();
        let mut inner = self.cache.lock();

        if let Some(prev) = inner.entries.remove(&key) {
            inner.total_bytes = inner.total_bytes.saturating_sub(prev.len());
            inner.order.retain(|k| k != &key);
        }

        inner.total_bytes = inner.total_bytes.saturating_add(entry_len);
        inner.entries.insert(key.clone(), compressed);
        inner.order.push_back(key);

        let mut evicted = 0u64;
        while inner.entries.len() > self.config.cache_max_entries
            || inner.total_bytes > self.config.cache_max_bytes
        {
            let Some(oldest) = inner.order.pop_front() else {
                break;
            };
            if let Some(old) = inner.entries.remove(&oldest) {
                inner.total_bytes = inner.total_bytes.saturating_sub(old.len());
                evicted += 1;
            }
        }
        drop(inner);

        if evicted > 0 {
            self.cache_evictions.fetch_add(evicted, Ordering::Relaxed);
        }
    }

    /// Clear all entries in the immutable compression cache.
    pub fn clear_cache(&self) -> usize {
        let mut inner = self.cache.lock();
        let count = inner.entries.len();
        inner.entries.clear();
        inner.order.clear();
        inner.total_bytes = 0;
        count
    }

    /// Record compression metrics for a served compressed response (hit or on-the-fly).
    pub fn record_compressed(&self, encoding: ContentEncoding, raw_len: u64, compressed_len: u64) {
        if encoding == ContentEncoding::Identity {
            return;
        }
        self.compressed_responses.fetch_add(1, Ordering::Relaxed);
        match encoding {
            ContentEncoding::Zstd => {
                self.zstd_responses.fetch_add(1, Ordering::Relaxed);
            }
            ContentEncoding::Brotli => {
                self.br_responses.fetch_add(1, Ordering::Relaxed);
            }
            ContentEncoding::Gzip => {
                self.gzip_responses.fetch_add(1, Ordering::Relaxed);
            }
            ContentEncoding::Identity => {}
        }
        self.bytes_in.fetch_add(raw_len, Ordering::Relaxed);
        self.bytes_out.fetch_add(compressed_len, Ordering::Relaxed);
    }

    /// Compress bytes synchronously using the configured fast levels.
    pub fn compress_sync(&self, input: &[u8], encoding: ContentEncoding) -> std::io::Result<Bytes> {
        compress_bytes(
            input,
            encoding,
            self.config.zstd_level,
            self.config.brotli_quality,
            self.config.gzip_level,
        )
        .map(Bytes::from)
    }

    /// Compress bytes asynchronously, offloading large payloads (`>= 128 KiB`) to
    /// Tokio's blocking pool to keep async HTTP/2 connections responsive.
    pub async fn compress_async(
        &self,
        input: Bytes,
        encoding: ContentEncoding,
    ) -> std::io::Result<Bytes> {
        if encoding == ContentEncoding::Identity {
            return Ok(input);
        }
        let zstd_level = self.config.zstd_level;
        let brotli_quality = self.config.brotli_quality;
        let gzip_level = self.config.gzip_level;
        if input.len() < SPAWN_BLOCKING_THRESHOLD {
            return compress_bytes(&input, encoding, zstd_level, brotli_quality, gzip_level)
                .map(Bytes::from);
        }
        tokio::task::spawn_blocking(move || {
            compress_bytes(&input, encoding, zstd_level, brotli_quality, gzip_level)
                .map(Bytes::from)
        })
        .await
        .map_err(|e| std::io::Error::other(format!("compression task failed: {e}")))?
    }
}

fn compress_bytes(
    input: &[u8],
    encoding: ContentEncoding,
    zstd_level: i32,
    brotli_quality: u32,
    gzip_level: u32,
) -> std::io::Result<Vec<u8>> {
    match encoding {
        ContentEncoding::Identity => Ok(input.to_vec()),
        ContentEncoding::Zstd => zstd::bulk::compress(input, zstd_level),
        ContentEncoding::Brotli => {
            let mut params = brotli::enc::BrotliEncoderParams {
                quality: brotli_quality as i32,
                lgwin: 22,
                size_hint: input.len(),
                ..Default::default()
            };
            // Clamp quality to valid Brotli range 0..=11
            params.quality = params.quality.clamp(0, 11);
            let mut reader = Cursor::new(input);
            let mut out = Vec::with_capacity(input.len() / 3);
            brotli::BrotliCompress(&mut reader, &mut out, &params)?;
            Ok(out)
        }
        ContentEncoding::Gzip => {
            let mut encoder = GzEncoder::new(
                Vec::with_capacity(input.len() / 3),
                GzipCompression::new(gzip_level.min(9)),
            );
            encoder.write_all(input)?;
            encoder.finish()
        }
    }
}

fn touch_lru(order: &mut VecDeque<CacheKey>, key: &CacheKey) {
    if let Some(pos) = order.iter().position(|k| k == key) {
        order.remove(pos);
    }
    order.push_back(key.clone());
}

/// Negotiate the preferred [`ContentEncoding`] from HTTP request `Accept-Encoding` headers
/// per RFC 9110 §12.5.3 with server priority `zstd > br > gzip > identity`.
///
/// Never panics on malformed or garbage header values.
pub fn negotiate_encoding(headers: &HeaderMap) -> ContentEncoding {
    let mut has_any_header = false;
    let mut raw_values: Vec<&str> = Vec::new();
    for val in headers.get_all(http::header::ACCEPT_ENCODING) {
        has_any_header = true;
        if let Ok(s) = val.to_str() {
            raw_values.push(s);
        }
    }
    if !has_any_header || raw_values.is_empty() {
        return ContentEncoding::Identity;
    }
    negotiate_encoding_str(&raw_values.join(", "))
}

/// Parse an `Accept-Encoding` header value string per RFC 9110 §12.5.3 (`zstd > br > gzip > identity`).
pub fn negotiate_encoding_str(header: &str) -> ContentEncoding {
    let mut zstd_q: Option<f32> = None;
    let mut br_q: Option<f32> = None;
    let mut gzip_q: Option<f32> = None;
    let mut identity_q: Option<f32> = None;
    let mut wildcard_q: Option<f32> = None;

    for raw_item in header.split(',') {
        let item = raw_item.trim();
        if item.is_empty() {
            continue;
        }
        let mut parts = item.split(';');
        let coding = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        if coding.is_empty() {
            continue;
        }

        let mut q: f32 = 1.0;
        let mut valid = true;
        for param in parts {
            let p = param.trim();
            if p.is_empty() {
                continue;
            }
            if let Some((k, v)) = p.split_once('=')
                && k.trim().eq_ignore_ascii_case("q")
            {
                match parse_qvalue(v.trim()) {
                    Some(parsed) => q = parsed,
                    None => {
                        valid = false;
                        break;
                    }
                }
            }
        }
        if !valid {
            continue;
        }

        match coding.as_str() {
            "zstd" => merge_q(&mut zstd_q, q),
            "br" => merge_q(&mut br_q, q),
            "gzip" | "x-gzip" => merge_q(&mut gzip_q, q),
            "identity" => merge_q(&mut identity_q, q),
            "*" => merge_q(&mut wildcard_q, q),
            _ => {}
        }
    }

    let eff_zstd = zstd_q.or(wildcard_q).unwrap_or(0.0);
    let eff_br = br_q.or(wildcard_q).unwrap_or(0.0);
    let eff_gzip = gzip_q.or(wildcard_q).unwrap_or(0.0);
    let eff_identity = identity_q.unwrap_or(0.0);

    // Server priority on equal q-values: zstd > br > gzip
    let candidates = [
        (ContentEncoding::Zstd, eff_zstd),
        (ContentEncoding::Brotli, eff_br),
        (ContentEncoding::Gzip, eff_gzip),
    ];

    let mut best_enc = ContentEncoding::Identity;
    let mut best_q = 0.0_f32;
    for (enc, q) in candidates {
        if q > best_q {
            best_q = q;
            best_enc = enc;
        }
    }

    if best_q <= 0.0 || eff_identity > best_q {
        ContentEncoding::Identity
    } else {
        best_enc
    }
}

fn merge_q(slot: &mut Option<f32>, q: f32) {
    match *slot {
        // Explicit q=0 forbids the coding
        Some(0.0) => {}
        Some(_) if q == 0.0 => *slot = Some(0.0),
        Some(existing) => *slot = Some(existing.max(q)),
        None => *slot = Some(q),
    }
}

fn parse_qvalue(raw: &str) -> Option<f32> {
    if raw.is_empty() || raw.len() > 8 {
        return None;
    }
    let first = raw.as_bytes()[0];
    if !first.is_ascii_digit() && first != b'.' {
        return None;
    }
    if !raw.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    let val: f32 = raw.parse().ok()?;
    if val.is_finite() && (0.0..=1.0).contains(&val) {
        Some(val)
    } else {
        None
    }
}

/// Return `true` if the HTTP status code is eligible to carry a compressed response body.
pub fn is_compressible_status(status: StatusCode) -> bool {
    if status.is_informational() {
        return false;
    }
    !matches!(
        status,
        StatusCode::NO_CONTENT
            | StatusCode::RESET_CONTENT
            | StatusCode::PARTIAL_CONTENT
            | StatusCode::NOT_MODIFIED
    )
}

/// Strict allowlist of compressible MIME types.
///
/// Explicitly excludes `text/event-stream` (SSE) and all binary/pre-compressed formats
/// (`image/jpeg`, `image/png`, `image/webp`, `image/avif`, `video/*`, `audio/*`,
/// `font/woff2`, `application/wasm`, `application/zip`, `application/gzip`,
/// `application/octet-stream`, etc.).
pub fn is_compressible_content_type(content_type: &str) -> bool {
    let media_type = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if media_type.is_empty() {
        return false;
    }
    if media_type == "text/event-stream" {
        return false;
    }
    if media_type.starts_with("text/") {
        return true;
    }
    if matches!(
        media_type.as_str(),
        "application/javascript"
            | "application/x-javascript"
            | "application/ecmascript"
            | "application/json"
            | "application/xml"
            | "application/graphql"
            | "application/x-www-form-urlencoded"
            | "application/toml"
            | "application/yaml"
            | "application/x-yaml"
            | "image/svg+xml"
    ) {
        return true;
    }
    if let Some(sub) = media_type.strip_prefix("application/")
        && (sub.ends_with("+json") || sub.ends_with("+xml"))
    {
        return true;
    }
    false
}

/// Check if a `Cache-Control` header value contains a specific directive token (case-insensitive).
pub fn cache_control_has_directive(cache_control: &str, directive: &str) -> bool {
    cache_control.split(',').any(|part| {
        let token = part.split('=').next().unwrap_or("").trim();
        token.eq_ignore_ascii_case(directive)
    })
}

/// Check if `Cache-Control` marks a representation as immutable.
pub fn cache_control_is_immutable(cache_control: &str) -> bool {
    cache_control_has_directive(cache_control, "immutable")
}

/// Check if any `Cache-Control` header in a [`HeaderMap`] contains `no-transform`.
pub fn headers_have_no_transform(headers: &HeaderMap) -> bool {
    headers
        .get_all(http::header::CACHE_CONTROL)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|s| cache_control_has_directive(s, "no-transform"))
}

/// Merge `Accept-Encoding` into the `Vary` response header without duplicating existing tokens
/// and preserving `Vary: *` per RFC 9110 §12.5.5.
pub fn merge_vary_accept_encoding(headers: &mut HeaderMap) {
    let mut tokens: Vec<String> = Vec::new();
    let mut has_star = false;
    let mut has_accept_encoding = false;

    for val in headers.get_all(http::header::VARY) {
        if let Ok(s) = val.to_str() {
            for part in s.split(',') {
                let t = part.trim();
                if t.is_empty() {
                    continue;
                }
                if t == "*" {
                    has_star = true;
                    break;
                }
                if t.eq_ignore_ascii_case("accept-encoding") {
                    has_accept_encoding = true;
                }
                if !tokens.iter().any(|existing| existing.eq_ignore_ascii_case(t)) {
                    tokens.push(t.to_string());
                }
            }
        }
    }

    if has_star {
        headers.insert(http::header::VARY, HeaderValue::from_static("*"));
        return;
    }

    if !has_accept_encoding {
        tokens.push("Accept-Encoding".to_string());
    }

    let joined = tokens.join(", ");
    if let Ok(hv) = HeaderValue::from_str(&joined) {
        headers.insert(http::header::VARY, hv);
    }
}

/// Derive a representation-specific `ETag` by appending `-zstd` / `-br` / `-gzip`
/// inside the quoted entity-tag (preserving `W/` weakness prefix when present).
///
/// Examples:
/// - `"abc123"` + `Brotli` -> `"abc123-br"`
/// - `W/"abc123"` + `Zstd` -> `W/"abc123-zstd"`
/// - `"abc123"` + `Identity` -> `"abc123"`
pub fn encoded_etag(etag: &str, encoding: ContentEncoding) -> String {
    let trimmed = etag.trim();
    let Some(suffix) = encoding.etag_suffix() else {
        return trimmed.to_string();
    };
    let (prefix, rest) = if let Some(r) = trimmed
        .strip_prefix("W/")
        .or_else(|| trimmed.strip_prefix("w/"))
    {
        ("W/", r.trim())
    } else {
        ("", trimmed)
    };
    if rest.len() >= 2 && rest.starts_with('"') && rest.ends_with('"') {
        let inner = &rest[1..rest.len() - 1];
        format!("{prefix}\"{inner}-{suffix}\"")
    } else {
        format!("{prefix}\"{rest}-{suffix}\"")
    }
}

/// Build the canonical cache key for an immutable static object version.
pub fn immutable_cache_key(bucket: &str, key: &str, base_etag: &str) -> String {
    format!("{bucket}\0{key}\0{base_etag}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accept_encoding_negotiation_handles_priority_qvalues_wildcard_and_garbage() {
        assert_eq!(negotiate_encoding_str(""), ContentEncoding::Identity);
        assert_eq!(negotiate_encoding_str("identity"), ContentEncoding::Identity);
        assert_eq!(negotiate_encoding_str("gzip;q=0"), ContentEncoding::Identity);
        assert_eq!(
            negotiate_encoding_str("zstd;q=0, br;q=0, gzip;q=0"),
            ContentEncoding::Identity
        );
        assert_eq!(
            negotiate_encoding_str("gzip, deflate, br, zstd"),
            ContentEncoding::Zstd
        );
        assert_eq!(
            negotiate_encoding_str("gzip, deflate, br"),
            ContentEncoding::Brotli
        );
        assert_eq!(negotiate_encoding_str("gzip, deflate"), ContentEncoding::Gzip);
        assert_eq!(negotiate_encoding_str("x-gzip"), ContentEncoding::Gzip);
        assert_eq!(
            negotiate_encoding_str("zstd;q=0.5, br;q=0.9, gzip;q=1.0"),
            ContentEncoding::Gzip
        );
        assert_eq!(
            negotiate_encoding_str("zstd;q=0.8, br;q=0.8, gzip;q=0.8"),
            ContentEncoding::Zstd
        );
        assert_eq!(
            negotiate_encoding_str("zstd;q=0, br;q=0.8, gzip;q=0.8"),
            ContentEncoding::Brotli
        );
        assert_eq!(negotiate_encoding_str("*"), ContentEncoding::Zstd);
        assert_eq!(negotiate_encoding_str("zstd;q=0, *"), ContentEncoding::Brotli);
        assert_eq!(
            negotiate_encoding_str("zstd;q=0, br;q=0, *;q=0.5"),
            ContentEncoding::Gzip
        );
        assert_eq!(negotiate_encoding_str("*;q=0"), ContentEncoding::Identity);
        assert_eq!(
            negotiate_encoding_str("identity;q=1.0, gzip;q=0.5"),
            ContentEncoding::Identity
        );
        assert_eq!(
            negotiate_encoding_str("identity;q=0.5, gzip;q=0.5"),
            ContentEncoding::Gzip
        );
        assert_eq!(
            negotiate_encoding_str("gzip;q=NaN, br;q=invalid, zstd;q=99, ;;;===, \0"),
            ContentEncoding::Identity
        );
        assert_eq!(
            negotiate_encoding_str("gzip;q=0.5, br;q=invalid"),
            ContentEncoding::Gzip
        );
    }

    #[test]
    fn compressible_mime_allowlist_and_exclusions() {
        for ok in [
            "text/html; charset=utf-8",
            "text/css",
            "text/javascript",
            "text/plain",
            "text/xml",
            "application/javascript",
            "application/javascript; charset=utf-8",
            "application/json",
            "application/manifest+json",
            "application/ld+json",
            "application/xml",
            "application/xhtml+xml",
            "image/svg+xml",
        ] {
            assert!(is_compressible_content_type(ok), "expected compressible: {ok}");
        }

        for skip in [
            "",
            "text/event-stream",
            "text/event-stream; charset=utf-8",
            "image/jpeg",
            "image/png",
            "image/webp",
            "image/avif",
            "video/mp4",
            "audio/mpeg",
            "font/woff2",
            "font/woff",
            "application/wasm",
            "application/zip",
            "application/gzip",
            "application/octet-stream",
            "application/pdf",
        ] {
            assert!(!is_compressible_content_type(skip), "expected non-compressible: {skip}");
        }
    }

    #[test]
    fn vary_merging_deduplicates_and_preserves_star() {
        let mut h = HeaderMap::new();
        merge_vary_accept_encoding(&mut h);
        assert_eq!(h.get(http::header::VARY).unwrap(), "Accept-Encoding");

        let mut h2 = HeaderMap::new();
        h2.insert(http::header::VARY, HeaderValue::from_static("Origin, Accept-Language"));
        merge_vary_accept_encoding(&mut h2);
        assert_eq!(
            h2.get(http::header::VARY).unwrap(),
            "Origin, Accept-Language, Accept-Encoding"
        );
        // Merging again must not duplicate
        merge_vary_accept_encoding(&mut h2);
        assert_eq!(
            h2.get(http::header::VARY).unwrap(),
            "Origin, Accept-Language, Accept-Encoding"
        );

        let mut h3 = HeaderMap::new();
        h3.insert(http::header::VARY, HeaderValue::from_static("accept-encoding"));
        merge_vary_accept_encoding(&mut h3);
        assert_eq!(h3.get(http::header::VARY).unwrap(), "accept-encoding");

        let mut h4 = HeaderMap::new();
        h4.insert(http::header::VARY, HeaderValue::from_static("*"));
        merge_vary_accept_encoding(&mut h4);
        assert_eq!(h4.get(http::header::VARY).unwrap(), "*");
    }

    #[test]
    fn encoded_etag_formatting() {
        assert_eq!(encoded_etag("\"abc\"", ContentEncoding::Identity), "\"abc\"");
        assert_eq!(encoded_etag("\"abc\"", ContentEncoding::Zstd), "\"abc-zstd\"");
        assert_eq!(encoded_etag("\"abc\"", ContentEncoding::Brotli), "\"abc-br\"");
        assert_eq!(encoded_etag("\"abc\"", ContentEncoding::Gzip), "\"abc-gzip\"");
        assert_eq!(
            encoded_etag("W/\"abc\"", ContentEncoding::Brotli),
            "W/\"abc-br\""
        );
    }

    #[test]
    fn lru_cache_respects_byte_bounds() {
        let comp = ResponseCompressor::new(CompressionConfig {
            cache_max_bytes: 100,
            cache_max_entries: 10,
            max_cache_entry_bytes: 100,
            ..CompressionConfig::default()
        });
        comp.put_cached("k1".into(), ContentEncoding::Brotli, Bytes::from(vec![1u8; 60]));
        comp.put_cached("k2".into(), ContentEncoding::Brotli, Bytes::from(vec![2u8; 60]));
        // k1 must have been evicted so total_bytes <= 100
        assert!(comp.get_cached("k1", ContentEncoding::Brotli).is_none());
        assert_eq!(
            comp.get_cached("k2", ContentEncoding::Brotli).unwrap().len(),
            60
        );
        let stats = comp.stats();
        assert_eq!(stats.cache_entries, 1);
        assert_eq!(stats.cache_bytes, 60);
        assert_eq!(stats.cache_evictions, 1);
        assert_eq!(stats.compression_cache_hits, 1);
        assert_eq!(stats.compression_cache_misses, 1);
    }
}
