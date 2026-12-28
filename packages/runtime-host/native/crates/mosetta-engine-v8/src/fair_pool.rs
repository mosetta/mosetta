//! Thread-safe adapter bridging [`crate::fair_queue::FairTurnQueue`] into the
//! V8 worker lane pool without sending any V8 or `!Send` handles across threads.
//!
//! Async continuations stay strictly on their owning V8 worker thread; the
//! cross-thread queue stores only `(lane, cont_id)` pinned to that exact lane.

use crate::fair_queue::{
    FairQueueConfig, FairQueueError, FairTurnQueue, LaneAffinity, LaneId, LaneQuery, RejectReason,
    TurnKind, TurnLease, TurnOutcome, TurnSpec, TurnTicket,
};
use mosetta_host_api::{EngineError, ExecutionLimits, InvocationGrant, Priority};
use parking_lot::Mutex;
use std::sync::Arc;
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;
use tokio::sync::Notify;

/// Resolve the trusted canonical project ID for fair CPU scheduling.
///
/// Prefers the root initiator propagated by the trusted host, then the host
/// quota key, then the grant's `project_id`. Never consults untrusted JS or
/// HTTP headers/domains/aliases.
pub(crate) fn fair_project_id(grant: &InvocationGrant) -> &str {
    grant
        .initiator_project_id()
        .or(grant.scope().quota.as_deref())
        .unwrap_or(&grant.spec().project_id)
}

/// Full isolate-compatibility key for co-scheduling on a locked project V8 lane:
/// billing tenant, isolate owner (`spec().project_id`), and isolate memory limits.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LaneCompatKey {
    pub(crate) fair_project: String,
    pub(crate) owner_project: String,
    pub(crate) heap_max_mb: usize,
    pub(crate) max_array_buffer_mb: usize,
}

impl LaneCompatKey {
    pub(crate) fn from_grant_and_limits(
        grant: &InvocationGrant,
        limits: &ExecutionLimits,
    ) -> Self {
        Self {
            fair_project: fair_project_id(grant).to_owned(),
            owner_project: grant.spec().project_id.clone(),
            heap_max_mb: limits.heap_max_mb,
            max_array_buffer_mb: limits.max_array_buffer_mb,
        }
    }
}

/// Ready-to-run work unit queued inside [`FairPool`].
///
/// `Continuation { lane, cont_id }` references a thread-local `AsyncEvent`
/// stored exclusively on `lane`, keeping `!Send` reservations and V8 state local.
pub(crate) enum FairTurn<P> {
    Invoke {
        compat: LaneCompatKey,
        item: Box<P>,
    },
    Continuation {
        lane: LaneId,
        cont_id: u64,
    },
}

#[derive(Debug)]
pub(crate) enum PoolEnqueueError {
    Closed,
    NoCompatibleLane,
    Rejected(RejectReason),
}

enum LaneState {
    /// Sleeping/open and available for immediate wakeup.
    Idle,
    /// Already notified for wakeup; prevents Notify coalescing from starving
    /// other `Idle` lanes during a burst of arrivals on the same preferred lane.
    Waking,
    /// Actively executing/holding invocations compatible with this exact key.
    Locked(LaneCompatKey),
}

impl LaneState {
    fn is_idle(&self) -> bool {
        matches!(self, Self::Idle)
    }

    fn is_waking(&self) -> bool {
        matches!(self, Self::Waking)
    }

    fn is_locked_to(&self, key: &LaneCompatKey) -> bool {
        matches!(self, Self::Locked(k) if k == key)
    }
}

struct PoolInner<P> {
    queue: FairTurnQueue<FairTurn<P>>,
    closed: bool,
    lane_state: Vec<LaneState>,
}

impl<P> PoolInner<P> {
    /// Claim an `Idle` lane that actually has eligible work (`shared` or its own `Pinned`).
    /// Never wakes an `Idle` lane when only foreign `Pinned` turns remain queued.
    fn pick_idle_to_wake(
        &mut self,
        lane_start: usize,
        exclude_local: Option<usize>,
    ) -> Option<usize> {
        let has_shared = self.queue.has_shared();
        let local = self.lane_state.iter().enumerate().position(|(idx, state)| {
            exclude_local != Some(idx)
                && state.is_idle()
                && (has_shared || self.queue.has_pinned_for_lane(lane_start + idx))
        })?;
        self.lane_state[local] = LaneState::Waking;
        Some(local)
    }
}

