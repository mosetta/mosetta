use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

/// Soft scheduling priority across SQL, Orchestrator admission, and V8 `await` wakeups.
///
/// Strictly **no CPU pinning** is used anywhere: all OS cores remain available to the OS
/// scheduler and Tokio work-stealing runtime while priority queues with anti-starvation aging
/// ensure `P0 > P1 > P2` under contention.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Default,
)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    /// `P0` — cluster SQL from neighbor nodes, `auth`/`registry`, `sys:*`, managed handoff.
    Critical = 0,
    /// `P1` — regular user HTTP traffic, SSR, `ServerAction`.
    #[default]
    Normal = 1,
    /// `P2` — `ctx.waitUntil`, DR backup, operator GC, cache warming.
    Background = 2,
}

impl Priority {
    #[inline]
    pub const fn lane_index(self) -> usize {
        self as usize
    }

    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Critical => "p0",
            Self::Normal => "p1",
            Self::Background => "p2",
        }
    }
}

/// Anti-starvation aging thresholds for [`AgingPriorityQueue`] and [`PrioritySemaphore`].
///
/// A queued `Normal` item is promoted to effective `P0` after waiting `promote_normal_after`.
/// A queued `Background` item is promoted to effective `P1` after `promote_background_after`,
/// and to effective `P0` after `promote_background_after + promote_normal_after`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgingConfig {
    pub promote_normal_after: Duration,
    pub promote_background_after: Duration,
}

impl Default for AgingConfig {
    fn default() -> Self {
        Self {
            promote_normal_after: Duration::from_millis(100),
            promote_background_after: Duration::from_millis(250),
        }
    }
}

impl AgingConfig {
    #[inline]
    pub fn effective_rank(&self, base: Priority, waited: Duration) -> u8 {
        match base {
            Priority::Critical => 0,
            Priority::Normal => {
                if waited >= self.promote_normal_after {
                    0
                } else {
                    1
                }
            }
            Priority::Background => {
                let to_critical = self
                    .promote_background_after
                    .saturating_add(self.promote_normal_after);
                if waited >= to_critical {
                    0
                } else if waited >= self.promote_background_after {
                    1
                } else {
                    2
                }
            }
        }
    }
}

/// Envelope stored in [`AgingPriorityQueue`] preserving enqueue timestamp and monotonic sequence.
#[derive(Debug)]
pub struct QueuedItem<T> {
    pub item: T,
    pub priority: Priority,
    pub enqueued_at: Instant,
    pub seq: u64,
}

/// Three-lane priority queue (`P0 > P1 > P2`) with `O(1)` push/pop and anti-starvation aging.
#[derive(Debug)]
pub struct AgingPriorityQueue<T> {
    lanes: [VecDeque<QueuedItem<T>>; 3],
    next_seq: u64,
    aging: AgingConfig,
}

impl<T> AgingPriorityQueue<T> {
    pub fn new(aging: AgingConfig) -> Self {
        Self {
            lanes: [VecDeque::new(), VecDeque::new(), VecDeque::new()],
            next_seq: 1,
            aging,
        }
    }

    pub fn aging(&self) -> AgingConfig {
        self.aging
    }

    pub fn current_seq(&self) -> u64 {
        self.next_seq
    }

    pub fn len(&self) -> usize {
        self.lanes[0].len() + self.lanes[1].len() + self.lanes[2].len()
    }

    pub fn is_empty(&self) -> bool {
        self.lanes[0].is_empty() && self.lanes[1].is_empty() && self.lanes[2].is_empty()
    }

    pub fn len_by_priority(&self, priority: Priority) -> usize {
        self.lanes[priority.lane_index()].len()
    }

    pub fn push(&mut self, priority: Priority, item: T) -> u64 {
        self.push_at(priority, item, Instant::now())
    }

    pub fn push_at(&mut self, priority: Priority, item: T, now: Instant) -> u64 {
        let seq = self.next_seq;
        self.next_seq = self.next_seq.wrapping_add(1).max(1);
        self.lanes[priority.lane_index()].push_back(QueuedItem {
            item,
            priority,
            enqueued_at: now,
            seq,
        });
        seq
    }

