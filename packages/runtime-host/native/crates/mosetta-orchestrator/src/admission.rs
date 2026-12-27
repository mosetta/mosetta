use crate::error::OrchestratorError;
use crate::key::{PoolClass, TenantKey};
use crate::metrics::OrchestratorMetrics;
use dashmap::DashMap;
use mosetta_host_api::{AgingConfig, Priority, PriorityPermit, PrioritySemaphore};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

/// Configuration for [`FairAdmission`].
#[derive(Debug, Clone)]
pub struct FairAdmissionConfig {
    /// Dedicated concurrency slots reserved exclusively for `PoolClass::System` (`sys:*`).
    pub max_system_inflight: usize,
    /// Total concurrency slots shared across all `PoolClass::Project` (`prj:*`) tenants.
    pub max_project_inflight: usize,
    /// Per-project concurrency cap so one noisy tenant cannot starve neighbors.
    pub max_inflight_per_project: usize,
    /// Maximum waiting requests queued per project before fast-failing with `429`.
    pub max_queue_per_project: usize,
    /// Maximum waiting requests queued in the system pool before failing with `503`.
    pub max_system_queue: usize,
    /// Maximum time a request waits in queue before failing with `503`.
    pub queue_wait_timeout: Duration,
    /// `Retry-After` hint (seconds) returned on `429`/`503`.
    pub retry_after_secs: u64,
    /// Anti-starvation aging configuration for `P0 > P1 > P2` waiters.
    pub aging: AgingConfig,
}

impl Default for FairAdmissionConfig {
    fn default() -> Self {
        Self {
            max_system_inflight: 32,
            max_project_inflight: 64,
            max_inflight_per_project: 16,
            max_queue_per_project: 32,
            max_system_queue: 64,
            queue_wait_timeout: Duration::from_secs(5),
            retry_after_secs: 1,
            aging: AgingConfig::default(),
        }
    }
}

struct ProjectQuota {
    sem: Arc<PrioritySemaphore>,
    queued: AtomicUsize,
}

/// RAII token proving that a request holds a fair admission slot.
///
/// Held for the entire response lifetime (including streaming SSE and `waitUntil`) and released
/// atomically on drop.
pub struct AdmissionPermit {
    pool: PoolClass,
    _pool_permit: PriorityPermit,
    _project_permit: Option<PriorityPermit>,
    metrics: Arc<OrchestratorMetrics>,
}

impl Drop for AdmissionPermit {
    fn drop(&mut self) {
        match self.pool {
            PoolClass::System => {
                self.metrics.sys_inflight.fetch_sub(1, Ordering::AcqRel);
            }
            PoolClass::Project => {
                self.metrics.prj_inflight.fetch_sub(1, Ordering::AcqRel);
            }
        }
    }
}

struct QueueGuard<'a> {
    counter: &'a AtomicUsize,
}

impl Drop for QueueGuard<'_> {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Fair admission scheduler with strict System/Project isolation, per-project concurrency caps,
/// synchronous slot reservation before `await`, bounded per-project queues, and `P0 > P1 > P2`
/// priority scheduling with anti-starvation aging.
pub struct FairAdmission {
    config: FairAdmissionConfig,
    system_sem: Arc<PrioritySemaphore>,
    system_queued: AtomicUsize,
    project_sem: Arc<PrioritySemaphore>,
    per_project: DashMap<String, Arc<ProjectQuota>>,
    metrics: Arc<OrchestratorMetrics>,
    shutting_down: AtomicBool,
}

impl FairAdmission {
    pub fn new(config: FairAdmissionConfig, metrics: Arc<OrchestratorMetrics>) -> Self {
        let sys_cap = config.max_system_inflight.max(1);
        let prj_cap = config.max_project_inflight.max(1);
        let aging = config.aging;
        Self {
            system_sem: PrioritySemaphore::new(sys_cap, aging),
            system_queued: AtomicUsize::new(0),
            project_sem: PrioritySemaphore::new(prj_cap, aging),
            per_project: DashMap::new(),
            config,
            metrics,
            shutting_down: AtomicBool::new(false),
        }
    }

    pub fn config(&self) -> &FairAdmissionConfig {
        &self.config
    }