/// Shared fair-scheduling pool serving the fixed project-lane partition.
pub(crate) struct FairPool<P> {
    epoch: Instant,
    lane_start: usize,
    inner: Mutex<PoolInner<P>>,
    notifies: Vec<Arc<Notify>>,
    #[cfg(test)]
    wake_counts: Vec<AtomicU64>,
}

impl<P> FairPool<P> {
    pub(crate) fn new(
        lane_start: usize,
        lane_count: usize,
        config: FairQueueConfig,
    ) -> Result<Self, EngineError> {
        let queue = FairTurnQueue::new(config).map_err(|e| {
            EngineError::EngineUnavailable(format!("invalid fair queue config: {e}"))
        })?;
        let notifies = (0..lane_count).map(|_| Arc::new(Notify::new())).collect();
        let lane_state = (0..lane_count).map(|_| LaneState::Idle).collect();
        #[cfg(test)]
        let wake_counts = (0..lane_count).map(|_| AtomicU64::new(0)).collect();
        Ok(Self {
            epoch: Instant::now(),
            lane_start,
            inner: Mutex::new(PoolInner {
                queue,
                closed: false,
                lane_state,
            }),
            notifies,
            #[cfg(test)]
            wake_counts,
        })
    }

    #[inline]
    pub(crate) fn now_us(&self) -> u64 {
        Instant::now()
            .saturating_duration_since(self.epoch)
            .as_micros()
            .min(u128::from(u64::MAX - 1)) as u64
    }

    #[inline]
    fn deadline_us(&self, deadline: Instant) -> u64 {
        deadline
            .saturating_duration_since(self.epoch)
            .as_micros()
            .min(u128::from(u64::MAX)) as u64
    }

    #[inline]
    fn local_idx(&self, lane: LaneId) -> usize {
        lane - self.lane_start
    }

    #[inline]
    fn notify_local(&self, local: usize) {
        #[cfg(test)]
        self.wake_counts[local].fetch_add(1, Ordering::Relaxed);
        self.notifies[local].notify_one();
    }

    pub(crate) fn lane_notify(&self, lane: LaneId) -> Arc<Notify> {
        self.notifies[self.local_idx(lane)].clone()
    }

    pub(crate) fn set_project_weight(
        &self,
        project_id: &str,
        weight: u32,
    ) -> Result<(), FairQueueError> {
        self.inner
            .lock()
            .queue
            .set_project_weight(project_id, weight)
    }