    /// Pop the item with the highest effective priority at `Instant::now()`.
    pub fn pop(&mut self) -> Option<QueuedItem<T>> {
        self.pop_at(Instant::now())
    }

    /// Pop the item with the highest effective priority at timestamp `now`.
    pub fn pop_at(&mut self, now: Instant) -> Option<QueuedItem<T>> {
        let mut best_lane: Option<(usize, u8, Instant, u64)> = None;
        for (idx, lane) in self.lanes.iter().enumerate() {
            let Some(front) = lane.front() else {
                continue;
            };
            let waited = now.saturating_duration_since(front.enqueued_at);
            let rank = self.aging.effective_rank(front.priority, waited);
            let candidate = (idx, rank, front.enqueued_at, front.seq);
            let better = match best_lane {
                None => true,
                Some((_, b_rank, b_enq, b_seq)) => {
                    (rank, front.enqueued_at, front.seq) < (b_rank, b_enq, b_seq)
                }
            };
            if better {
                best_lane = Some(candidate);
            }
        }
        let (lane_idx, _, _, _) = best_lane?;
        self.lanes[lane_idx].pop_front()
    }

    /// Pop the highest-effective-priority item whose sequence number is strictly less than `barrier_seq`.
    pub fn pop_before_seq(&mut self, barrier_seq: u64, now: Instant) -> Option<QueuedItem<T>> {
        let mut best_lane: Option<(usize, u8, Instant, u64)> = None;
        for (idx, lane) in self.lanes.iter().enumerate() {
            let Some(front) = lane.front() else {
                continue;
            };
            if front.seq >= barrier_seq {
                continue;
            }
            let waited = now.saturating_duration_since(front.enqueued_at);
            let rank = self.aging.effective_rank(front.priority, waited);
            let better = match best_lane {
                None => true,
                Some((_, b_rank, b_enq, b_seq)) => {
                    (rank, front.enqueued_at, front.seq) < (b_rank, b_enq, b_seq)
                }
            };
            if better {
                best_lane = Some((idx, rank, front.enqueued_at, front.seq));
            }
        }
        let (lane_idx, _, _, _) = best_lane?;
        self.lanes[lane_idx].pop_front()
    }

    /// Pop the highest-effective-priority item matching `pred` (checks earliest matching item in each lane).
    pub fn pop_matching<F>(&mut self, now: Instant, mut pred: F) -> Option<QueuedItem<T>>
    where
        F: FnMut(&T) -> bool,
    {
        let mut best: Option<(usize, usize, u8, Instant, u64)> = None;
        for (lane_idx, lane) in self.lanes.iter().enumerate() {
            let Some((pos, entry)) = lane.iter().enumerate().find(|(_, e)| pred(&e.item)) else {
                continue;
            };
            let waited = now.saturating_duration_since(entry.enqueued_at);
            let rank = self.aging.effective_rank(entry.priority, waited);
            let better = match best {
                None => true,
                Some((_, _, b_rank, b_enq, b_seq)) => {
                    (rank, entry.enqueued_at, entry.seq) < (b_rank, b_enq, b_seq)
                }
            };
            if better {
                best = Some((lane_idx, pos, rank, entry.enqueued_at, entry.seq));
            }
        }
        let (lane_idx, pos, _, _, _) = best?;
        self.lanes[lane_idx].remove(pos)
    }

    /// Check whether any currently queued item has already reached effective rank `0` (`Critical`).
    pub fn has_rank_zero_at(&self, now: Instant) -> bool {
        for lane in &self.lanes {
            if let Some(front) = lane.front() {
                let waited = now.saturating_duration_since(front.enqueued_at);
                if self.aging.effective_rank(front.priority, waited) == 0 {
                    return true;
                }
            }
        }
        false
    }

