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
        self.acquire_with_priority_tracked(key, priority, None)
            .await
            .map(|(permit, _)| permit)
    }

    /// Reserve an admission slot while optionally tracking active queue residency on a per-initiator
    /// counter and returning `(permit, waited_us)` (`waited_us == 0` on the synchronous fast path).
    pub(crate) async fn acquire_with_priority_tracked(
        &self,
        key: &TenantKey,
        priority: Priority,
        initiator_queued: Option<&AtomicUsize>,
    ) -> Result<(AdmissionPermit, u64), OrchestratorError> {
        if self.shutting_down.load(Ordering::Acquire) {
            return Err(OrchestratorError::ShuttingDown);
        }

        // Fast synchronous reservation before any `.await`
        if let Some(permit) = self.try_reserve_sync_with_priority(key, priority) {
            return Ok((permit, 0));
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
                let _init_qguard = initiator_queued.map(|counter| {
                    counter.fetch_add(1, Ordering::AcqRel);
                    QueueGuard { counter }
                });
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

                let waited_us = wait_start.elapsed().as_micros() as u64;
                self.metrics.record_queue_wait_us(waited_us);
                self.metrics.sys_inflight.fetch_add(1, Ordering::AcqRel);
                self.metrics.sys_total.fetch_add(1, Ordering::Relaxed);
                Ok((
                    AdmissionPermit {
                        pool: PoolClass::System,
                        _pool_permit: pool_permit,
                        _project_permit: None,
                        metrics: self.metrics.clone(),
                    },
                    waited_us,
                ))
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
                        let _init_qguard = initiator_queued.map(|counter| {
                            counter.fetch_add(1, Ordering::AcqRel);
                            QueueGuard { counter }
                        });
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
                    None => {
                        let _init_qguard = initiator_queued.map(|counter| {
                            counter.fetch_add(1, Ordering::AcqRel);
                            QueueGuard { counter }
                        });
                        tokio::time::timeout(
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
                        .map_err(|_| OrchestratorError::ShuttingDown)?
                    }
                };

                let waited_us = wait_start.elapsed().as_micros() as u64;
                self.metrics.record_queue_wait_us(waited_us);
                self.metrics.prj_inflight.fetch_add(1, Ordering::AcqRel);
                self.metrics.prj_total.fetch_add(1, Ordering::Relaxed);
                Ok((
                    AdmissionPermit {
                        pool: PoolClass::Project,
                        _pool_permit: pool_permit,
                        _project_permit: Some(project_permit),
                        metrics: self.metrics.clone(),
                    },
                    waited_us,
                ))
            }
        }
    }

    /// Garbage-collect idle per-project quota buckets that have no active, queued, or in-flight
    /// callers holding an external strong reference under the shard write lock.
    pub fn prune_idle_projects(&self) {
        let cap = self.config.max_inflight_per_project.max(1);
        self.per_project.retain(|_, quota| {
            Arc::strong_count(quota) > 1
                || quota.sem.available_permits() < cap
                || quota.queued.load(Ordering::Acquire) > 0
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    fn project_key(id: &str) -> TenantKey {
        TenantKey::project(id, "main", 1)
    }

    #[test]
    fn prune_keeps_bucket_while_external_arc_held_and_enforces_cap_across_threads() {
        let admission = Arc::new(FairAdmission::new(
            FairAdmissionConfig {
                max_project_inflight: 4,
                max_inflight_per_project: 1,
                ..Default::default()
            },
            Arc::new(OrchestratorMetrics::default()),
        ));

        // 1. Sequential race window: bucket cloned from DashMap before acquiring semaphore/queued.
        let key_seq = project_key("seq-proj");
        let held = admission.quota_for_project(key_seq.quota_key());
        admission.prune_idle_projects();
        assert!(admission.per_project.contains_key("seq-proj"));
        assert!(Arc::ptr_eq(
            &held,
            &admission.quota_for_project(key_seq.quota_key())
        ));
        let sem_permit = held.sem.try_acquire(Priority::Normal).expect("first permit");
        assert!(
            admission.try_reserve_sync(&key_seq).is_none(),
            "cap=1 must not double after prune"
        );
        drop(sem_permit);
        drop(held);
        admission.prune_idle_projects();
        assert!(!admission.per_project.contains_key("seq-proj"));

        // 2. Two threads racing with prune under max_inflight_per_project = 1.
        let key_mt = project_key("mt-proj");
        let start = Arc::new(Barrier::new(3));
        let pruned = Arc::new(Barrier::new(3));

        let t1 = {
            let adm = admission.clone();
            let k = key_mt.clone();
            let b1 = start.clone();
            let b2 = pruned.clone();
            std::thread::spawn(move || {
                let q = adm.quota_for_project(k.quota_key());
                b1.wait();
                b2.wait();
                let p = q.sem.try_acquire(Priority::Normal);
                let got = p.is_some();
                (got, p, q)
            })
        };
        let t2 = {
            let adm = admission.clone();
            let k = key_mt.clone();
            let b1 = start.clone();
            let b2 = pruned.clone();
            std::thread::spawn(move || {
                b1.wait();
                b2.wait();
                let p = adm.try_reserve_sync(&k);
                let got = p.is_some();
                (got, p)
            })
        };

        // Main thread runs prune right while t1 holds an external Arc before try_acquire.
        start.wait();
        admission.prune_idle_projects();
        assert!(admission.per_project.contains_key("mt-proj"));
        pruned.wait();

        let (got1, p1, q1) = t1.join().unwrap();
        let (got2, p2) = t2.join().unwrap();
        assert_eq!(
            usize::from(got1) + usize::from(got2),
            1,
            "exactly one thread must acquire the single per-project slot"
        );
        drop(p1);
        drop(q1);
        drop(p2);
        admission.prune_idle_projects();
        assert!(!admission.per_project.contains_key("mt-proj"));
    }

    #[tokio::test]
    async fn prune_keeps_bucket_during_global_slot_wait_and_cleans_after_release() {
        let admission = Arc::new(FairAdmission::new(
            FairAdmissionConfig {
                max_project_inflight: 1,
                max_inflight_per_project: 1,
                queue_wait_timeout: Duration::from_secs(2),
                ..Default::default()
            },
            Arc::new(OrchestratorMetrics::default()),
        ));

        let blocker_key = project_key("blocker");
        let waiter_key = project_key("waiter");
        let blocker_permit = admission
            .try_reserve_sync(&blocker_key)
            .expect("blocker takes sole global slot");

        let waiter_task = {
            let adm = admission.clone();
            let k = waiter_key.clone();
            tokio::spawn(async move { adm.acquire(&k).await.unwrap() })
        };

        // Deterministically wait until waiter holds its per-project permit and awaits global slot.
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if let Some(q) = admission.per_project.get("waiter")
                    && q.sem.available_permits() == 0
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();

        admission.prune_idle_projects();
        assert!(admission.per_project.contains_key("blocker"));
        assert!(
            admission.per_project.contains_key("waiter"),
            "bucket awaiting global slot must not be pruned"
        );
        assert!(
            admission.try_reserve_sync(&waiter_key).is_none(),
            "second caller must not bypass max_inflight=1 while first awaits global slot"
        );

        // Release blocker -> waiter enters global slot; blocker can now be pruned, waiter stays.
        drop(blocker_permit);
        let waiter_permit = waiter_task.await.unwrap();
        admission.prune_idle_projects();
        assert!(!admission.per_project.contains_key("blocker"));
        assert!(admission.per_project.contains_key("waiter"));

        // Release waiter -> all idle buckets pruned cleanly.
        drop(waiter_permit);
        admission.prune_idle_projects();
        assert!(admission.per_project.is_empty());
    }
}