    pub(crate) fn reset_project_weight(&self, project_id: &str) {
        self.inner.lock().queue.reset_project_weight(project_id);
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn enqueue_invoke(
        &self,
        compat: LaneCompatKey,
        priority: Priority,
        preferred_lane: LaneId,
        deadline: Instant,
        estimated_bytes: usize,
        nested_continuation: bool,
        item: Box<P>,
    ) -> Result<TurnTicket, PoolEnqueueError> {
        let now_us = self.now_us();
        let deadline_us = self.deadline_us(deadline);
        let mut guard = self.inner.lock();
        if guard.closed {
            return Err(PoolEnqueueError::Closed);
        }

        let mut claimed_idle: Option<usize> = None;
        let (kind, prio, affinity, wake_local) = if nested_continuation {
            // Prefer an Idle lane first so nested calls never risk stalling behind a
            // locked lane changing owners; otherwise require an exact compatibility match
            // (fair_project + owner_project + heap_max_mb + max_array_buffer_mb). Never
            // wait behind an unreserved Waking lane. Both branches enqueue as
            // (Continuation, P0, Pinned(lane)) so the reserved lane serves the promised
            // child atomically ahead of any foreign shared P0/aged turn and uses the
            // dedicated Continuation quota.
            if let Some(local) = guard.lane_state.iter().position(LaneState::is_idle) {
                guard.lane_state[local] = LaneState::Waking;
                claimed_idle = Some(local);
                let lane = self.lane_start + local;
                (
                    TurnKind::Continuation,
                    0u8,
                    LaneAffinity::Pinned(lane),
                    Some(local),
                )
            } else if let Some(local) = guard
                .lane_state
                .iter()
                .position(|s| s.is_locked_to(&compat))
            {
                let lane = self.lane_start + local;
                (
                    TurnKind::Continuation,
                    0u8,
                    LaneAffinity::Pinned(lane),
                    Some(local),
                )
            } else {
                return Err(PoolEnqueueError::NoCompatibleLane);
            }
        } else {
            let pref_local = self.local_idx(preferred_lane);
            // Claim an `Idle` lane immediately (`Idle -> Waking`) so consecutive
            // arrivals in a burst fan out across all idle lanes instead of
            // coalescing permits onto `preferred_lane`. Do not spuriously wake
            // lanes locked to incompatible keys — the first lane to open will
            // see `has_shared()` and claim the queued turn immediately.
            let wake = if guard.lane_state[pref_local].is_idle() {
                guard.lane_state[pref_local] = LaneState::Waking;
                claimed_idle = Some(pref_local);
                Some(pref_local)
            } else if let Some(local) = guard.lane_state.iter().position(LaneState::is_idle) {
                guard.lane_state[local] = LaneState::Waking;
                claimed_idle = Some(local);
                Some(local)
            } else {
                guard
                    .lane_state
                    .iter()
                    .position(|s| s.is_locked_to(&compat))
                    .or_else(|| guard.lane_state.iter().position(LaneState::is_waking))
            };
            (
                TurnKind::New,
                priority.lane_index() as u8,
                LaneAffinity::Preferred(preferred_lane),
                wake,
            )
        };

        let fair_project = compat.fair_project.clone();
        let spec = TurnSpec {
            project_id: &fair_project,
            kind,
            priority: prio,
            affinity,
            deadline_us,
            estimated_bytes,
            estimated_cpu_us: None,
            invocation_id: None,
        };
        let turn = FairTurn::Invoke { compat, item };
        match guard.queue.enqueue(spec, turn, now_us) {
            Ok(ticket) => {
                drop(guard);
                if let Some(local) = wake_local {
                    self.notify_local(local);
                }
                Ok(ticket)
            }
            Err(err) => {
                if let Some(local) = claimed_idle {
                    guard.lane_state[local] = LaneState::Idle;
                }
                Err(PoolEnqueueError::Rejected(err.reason))
            }
        }
    }

    pub(crate) fn enqueue_continuation(
        &self,
        lane: LaneId,
        fair_project: &str,
        invocation_id: u64,
        priority: Priority,
        deadline: Instant,
        cont_id: u64,
    ) -> Result<(), PoolEnqueueError> {
        let now_us = self.now_us();
        let deadline_us = self.deadline_us(deadline).max(now_us.saturating_add(1));
        let mut spec = TurnSpec::continuation(fair_project, lane, invocation_id, deadline_us);
        spec.priority = priority.lane_index() as u8;
        let local = self.local_idx(lane);
        let mut guard = self.inner.lock();
        if guard.closed {
            return Err(PoolEnqueueError::Closed);
        }
        match guard
            .queue
            .enqueue(spec, FairTurn::Continuation { lane, cont_id }, now_us)
        {
            Ok(_) => {
                if guard.lane_state[local].is_idle() {
                    guard.lane_state[local] = LaneState::Waking;
                }
                drop(guard);
                self.notify_local(local);
                Ok(())
            }
            Err(err) => Err(PoolEnqueueError::Rejected(err.reason)),
        }
    }

    pub(crate) fn pop_for_lane<'a>(
        &'a self,
        lane: LaneId,
        locked: Option<&LaneCompatKey>,
        warm_project: Option<&str>,
        pinned_only: bool,
        expired: &mut Vec<FairTurn<P>>,
    ) -> Option<(FairTurn<P>, LeaseGuard<'a, P>)> {
        let now_us = self.now_us();
        let local = self.local_idx(lane);
        let mut guard = self.inner.lock();
        if let Some(key) = locked
            && !guard.lane_state[local].is_locked_to(key)
        {
            guard.lane_state[local] = LaneState::Locked(key.clone());
        }

        let mut query = match locked {
            Some(key) => LaneQuery::locked(lane, &key.fair_project),
            None => LaneQuery::open(lane),
        };
        if let Some(w) = warm_project {
            query = query.with_warm_project(w);
        }
        if pinned_only {
            query = query.only_pinned();
        }
        let dispatched = match guard.queue.pop_for_lane_if(query, now_us, expired, |t| {
            match (locked, t) {
                (Some(locked_key), FairTurn::Invoke { compat, .. }) => compat == locked_key,
                _ => true,
            }
        }) {
            Some(d) => d,
            None => {
                if locked.is_none() {
                    guard.lane_state[local] = LaneState::Idle;
                }
                return None;
            }
        };

        if locked.is_none()
            && let FairTurn::Invoke { compat, .. } = &dispatched.item
        {
            guard.lane_state[local] = LaneState::Locked(compat.clone());
        }

        // Proactively wake another `Idle` lane only if it actually has eligible work
        // (`shared` or its own `Pinned`), never on foreign `Pinned` turns.
        let wake_other = guard.pick_idle_to_wake(self.lane_start, Some(local));
        drop(guard);
        if let Some(other) = wake_other {
            self.notify_local(other);
        }

        Some((
            dispatched.item,
            LeaseGuard {
                pool: self,
                lease: Some(dispatched.lease),
                cpu_us: 0,
            },
        ))
    }