    /// Drain all queued items across all lanes in priority order.
    pub fn drain_all(&mut self) -> Vec<QueuedItem<T>> {
        let mut out = Vec::with_capacity(self.len());
        let now = Instant::now();
        while let Some(item) = self.pop_at(now) {
            out.push(item);
        }
        out
    }
}

/// Error returned when a [`PrioritySemaphore`] is closed while awaiting a permit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrioritySemaphoreClosed;

impl std::fmt::Display for PrioritySemaphoreClosed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "priority semaphore closed")
    }
}

impl std::error::Error for PrioritySemaphoreClosed {}

struct SemaphoreInner {
    available: usize,
    closed: bool,
    waiters: AgingPriorityQueue<oneshot::Sender<PriorityPermit>>,
}

/// Cancellation-safe async semaphore granting permits in `P0 > P1 > P2` order with anti-starvation aging.
pub struct PrioritySemaphore {
    max_permits: usize,
    inner: Mutex<SemaphoreInner>,
}

/// Owned RAII permit acquired from [`PrioritySemaphore`].
pub struct PriorityPermit {
    sem: Arc<PrioritySemaphore>,
}

impl Drop for PriorityPermit {
    fn drop(&mut self) {
        self.sem.release_one();
    }
}

impl std::fmt::Debug for PriorityPermit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PriorityPermit").finish_non_exhaustive()
    }
}

impl PrioritySemaphore {
    pub fn new(max_permits: usize, aging: AgingConfig) -> Arc<Self> {
        let cap = max_permits.max(1);
        Arc::new(Self {
            max_permits: cap,
            inner: Mutex::new(SemaphoreInner {
                available: cap,
                closed: false,
                waiters: AgingPriorityQueue::new(aging),
            }),
        })
    }

    pub fn max_permits(&self) -> usize {
        self.max_permits
    }

    pub fn available_permits(&self) -> usize {
        self.inner.lock().available
    }

    pub fn waiting_count(&self) -> usize {
        self.inner.lock().waiters.len()
    }

    pub fn close(&self) {
        let waiters = {
            let mut inner = self.inner.lock();
            inner.closed = true;
            inner.waiters.drain_all()
        };
        drop(waiters);
    }

    /// Synchronously try to acquire a permit if one is immediately available without jumping
    /// ahead of already-waiting higher-or-equal priority callers.
    pub fn try_acquire(self: &Arc<Self>, priority: Priority) -> Option<PriorityPermit> {
        let mut inner = self.inner.lock();
        if inner.closed || inner.available == 0 {
            return None;
        }
        if !inner.waiters.is_empty() {
            let now = Instant::now();
            if priority != Priority::Critical || inner.waiters.has_rank_zero_at(now) {
                return None;
            }
        }
        inner.available -= 1;
        Some(PriorityPermit { sem: self.clone() })
    }

    /// Acquire a permit asynchronously in `P0 > P1 > P2` order with anti-starvation aging.
    ///
    /// Fully cancellation-safe: dropping the returned future before completion never leaks a permit.
    pub async fn acquire(
        self: Arc<Self>,
        priority: Priority,
    ) -> Result<PriorityPermit, PrioritySemaphoreClosed> {
        let rx = {
            let mut inner = self.inner.lock();
            if inner.closed {
                return Err(PrioritySemaphoreClosed);
            }
            let can_take_now = inner.available > 0
                && (inner.waiters.is_empty()
                    || (priority == Priority::Critical
                        && !inner.waiters.has_rank_zero_at(Instant::now())));
            if can_take_now {
                inner.available -= 1;
                return Ok(PriorityPermit { sem: self.clone() });
            }
            let (tx, rx) = oneshot::channel();
            inner.waiters.push(priority, tx);
            rx
        };

        rx.await.map_err(|_| PrioritySemaphoreClosed)
    }