    /// Return `(total_inflight, total_capacity)` across System and Project pools.
    pub fn active_capacity(&self) -> (usize, usize) {
        let inflight = self.metrics.sys_inflight.load(Ordering::Acquire)
            + self.metrics.prj_inflight.load(Ordering::Acquire);
        let cap = self.config.max_system_inflight.max(1) + self.config.max_project_inflight.max(1);
        (inflight, cap)
    }

    pub fn mark_shutting_down(&self) {
        self.shutting_down.store(true, Ordering::Release);
        self.system_sem.close();
        self.project_sem.close();
    }

    fn quota_for_project(&self, project_id: &str) -> Arc<ProjectQuota> {
        if let Some(q) = self.per_project.get(project_id) {
            return q.clone();
        }
        let cap = self.config.max_inflight_per_project.max(1);
        let aging = self.config.aging;
        self.per_project
            .entry(project_id.to_string())
            .or_insert_with(|| {
                Arc::new(ProjectQuota {
                    sem: PrioritySemaphore::new(cap, aging),
                    queued: AtomicUsize::new(0),
                })
            })
            .clone()
    }

    /// Synchronously attempt to reserve a slot without awaiting (fast path, default pool priority).
    pub fn try_reserve_sync(&self, key: &TenantKey) -> Option<AdmissionPermit> {
        let default_prio = default_priority_for_pool(key.pool);
        self.try_reserve_sync_with_priority(key, default_prio)
    }

    /// Synchronously attempt to reserve a slot at explicit `P0 > P1 > P2` priority.
    pub fn try_reserve_sync_with_priority(
        &self,
        key: &TenantKey,
        priority: Priority,
    ) -> Option<AdmissionPermit> {
        if self.shutting_down.load(Ordering::Acquire) {
            return None;
        }
        match key.pool {
            PoolClass::System => {
                let pool_permit = self.system_sem.try_acquire(priority)?;
                self.metrics.sys_inflight.fetch_add(1, Ordering::AcqRel);
                self.metrics.sys_total.fetch_add(1, Ordering::Relaxed);
                Some(AdmissionPermit {
                    pool: PoolClass::System,
                    _pool_permit: pool_permit,
                    _project_permit: None,
                    metrics: self.metrics.clone(),
                })
            }
            PoolClass::Project => {
                let quota = self.quota_for_project(key.quota_key());
                let project_permit = quota.sem.try_acquire(priority)?;
                let pool_permit = match self.project_sem.try_acquire(priority) {
                    Some(p) => p,
                    None => {
                        drop(project_permit);
                        return None;
                    }
                };
                self.metrics.prj_inflight.fetch_add(1, Ordering::AcqRel);
                self.metrics.prj_total.fetch_add(1, Ordering::Relaxed);
                Some(AdmissionPermit {
                    pool: PoolClass::Project,
                    _pool_permit: pool_permit,
                    _project_permit: Some(project_permit),
                    metrics: self.metrics.clone(),
                })
            }
        }
    }

    /// Reserve an admission slot using the default pool priority (`System => P0`, `Project => P1`).
    pub async fn acquire(&self, key: &TenantKey) -> Result<AdmissionPermit, OrchestratorError> {
        self.acquire_with_priority(key, default_priority_for_pool(key.pool))
            .await
    }

