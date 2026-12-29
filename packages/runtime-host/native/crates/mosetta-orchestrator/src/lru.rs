use crate::key::{PoolClass, TenantKey};
use crate::metrics::OrchestratorMetrics;
use mosetta_host_api::JsEngine;
use parking_lot::Mutex;
use std::collections::{HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

/// Configuration for [`ModuleLruTracker`].
#[derive(Debug, Clone)]
pub struct LruConfig {
    /// Maximum number of warm modules tracked before evicting LRU idle modules.
    pub max_warm_modules: usize,
    /// Approximate memory budget for warm module graphs/contexts before evicting LRU idle modules.
    pub max_warm_bytes: usize,
    /// Idle TTL after which unused modules are evicted via `JsEngine::evict_module`.
    pub idle_ttl: Duration,
    /// Number of affinity lanes for least-loaded spill tracking.
    pub affinity_lanes: usize,
}

impl Default for LruConfig {
    fn default() -> Self {
        Self {
            max_warm_modules: 256,
            max_warm_bytes: 256 * 1024 * 1024,
            idle_ttl: Duration::from_secs(300),
            affinity_lanes: 4,
        }
    }
}

#[derive(Debug)]
struct EvictVictim {
    module_id: String,
    version: u64,
    owner: Option<(bool, String)>,
}

impl EvictVictim {
    fn from_entry(entry: WarmModuleEntry) -> Self {
        let system = entry.key.pool == PoolClass::System;
        Self {
            module_id: entry.module_id,
            version: entry.key.version,
            owner: entry.engine_owner.map(|owner| (system, owner)),
        }
    }

    fn evict(self, engine: &dyn JsEngine) {
        match self.owner {
            Some((system, owner)) => {
                engine.evict_module_for_owner(&self.module_id, Some(self.version), system, &owner);
            }
            None => engine.evict_module(&self.module_id, Some(self.version)),
        }
    }
}

#[derive(Debug)]
struct WarmModuleEntry {
    key: TenantKey,
    module_id: String,
    /// Exact engine owner matching `grant_owner_fingerprint` (`None` if multiple owners shared
    /// this `TenantKey`, forcing fail-closed full module eviction so no target context is missed).
    engine_owner: Option<String>,
    /// Grant `project_id` (`None` if multiple grant projects shared this `TenantKey`).
    grant_project_id: Option<String>,
    approx_bytes: usize,
    active_refs: usize,
    retired: bool,
    last_used: Instant,
    preferred_lane: usize,
}

struct LruInner {
    entries: HashMap<String, WarmModuleEntry>,
    order: VecDeque<String>,
    total_bytes: usize,
    lane_loads: Vec<usize>,
}

/// Active lease pinning a warm module while an invocation is running.
pub struct ModuleLease {
    canonical_key: String,
    assigned_lane: usize,
    is_warm_hit: bool,
    tracker: Arc<ModuleLruTracker>,
}

impl ModuleLease {
    pub fn assigned_lane(&self) -> usize {
        self.assigned_lane
    }

    pub fn is_warm_hit(&self) -> bool {
        self.is_warm_hit
    }
}

impl Drop for ModuleLease {
    fn drop(&mut self) {
        self.tracker
            .release_lease(&self.canonical_key, self.assigned_lane);
    }
}

/// Tracks warm modules by [`TenantKey`], implements affinity + least-loaded spill selection,
/// and performs granular LRU/memory/TTL eviction via [`JsEngine::evict_module`] without restart.
pub struct ModuleLruTracker {
    config: LruConfig,
    inner: Mutex<LruInner>,
    metrics: Arc<OrchestratorMetrics>,
}

impl ModuleLruTracker {
    pub fn new(config: LruConfig, metrics: Arc<OrchestratorMetrics>) -> Arc<Self> {
        let lanes = config.affinity_lanes.max(1);
        Arc::new(Self {
            config,
            inner: Mutex::new(LruInner {
                entries: HashMap::new(),
                order: VecDeque::new(),
                total_bytes: 0,
                lane_loads: vec![0; lanes],
            }),
            metrics,
        })
    }

    pub fn warm_count(&self) -> usize {
        self.inner.lock().entries.len()
    }

    pub fn warm_bytes(&self) -> usize {
        self.inner.lock().total_bytes
    }

    /// Return up to `limit` most-recently-used warm canonical [`TenantKey`] digests for cluster telemetry.
    pub fn warm_tenant_keys(&self, limit: usize) -> Vec<String> {
        let inner = self.inner.lock();
        inner
            .order
            .iter()
            .rev()
            .take(limit)
            .cloned()
            .collect()
    }

    /// Synchronously reserve a module lease (before `await`), updating LRU order and choosing
    /// either the module's warm affinity lane or the least-loaded spill lane.
    pub fn reserve(
        self: &Arc<Self>,
        key: &TenantKey,
        module_id: &str,
        approx_bytes: usize,
        engine: &dyn JsEngine,
    ) -> ModuleLease {
        self.reserve_for_owner(
            key,
            module_id,
            &key.project_id,
            &key.project_id,
            approx_bytes,
            engine,
        )
    }

    /// Reserve a module lease recording the exact engine owner (`grant_owner_fingerprint` input)
    /// and grant `project_id` so LRU/TTL and project invalidation always address the real V8 owner.
    pub fn reserve_for_owner(
        self: &Arc<Self>,
        key: &TenantKey,
        module_id: &str,
        engine_owner: &str,
        grant_project_id: &str,
        approx_bytes: usize,
        engine: &dyn JsEngine,
    ) -> ModuleLease {
        let canonical = key.canonical_key();
        let now = Instant::now();
        let mut to_evict: Vec<EvictVictim> = Vec::new();
        let (assigned_lane, is_warm_hit);

        {
            let mut inner = self.inner.lock();
            let lanes = inner.lane_loads.len();

            if let Some(entry) = inner.entries.get_mut(&canonical) {
                is_warm_hit = true;
                entry.active_refs += 1;
                entry.retired = false;
                entry.last_used = now;
                if entry.engine_owner.as_deref() != Some(engine_owner) {
                    entry.engine_owner = None;
                }
                if entry.grant_project_id.as_deref() != Some(grant_project_id) {
                    entry.grant_project_id = None;
                }
                let pref = entry.preferred_lane;
                assigned_lane = select_lane_with_spill(&inner.lane_loads, pref);
                inner.lane_loads[assigned_lane] += 1;
                touch_order(&mut inner.order, &canonical);
            } else {
                is_warm_hit = false;
                let mut h = std::collections::hash_map::DefaultHasher::new();
                module_id.hash(&mut h);
                let pref = (h.finish() as usize) % lanes;
                assigned_lane = select_lane_with_spill(&inner.lane_loads, pref);
                inner.lane_loads[assigned_lane] += 1;

                let bytes = approx_bytes.max(1);
                inner.total_bytes = inner.total_bytes.saturating_add(bytes);
                inner.entries.insert(
                    canonical.clone(),
                    WarmModuleEntry {
                        key: key.clone(),
                        module_id: module_id.to_string(),
                        engine_owner: Some(engine_owner.to_string()),
                        grant_project_id: Some(grant_project_id.to_string()),
                        approx_bytes: bytes,
                        active_refs: 1,
                        retired: false,
                        last_used: now,
                        preferred_lane: pref,
                    },
                );
                inner.order.push_back(canonical.clone());
            }

            // Collect idle LRU victims if entry count or memory budget exceeded
            collect_lru_victims(&mut inner, &self.config, now, &mut to_evict);
        }

        if is_warm_hit {
            self.metrics.warm_hits.fetch_add(1, Ordering::Relaxed);
        } else {
            self.metrics.cold_starts.fetch_add(1, Ordering::Relaxed);
        }

        for v in to_evict {
            v.evict(engine);
            self.metrics.lru_evictions.fetch_add(1, Ordering::Relaxed);
        }

        ModuleLease {
            canonical_key: canonical,
            assigned_lane,
            is_warm_hit,
            tracker: self.clone(),
        }
    }

    fn release_lease(&self, canonical_key: &str, assigned_lane: usize) {
        let mut inner = self.inner.lock();
        if let Some(load) = inner.lane_loads.get_mut(assigned_lane) {
            *load = load.saturating_sub(1);
        }
        if let Some(entry) = inner.entries.get_mut(canonical_key) {
            entry.active_refs = entry.active_refs.saturating_sub(1);
            entry.last_used = Instant::now();
            if entry.retired && entry.active_refs == 0 {
                let bytes = entry.approx_bytes;
                inner.entries.remove(canonical_key);
                inner.total_bytes = inner.total_bytes.saturating_sub(bytes);
                inner.order.retain(|key| key != canonical_key);
            }
        }
    }

    /// Sweep idle modules exceeding `idle_ttl`, `max_warm_modules`, or `max_warm_bytes`
    /// and evict them through `JsEngine::evict_module` without restarting the process.
    pub fn evict_idle(&self, engine: &dyn JsEngine) -> usize {
        self.evict_idle_at(engine, Instant::now())
    }

    /// Deterministic sweep variant accepting an explicit `now` timestamp (useful for tests).
    pub fn evict_idle_at(&self, engine: &dyn JsEngine, now: Instant) -> usize {
        let mut to_evict: Vec<EvictVictim> = Vec::new();
        {
            let mut inner = self.inner.lock();
            // 1. Evict TTL-expired idle modules
            let expired_keys: Vec<String> = inner
                .order
                .iter()
                .filter_map(|k| {
                    let e = inner.entries.get(k)?;
                    if e.active_refs == 0 && now.saturating_duration_since(e.last_used) >= self.config.idle_ttl {
                        Some(k.clone())
                    } else {
                        None
                    }
                })
                .collect();

            for k in expired_keys {
                if let Some(entry) = inner.entries.remove(&k) {
                    inner.total_bytes = inner.total_bytes.saturating_sub(entry.approx_bytes);
                    inner.order.retain(|item| item != &k);
                    to_evict.push(EvictVictim::from_entry(entry));
                }
            }

            // 2. Evict by count / memory budget
            collect_lru_victims(&mut inner, &self.config, now, &mut to_evict);
        }

        let evicted = to_evict.len();
        for v in to_evict {
            v.evict(engine);
        }
        if evicted > 0 {
            self.metrics
                .lru_evictions
                .fetch_add(evicted as u64, Ordering::Relaxed);
        }
        evicted
    }

    /// Immediately invalidate all cached modules belonging to `project_id`.
    ///
    /// Matches by tenant `project_id`, resolved `engine_owner`, or `grant_project_id` (and fails
    /// closed to full module eviction when an entry's owner became ambiguous across invocations)
    /// so explicit invalidation never misses a target context.
    pub fn invalidate_project(&self, project_id: &str, engine: &dyn JsEngine) -> usize {
        let mut to_evict: Vec<EvictVictim> = Vec::new();
        {
            let mut inner = self.inner.lock();
            let matched: Vec<String> = inner
                .entries
                .iter()
                .filter(|(_, e)| {
                    e.key.project_id == project_id
                        || e.engine_owner.as_deref() == Some(project_id)
                        || e.grant_project_id.as_deref() == Some(project_id)
                        || e.engine_owner.is_none()
                        || e.grant_project_id.is_none()
                })
                .map(|(k, _)| k.clone())
                .collect();
            for k in matched {
                if let Some(entry) = inner.entries.remove(&k) {
                    inner.total_bytes = inner.total_bytes.saturating_sub(entry.approx_bytes);
                    inner.order.retain(|item| item != &k);
                    to_evict.push(EvictVictim::from_entry(entry));
                }
            }
        }
        let count = to_evict.len();
        for v in to_evict {
            v.evict(engine);
        }
        if count > 0 {
            self.metrics
                .lru_evictions
                .fetch_add(count as u64, Ordering::Relaxed);
        }
        count
    }

    /// Drop the reusable V8 reference now. Active requests keep their own
    /// context and remain charged until their last lease (including waitUntil).
    pub(crate) fn retire_loader_version(&self, key: &TenantKey, engine: &dyn JsEngine) {
        let canonical = key.canonical_key();
        let owner = {
            let mut inner = self.inner.lock();
            let Some(entry) = inner.entries.get_mut(&canonical) else {
                return;
            };
            if entry.key != *key || entry.module_id != key.palette || entry.retired {
                return;
            }
            // Never broaden a targeted retirement to every project.
            let Some(owner) = entry.engine_owner.clone() else {
                return;
            };
            if entry.active_refs == 0 {
                let bytes = entry.approx_bytes;
                inner.entries.remove(&canonical);
                inner.total_bytes = inner.total_bytes.saturating_sub(bytes);
                inner.order.retain(|item| item != &canonical);
            } else {
                entry.retired = true;
            }
            owner
        };
        engine.evict_module_for_owner(&key.palette, Some(key.version), false, &owner);
        self.metrics.lru_evictions.fetch_add(1, Ordering::Relaxed);
    }

    /// Immediately invalidate a specific `module_id` (optionally pinned to `version`).
    pub fn invalidate_module(&self, module_id: &str, version: Option<u64>, engine: &dyn JsEngine) -> usize {
        let mut removed = 0usize;
        {
            let mut inner = self.inner.lock();
            let matched: Vec<String> = inner
                .entries
                .iter()
                .filter(|(_, e)| {
                    e.module_id == module_id && version.map(|v| e.key.version == v).unwrap_or(true)
                })
                .map(|(k, _)| k.clone())
                .collect();
            for k in matched {
                if let Some(entry) = inner.entries.remove(&k) {
                    inner.total_bytes = inner.total_bytes.saturating_sub(entry.approx_bytes);
                    inner.order.retain(|item| item != &k);
                    removed += 1;
                }
            }
        }
        engine.evict_module(module_id, version);
        if removed > 0 {
            self.metrics
                .lru_evictions
                .fetch_add(removed as u64, Ordering::Relaxed);
        }
        removed
    }
}

fn select_lane_with_spill(loads: &[usize], preferred: usize) -> usize {
    if loads[preferred] == 0 {
        return preferred;
    }
    let mut best = preferred;
    let mut best_load = loads[preferred];
    for offset in 1..loads.len() {
        let idx = (preferred + offset) % loads.len();
        if loads[idx] < best_load {
            best = idx;
            best_load = loads[idx];
            if best_load == 0 {
                break;
            }
        }
    }
    best
}

fn touch_order(order: &mut VecDeque<String>, key: &str) {
    if let Some(pos) = order.iter().position(|k| k == key) {
        order.remove(pos);
    }
    order.push_back(key.to_string());
}

fn collect_lru_victims(
    inner: &mut LruInner,
    config: &LruConfig,
    _now: Instant,
    out: &mut Vec<EvictVictim>,
) {
    let max_entries = config.max_warm_modules.max(1);
    let max_bytes = config.max_warm_bytes.max(1);

    let mut cursor = 0usize;
    while (inner.entries.len() > max_entries || inner.total_bytes > max_bytes)
        && cursor < inner.order.len()
    {
        let key = inner.order[cursor].clone();
        let is_idle = inner
            .entries
            .get(&key)
            .map(|e| e.active_refs == 0)
            .unwrap_or(true);
        if is_idle {
            inner.order.remove(cursor);
            if let Some(entry) = inner.entries.remove(&key) {
                inner.total_bytes = inner.total_bytes.saturating_sub(entry.approx_bytes);
                out.push(EvictVictim::from_entry(entry));
            }
        } else {
            cursor += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mosetta_host_api::MockEngine;

    #[test]
    fn retirement_preserves_active_charges_and_neighbor_with_the_same_worker() {
        let engine = MockEngine::new();
        let lru = ModuleLruTracker::new(LruConfig::default(), Arc::default());
        let old = TenantKey::project("a", "same", 1);
        let neighbor = TenantKey::project("b", "same", 1);
        let newer = TenantKey::project("a", "same", 2);
        let first = lru.reserve(&old, "same", 10, &engine);
        let second = lru.reserve(&old, "same", 10, &engine);
        drop(lru.reserve(&neighbor, "same", 30, &engine));
        lru.retire_loader_version(&old, &engine);
        drop(lru.reserve(&newer, "same", 20, &engine));
        drop(first);
        assert_eq!(lru.warm_bytes(), 60);
        assert_eq!(lru.warm_count(), 3);
        drop(second);
        assert_eq!(lru.warm_bytes(), 50);
        assert_eq!(lru.warm_count(), 2);
        assert!(lru.reserve(&neighbor, "same", 30, &engine).is_warm_hit());
        assert!(lru.reserve(&newer, "same", 20, &engine).is_warm_hit());
        lru.retire_loader_version(&newer, &engine);
        assert_eq!(lru.warm_bytes(), 30);
        assert_eq!(lru.warm_tenant_keys(10), vec![neighbor.canonical_key()]);
    }
}