    fn release_one(self: &Arc<Self>) {
        loop {
            let next_waiter = {
                let mut inner = self.inner.lock();
                if inner.closed {
                    inner.available = (inner.available + 1).min(self.max_permits);
                    return;
                }
                let now = Instant::now();
                match inner.waiters.pop_at(now) {
                    Some(q) => Some(q.item),
                    None => {
                        inner.available = (inner.available + 1).min(self.max_permits);
                        return;
                    }
                }
            };

            if let Some(tx) = next_waiter {
                if tx.is_closed() {
                    // Waiter was cancelled before receiving the permit; keep searching.
                    continue;
                }
                // Construct permit without incrementing `available` (direct handoff).
                // If `send` fails because the receiver raced and dropped, `err_permit` drops
                // and calls `release_one` — to avoid recursion, disarm via `std::mem::forget`
                // and continue the loop.
                let permit = PriorityPermit { sem: self.clone() };
                match tx.send(permit) {
                    Ok(()) => return,
                    Err(returned_permit) => {
                        std::mem::forget(returned_permit);
                        continue;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_priority_order_and_anti_starvation_aging() {
        let aging = AgingConfig {
            promote_normal_after: Duration::from_millis(50),
            promote_background_after: Duration::from_millis(100),
        };
        let mut q = AgingPriorityQueue::new(aging);
        let t0 = Instant::now();

        q.push_at(Priority::Background, "bg-1", t0);
        q.push_at(Priority::Normal, "norm-1", t0);
        q.push_at(Priority::Critical, "crit-1", t0);

        // Fresh items: strict P0 > P1 > P2
        assert_eq!(q.pop_at(t0).unwrap().item, "crit-1");
        assert_eq!(q.pop_at(t0).unwrap().item, "norm-1");
        assert_eq!(q.pop_at(t0).unwrap().item, "bg-1");

        // Now enqueue a P2 item at t0 and a fresh P0 item at t0 + 200ms (past bg->p0 aging 150ms)
        q.push_at(Priority::Background, "bg-aged", t0);
        let t_later = t0 + Duration::from_millis(200);
        q.push_at(Priority::Critical, "crit-fresh", t_later);

        // Aged P2 now has effective rank 0 AND earlier enqueue time, so it does NOT starve!
        assert_eq!(q.pop_at(t_later).unwrap().item, "bg-aged");
        assert_eq!(q.pop_at(t_later).unwrap().item, "crit-fresh");
    }

    #[tokio::test]
    async fn priority_semaphore_orders_waiters_and_is_cancel_safe() {
        let sem = PrioritySemaphore::new(
            1,
            AgingConfig {
                promote_normal_after: Duration::from_secs(5),
                promote_background_after: Duration::from_secs(10),
            },
        );
        let hold = sem.try_acquire(Priority::Normal).expect("initial permit");

        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        let s_bg = sem.clone();
        let o_bg = order.clone();
        let t_bg = tokio::spawn(async move {
            let _p = s_bg.acquire(Priority::Background).await.unwrap();
            o_bg.lock().push("p2");
        });

        let s_norm = sem.clone();
        let o_norm = order.clone();
        let t_norm = tokio::spawn(async move {
            let _p = s_norm.acquire(Priority::Normal).await.unwrap();
            o_norm.lock().push("p1");
        });

        // A cancelled waiter must not leak the permit
        let s_cancel = sem.clone();
        let t_cancel = tokio::spawn(async move {
            let _ = tokio::time::timeout(
                Duration::from_millis(5),
                s_cancel.acquire(Priority::Critical),
            )
            .await;
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        t_cancel.await.unwrap();

        let s_crit = sem.clone();
        let o_crit = order.clone();
        let t_crit = tokio::spawn(async move {
            let _p = s_crit.acquire(Priority::Critical).await.unwrap();
            o_crit.lock().push("p0");
        });

        tokio::time::sleep(Duration::from_millis(15)).await;
        drop(hold);

        t_crit.await.unwrap();
        t_norm.await.unwrap();
        t_bg.await.unwrap();

        assert_eq!(*order.lock(), vec!["p0", "p1", "p2"]);
        assert_eq!(sem.available_permits(), 1);
    }
}
