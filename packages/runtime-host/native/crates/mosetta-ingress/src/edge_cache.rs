use bytes::Bytes;
use http::HeaderMap;
use parking_lot::Mutex;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

/// Configuration for [`EdgeHtmlCache`].
#[derive(Debug, Clone)]
pub struct EdgeCacheConfig {
    pub enabled: bool,
    pub max_entries: usize,
    pub max_bytes: usize,
    pub max_entry_bytes: usize,
    pub default_ttl: Duration,
}

impl Default for EdgeCacheConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            max_entries: 4_096,
            max_bytes: 64 * 1024 * 1024,
            max_entry_bytes: 2 * 1024 * 1024,
            default_ttl: Duration::from_secs(60),
        }
    }
}

/// Stored cache entry metadata + body.
#[derive(Debug, Clone)]
pub struct CachedHtmlEntry {
    pub key: String,
    pub project_id: Option<String>,
    pub host: String,
    pub path: String,
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub etag: Option<String>,
    pub body: Bytes,
    pub stored_at: Instant,
    pub expires_at: Instant,
}

/// Outcome of a lookup in [`EdgeHtmlCache`].
#[derive(Debug, Clone)]
pub struct EdgeCacheHit {
    pub entry: CachedHtmlEntry,
    pub age_secs: u64,
    pub not_modified: bool,
}

/// Metrics snapshot for [`EdgeHtmlCache`].
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct EdgeCacheStats {
    pub entries: usize,
    pub bytes: usize,
    pub hits: u64,
    pub misses: u64,
    pub bypasses: u64,
    pub evictions: u64,
    pub invalidations: u64,
}

struct CacheInner {
    entries: HashMap<String, CachedHtmlEntry>,
    order: VecDeque<String>,
    total_bytes: usize,
}

/// Memory-bounded LRU HTML edge cache with strict bypass rules, ETag/`304`, `Age`,
/// and targeted invalidation by project, host, path, or full clear.
pub struct EdgeHtmlCache {
    config: EdgeCacheConfig,
    inner: Mutex<CacheInner>,
    hits: AtomicU64,
    misses: AtomicU64,
    bypasses: AtomicU64,
    evictions: AtomicU64,
    invalidations: AtomicU64,
}

