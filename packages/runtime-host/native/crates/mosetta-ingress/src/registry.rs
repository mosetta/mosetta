use crate::config::{IngressConfig, normalize_host};
use dashmap::DashMap;
use hashlink::LinkedHashMap;
use hashlink::linked_hash_map::RawEntryMut;
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlError, SqlValue};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::hash::{BuildHasher, RandomState};
use std::sync::Arc;
use std::time::Instant;

// Keep the 10k-site working set resident with room for uneven hash distribution.
// The limits apply to the whole cache. Shards allocate only on demand.
const CACHE_SHARDS: usize = 16;
const DEFAULT_MAX_POSITIVE_CACHE_ENTRIES: usize = 16_384;
/// Hard cap on cached negative (unknown host) lookups, isolated from positive entries so
/// arbitrary-Host floods cannot evict valid project routes.
const DEFAULT_MAX_NEGATIVE_CACHE_ENTRIES: usize = 1_024;

/// System host role served by trusted `PoolClass::System` bundles.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SystemRole {
    Platform,
    Auth,
    Api,
    Idp,
}

impl SystemRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Platform => "platform",
            Self::Auth => "auth",
            Self::Api => "api",
            Self::Idp => "idp",
        }
    }
}

/// Minimal project record resolved from `registry.sqlite`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectRecord {
    pub id: String,
    pub subdomain: String,
    pub status: String,
    pub mode: String,
    pub ready: bool,
}

impl ProjectRecord {
    pub fn is_servable(&self) -> bool {
        self.status == "active" && self.ready && self.mode != "dedicated"
    }
}

/// Classification of an incoming HTTP `Host` header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostRoute {
    CodeStatic,
    CdnStatic,
    S3Api,
    Upstream { target: String },
    System(SystemRole),
    Project(ProjectRecord),
    Unknown,
}

struct CachedValue<V> {
    value: V,
    expires_at: Instant,
}

/// Capacity-limited TTL + LRU table backed by `hashlink::LinkedHashMap`.
struct BoundedTtlLru<V> {
    max_entries: usize,
    entries: LinkedHashMap<String, CachedValue<V>>,
}

impl<V> BoundedTtlLru<V> {
    fn new(max_entries: usize) -> Self {
        Self {
            max_entries,
            entries: LinkedHashMap::new(),
        }
    }

    fn get(&mut self, key: &str, now: Instant) -> Option<V>
    where
        V: Clone,
    {
        match self.entries.raw_entry_mut().from_key(key) {
            RawEntryMut::Occupied(mut occupied) => {
                if occupied.get().expires_at <= now {
                    occupied.remove();
                    return None;
                }
                occupied.to_back();
                Some(occupied.get().value.clone())
            }
            RawEntryMut::Vacant(_) => None,
        }
    }

    fn insert(&mut self, key: String, value: V, expires_at: Instant, now: Instant) -> bool {
        if self.max_entries == 0 || expires_at <= now {
            self.entries.remove(&key);
            return false;
        }
        if !self.entries.contains_key(&key) {
            // Opportunistically reclaim a single expired LRU head in O(1) before checking capacity.
            if self
                .entries
                .front()
                .is_some_and(|(_, v)| v.expires_at <= now)
            {
                self.entries.pop_front();
            }
            if self.entries.len() >= self.max_entries {
                self.entries.pop_front();
            }
        }
        self.entries.insert(key, CachedValue { value, expires_at });
        true
    }

    fn remove(&mut self, key: &str) {
        self.entries.remove(key);
    }

    fn clear(&mut self) {
        self.entries.clear();
    }