    /// Mark `lane` open (`Idle`) when its active set becomes empty inside the worker loop,
    /// unless a turn is already `Pinned` to this lane (keep it `Waking` so no other caller
    /// treats the lane as unreserved `Idle` before the pinned child starts).
    pub(crate) fn set_lane_open(&self, lane: LaneId) {
        let local = self.local_idx(lane);
        let mut guard = self.inner.lock();
        if guard.queue.has_pinned_for_lane(lane) {
            guard.lane_state[local] = LaneState::Waking;
        } else if !guard.lane_state[local].is_waking() {
            guard.lane_state[local] = LaneState::Idle;
        }
    }

    pub(crate) fn set_lane_locked(&self, lane: LaneId, key: LaneCompatKey) {
        let local = self.local_idx(lane);
        let mut guard = self.inner.lock();
        if !guard.lane_state[local].is_locked_to(&key) {
            guard.lane_state[local] = LaneState::Locked(key);
        }
    }

    /// Atomically check before sleeping in `select!` whether `lane` can enter `Idle`.
    ///
    /// Returns `true` if the lane has no eligible work and transitioned to `Idle`
    /// (safe to sleep on `Notify`), or `false` if eligible `shared` or self-`Pinned`
    /// work is already present (caller must `continue` directly without sleeping).
    /// Foreign `Pinned` turns on other lanes do NOT prevent sleeping.
    pub(crate) fn prepare_sleep(&self, lane: LaneId) -> bool {
        let local = self.local_idx(lane);
        let mut guard = self.inner.lock();
        if !guard.closed && guard.queue.has_work_for_open_lane(lane) {
            guard.lane_state[local] = LaneState::Waking;
            false
        } else {
            guard.lane_state[local] = LaneState::Idle;
            true
        }
    }

    pub(crate) fn cancel_turn(&self, ticket: TurnTicket) -> Option<FairTurn<P>> {
        let now_us = self.now_us();
        let mut wake_local = None;
        let removed = {
            let mut guard = self.inner.lock();
            let removed = guard.queue.cancel_turn(ticket, now_us);
            if removed.is_some()
                && let Some(lane) = ticket.pinned_lane()
            {
                let local = self.local_idx(lane);
                if guard.lane_state[local].is_waking() && !guard.queue.has_pinned_for_lane(lane) {
                    if guard.queue.has_shared() {
                        wake_local = Some(local);
                    } else {
                        guard.lane_state[local] = LaneState::Idle;
                    }
                }
            }
            removed
        };
        if let Some(local) = wake_local {
            self.notify_local(local);
        }
        removed
    }

    pub(crate) fn cancel_invocation(
        &self,
        lane: LaneId,
        fair_project: &str,
        invocation_id: u64,
        removed: &mut Vec<FairTurn<P>>,
    ) {
        let now_us = self.now_us();
        self.inner
            .lock()
            .queue
            .cancel_invocation(fair_project, lane, invocation_id, now_us, removed);
    }

    pub(crate) fn charge_unleased_cpu(&self, fair_project: &str, cpu_us: u64) {
        if cpu_us == 0 {
            return;
        }
        let now_us = self.now_us();
        self.inner
            .lock()
            .queue
            .charge_unleased_cpu(fair_project, cpu_us, now_us);
    }

    pub(crate) fn abort_lane(
        &self,
        lane: LaneId,
        actual_cpu_us: u64,
        dropped_pinned: &mut Vec<FairTurn<P>>,
    ) {
        let now_us = self.now_us();
        let local = self.local_idx(lane);
        let mut guard = self.inner.lock();
        guard.lane_state[local] = LaneState::Idle;
        guard
            .queue
            .abort_lane(lane, actual_cpu_us, now_us, dropped_pinned);
    }