impl EdgeHtmlCache {
    pub fn new(config: EdgeCacheConfig) -> Self {
        Self {
            config,
            inner: Mutex::new(CacheInner {
                entries: HashMap::new(),
                order: VecDeque::new(),
                total_bytes: 0,
            }),
            hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
            bypasses: AtomicU64::new(0),
            evictions: AtomicU64::new(0),
            invalidations: AtomicU64::new(0),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.config.enabled
    }

    pub fn record_bypass(&self) {
        self.bypasses.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_miss(&self) {
        self.misses.fetch_add(1, Ordering::Relaxed);
    }

    pub fn stats(&self) -> EdgeCacheStats {
        let inner = self.inner.lock();
        EdgeCacheStats {
            entries: inner.entries.len(),
            bytes: inner.total_bytes,
            hits: self.hits.load(Ordering::Relaxed),
            misses: self.misses.load(Ordering::Relaxed),
            bypasses: self.bypasses.load(Ordering::Relaxed),
            evictions: self.evictions.load(Ordering::Relaxed),
            invalidations: self.invalidations.load(Ordering::Relaxed),
        }
    }

    /// Build canonical cache key from `(host, path, query)`.
    pub fn cache_key(host: &str, path: &str, query: Option<&str>) -> String {
        match query {
            Some(q) if !q.is_empty() => {
                // Canonicalize query parameters in sorted order for deterministic variant keys
                let mut pairs: Vec<&str> = q.split('&').filter(|p| !p.is_empty()).collect();
                pairs.sort_unstable();
                format!("{host}{path}?{}", pairs.join("&"))
            }
            _ => format!("{host}{path}"),
        }
    }

    /// Strict request-side bypass rules: NEVER cache non-GET/HEAD or authenticated requests.
    pub fn is_request_cacheable(&self, method: &http::Method, headers: &HeaderMap) -> bool {
        if !self.config.enabled {
            return false;
        }
        if method != http::Method::GET && method != http::Method::HEAD {
            return false;
        }
        if headers.contains_key(http::header::COOKIE)
            || headers.contains_key(http::header::AUTHORIZATION)
        {
            return false;
        }
        true
    }

    /// Strict response-side eligibility rules:
    /// NEVER caches non-200, `3xx`, `private`, `no-store`, `no-cache`, `Set-Cookie`,
    /// `x-mosetta-degraded: 1`, `Vary: *`, or zero TTL.
    ///
    /// Returns `Some(ttl)` if the response is safe to store in the edge HTML cache.
    pub fn response_cache_ttl(
        &self,
        status: u16,
        headers: &[(String, String)],
        body_len: usize,
    ) -> Option<Duration> {
        if !self.config.enabled || status != 200 || body_len > self.config.max_entry_bytes {
            return None;
        }

        let mut cache_control: Option<&str> = None;
        let mut is_html = false;

        for (k, v) in headers {
            if k.eq_ignore_ascii_case("set-cookie") {
                return None;
            }
            if k.eq_ignore_ascii_case("x-mosetta-degraded") && v.trim() == "1" {
                return None;
            }
            if k.eq_ignore_ascii_case("vary") && v.split(',').any(|part| part.trim() == "*") {
                return None;
            }
            if k.eq_ignore_ascii_case("cache-control") {
                cache_control = Some(v.as_str());
            }
            if k.eq_ignore_ascii_case("content-type")
                && v.to_ascii_lowercase().starts_with("text/html")
            {
                is_html = true;
            }
        }

        if !is_html {
            return None;
        }

        if let Some(cc) = cache_control {
            let lower = cc.to_ascii_lowercase();
            let mut s_maxage: Option<u64> = None;
            let mut max_age: Option<u64> = None;
            for directive in lower.split(',').map(str::trim) {
                if directive == "private" || directive == "no-store" || directive == "no-cache" {
                    return None;
                }
                if let Some(val) = directive.strip_prefix("s-maxage=") {
                    s_maxage = val.trim().parse::<u64>().ok();
                } else if let Some(val) = directive.strip_prefix("max-age=") {
                    max_age = val.trim().parse::<u64>().ok();
                }
            }
            if let Some(s) = s_maxage.or(max_age) {
                if s == 0 {
                    return None;
                }
                return Some(Duration::from_secs(s));
            }
        }

        if self.config.default_ttl.is_zero() {
            None
        } else {
            Some(self.config.default_ttl)
        }
    }

    /// Look up a cached entry (handling TTL expiry and conditional `If-None-Match` -> `304`).
    pub fn lookup(
        &self,
        key: &str,
        if_none_match: Option<&str>,
    ) -> Option<EdgeCacheHit> {
        self.lookup_at(key, if_none_match, Instant::now())
    }

    pub fn lookup_at(
        &self,
        key: &str,
        if_none_match: Option<&str>,
        now: Instant,
    ) -> Option<EdgeCacheHit> {
        let mut inner = self.inner.lock();
        let expired = inner
            .entries
            .get(key)
            .map(|e| e.expires_at <= now)
            .unwrap_or(false);
        if expired {
            if let Some(old) = inner.entries.remove(key) {
                inner.total_bytes = inner.total_bytes.saturating_sub(old.body.len());
                inner.order.retain(|k| k != key);
            }
            return None;
        }

        let entry = inner.entries.get(key)?.clone();
        touch_lru(&mut inner.order, key);
        drop(inner);

        self.hits.fetch_add(1, Ordering::Relaxed);
        let age_secs = now.saturating_duration_since(entry.stored_at).as_secs();
        let not_modified = match (if_none_match, entry.etag.as_deref()) {
            (Some(inm), Some(etag)) => weak_etag_matches(inm, etag),
            _ => false,
        };
        Some(EdgeCacheHit {
            entry,
            age_secs,
            not_modified,
        })
    }

    /// Insert or replace a cacheable HTML response and enforce memory/entry LRU bounds.
    #[allow(clippy::too_many_arguments)]
    pub fn store(
        &self,
        key: String,
        project_id: Option<String>,
        host: String,
        path: String,
        status: u16,
        headers: Vec<(String, String)>,
        body: Bytes,
        ttl: Duration,
    ) {
        if !self.config.enabled || body.len() > self.config.max_entry_bytes || ttl.is_zero() {
            return;
        }
        let now = Instant::now();
        let etag = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("etag"))
            .map(|(_, v)| v.clone())
            .or_else(|| Some(compute_weak_etag(&body)));

        let entry = CachedHtmlEntry {
            key: key.clone(),
            project_id,
            host,
            path,
            status,
            headers,
            etag,
            body,
            stored_at: now,
            expires_at: now + ttl,
        };

        let mut inner = self.inner.lock();
        if let Some(prev) = inner.entries.remove(&key) {
            inner.total_bytes = inner.total_bytes.saturating_sub(prev.body.len());
            inner.order.retain(|k| k != &key);
        }

        let entry_len = entry.body.len();
        inner.total_bytes = inner.total_bytes.saturating_add(entry_len);
        inner.entries.insert(key.clone(), entry);
        inner.order.push_back(key);

        let max_entries = self.config.max_entries.max(1);
        let max_bytes = self.config.max_bytes.max(1);
        let mut evicted = 0u64;
        while inner.entries.len() > max_entries || inner.total_bytes > max_bytes {
            let Some(oldest_key) = inner.order.pop_front() else {
                break;
            };
            if let Some(old) = inner.entries.remove(&oldest_key) {
                inner.total_bytes = inner.total_bytes.saturating_sub(old.body.len());
                evicted += 1;
            }
        }
        drop(inner);
        if evicted > 0 {
            self.evictions.fetch_add(evicted, Ordering::Relaxed);
        }
    }

    pub fn invalidate_project(&self, project_id: &str) -> usize {
        let mut inner = self.inner.lock();
        let keys: Vec<String> = inner
            .entries
            .iter()
            .filter(|(_, e)| e.project_id.as_deref() == Some(project_id))
            .map(|(k, _)| k.clone())
            .collect();
        let count = remove_keys(&mut inner, &keys);
        drop(inner);
        if count > 0 {
            self.invalidations
                .fetch_add(count as u64, Ordering::Relaxed);
        }
        count
    }

    pub fn invalidate_host(&self, host: &str) -> usize {
        let norm = host.to_ascii_lowercase();
        let mut inner = self.inner.lock();
        let keys: Vec<String> = inner
            .entries
            .iter()
            .filter(|(_, e)| e.host == norm)
            .map(|(k, _)| k.clone())
            .collect();
        let count = remove_keys(&mut inner, &keys);
        drop(inner);
        if count > 0 {
            self.invalidations
                .fetch_add(count as u64, Ordering::Relaxed);
        }
        count
    }

    pub fn invalidate_path(&self, host: &str, path: &str) -> usize {
        let norm = host.to_ascii_lowercase();
        let mut inner = self.inner.lock();
        let keys: Vec<String> = inner
            .entries
            .iter()
            .filter(|(_, e)| e.host == norm && e.path == path)
            .map(|(k, _)| k.clone())
            .collect();
        let count = remove_keys(&mut inner, &keys);
        drop(inner);
        if count > 0 {
            self.invalidations
                .fetch_add(count as u64, Ordering::Relaxed);
        }
        count
    }

    pub fn clear_all(&self) -> usize {
        let mut inner = self.inner.lock();
        let count = inner.entries.len();
        inner.entries.clear();
        inner.order.clear();
        inner.total_bytes = 0;
        drop(inner);
        if count > 0 {
            self.invalidations
                .fetch_add(count as u64, Ordering::Relaxed);
        }
        count
    }
}

fn remove_keys(inner: &mut CacheInner, keys: &[String]) -> usize {
    let mut removed = 0usize;
    for k in keys {
        if let Some(old) = inner.entries.remove(k) {
            inner.total_bytes = inner.total_bytes.saturating_sub(old.body.len());
            removed += 1;
        }
    }
    if removed > 0 {
        inner.order.retain(|k| inner.entries.contains_key(k));
    }
    removed
}

fn touch_lru(order: &mut VecDeque<String>, key: &str) {
    if let Some(pos) = order.iter().position(|k| k == key) {
        order.remove(pos);
    }
    order.push_back(key.to_string());
}

pub(crate) fn compute_weak_etag(body: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(body);
    let mut hex = String::with_capacity(16);
    for b in &hash[..8] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    format!("W/\"{hex}\"")
}

pub fn weak_etag_matches(header_value: &str, current_etag: &str) -> bool {
    let cur = strip_weak(current_etag);
    for part in header_value.split(',') {
        let trimmed = part.trim();
        if trimmed == "*" || strip_weak(trimmed) == cur {
            return true;
        }
    }
    false
}

fn strip_weak(tag: &str) -> &str {
    let t = tag.trim();
    t.strip_prefix("W/")
        .or_else(|| t.strip_prefix("w/"))
        .unwrap_or(t)
}