    fn retain_values(&mut self, mut keep: impl FnMut(&V) -> bool) {
        self.entries.retain(|_, entry| keep(&entry.value));
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    fn contains_key(&self, key: &str) -> bool {
        self.entries.contains_key(key)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum CacheLookup {
    Hit(Option<ProjectRecord>),
    Miss { epoch: u64 },
}

struct HostLookupCacheInner {
    positive: BoundedTtlLru<ProjectRecord>,
    negative: BoundedTtlLru<()>,
    invalidation_epoch: u64,
}

/// Separate hard-capped positive/negative TTL caches with invalidation-epoch protection against
/// late SQL responses overwriting post-invalidation state. Lock is never held across `.await`.
struct HostLookupCache {
    shards: Vec<Mutex<HostLookupCacheInner>>,
    hash: RandomState,
}

impl HostLookupCache {
    fn new(max_positive: usize, max_negative: usize) -> Self {
        // Avoid zero-capacity shards when a nonzero limit is smaller than the shard count.
        let count = if max_positive.min(max_negative) >= CACHE_SHARDS {
            CACHE_SHARDS
        } else {
            1
        };
        let shards = (0..count)
            .map(|i| {
                let part = |limit: usize| limit / count + usize::from(i < limit % count);
                Mutex::new(HostLookupCacheInner {
                    positive: BoundedTtlLru::new(part(max_positive)),
                    negative: BoundedTtlLru::new(part(max_negative)),
                    invalidation_epoch: 0,
                })
            })
            .collect();
        Self {
            shards,
            hash: RandomState::new(),
        }
    }

    fn shard(&self, host: &str) -> &Mutex<HostLookupCacheInner> {
        &self.shards[self.hash.hash_one(host) as usize % self.shards.len()]
    }

    fn lookup(&self, host: &str, now: Instant) -> CacheLookup {
        let mut inner = self.shard(host).lock();
        if let Some(proj) = inner.positive.get(host, now) {
            return CacheLookup::Hit(Some(proj));
        }
        if inner.negative.get(host, now).is_some() {
            return CacheLookup::Hit(None);
        }
        CacheLookup::Miss {
            epoch: inner.invalidation_epoch,
        }
    }

    /// Store a lookup result only if no invalidation occurred since `expected_epoch` was sampled
    /// before the SQL query and the entry has not already expired.
    fn store_if_epoch(
        &self,
        host: &str,
        project: Option<ProjectRecord>,
        expires_at: Instant,
        now: Instant,
        expected_epoch: u64,
    ) -> bool {
        let mut inner = self.shard(host).lock();
        if inner.invalidation_epoch != expected_epoch || expires_at <= now {
            return false;
        }
        match project {
            Some(proj) => {
                inner.negative.remove(host);
                inner
                    .positive
                    .insert(host.to_string(), proj, expires_at, now)
            }
            None => {
                inner.positive.remove(host);
                inner.negative.insert(host.to_string(), (), expires_at, now)
            }
        }
    }

    fn invalidate_all(&self) {
        for shard in &self.shards {
            let mut inner = shard.lock();
            inner.positive.clear();
            inner.negative.clear();
            inner.invalidation_epoch = inner.invalidation_epoch.wrapping_add(1);
        }
    }

    fn invalidate_host(&self, host: &str) {
        let mut inner = self.shard(host).lock();
        inner.positive.remove(host);
        inner.negative.remove(host);
        inner.invalidation_epoch = inner.invalidation_epoch.wrapping_add(1);
    }

    fn invalidate_project(&self, project_id: &str) {
        for shard in &self.shards {
            let mut inner = shard.lock();
            inner.positive.retain_values(|proj| proj.id != project_id);
            inner.invalidation_epoch = inner.invalidation_epoch.wrapping_add(1);
        }
    }

    #[cfg(test)]
    fn positive_len(&self) -> usize {
        self.shards.iter().map(|s| s.lock().positive.len()).sum()
    }

    #[cfg(test)]
    fn negative_len(&self) -> usize {
        self.shards.iter().map(|s| s.lock().negative.len()).sum()
    }

    #[cfg(test)]
    fn contains_positive(&self, host: &str) -> bool {
        self.shard(host).lock().positive.contains_key(host)
    }

    #[cfg(test)]
    fn contains_negative(&self, host: &str) -> bool {
        self.shard(host).lock().negative.contains_key(host)
    }

    #[cfg(test)]
    fn invalidation_epoch(&self) -> u64 {
        assert_eq!(self.shards.len(), 1);
        self.shards[0].lock().invalidation_epoch
    }
}

/// Summary of a dynamically registered host route in [`HostRegistry`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredRouteInfo {
    pub host: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

impl RegisteredRouteInfo {
    pub fn from_route(host: String, route: &HostRoute) -> Self {
        match route {
            HostRoute::CodeStatic => Self {
                host,
                kind: "code_static".into(),
                role: None,
                project_id: None,
            },
            HostRoute::CdnStatic => Self {
                host,
                kind: "cdn_static".into(),
                role: None,
                project_id: None,
            },
            HostRoute::S3Api => Self {
                host,
                kind: "s3_api".into(),
                role: None,
                project_id: None,
            },
            HostRoute::Upstream { target } => Self {
                host,
                kind: "upstream".into(),
                role: Some(target.clone()),
                project_id: None,
            },
            HostRoute::System(role) => Self {
                host,
                kind: "system".into(),
                role: Some(role.as_str().into()),
                project_id: None,
            },
            HostRoute::Project(proj) => Self {
                host,
                kind: "project".into(),
                role: None,
                project_id: Some(proj.id.clone()),
            },
            HostRoute::Unknown => Self {
                host,
                kind: "unknown".into(),
                role: None,
                project_id: None,
            },
        }
    }
}

/// Host & TLS-ask resolver backed by `registry.sqlite` (`mosetta-sql`) with an in-memory TTL
/// cache, dynamic Control Plane route overrides, and instant targeted/global invalidation.
pub struct HostRegistry {
    sql: Arc<SqlEngine>,
    config: IngressConfig,
    system_hosts: HashSet<String>,
    cache: HostLookupCache,
    dynamic_routes: DashMap<String, HostRoute>,
    fallback_route: RwLock<Option<HostRoute>>,
}

impl HostRegistry {
    pub fn new(sql: Arc<SqlEngine>, config: IngressConfig) -> Self {
        Self::with_cache_limits(
            sql,
            config,
            DEFAULT_MAX_POSITIVE_CACHE_ENTRIES,
            DEFAULT_MAX_NEGATIVE_CACHE_ENTRIES,
        )
    }

    fn with_cache_limits(
        sql: Arc<SqlEngine>,
        config: IngressConfig,
        max_positive_entries: usize,
        max_negative_entries: usize,
    ) -> Self {
        let system_hosts: HashSet<String> = config.system_hosts().into_iter().collect();
        Self {
            sql,
            config,
            system_hosts,
            cache: HostLookupCache::new(max_positive_entries, max_negative_entries),
            dynamic_routes: DashMap::new(),
            fallback_route: RwLock::new(None),
        }
    }

    pub fn register_route(&self, raw_host: &str, route: HostRoute) {
        let trimmed = raw_host.trim();
        if trimmed == "*" {
            *self.fallback_route.write() = Some(route);
            return;
        }
        let host = normalize_host(trimmed);
        if host.is_empty() {
            return;
        }
        self.dynamic_routes.insert(host.clone(), route);
        self.cache.invalidate_host(&host);
    }

    pub fn unregister_route(&self, raw_host: &str) -> bool {
        let trimmed = raw_host.trim();
        if trimmed == "*" {
            return self.fallback_route.write().take().is_some();
        }
        let host = normalize_host(trimmed);
        if host.is_empty() {
            return false;
        }
        let removed = self.dynamic_routes.remove(&host).is_some();
        self.cache.invalidate_host(&host);
        removed
    }

    pub fn list_routes(&self) -> Vec<RegisteredRouteInfo> {
        let mut out: Vec<RegisteredRouteInfo> = self
            .dynamic_routes
            .iter()
            .map(|entry| RegisteredRouteInfo::from_route(entry.key().clone(), entry.value()))
            .collect();
        if let Some(fb) = self.fallback_route.read().as_ref() {
            out.push(RegisteredRouteInfo::from_route("*".to_string(), fb));
        }
        out.sort_by(|a, b| a.host.cmp(&b.host));
        out
    }

    pub fn config(&self) -> &IngressConfig {
        &self.config
    }

    pub fn invalidate_all(&self) {
        self.cache.invalidate_all();
    }

    pub fn invalidate_host(&self, host: &str) {
        let normalized = normalize_host(host);
        if normalized.is_empty() {
            return;
        }
        self.cache.invalidate_host(&normalized);
    }

    pub fn invalidate_project(&self, project_id: &str) {
        self.cache.invalidate_project(project_id);
    }

    /// Resolve an incoming `Host` header into a static/S3/system/project route.
    pub async fn resolve_host(&self, raw_host: &str) -> Result<HostRoute, SqlError> {
        let host = normalize_host(raw_host);
        if host.is_empty() {
            return Ok(HostRoute::Unknown);
        }

        if let Some(dynamic) = self.dynamic_routes.get(&host) {
            return Ok(dynamic.value().clone());
        }

        if let Some(target) = self.config.upstream_routes.get(&host) {
            return Ok(HostRoute::Upstream {
                target: target.clone(),
            });
        }

        if host == self.config.code_host() {
            return Ok(HostRoute::CodeStatic);
        }
        if host == self.config.cdn_host() {
            return Ok(HostRoute::CdnStatic);
        }
        if host == self.config.s3_host() {
            return Ok(HostRoute::S3Api);
        }
        if host == self.config.cabinet_host() || host == self.config.normalized_platform_domain() {
            return Ok(HostRoute::System(SystemRole::Platform));
        }
        if host == self.config.auth_host() {
            return Ok(HostRoute::System(SystemRole::Auth));
        }
        if host == self.config.api_host() {
            return Ok(HostRoute::System(SystemRole::Api));
        }
        if host == self.config.idp_host() {
            return Ok(HostRoute::System(SystemRole::Idp));
        }

        match self.lookup_project_for_host(&host).await? {
            Some(proj) if proj.is_servable() => Ok(HostRoute::Project(proj)),
            _ => {
                if let Some(fb) = self.fallback_route.read().clone() {
                    Ok(fb)
                } else {
                    Ok(HostRoute::Unknown)
                }
            }
        }
    }

    /// Fail-closed approval check for Caddy's `on_demand_tls` (`/__mosetta_vps_tls_ask__?domain=...`).
    ///
    /// Returns:
    /// - `Ok(true)` for trusted system hosts and active/ready projects (subdomain or verified custom domain)
    /// - `Ok(false)` for unknown, suspended, unready, dedicated, or unverified domains
    /// - `Err(SqlError)` on transient SQL failure (caller must fail closed with `503`)
    pub async fn check_tls_ask(&self, raw_domain: &str) -> Result<bool, SqlError> {
        let domain = normalize_host(raw_domain);
        if domain.is_empty() {
            return Ok(false);
        }
        if self.system_hosts.contains(&domain) {
            return Ok(true);
        }
        match self.lookup_project_for_host(&domain).await? {
            Some(proj) => Ok(proj.is_servable()),
            None => Ok(false),
        }
    }

    async fn lookup_project_for_host(&self, host: &str) -> Result<Option<ProjectRecord>, SqlError> {
        // A normalized DNS name has at most 253 bytes. Bound the key size as well as
        // the entry count, even for direct Host headers that bypass a proxy.
        if host.len() > 253 {
            return Ok(None);
        }
        let started_at = Instant::now();
        let start_epoch = match self.cache.lookup(host, started_at) {
            CacheLookup::Hit(project) => return Ok(project),
            CacheLookup::Miss { epoch } => epoch,
        };

        let project = if let Some(sub) = self.extract_project_subdomain(host) {
            self.query_project_by_subdomain(&sub).await?
        } else {
            self.query_project_by_custom_domain(host).await?
        };

        let ttl = if project.is_some() {
            self.config.registry_positive_ttl
        } else {
            self.config.registry_negative_ttl
        };
        if !ttl.is_zero()
            && let Some(expires_at) = started_at.checked_add(ttl)
        {
            let now = Instant::now();
            self.cache
                .store_if_epoch(host, project.clone(), expires_at, now, start_epoch);
        }

        Ok(project)
    }

    fn extract_project_subdomain(&self, host: &str) -> Option<String> {
        let base = self.config.normalized_projects_domain();
        if base.is_empty() {
            return None;
        }
        let suffix = format!(".{base}");
        let sub = host.strip_suffix(&suffix)?;
        if sub.is_empty() || sub.contains('.') {
            return None;
        }
        Some(sub.to_string())
    }

    async fn query_project_by_subdomain(
        &self,
        subdomain: &str,
    ) -> Result<Option<ProjectRecord>, SqlError> {
        let res = self
            .sql
            .query_prepared(
                &self.config.registry_namespace,
                PreparedSql::new(
                    "SELECT id, subdomain, status, mode, COALESCE(ready, 1) FROM projects WHERE subdomain = ? LIMIT 1",
                    vec![SqlValue::Text(subdomain.to_string())],
                ),
                QueryPriority::High,
            )
            .await;

        match res {
            Ok(qr) => Ok(parse_project_row(qr.rows.first())),
            Err(e) if e.to_string().contains("no such table") => Ok(None),
            Err(e) if e.to_string().contains("no such column: ready") => {
                // Backward-compatible minimal `projects` schema without `ready` column
                let qr = self
                    .sql
                    .query_prepared(
                        &self.config.registry_namespace,
                        PreparedSql::new(
                            "SELECT id, subdomain, status, mode, 1 FROM projects WHERE subdomain = ? LIMIT 1",
                            vec![SqlValue::Text(subdomain.to_string())],
                        ),
                        QueryPriority::High,
                    )
                    .await?;
                Ok(parse_project_row(qr.rows.first()))
            }
            Err(e) => Err(e),
        }
    }

    async fn query_project_by_custom_domain(
        &self,
        domain: &str,
    ) -> Result<Option<ProjectRecord>, SqlError> {
        // Primary tenancy table: `project_domains` (`packages/tenancy/src/projectDomains.ts`)
        let res = self
            .sql
            .query_prepared(
                &self.config.registry_namespace,
                PreparedSql::new(
                    "SELECT p.id, p.subdomain, p.status, p.mode, COALESCE(p.ready, 1) \
                     FROM project_domains d \
                     JOIN projects p ON p.id = d.project_id \
                     WHERE d.domain = ? AND d.status = 'verified' \
                     LIMIT 1",
                    vec![SqlValue::Text(domain.to_string())],
                ),
                QueryPriority::High,
            )
            .await;

        match res {
            Ok(qr) => {
                if let Some(proj) = parse_project_row(qr.rows.first()) {
                    return Ok(Some(proj));
                }
            }
            Err(e) if e.to_string().contains("no such table") => {}
            Err(e) => return Err(e),
        }

        // Compatibility fallback if a caller populates a `custom_domains` table
        let fallback = self
            .sql
            .query_prepared(
                &self.config.registry_namespace,
                PreparedSql::new(
                    "SELECT p.id, p.subdomain, p.status, p.mode, COALESCE(p.ready, 1) \
                     FROM custom_domains d \
                     JOIN projects p ON p.id = d.project_id \
                     WHERE d.domain = ? AND d.status = 'verified' \
                     LIMIT 1",
                    vec![SqlValue::Text(domain.to_string())],
                ),
                QueryPriority::High,
            )
            .await;

        match fallback {
            Ok(qr) => Ok(parse_project_row(qr.rows.first())),
            Err(e) if e.to_string().contains("no such table") => Ok(None),
            Err(e) => Err(e),
        }
    }
}

fn parse_project_row(row: Option<&Vec<SqlValue>>) -> Option<ProjectRecord> {
    let row = row?;
    let id = as_text(row.first())?;
    let subdomain = as_text(row.get(1))?;
    let status = as_text(row.get(2))?;
    let mode = as_text(row.get(3))?;
    let ready = match row.get(4) {
        Some(SqlValue::Integer(n)) => *n != 0,
        _ => true,
    };
    Some(ProjectRecord {
        id,
        subdomain,
        status,
        mode,
        ready,
    })
}

fn as_text(val: Option<&SqlValue>) -> Option<String> {
    match val {
        Some(SqlValue::Text(s)) => Some(s.clone()),
        _ => None,
    }
}

#[cfg(test)]
mod tests;