    /// Reserve an admission slot at explicit `P0 > P1 > P2` priority with anti-starvation aging.
    pub async fn acquire_with_priority(
        &self,
        key: &TenantKey,
        priority: Priority,
    ) -> Result<AdmissionPermit, OrchestratorError> {
        if self.shutting_down.load(Ordering::Acquire) {
            return Err(OrchestratorError::ShuttingDown);
        }

        // Fast synchronous reservation before any `.await`
        if let Some(permit) = self.try_reserve_sync_with_priority(key, priority) {
            return Ok(permit);
        }

        let wait_start = Instant::now();
        match key.pool {
            PoolClass::System => {
                let queued = self.system_queued.fetch_add(1, Ordering::AcqRel) + 1;
                let _qguard = QueueGuard {
                    counter: &self.system_queued,
                };
                if queued > self.config.max_system_queue {
                    self.metrics
                        .rejected_fair_limit
                        .fetch_add(1, Ordering::Relaxed);
                    return Err(OrchestratorError::QueueTimeout {
                        pool: "system",
                        waited_ms: 0,
                        retry_after_secs: self.config.retry_after_secs,
                    });
                }
                let pool_permit = tokio::time::timeout(
                    self.config.queue_wait_timeout,
                    self.system_sem.clone().acquire(priority),
                )
                .await
                .map_err(|_| {
                    self.metrics
                        .rejected_fair_limit
                        .fetch_add(1, Ordering::Relaxed);
                    OrchestratorError::QueueTimeout {
                        pool: "system",
                        waited_ms: wait_start.elapsed().as_millis() as u64,
                        retry_after_secs: self.config.retry_after_secs,
                    }
                })?
                .map_err(|_| OrchestratorError::ShuttingDown)?;

                self.metrics
                    .record_queue_wait_us(wait_start.elapsed().as_micros() as u64);
                self.metrics.sys_inflight.fetch_add(1, Ordering::AcqRel);
                self.metrics.sys_total.fetch_add(1, Ordering::Relaxed);
                Ok(AdmissionPermit {
                    pool: PoolClass::System,
                    _pool_permit: pool_permit,
                    _project_permit: None,
                    metrics: self.metrics.clone(),
                })
            }
            PoolClass::Project => {
                let quota = self.quota_for_project(key.quota_key());

                // 1. Acquire per-project cap first (prevents one noisy tenant from hoarding global slots)
                let project_permit = match quota.sem.try_acquire(priority) {
                    Some(p) => p,
                    None => {
                        let queued = quota.queued.fetch_add(1, Ordering::AcqRel) + 1;
                        let _qguard = QueueGuard {
                            counter: &quota.queued,
                        };
                        if queued > self.config.max_queue_per_project {
                            self.metrics
                                .rejected_fair_limit
                                .fetch_add(1, Ordering::Relaxed);
                            return Err(OrchestratorError::FairLimitExceeded {
                                project_id: key.project_id.clone(),
                                retry_after_secs: self.config.retry_after_secs,
                            });
                        }
                        tokio::time::timeout(
                            self.config.queue_wait_timeout,
                            quota.sem.clone().acquire(priority),
                        )
                        .await
                        .map_err(|_| {
                            self.metrics
                                .rejected_fair_limit
                                .fetch_add(1, Ordering::Relaxed);
                            OrchestratorError::FairLimitExceeded {
                                project_id: key.project_id.clone(),
                                retry_after_secs: self.config.retry_after_secs,
                            }
                        })?
                        .map_err(|_| OrchestratorError::ShuttingDown)?
                    }
                };

                // 2. Acquire shared project pool slot within remaining timeout budget
                let remaining = self
                    .config
                    .queue_wait_timeout
                    .saturating_sub(wait_start.elapsed());
                let pool_permit = match self.project_sem.try_acquire(priority) {
                    Some(p) => p,
                    None => tokio::time::timeout(
                        remaining,
                        self.project_sem.clone().acquire(priority),
                    )
                    .await
                    .map_err(|_| {
                        self.metrics
                            .rejected_fair_limit
                            .fetch_add(1, Ordering::Relaxed);
                        OrchestratorError::QueueTimeout {
                            pool: "project",
                            waited_ms: wait_start.elapsed().as_millis() as u64,
                            retry_after_secs: self.config.retry_after_secs,
                        }
                    })?
                    .map_err(|_| OrchestratorError::ShuttingDown)?,
                };

                self.metrics
                    .record_queue_wait_us(wait_start.elapsed().as_micros() as u64);
                self.metrics.prj_inflight.fetch_add(1, Ordering::AcqRel);
                self.metrics.prj_total.fetch_add(1, Ordering::Relaxed);
                Ok(AdmissionPermit {
                    pool: PoolClass::Project,
                    _pool_permit: pool_permit,
                    _project_permit: Some(project_permit),
                    metrics: self.metrics.clone(),
                })
            }
        }
    }

    /// Garbage-collect idle per-project quota buckets that have no active or queued callers.
    pub fn prune_idle_projects(&self) {
        let cap = self.config.max_inflight_per_project.max(1);
        self.per_project.retain(|_, quota| {
            quota.sem.available_permits() < cap || quota.queued.load(Ordering::Acquire) > 0
        });
    }
}

#[inline]
fn default_priority_for_pool(pool: PoolClass) -> Priority {
    match pool {
        PoolClass::System => Priority::Critical,
        PoolClass::Project => Priority::Normal,
    }
}