    pub(crate) fn shutdown(&self) -> Vec<FairTurn<P>> {
        let now_us = self.now_us();
        let mut drained = Vec::new();
        {
            let mut guard = self.inner.lock();
            guard.closed = true;
            guard.queue.drain_all(now_us, &mut drained);
        }
        for local in 0..self.notifies.len() {
            self.notify_local(local);
        }
        drained
    }

    fn settle(&self, lease: TurnLease, outcome: TurnOutcome) {
        let now_us = self.now_us();
        let wake_open = {
            let mut guard = self.inner.lock();
            guard.queue.settle(lease, outcome, now_us);
            guard.pick_idle_to_wake(self.lane_start, None)
        };
        if let Some(local) = wake_open {
            self.notify_local(local);
        }
    }
}

/// RAII guard guaranteeing every dispatched [`TurnLease`] is settled even on
/// early returns, errors, or panics — preventing leaked `reserved_vruntime`.
pub(crate) struct LeaseGuard<'a, P> {
    pool: &'a FairPool<P>,
    lease: Option<TurnLease>,
    cpu_us: u64,
}

impl<P> LeaseGuard<'_, P> {
    pub(crate) fn add_cpu(&mut self, cpu_us: u64) {
        self.cpu_us = self.cpu_us.saturating_add(cpu_us);
    }

    pub(crate) fn finish_ok(mut self) {
        if let Some(lease) = self.lease.take() {
            self.pool.settle(
                lease,
                TurnOutcome::Completed {
                    actual_cpu_us: self.cpu_us,
                },
            );
        }
    }

    pub(crate) fn finish_err(mut self) {
        if let Some(lease) = self.lease.take() {
            self.pool.settle(
                lease,
                TurnOutcome::Failed {
                    actual_cpu_us: self.cpu_us,
                },
            );
        }
    }

    pub(crate) fn finish_cancelled_before_run(mut self) {
        if let Some(lease) = self.lease.take() {
            let outcome = if self.cpu_us > 0 {
                TurnOutcome::Failed {
                    actual_cpu_us: self.cpu_us,
                }
            } else {
                TurnOutcome::CancelledBeforeRun
            };
            self.pool.settle(lease, outcome);
        }
    }
}

