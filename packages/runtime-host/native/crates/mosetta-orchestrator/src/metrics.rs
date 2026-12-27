use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

/// Lock-free orchestrator metrics (strictly free of PII, SQL text, or secrets).
#[derive(Debug, Default)]
pub struct OrchestratorMetrics {
    pub sys_inflight: AtomicUsize,
    pub prj_inflight: AtomicUsize,
    pub sys_total: AtomicU64,
    pub prj_total: AtomicU64,
    pub queue_wait_us_total: AtomicU64,
    pub queue_wait_us_max: AtomicU64,
    pub rejected_fair_limit: AtomicU64,
    pub lru_evictions: AtomicU64,
    pub warm_hits: AtomicU64,
    pub cold_starts: AtomicU64,
    pub active_grants: AtomicUsize,
    pub grants_issued: AtomicU64,
    pub grants_revoked: AtomicU64,
}

impl OrchestratorMetrics {
    pub fn record_queue_wait_us(&self, wait_us: u64) {
        self.queue_wait_us_total
            .fetch_add(wait_us, Ordering::Relaxed);
        let mut cur = self.queue_wait_us_max.load(Ordering::Relaxed);
        while wait_us > cur {
            match self.queue_wait_us_max.compare_exchange_weak(
                cur,
                wait_us,
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(actual) => cur = actual,
            }
        }
    }

    pub fn snapshot(&self, warm_modules: usize) -> OrchestratorMetricsSnapshot {
        OrchestratorMetricsSnapshot {
            sys_inflight: self.sys_inflight.load(Ordering::Acquire),
            prj_inflight: self.prj_inflight.load(Ordering::Acquire),
            sys_total: self.sys_total.load(Ordering::Relaxed),
            prj_total: self.prj_total.load(Ordering::Relaxed),
            queue_wait_us_total: self.queue_wait_us_total.load(Ordering::Relaxed),
            queue_wait_us_max: self.queue_wait_us_max.load(Ordering::Relaxed),
            rejected_fair_limit: self.rejected_fair_limit.load(Ordering::Relaxed),
            lru_evictions: self.lru_evictions.load(Ordering::Relaxed),
            warm_hits: self.warm_hits.load(Ordering::Relaxed),
            cold_starts: self.cold_starts.load(Ordering::Relaxed),
            active_grants: self.active_grants.load(Ordering::Acquire),
            grants_issued: self.grants_issued.load(Ordering::Relaxed),
            grants_revoked: self.grants_revoked.load(Ordering::Relaxed),
            warm_modules,
        }
    }
}

/// Serializable point-in-time metrics snapshot exposed via `/__mosetta_vps_health__`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrchestratorMetricsSnapshot {
    pub sys_inflight: usize,
    pub prj_inflight: usize,
    pub sys_total: u64,
    pub prj_total: u64,
    pub queue_wait_us_total: u64,
    pub queue_wait_us_max: u64,
    pub rejected_fair_limit: u64,
    pub lru_evictions: u64,
    pub warm_hits: u64,
    pub cold_starts: u64,
    pub active_grants: usize,
    pub grants_issued: u64,
    pub grants_revoked: u64,
    pub warm_modules: usize,
}