impl<P> Drop for LeaseGuard<'_, P> {
    fn drop(&mut self) {
        if let Some(lease) = self.lease.take() {
            let outcome = if self.cpu_us > 0 {
                TurnOutcome::Failed {
                    actual_cpu_us: self.cpu_us,
                }
            } else {
                TurnOutcome::CancelledBeforeRun
            };
            self.pool.settle(lease, outcome);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn compat(fair: &str, owner: &str, heap_mb: usize, ab_mb: usize) -> LaneCompatKey {
        LaneCompatKey {
            fair_project: fair.into(),
            owner_project: owner.into(),
            heap_max_mb: heap_mb,
            max_array_buffer_mb: ab_mb,
        }
    }

    #[test]
    fn foreign_pinned_turn_causes_zero_wakeups_or_spin_on_idle_lane() {
        let pool: FairPool<u32> = FairPool::new(1, 2, FairQueueConfig::default()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut expired = Vec::new();
        let key_a = compat("init-a", "owner-a", 64, 32);

        pool.enqueue_invoke(
            key_a.clone(),
            Priority::Normal,
            1,
            deadline,
            64,
            false,
            Box::new(1),
        )
        .unwrap();
        let (_, lease1) = pool
            .pop_for_lane(1, None, None, false, &mut expired)
            .expect("lane 1 gets invoke");
        pool.enqueue_continuation(1, "init-a", 1, Priority::Normal, deadline, 10)
            .unwrap();

        let wakes_before = pool.wake_counts[1].load(Ordering::Relaxed);
        assert!(
            pool.pop_for_lane(2, None, None, false, &mut expired)
                .is_none(),
            "lane 2 cannot steal lane 1's pinned continuation"
        );
        assert!(
            pool.prepare_sleep(2),
            "lane 2 must sleep cleanly with only foreign pinned turn queued"
        );
        pool.set_lane_open(2);
        assert!(
            pool.prepare_sleep(2),
            "repeated prepare_sleep must remain idle without spinning"
        );

        pool.enqueue_continuation(1, "init-a", 1, Priority::Normal, deadline, 11)
            .unwrap();
        lease1.finish_ok();
        let (_, lease_cont) = pool
            .pop_for_lane(1, Some(&key_a), None, false, &mut expired)
            .expect("lane 1 gets its pinned continuation");
        lease_cont.finish_ok();
        assert_eq!(
            pool.wake_counts[1].load(Ordering::Relaxed),
            wakes_before,
            "idle lane 2 must receive zero spurious wakeups from foreign pinned turns"
        );

        pool.enqueue_invoke(
            compat("init-b", "owner-b", 64, 32),
            Priority::Normal,
            1,
            deadline,
            64,
            false,
            Box::new(2),
        )
        .unwrap();
        assert_eq!(
            pool.wake_counts[1].load(Ordering::Relaxed),
            wakes_before + 1,
            "new shared invocation must wake idle lane 2 immediately"
        );
        let (turn2, lease2) = pool
            .pop_for_lane(2, None, None, false, &mut expired)
            .expect("lane 2 immediately pops the shared invocation");
        assert!(matches!(turn2, FairTurn::Invoke { item, .. } if *item == 2));
        lease2.finish_ok();
    }

    #[test]
    fn nested_prefers_idle_checks_full_compat_key_and_rejects_waking_without_reservation() {
        let pool: FairPool<u32> = FairPool::new(1, 2, FairQueueConfig::default()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut expired = Vec::new();
        let key_a = compat("shared-init", "owner-a", 64, 32);

        // Lock lane 1 on key_a; lane 2 is Idle.
        pool.enqueue_invoke(
            key_a.clone(),
            Priority::Normal,
            1,
            deadline,
            64,
            false,
            Box::new(10),
        )
        .unwrap();
        let (_, lease1) = pool
            .pop_for_lane(1, None, None, false, &mut expired)
            .expect("lane 1 pops key_a");

        // 1. Even for an identical compat key, a nested call prefers Idle lane 2 first.
        let wakes_lane2 = pool.wake_counts[1].load(Ordering::Relaxed);
        pool.enqueue_invoke(
            key_a.clone(),
            Priority::Normal,
            1,
            deadline,
            64,
            true,
            Box::new(20),
        )
        .unwrap();
        assert_eq!(pool.wake_counts[1].load(Ordering::Relaxed), wakes_lane2 + 1);
        // Lane 2 is now Waking (unreserved for other callers). A nested call with a different
        // owner or memory limit must NOT wait behind Waking lane 2 -> immediate NoCompatibleLane.
        assert!(matches!(
            pool.enqueue_invoke(
                compat("shared-init", "owner-b", 64, 32),
                Priority::Normal,
                1,
                deadline,
                64,
                true,
                Box::new(21),
            ),
            Err(PoolEnqueueError::NoCompatibleLane)
        ));
        assert!(matches!(
            pool.enqueue_invoke(
                compat("shared-init", "owner-a", 128, 32),
                Priority::Normal,
                1,
                deadline,
                64,
                true,
                Box::new(22),
            ),
            Err(PoolEnqueueError::NoCompatibleLane)
        ));
        assert!(matches!(
            pool.enqueue_invoke(
                compat("shared-init", "owner-a", 64, 16),
                Priority::Normal,
                1,
                deadline,
                64,
                true,
                Box::new(23),
            ),
            Err(PoolEnqueueError::NoCompatibleLane)
        ));

        // Drain lane 2's nested invoke, then lock lane 2 on a different owner ("owner-b").
        let (t20, l20) = pool
            .pop_for_lane(2, None, None, false, &mut expired)
            .expect("lane 2 pops nested 20");
        assert!(matches!(t20, FairTurn::Invoke { item, .. } if *item == 20));
        l20.finish_ok();
        pool.set_lane_locked(2, compat("shared-init", "owner-b", 64, 32));

        // 2. Now both lanes are Locked; a nested call matching key_a pins onto lane 1, while
        // a different heap limit is immediately rejected.
        pool.enqueue_invoke(
            key_a.clone(),
            Priority::Normal,
            2,
            deadline,
            64,
            true,
            Box::new(30),
        )
        .unwrap();
        let (t30, l30) = pool
            .pop_for_lane(1, Some(&key_a), None, false, &mut expired)
            .expect("lane 1 pops exact-match pinned nested");
        assert!(matches!(t30, FairTurn::Invoke { item, .. } if *item == 30));

        // 3. Regular (non-nested) shared invoke with same initiator but different heap limit
        // is NOT stolen by lane 1 while locked to key_a.
        pool.enqueue_invoke(
            compat("shared-init", "owner-a", 128, 32),
            Priority::Normal,
            1,
            deadline,
            64,
            false,
            Box::new(40),
        )
        .unwrap();
        assert!(
            pool.pop_for_lane(1, Some(&key_a), None, false, &mut expired)
                .is_none()
        );
        // Once lane 2 opens, it picks up item 40 cleanly.
        pool.set_lane_open(2);
        let (t40, l40) = pool
            .pop_for_lane(2, None, None, false, &mut expired)
            .expect("open lane 2 pops item 40");
        assert!(matches!(t40, FairTurn::Invoke { item, .. } if *item == 40));

        lease1.finish_ok();
        l30.finish_ok();
        l40.finish_ok();
    }

    #[test]
    fn nested_pinned_on_idle_and_unlocked_lane_beats_foreign_p0_uses_cont_quota_and_resets_on_cancel_expiry()
    {
        // Tight New cap = 2, Continuation cap = 2 to prove nested uses Continuation quota.
        let cfg = FairQueueConfig {
            max_queued_new: 2,
            max_queued_new_per_project: 2,
            max_queued_continuations: 4,
            max_queued_continuations_per_project: 2,
            ..FairQueueConfig::default()
        };
        let pool: FairPool<u32> = FairPool::new(1, 2, cfg).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut expired = Vec::new();
        let parent_key = compat("heavy-init", "owner-p", 64, 32);

        // Give heavy-init high vruntime so foreign P0 has much lower vruntime.
        pool.charge_unleased_cpu("heavy-init", 500_000);

        // Lock lane 1 on parent_key; fill New quota with two foreign P0 shared turns.
        pool.enqueue_invoke(
            parent_key.clone(),
            Priority::Normal,
            1,
            deadline,
            64,
            false,
            Box::new(1),
        )
        .unwrap();
        let (_, l1) = pool
            .pop_for_lane(1, None, None, false, &mut expired)
            .unwrap();
        // Saturate New cap (2) while lane 2 is still Idle? Enqueue on lane 1 locked so lane 2
        // stays Idle? First park lane 2 as Idle by keeping it open, or fill New after reserving.
        // Test A: Nested on Idle lane 2 reserves lane 2 as Pinned(2) + Continuation, then
        // foreign P0 with lower vruntime arrives in shared -> lane 2 MUST run nested child first!
        let nested_ticket = pool
            .enqueue_invoke(
                parent_key.clone(),
                Priority::Normal,
                1,
                deadline,
                64,
                true,
                Box::new(100),
            )
            .unwrap();
        // Fill BOTH New slots with lower-vruntime foreign P0 turns.
        pool.enqueue_invoke(
            compat("foreign-p0-a", "owner-f1", 64, 32),
            Priority::Critical,
            2,
            deadline,
            64,
            false,
            Box::new(200),
        )
        .unwrap();
        pool.enqueue_invoke(
            compat("foreign-p0-b", "owner-f2", 64, 32),
            Priority::Critical,
            2,
            deadline,
            64,
            false,
            Box::new(201),
        )
        .unwrap();
        // New quota is now completely full (2/2), yet a second nested call matching locked lane 1
        // STILL succeeds using Continuation quota!
        let locked_nested_ticket = pool
            .enqueue_invoke(
                parent_key.clone(),
                Priority::Normal,
                1,
                deadline,
                64,
                true,
                Box::new(101),
            )
            .unwrap();
        // Now Continuation quota is full (2/2) -> a 3rd nested call fails cleanly.
        assert!(matches!(
            pool.enqueue_invoke(
                parent_key.clone(),
                Priority::Normal,
                1,
                deadline,
                64,
                true,
                Box::new(102),
            ),
            Err(PoolEnqueueError::Rejected(RejectReason::ProjectQueueFull))
        ));

        // Open lane 2 MUST pop its promised nested child (100) ahead of lower-vruntime foreign P0!
        let (t_child, l_child) = pool
            .pop_for_lane(2, None, None, false, &mut expired)
            .expect("lane 2 must serve promised nested child first");
        assert!(matches!(t_child, FairTurn::Invoke { item, .. } if *item == 100));
        let _ = nested_ticket;
        l_child.finish_ok();
        pool.set_lane_open(2);

        // Test B: Locked lane 1 unlocks (`set_lane_open`) BEFORE its pinned child (101) starts.
        // Lane 1 stays reserved (`Waking`, not `Idle`) and pops pinned child (101) ahead of foreign P0!
        l1.finish_ok();
        pool.set_lane_open(1);
        assert!(
            !pool.prepare_sleep(1),
            "lane 1 with pinned child must not enter Idle sleep"
        );
        let (t_child1, l_child1) = pool
            .pop_for_lane(1, None, None, false, &mut expired)
            .expect("unlocked lane 1 must still serve its pinned child ahead of foreign P0");
        assert!(matches!(t_child1, FairTurn::Invoke { item, .. } if *item == 101));
        let _ = locked_nested_ticket;
        l_child1.finish_ok();
        pool.set_lane_open(1);

        // Drain the two foreign P0 turns now that both promised nested children finished,
        // and let lane 1 observe empty queue so both lanes return to Idle.
        for _ in 0..2 {
            let (_, lf) = pool
                .pop_for_lane(2, None, None, false, &mut expired)
                .unwrap();
            lf.finish_ok();
        }
        pool.set_lane_open(2);
        assert!(
            pool.pop_for_lane(1, None, None, false, &mut expired)
                .is_none()
        );

        // Test C: Cancel resets Waking reservation back to Idle when queue is empty, and wakes
        // lane when shared work is waiting.
        let t_cancel = pool
            .enqueue_invoke(
                parent_key.clone(),
                Priority::Normal,
                1,
                deadline,
                64,
                true,
                Box::new(300),
            )
            .unwrap();
        assert_eq!(t_cancel.pinned_lane(), Some(1));
        assert!(pool.cancel_turn(t_cancel).is_some());
        // Lane 1 must be Idle again: a new nested call immediately reserves lane 1.
        let t_after = pool
            .enqueue_invoke(
                parent_key.clone(),
                Priority::Normal,
                1,
                deadline,
                64,
                true,
                Box::new(301),
            )
            .unwrap();
        assert_eq!(t_after.pinned_lane(), Some(1));
        assert!(pool.cancel_turn(t_after).is_some());

        // Test D: Expiry on a reserved Idle->Waking lane purges the expired pinned child and
        // resets the lane cleanly to Idle.
        let short_deadline = Instant::now() + Duration::from_millis(5);
        let t_exp = pool
            .enqueue_invoke(
                parent_key.clone(),
                Priority::Normal,
                1,
                short_deadline,
                64,
                true,
                Box::new(400),
            )
            .unwrap();
        let exp_lane = t_exp.pinned_lane().expect("nested must be pinned");
        std::thread::sleep(Duration::from_millis(12));
        expired.clear();
        assert!(
            pool.pop_for_lane(exp_lane, None, None, false, &mut expired)
                .is_none()
        );
        assert_eq!(expired.len(), 1);
        assert!(
            pool.prepare_sleep(exp_lane),
            "expired pinned child must reset lane to Idle"
        );

        // Test E: Separate GlobalQueueFull check for nested Continuation quota:
        // two distinct projects hold 1 continuation each (below per_project=2), filling
        // global cap=2, so a 3rd project hits GlobalQueueFull and rolls lane 3 back to Idle.
        let global_cfg = FairQueueConfig {
            max_queued_continuations: 2,
            max_queued_continuations_per_project: 2,
            ..FairQueueConfig::default()
        };
        let gpool: FairPool<u32> = FairPool::new(1, 3, global_cfg).unwrap();
        let t_g1 = gpool
            .enqueue_invoke(
                parent_key,
                Priority::Normal,
                1,
                deadline,
                64,
                true,
                Box::new(500),
            )
            .unwrap();
        let t_g2 = gpool
            .enqueue_invoke(
                compat("other-init-1", "owner-o1", 64, 32),
                Priority::Normal,
                2,
                deadline,
                64,
                true,
                Box::new(501),
            )
            .unwrap();
        assert!(matches!(
            gpool.enqueue_invoke(
                compat("other-init-2", "owner-o2", 64, 32),
                Priority::Normal,
                3,
                deadline,
                64,
                true,
                Box::new(502),
            ),
            Err(PoolEnqueueError::Rejected(RejectReason::GlobalQueueFull))
        ));
        assert!(
            gpool.prepare_sleep(3),
            "rejected nested enqueue must roll lane 3 back to Idle"
        );
        assert!(gpool.cancel_turn(t_g1).is_some());
        assert!(gpool.cancel_turn(t_g2).is_some());
    }
}
