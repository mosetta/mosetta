//! Compact weighted fair-queuing scheduler for ready-to-run V8 JavaScript turns.
//!
//! Pure Rust `std`, meant to live behind a mutex shared across V8 worker lanes:
//! - Three priority tiers (`0 = Critical > 1 = Normal > 2 = Background`) with
//!   anti-starvation aging (`promote_normal_after_us`, `promote_background_after_us`).
//! - Weighted virtual time (`effective = actual + reserved`, scale `2^32`)
//!   within each effective priority rank across a single per-project ledger.
//! - Pre-execution reservation (EWMA or hint) + exact post-execution reconciliation.
//! - Work-conserving across lanes with `Any`, soft `Preferred(lane)`, hard
//!   `Pinned(lane)`, and `locked_project` V8 isolate fair-drain semantics.
//! - Bounded positive-debt ledger (`idle_debt`) + cumulative `settled_vtime` so
//!   brief gaps (even 1 us) never erase debt while long idle gives zero credit.
//! - Strict FIFO within each `(project, priority)`, bounded queues/bytes/projects/
//!   weights, deadline expiry, cancellation/error/lane-abort cleanup, and rebasing.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fmt;
use std::sync::Arc;

pub const DEFAULT_WEIGHT: u32 = 1;
pub const MIN_WEIGHT: u32 = 1;
pub const MAX_WEIGHT: u32 = 10_000;

/// Fixed-point scale (`2^32`): `u64::MAX * 2^32 < 2^96 << u128::MAX`.
const VTIME_SCALE: u128 = 1u128 << 32;
const REBASE_THRESHOLD: u128 = 1u128 << 112;
const MAX_AFFINITY_SLACK_US: u64 = 2_000;
const PRIO_COUNT: usize = 3;

pub type LaneId = usize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(usize)]
pub enum TurnKind {
    New = 0,
    Continuation = 1,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LaneAffinity {
    #[cfg(test)]
    Any,
    Preferred(LaneId),
    Pinned(LaneId),
}

/// Host metadata for a ready JS turn. `project_id` must be the trusted canonical
/// initiator project ID (never a domain, route, header, or alias).
#[derive(Debug, Clone, Copy)]
pub struct TurnSpec<'a> {
    pub project_id: &'a str,
    pub kind: TurnKind,
    /// Priority tier (`0 = Critical`, `1 = Normal`, `2 = Background`).
    pub priority: u8,
    pub affinity: LaneAffinity,
    pub deadline_us: u64,
    pub estimated_bytes: usize,
    pub estimated_cpu_us: Option<u64>,
    pub invocation_id: Option<u64>,
}

impl<'a> TurnSpec<'a> {
    #[cfg(test)]
    pub fn new_turn(project_id: &'a str, deadline_us: u64) -> Self {
        Self {
            project_id,
            kind: TurnKind::New,
            priority: 1,
            affinity: LaneAffinity::Any,
            deadline_us,
            estimated_bytes: 0,
            estimated_cpu_us: None,
            invocation_id: None,
        }
    }

    pub fn continuation(
        project_id: &'a str,
        lane: LaneId,
        invocation_id: u64,
        deadline_us: u64,
    ) -> Self {
        Self {
            project_id,
            kind: TurnKind::Continuation,
            priority: 1,
            affinity: LaneAffinity::Pinned(lane),
            deadline_us,
            estimated_bytes: 0,
            estimated_cpu_us: None,
            invocation_id: Some(invocation_id),
        }
    }
}

/// Per-lane query matching V8 isolate tenant boundaries.
#[derive(Debug, Clone, Copy)]
pub struct LaneQuery<'a> {
    pub lane: LaneId,
    pub locked_project: Option<&'a str>,
    pub warm_project: Option<&'a str>,
    pub pinned_only: bool,
}

impl<'a> LaneQuery<'a> {
    pub fn open(lane: LaneId) -> Self {
        Self {
            lane,
            locked_project: None,
            warm_project: None,
            pinned_only: false,
        }
    }

    pub fn locked(lane: LaneId, project_id: &'a str) -> Self {
        Self {
            lane,
            locked_project: Some(project_id),
            warm_project: Some(project_id),
            pinned_only: false,
        }
    }

    pub fn with_warm_project(mut self, project_id: &'a str) -> Self {
        self.warm_project = Some(project_id);
        self
    }

    pub fn only_pinned(mut self) -> Self {
        self.pinned_only = true;
        self
    }
}

/// Bounded capacity, estimation, and aging settings for experimental fair scheduling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FairQueueConfig {
    pub max_queued_new: usize,
    pub max_queued_new_per_project: usize,
    pub max_queued_continuations: usize,
    pub max_queued_continuations_per_project: usize,
    pub max_total_bytes: usize,
    pub max_bytes_per_project: usize,
    pub max_active_projects: usize,
    pub max_idle_projects: usize,
    pub max_weight_overrides: usize,
    pub default_turn_estimate_us: u64,
    pub min_turn_estimate_us: u64,
    pub max_turn_estimate_us: u64,
    pub affinity_slack_us: u64,
    pub idle_debt_ttl_us: u64,
    pub max_idle_debt_us: u64,
    /// Aging threshold promoting queued `Normal` (`1`) turns to effective `Critical` (`0`).
    pub promote_normal_after_us: u64,
    /// Aging threshold promoting queued `Background` (`2`) turns to effective `Normal` (`1`).
    pub promote_background_after_us: u64,
}

impl Default for FairQueueConfig {
    fn default() -> Self {
        Self {
            max_queued_new: 512,
            max_queued_new_per_project: 32,
            max_queued_continuations: 512,
            max_queued_continuations_per_project: 64,
            max_total_bytes: 16 * 1024 * 1024,
            max_bytes_per_project: 2 * 1024 * 1024,
            max_active_projects: 512,
            max_idle_projects: 512,
            max_weight_overrides: 4096,
            default_turn_estimate_us: 2_000,
            min_turn_estimate_us: 100,
            max_turn_estimate_us: 500_000,
            affinity_slack_us: 0,
            idle_debt_ttl_us: 5_000_000,
            max_idle_debt_us: 2_000_000,
            promote_normal_after_us: 100_000,
            promote_background_after_us: 250_000,
        }
    }
}

impl FairQueueConfig {
    pub fn validate(&self) -> Result<(), FairQueueError> {
        let ok = self.max_queued_new >= 1
            && (1..=self.max_queued_new).contains(&self.max_queued_new_per_project)
            && self.max_queued_continuations_per_project <= self.max_queued_continuations
            && self.max_bytes_per_project <= self.max_total_bytes
            && self.max_active_projects >= 1
            && self.min_turn_estimate_us >= 1
            && self.max_turn_estimate_us >= self.min_turn_estimate_us
            && (self.min_turn_estimate_us..=self.max_turn_estimate_us)
                .contains(&self.default_turn_estimate_us)
            && self.affinity_slack_us <= MAX_AFFINITY_SLACK_US;
        ok.then_some(()).ok_or(FairQueueError::InvalidConfig)
    }

    #[inline]
    fn global_cap(&self, kind: TurnKind) -> usize {
        match kind {
            TurnKind::New => self.max_queued_new,
            TurnKind::Continuation => self.max_queued_continuations,
        }
    }

    #[inline]
    fn project_cap(&self, kind: TurnKind) -> usize {
        match kind {
            TurnKind::New => self.max_queued_new_per_project,
            TurnKind::Continuation => self.max_queued_continuations_per_project,
        }
    }

    #[inline]
    fn effective_rank(&self, base_prio: usize, enqueued_at_us: u64, now_us: u64, has_p0: bool) -> u8 {
        let waited = now_us.saturating_sub(enqueued_at_us);
        match base_prio {
            0 => 0,
            1 => u8::from(!(has_p0 && waited >= self.promote_normal_after_us)),
            _ => {
                let to_crit = self
                    .promote_background_after_us
                    .saturating_add(self.promote_normal_after_us);
                if has_p0 && waited >= to_crit {
                    0
                } else if waited >= self.promote_background_after_us {
                    1
                } else {
                    2
                }
            }
        }
    }
}

/// Validation error for fair-queue configuration or host weight updates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FairQueueError {
    InvalidConfig,
    InvalidProjectId,
    InvalidWeight(u32),
    WeightTableFull(usize),
}

impl fmt::Display for FairQueueError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfig => write!(f, "invalid fair queue config"),
            Self::InvalidProjectId => write!(f, "project_id must not be empty"),
            Self::InvalidWeight(w) => {
                write!(f, "invalid project weight {w}: expected {MIN_WEIGHT}..={MAX_WEIGHT}")
            }
            Self::WeightTableFull(max) => {
                write!(f, "project weight override table is full (max {max})")
            }
        }
    }
}

impl std::error::Error for FairQueueError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RejectReason {
    InvalidProjectId,
    Expired,
    ProjectQueueFull,
    GlobalQueueFull,
    ProjectMemoryLimit,
    GlobalMemoryLimit,
    ActiveProjectLimit,
}

#[derive(Debug, PartialEq, Eq)]
pub struct EnqueueError<T> {
    pub reason: RejectReason,
    pub item: T,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TurnTicket {
    seq: u64,
    slot: u32,
    generation: u64,
    prio: usize,
    pinned_lane: Option<LaneId>,
}

impl TurnTicket {
    #[inline]
    pub fn pinned_lane(&self) -> Option<LaneId> {
        self.pinned_lane
    }
}

/// Non-copy accounting token; return via [`FairTurnQueue::settle`] (or
/// [`FairTurnQueue::abort_lane`]) to refund reserved virtual time.
#[must_use = "TurnLease must be settled to refund reserved CPU"]
#[derive(Debug, PartialEq, Eq)]
pub struct TurnLease {
    id: u64,
    #[cfg(test)]
    pub estimated_cpu_us: u64,
}

#[derive(Debug)]
pub struct DispatchedTurn<T> {
    pub item: T,
    pub lease: TurnLease,
    #[cfg(test)]
    pub project_id: Arc<str>,
    #[cfg(test)]
    pub enqueued_at_us: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnOutcome {
    Completed { actual_cpu_us: u64 },
    Failed { actual_cpu_us: u64 },
    CancelledBeforeRun,
}

#[cfg(test)]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FairQueueStats {
    pub queued_new: usize,
    pub queued_continuations: usize,
    pub queued_bytes: usize,
    pub in_flight: usize,
    pub active_projects: usize,
    pub idle_debt_projects: usize,
    pub weight_overrides: usize,
    pub total_rebased: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct RunKey {
    effective_vruntime: u128,
    head_seq: u64,
    slot: u32,
}

#[derive(Debug)]
struct QueuedTurn<T> {
    seq: u64,
    kind: TurnKind,
    affinity: LaneAffinity,
    enqueued_at_us: u64,
    deadline_us: u64,
    bytes: usize,
    est_cpu_us: Option<u64>,
    inv_id: Option<u64>,
    item: T,
}

#[derive(Debug, Clone, Copy)]
struct ActiveLease {
    slot: u32,
    lane: LaneId,
    reserved_vruntime: u128,
}

#[derive(Debug, Clone, Copy)]
struct IdleDebt {
    actual_vruntime: u128,
    settled_vtime_at_idle: u128,
    ewma_cpu_us: u64,
    idle_since_us: u64,
    seq: u64,
}

#[derive(Debug)]
struct ProjectSlot<T> {
    project_id: Arc<str>,
    generation: u64,
    weight: u32,
    actual_vruntime: u128,
    reserved_vruntime: u128,
    ewma_cpu_us: u64,
    in_flight: usize,
    queued: [usize; 2],
    queued_bytes: usize,
    /// Per-priority (`0..3`) FIFO queues for `Any`/`Preferred` turns.
    shared: [VecDeque<QueuedTurn<T>>; PRIO_COUNT],
    /// Per-lane pinned FIFO queues, grouped by priority (`0..3`).
    pinned: Vec<(LaneId, [VecDeque<QueuedTurn<T>>; PRIO_COUNT])>,
    run_keys: [Option<RunKey>; PRIO_COUNT],
    oldest_keys: [Option<(u64, u32)>; PRIO_COUNT],
}

impl<T> ProjectSlot<T> {
    #[inline]
    fn effective_vruntime(&self) -> u128 {
        self.actual_vruntime.saturating_add(self.reserved_vruntime)
    }

    #[inline]
    fn is_idle(&self) -> bool {
        self.queued[0] == 0 && self.queued[1] == 0 && self.in_flight == 0
    }

    fn head_meta(&self, prio: usize) -> Option<(u64, u64)> {
        let mut best = self.shared[prio].front().map(|t| (t.seq, t.enqueued_at_us));
        for (_, qs) in &self.pinned {
            if let Some(f) = qs[prio].front() {
                best = Some(match best {
                    None => (f.seq, f.enqueued_at_us),
                    Some((s, e)) => (s.min(f.seq), e.min(f.enqueued_at_us)),
                });
            }
        }
        best
    }

    fn peek_prio_if<F>(
        &self,
        prio: usize,
        lane: LaneId,
        pinned_only: bool,
        accept_shared: &F,
    ) -> Option<(bool, &QueuedTurn<T>)>
    where
        F: Fn(&T) -> bool,
    {
        let p = self
            .pinned
            .iter()
            .find(|(l, _)| *l == lane)
            .and_then(|(_, qs)| qs[prio].front());
        if pinned_only {
            return p.map(|t| (true, t));
        }
        let s = self.shared[prio]
            .front()
            .filter(|t| accept_shared(&t.item));
        match (s, p) {
            (None, None) => None,
            (Some(s), None) => Some((false, s)),
            (None, Some(p)) => Some((true, p)),
            (Some(s), Some(p)) if p.seq < s.seq => Some((true, p)),
            (Some(s), Some(_)) => Some((false, s)),
        }
    }

    fn peek_selected(&self, prio: usize, lane: LaneId, from_pinned: bool) -> Option<&QueuedTurn<T>> {
        if from_pinned {
            self.pinned
                .iter()
                .find(|(l, _)| *l == lane)
                .and_then(|(_, qs)| qs[prio].front())
        } else {
            self.shared[prio].front()
        }
    }

    fn pop_selected(
        &mut self,
        prio: usize,
        lane: LaneId,
        from_pinned: bool,
    ) -> Option<QueuedTurn<T>> {
        let t = if from_pinned {
            let pos = self.pinned.iter().position(|(l, _)| *l == lane)?;
            let popped = self.pinned[pos].1[prio].pop_front()?;
            if self.pinned[pos].1.iter().all(VecDeque::is_empty) {
                self.pinned.swap_remove(pos);
            }
            popped
        } else {
            self.shared[prio].pop_front()?
        };
        self.queued[t.kind as usize] -= 1;
        self.queued_bytes = self.queued_bytes.saturating_sub(t.bytes);
        Some(t)
    }
}

pub struct FairTurnQueue<T> {
    config: FairQueueConfig,
    virtual_clock: u128,
    settled_vtime: u128,
    next_seq: u64,
    next_lease_id: u64,
    next_gen: u64,
    slots: Vec<Option<ProjectSlot<T>>>,
    free_slots: Vec<u32>,
    active_index: HashMap<Arc<str>, u32>,
    runnable: [BTreeSet<RunKey>; PRIO_COUNT],
    oldest_enqueued: [BTreeSet<(u64, u32)>; PRIO_COUNT],
    idle_debt: HashMap<Arc<str>, IdleDebt>,
    idle_evict: BTreeSet<(u128, u64, Arc<str>)>,
    weights: HashMap<Arc<str>, u32>,
    leases: HashMap<u64, ActiveLease>,
    queued: [usize; 2],
    shared_queued: usize,
    /// Per-lane pinned turn counts: `(lane, total_pinned, pinned_continuations)`.
    pinned_by_lane: Vec<(LaneId, usize, usize)>,
    queued_bytes: usize,
    total_rebased: u64,
}

impl<T> Default for FairTurnQueue<T> {
    fn default() -> Self {
        Self::new(FairQueueConfig::default()).expect("default config is valid")
    }
}

impl<T> FairTurnQueue<T> {
    pub fn new(config: FairQueueConfig) -> Result<Self, FairQueueError> {
        config.validate()?;
        Ok(Self {
            config,
            virtual_clock: 0,
            settled_vtime: 0,
            next_seq: 1,
            next_lease_id: 1,
            next_gen: 1,
            slots: Vec::new(),
            free_slots: Vec::new(),
            active_index: HashMap::new(),
            runnable: [BTreeSet::new(), BTreeSet::new(), BTreeSet::new()],
            oldest_enqueued: [BTreeSet::new(), BTreeSet::new(), BTreeSet::new()],
            idle_debt: HashMap::new(),
            idle_evict: BTreeSet::new(),
            weights: HashMap::new(),
            leases: HashMap::new(),
            queued: [0, 0],
            shared_queued: 0,
            pinned_by_lane: Vec::new(),
            queued_bytes: 0,
            total_rebased: 0,
        })
    }

    #[cfg(test)]
    pub fn stats(&self) -> FairQueueStats {
        FairQueueStats {
            queued_new: self.queued[0],
            queued_continuations: self.queued[1],
            queued_bytes: self.queued_bytes,
            in_flight: self.leases.len(),
            active_projects: self.active_index.len(),
            idle_debt_projects: self.idle_debt.len(),
            weight_overrides: self.weights.len(),
            total_rebased: self.total_rebased,
        }
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.queued[0] == 0 && self.queued[1] == 0
    }

    #[inline]
    pub fn has_shared(&self) -> bool {
        self.shared_queued > 0
    }

    #[inline]
    pub fn has_pinned_for_lane(&self, lane: LaneId) -> bool {
        self.pinned_by_lane
            .iter()
            .any(|&(l, count, _)| l == lane && count > 0)
    }

    #[inline]
    fn has_pinned_continuation_for_lane(&self, lane: LaneId) -> bool {
        self.pinned_by_lane
            .iter()
            .any(|&(l, _, cont)| l == lane && cont > 0)
    }

    /// True iff an open (unlocked) `lane` has at least one eligible queued turn
    /// (any `shared` turn, or a turn `Pinned` to `lane` itself).
    #[inline]
    pub fn has_work_for_open_lane(&self, lane: LaneId) -> bool {
        self.shared_queued > 0 || self.has_pinned_for_lane(lane)
    }

    #[inline]
    fn inc_pinned(&mut self, lane: LaneId, is_cont: bool) {
        let dc = usize::from(is_cont);
        if let Some((_, count, cont)) = self.pinned_by_lane.iter_mut().find(|(l, _, _)| *l == lane)
        {
            *count += 1;
            *cont += dc;
        } else {
            self.pinned_by_lane.push((lane, 1, dc));
        }
    }

    #[inline]
    fn dec_pinned(&mut self, lane: LaneId, removed_total: usize, removed_cont: usize) {
        if removed_total == 0 {
            return;
        }
        if let Some(pos) = self.pinned_by_lane.iter().position(|(l, _, _)| *l == lane) {
            let entry = &mut self.pinned_by_lane[pos];
            entry.1 = entry.1.saturating_sub(removed_total);
            entry.2 = entry.2.saturating_sub(removed_cont);
            if entry.1 == 0 {
                self.pinned_by_lane.swap_remove(pos);
            }
        }
    }

    fn project_weight(&self, project_id: &str) -> u32 {
        self.weights
            .get(project_id)
            .copied()
            .unwrap_or(DEFAULT_WEIGHT)
    }

    pub fn set_project_weight(
        &mut self,
        project_id: &str,
        weight: u32,
    ) -> Result<(), FairQueueError> {
        if project_id.is_empty() {
            return Err(FairQueueError::InvalidProjectId);
        }
        if !(MIN_WEIGHT..=MAX_WEIGHT).contains(&weight) {
            return Err(FairQueueError::InvalidWeight(weight));
        }
        if weight == DEFAULT_WEIGHT {
            self.weights.remove(project_id);
        } else if let Some(w) = self.weights.get_mut(project_id) {
            *w = weight;
        } else {
            if self.weights.len() >= self.config.max_weight_overrides {
                return Err(FairQueueError::WeightTableFull(
                    self.config.max_weight_overrides,
                ));
            }
            let key = self
                .active_index
                .get_key_value(project_id)
                .map(|(k, _)| k.clone())
                .unwrap_or_else(|| Arc::from(project_id));
            self.weights.insert(key, weight);
        }
        if let Some(&idx) = self.active_index.get(project_id)
            && let Some(p) = self.slots[idx as usize].as_mut()
        {
            p.weight = weight;
        }
        Ok(())
    }

    pub fn reset_project_weight(&mut self, project_id: &str) {
        let _ = self.set_project_weight(project_id, DEFAULT_WEIGHT);
    }

    pub fn enqueue(
        &mut self,
        spec: TurnSpec<'_>,
        item: T,
        now_us: u64,
    ) -> Result<TurnTicket, EnqueueError<T>> {
        let (existing, next_bytes) = match self.check_admission(&spec, now_us) {
            Ok(v) => v,
            Err(reason) => return Err(EnqueueError { reason, item }),
        };
        let slot_idx = match existing {
            Some(idx) => idx,
            None => self.activate_project(spec.project_id, now_us),
        };
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        let prio = usize::from(spec.priority).min(PRIO_COUNT - 1);
        let pinned_lane = match spec.affinity {
            LaneAffinity::Pinned(l) => Some(l),
            #[cfg(test)]
            LaneAffinity::Any => None,
            LaneAffinity::Preferred(_) => None,
        };
        let kind_idx = spec.kind as usize;
        let turn = QueuedTurn {
            seq,
            kind: spec.kind,
            affinity: spec.affinity,
            enqueued_at_us: now_us,
            deadline_us: spec.deadline_us,
            bytes: spec.estimated_bytes,
            est_cpu_us: spec.estimated_cpu_us,
            inv_id: spec.invocation_id,
            item,
        };
        let p = self.slots[slot_idx as usize].as_mut().expect("slot");
        match pinned_lane {
            Some(lane) => {
                if let Some((_, qs)) = p.pinned.iter_mut().find(|(l, _)| *l == lane) {
                    qs[prio].push_back(turn);
                } else {
                    let mut qs = [VecDeque::new(), VecDeque::new(), VecDeque::new()];
                    qs[prio].push_back(turn);
                    p.pinned.push((lane, qs));
                }
            }
            None => p.shared[prio].push_back(turn),
        }
        p.queued[kind_idx] += 1;
        p.queued_bytes += spec.estimated_bytes;
        let generation = p.generation;

        self.queued[kind_idx] += 1;
        match pinned_lane {
            Some(lane) => self.inc_pinned(lane, spec.kind == TurnKind::Continuation),
            None => self.shared_queued += 1,
        }
        self.queued_bytes = next_bytes;
        self.sync_slot_keys(slot_idx);
        Ok(TurnTicket {
            seq,
            slot: slot_idx,
            generation,
            prio,
            pinned_lane,
        })
    }

    #[cfg(test)]
    pub fn pop_for_lane(
        &mut self,
        query: LaneQuery<'_>,
        now_us: u64,
        expired: &mut Vec<T>,
    ) -> Option<DispatchedTurn<T>> {
        self.pop_for_lane_if(query, now_us, expired, |_| true)
    }

    pub fn pop_for_lane_if<F>(
        &mut self,
        query: LaneQuery<'_>,
        now_us: u64,
        expired: &mut Vec<T>,
        accept_shared: F,
    ) -> Option<DispatchedTurn<T>>
    where
        F: Fn(&T) -> bool,
    {
        loop {
            // An open lane with turns already Pinned to it (e.g. a reserved nested child
            // from Idle->Waking or a pinned child whose parent just unlocked the lane)
            // must serve its own Pinned turns atomically before any foreign shared turn.
            let effective_query = if query.locked_project.is_none()
                && !query.pinned_only
                && self.has_pinned_continuation_for_lane(query.lane)
            {
                query.only_pinned()
            } else {
                query
            };
            let (slot_idx, prio, from_pinned, clock_floor) =
                self.pick_candidate(effective_query, now_us, &accept_shared)?;
            let is_expired = self.slots[slot_idx as usize]
                .as_ref()
                .expect("slot")
                .peek_selected(prio, query.lane, from_pinned)
                .is_some_and(|f| now_us >= f.deadline_us);
            if is_expired {
                self.purge_expired_heads(slot_idx, prio, query.lane, from_pinned, now_us, expired);
                continue;
            }
            if let Some(floor) = clock_floor {
                self.virtual_clock = self.virtual_clock.max(floor);
            }
            let (turn, reserved, _project_id, est) = {
                let p = self.slots[slot_idx as usize].as_mut().expect("slot");
                let turn = p.pop_selected(prio, query.lane, from_pinned).expect("peeked");
                let weight = p.weight.max(MIN_WEIGHT);
                let est = turn
                    .est_cpu_us
                    .unwrap_or(p.ewma_cpu_us)
                    .clamp(self.config.min_turn_estimate_us, self.config.max_turn_estimate_us);
                let reserved = scale_cpu(est, weight);
                p.reserved_vruntime = p.reserved_vruntime.saturating_add(reserved);
                p.in_flight += 1;
                #[cfg(test)]
                let pid = p.project_id.clone();
                #[cfg(not(test))]
                let pid = ();
                (turn, reserved, pid, est)
            };
            self.queued[turn.kind as usize] -= 1;
            if from_pinned {
                self.dec_pinned(query.lane, 1, usize::from(turn.kind == TurnKind::Continuation));
            } else {
                self.shared_queued -= 1;
            }
            self.queued_bytes = self.queued_bytes.saturating_sub(turn.bytes);
            #[cfg(not(test))]
            let _ = est;

            let id = self.next_lease_id;
            self.next_lease_id = self.next_lease_id.wrapping_add(1).max(1);
            self.leases.insert(
                id,
                ActiveLease {
                    slot: slot_idx,
                    lane: query.lane,
                    reserved_vruntime: reserved,
                },
            );
            self.sync_slot_keys(slot_idx);
            self.maybe_rebase();

            return Some(DispatchedTurn {
                item: turn.item,
                lease: TurnLease {
                    id,
                    #[cfg(test)]
                    estimated_cpu_us: est,
                },
                #[cfg(test)]
                project_id: _project_id,
                #[cfg(test)]
                enqueued_at_us: turn.enqueued_at_us,
            });
        }
    }

    pub fn settle(&mut self, lease: TurnLease, outcome: TurnOutcome, now_us: u64) -> bool {
        let Some(rec) = self.leases.remove(&lease.id) else {
            return false;
        };
        let (actual_cpu_us, update_ewma) = match outcome {
            TurnOutcome::Completed { actual_cpu_us } => (actual_cpu_us, true),
            TurnOutcome::Failed { actual_cpu_us } => (actual_cpu_us, actual_cpu_us > 0),
            TurnOutcome::CancelledBeforeRun => (0, false),
        };
        self.apply_settlement(rec, actual_cpu_us, update_ewma, now_us);
        true
    }

    /// Charge out-of-band CPU spent on a project's V8 context (e.g. `platform_pump`
    /// microtasks, `StreamCancelled` callbacks, or legacy fallback slices) without a `TurnLease`.
    pub fn charge_unleased_cpu(&mut self, project_id: &str, cpu_us: u64, now_us: u64) {
        if cpu_us == 0 || project_id.is_empty() {
            return;
        }
        let weight = self.project_weight(project_id);
        let dv = scale_cpu(cpu_us, weight);
        self.settled_vtime = self.settled_vtime.saturating_add(dv);
        if let Some(&idx) = self.active_index.get(project_id) {
            let p = self.slots[idx as usize].as_mut().expect("slot");
            p.actual_vruntime = p.actual_vruntime.saturating_add(dv);
            self.sync_slot_keys(idx);
            self.maybe_rebase();
            return;
        }
        // Charge fresh unleased CPU on top of at least `virtual_clock` even when the
        // project was evicted from `idle_debt` or carried an expired/lagging idle entry,
        // so stale debt can never forgive new CPU spend.
        let (pid, base_vr, ewma) = if let Some((k, d)) = self.idle_debt.remove_entry(project_id) {
            self.idle_evict.remove(&(d.actual_vruntime, d.seq, k.clone()));
            let base = if now_us.saturating_sub(d.idle_since_us) >= self.config.idle_debt_ttl_us {
                self.virtual_clock
            } else {
                d.actual_vruntime.max(self.virtual_clock)
            };
            (k, base, d.ewma_cpu_us)
        } else {
            let pid = self
                .weights
                .get_key_value(project_id)
                .map(|(k, _)| k.clone())
                .unwrap_or_else(|| Arc::from(project_id));
            (pid, self.virtual_clock, self.config.default_turn_estimate_us)
        };
        self.insert_idle_debt(pid, base_vr.saturating_add(dv), ewma, now_us);
    }

    pub fn cancel_turn(&mut self, ticket: TurnTicket, now_us: u64) -> Option<T> {
        let p = self.slots.get_mut(ticket.slot as usize)?.as_mut()?;
        if p.generation != ticket.generation {
            return None;
        }
        let t = if let Some(lane) = ticket.pinned_lane {
            let pos = p.pinned.iter().position(|(l, _)| *l == lane)?;
            let idx = p.pinned[pos].1[ticket.prio]
                .iter()
                .position(|x| x.seq == ticket.seq)?;
            let item = p.pinned[pos].1[ticket.prio].remove(idx)?;
            if p.pinned[pos].1.iter().all(VecDeque::is_empty) {
                p.pinned.swap_remove(pos);
            }
            item
        } else {
            let idx = p.shared[ticket.prio]
                .iter()
                .position(|x| x.seq == ticket.seq)?;
            p.shared[ticket.prio].remove(idx)?
        };
        p.queued[t.kind as usize] -= 1;
        p.queued_bytes = p.queued_bytes.saturating_sub(t.bytes);
        self.queued[t.kind as usize] -= 1;
        match ticket.pinned_lane {
            Some(lane) => self.dec_pinned(lane, 1, usize::from(t.kind == TurnKind::Continuation)),
            None => self.shared_queued -= 1,
        }
        self.queued_bytes = self.queued_bytes.saturating_sub(t.bytes);
        self.finish_slot_mutation(ticket.slot, now_us);
        Some(t.item)
    }

    /// Cancel queued `Pinned(lane)` turns tagged with `invocation_id` for `project_id`.
    /// Strictly scoped to `lane` so identical per-lane invocation IDs on other lanes
    /// are never affected.
    pub fn cancel_invocation(
        &mut self,
        project_id: &str,
        lane: LaneId,
        invocation_id: u64,
        now_us: u64,
        removed: &mut Vec<T>,
    ) -> usize {
        self.active_index.get(project_id).copied().map_or(0, |s| {
            self.retain_pinned_lane(s, lane, |t| t.inv_id != Some(invocation_id), now_us, removed)
        })
    }

    #[cfg(test)]
    pub fn cancel_project(&mut self, project_id: &str, now_us: u64, removed: &mut Vec<T>) -> usize {
        self.active_index
            .get(project_id)
            .copied()
            .map_or(0, |s| self.retain_slot(s, |_| false, now_us, removed))
    }

    pub fn abort_lane(
        &mut self,
        lane: LaneId,
        actual_cpu_us_per_lease: u64,
        now_us: u64,
        removed_pinned: &mut Vec<T>,
    ) -> usize {
        let ids: Vec<u64> = self
            .leases
            .iter()
            .filter_map(|(&id, r)| (r.lane == lane).then_some(id))
            .collect();
        let mut total = 0;
        for id in ids {
            if let Some(rec) = self.leases.remove(&id) {
                self.apply_settlement(
                    rec,
                    actual_cpu_us_per_lease,
                    actual_cpu_us_per_lease > 0,
                    now_us,
                );
                total += 1;
            }
        }
        total + self.retain_all(|t| t.affinity != LaneAffinity::Pinned(lane), now_us, removed_pinned)
    }

    #[cfg(test)]
    pub fn drain_expired(&mut self, now_us: u64, expired: &mut Vec<T>) -> usize {
        self.retain_all(|t| now_us < t.deadline_us, now_us, expired)
    }

    pub fn drain_all(&mut self, now_us: u64, removed: &mut Vec<T>) -> usize {
        self.retain_all(|_| false, now_us, removed)
    }

    // --- Internals ---

    fn check_admission(
        &self,
        spec: &TurnSpec<'_>,
        now_us: u64,
    ) -> Result<(Option<u32>, usize), RejectReason> {
        if spec.project_id.is_empty() {
            return Err(RejectReason::InvalidProjectId);
        }
        if now_us >= spec.deadline_us {
            return Err(RejectReason::Expired);
        }
        let k = spec.kind as usize;
        if self.queued[k] >= self.config.global_cap(spec.kind) {
            return Err(RejectReason::GlobalQueueFull);
        }
        let next_bytes = self
            .queued_bytes
            .checked_add(spec.estimated_bytes)
            .filter(|&v| v <= self.config.max_total_bytes)
            .ok_or(RejectReason::GlobalMemoryLimit)?;

        let existing = self.active_index.get(spec.project_id).copied();
        let (p_cnt, p_bytes) = existing.map_or((0, 0), |idx| {
            let p = self.slots[idx as usize].as_ref().expect("slot");
            (p.queued[k], p.queued_bytes)
        });
        if p_cnt >= self.config.project_cap(spec.kind) {
            return Err(RejectReason::ProjectQueueFull);
        }
        if p_bytes
            .checked_add(spec.estimated_bytes)
            .is_none_or(|v| v > self.config.max_bytes_per_project)
        {
            return Err(RejectReason::ProjectMemoryLimit);
        }
        if existing.is_none() && self.active_index.len() >= self.config.max_active_projects {
            return Err(RejectReason::ActiveProjectLimit);
        }
        Ok((existing, next_bytes))
    }

    fn activate_project(&mut self, project_id: &str, now_us: u64) -> u32 {
        let (pid, actual_vruntime, ewma_cpu_us) =
            if let Some((k, d)) = self.idle_debt.remove_entry(project_id) {
                self.idle_evict.remove(&(d.actual_vruntime, d.seq, k.clone()));
                let vr = if now_us.saturating_sub(d.idle_since_us) >= self.config.idle_debt_ttl_us {
                    self.virtual_clock
                } else if d.actual_vruntime >= self.virtual_clock {
                    d.actual_vruntime
                } else {
                    let delta = self.settled_vtime.saturating_sub(d.settled_vtime_at_idle);
                    d.actual_vruntime
                        .saturating_add(delta)
                        .min(self.virtual_clock)
                };
                (k, vr, d.ewma_cpu_us)
            } else {
                let pid = self
                    .weights
                    .get_key_value(project_id)
                    .map(|(k, _)| k.clone())
                    .unwrap_or_else(|| Arc::from(project_id));
                (pid, self.virtual_clock, self.config.default_turn_estimate_us)
            };

        let weight = self.project_weight(project_id);
        let generation = self.next_gen;
        self.next_gen = self.next_gen.wrapping_add(1).max(1);
        let slot_idx = self.free_slots.pop().unwrap_or_else(|| {
            let idx = self.slots.len() as u32;
            self.slots.push(None);
            idx
        });
        self.slots[slot_idx as usize] = Some(ProjectSlot {
            project_id: pid.clone(),
            generation,
            weight,
            actual_vruntime,
            reserved_vruntime: 0,
            ewma_cpu_us,
            in_flight: 0,
            queued: [0, 0],
            queued_bytes: 0,
            shared: [VecDeque::new(), VecDeque::new(), VecDeque::new()],
            pinned: Vec::new(),
            run_keys: [None, None, None],
            oldest_keys: [None, None, None],
        });
        self.active_index.insert(pid, slot_idx);
        slot_idx
    }

    fn pick_candidate<F>(
        &self,
        query: LaneQuery<'_>,
        now_us: u64,
        accept_shared: &F,
    ) -> Option<(u32, usize, bool, Option<u128>)>
    where
        F: Fn(&T) -> bool,
    {
        let has_p0 = !self.runnable[0].is_empty();
        if let Some(locked) = query.locked_project {
            let &idx = self.active_index.get(locked)?;
            let p = self.slots[idx as usize].as_ref()?;
            // Pick highest effective priority eligible turn inside this locked project.
            let mut chosen: Option<(usize, bool, u8, u64)> = None;
            for prio in 0..PRIO_COUNT {
                if let Some((fp, front)) =
                    p.peek_prio_if(prio, query.lane, query.pinned_only, accept_shared)
                {
                    let rank = self
                        .config
                        .effective_rank(prio, front.enqueued_at_us, now_us, has_p0);
                    if chosen.is_none_or(|(_, _, br, bs)| (rank, front.seq) < (br, bs)) {
                        chosen = Some((prio, fp, rank, front.seq));
                    }
                }
            }
            let (prio, fp, rank, _) = chosen?;
            if !fp && self.has_shared_neighbor_ahead(idx, rank, p.effective_vruntime(), now_us, has_p0)
            {
                // Fair-drain guard: stop admitting fresh shared New turns onto a locked V8 lane
                // when another project has a higher-ranked or lower-vruntime shared turn waiting
                // (including P0 neighbors and aged Background/Normal turns). Never throttle real
                // pinned continuations on this lane so the isolate drains cleanly.
                let mut best_pinned: Option<(usize, u8, u64)> = None;
                for cp in 0..PRIO_COUNT {
                    if let Some(front) = p.peek_selected(cp, query.lane, true) {
                        let r = self
                            .config
                            .effective_rank(cp, front.enqueued_at_us, now_us, has_p0);
                        if best_pinned.is_none_or(|(_, br, bs)| (r, front.seq) < (br, bs)) {
                            best_pinned = Some((cp, r, front.seq));
                        }
                    }
                }
                return best_pinned.map(|(cp, _, _)| (idx, cp, true, None));
            }
            return Some((idx, prio, fp, None));
        }

        // Open lane: find best candidate across priority tiers `0..3` respecting aging,
        // and within the winning effective rank select by weighted `effective_vruntime`.
        #[derive(Clone, Copy)]
        struct Candidate {
            rank: u8,
            aff: u8,
            eff: u128,
            seq: u64,
            slot: u32,
            prio: usize,
            from_pinned: bool,
            actual: u128,
        }

        impl Candidate {
            #[inline]
            fn beats(&self, other: Self, slack: u128) -> bool {
                if self.rank != other.rank {
                    self.rank < other.rank
                } else if slack > 0
                    && self.eff <= other.eff.saturating_add(slack)
                    && other.eff <= self.eff.saturating_add(slack)
                {
                    (self.aff, self.eff, self.seq) < (other.aff, other.eff, other.seq)
                } else {
                    (self.eff, self.aff, self.seq) < (other.eff, other.aff, other.seq)
                }
            }
        }

        fn consider(
            best: &mut Option<Candidate>,
            first_actual: &mut Option<(u8, u128)>,
            cand: Candidate,
            slack: u128,
        ) -> bool {
            let wins = best.is_none_or(|b| cand.beats(b, slack));
            if wins {
                *first_actual = match *first_actual {
                    Some((r, a)) if r == cand.rank => Some((r, a.min(cand.actual))),
                    _ => Some((cand.rank, cand.actual)),
                };
                *best = Some(cand);
            } else if let Some((r, a)) = *first_actual
                && r == cand.rank
            {
                *first_actual = Some((r, a.min(cand.actual)));
            }
            wins
        }

        let slack = scale_cpu(self.config.affinity_slack_us, DEFAULT_WEIGHT);
        let mut best: Option<Candidate> = None;
        let mut first_actual_in_best_rank: Option<(u8, u128)> = None;

        for prio in 0..PRIO_COUNT {
            if self.runnable[prio].is_empty() {
                continue;
            }
            // Fast check: can this tier beat or tie `best`'s effective rank?
            let min_possible_rank = self.oldest_enqueued[prio]
                .first()
                .map_or(prio as u8, |&(enq, _)| {
                    self.config.effective_rank(prio, enq, now_us, has_p0)
                });
            if best.is_some_and(|b| min_possible_rank > b.rank) {
                continue;
            }

            // If aging may have promoted entries in this tier above its base rank, scan
            // all promoted slots in `oldest_enqueued[prio]` using each slot's actual
            // eligible `front.enqueued_at_us` (so an older foreign-lane Pinned turn can
            // neither promote a fresh shared turn nor hide truly aged neighbors).
            if min_possible_rank < prio as u8 {
                for &(enq, slot) in &self.oldest_enqueued[prio] {
                    if self.config.effective_rank(prio, enq, now_us, has_p0) >= prio as u8 {
                        break;
                    }
                    let p = self.slots[slot as usize].as_ref().expect("oldest slot");
                    let Some((from_pinned, front)) =
                        p.peek_prio_if(prio, query.lane, query.pinned_only, accept_shared)
                    else {
                        continue;
                    };
                    let rank = self
                        .config
                        .effective_rank(prio, front.enqueued_at_us, now_us, has_p0);
                    if rank >= prio as u8 {
                        continue;
                    }
                    consider(
                        &mut best,
                        &mut first_actual_in_best_rank,
                        Candidate {
                            rank,
                            aff: affinity_rank(from_pinned, front.affinity, query, &p.project_id),
                            eff: p.effective_vruntime(),
                            seq: front.seq,
                            slot,
                            prio,
                            from_pinned,
                            actual: p.actual_vruntime,
                        },
                        slack,
                    );
                }
            }

            if best.is_some_and(|b| (prio as u8) > b.rank) {
                continue;
            }

            let mut limit = u128::MAX;
            let mut tier_first = false;
            for key in &self.runnable[prio] {
                if key.effective_vruntime > limit {
                    break;
                }
                let p = self.slots[key.slot as usize].as_ref().expect("runnable");
                let Some((from_pinned, front)) =
                    p.peek_prio_if(prio, query.lane, query.pinned_only, accept_shared)
                else {
                    continue;
                };
                let rank = self
                    .config
                    .effective_rank(prio, front.enqueued_at_us, now_us, has_p0);
                let aff = affinity_rank(from_pinned, front.affinity, query, &p.project_id);
                if !tier_first {
                    tier_first = true;
                    limit = key.effective_vruntime.saturating_add(slack);
                }
                let wins = consider(
                    &mut best,
                    &mut first_actual_in_best_rank,
                    Candidate {
                        rank,
                        aff,
                        eff: key.effective_vruntime,
                        seq: front.seq,
                        slot: key.slot,
                        prio,
                        from_pinned,
                        actual: p.actual_vruntime,
                    },
                    slack,
                );
                if wins && aff == 0 && slack == 0 {
                    break;
                }
            }
        }

        best.map(|b| {
            let floor = (!query.pinned_only).then(|| {
                first_actual_in_best_rank
                    .filter(|&(r, _)| r == b.rank)
                    .map_or(b.actual, |(_, a)| a.min(b.actual))
            });
            (b.slot, b.prio, b.from_pinned, floor)
        })
    }

    fn purge_expired_heads(
        &mut self,
        slot_idx: u32,
        prio: usize,
        lane: LaneId,
        from_pinned: bool,
        now_us: u64,
        expired: &mut Vec<T>,
    ) {
        let (mut removed, mut removed_cont) = (0usize, 0usize);
        while self.slots[slot_idx as usize]
            .as_ref()
            .expect("slot")
            .peek_selected(prio, lane, from_pinned)
            .is_some_and(|f| now_us >= f.deadline_us)
        {
            let t = self.slots[slot_idx as usize]
                .as_mut()
                .expect("slot")
                .pop_selected(prio, lane, from_pinned)
                .expect("peeked");
            self.queued[t.kind as usize] -= 1;
            self.queued_bytes = self.queued_bytes.saturating_sub(t.bytes);
            if t.kind == TurnKind::Continuation {
                removed_cont += 1;
            }
            expired.push(t.item);
            removed += 1;
        }
        if removed > 0 {
            if from_pinned {
                self.dec_pinned(lane, removed, removed_cont);
            } else {
                self.shared_queued -= removed;
            }
            self.finish_slot_mutation(slot_idx, now_us);
        }
    }

    fn apply_settlement(
        &mut self,
        rec: ActiveLease,
        actual_cpu_us: u64,
        update_ewma: bool,
        now_us: u64,
    ) {
        let p = self.slots[rec.slot as usize].as_mut().expect("lease slot");
        p.in_flight -= 1;
        p.reserved_vruntime = p.reserved_vruntime.saturating_sub(rec.reserved_vruntime);
        if actual_cpu_us > 0 {
            let dv = scale_cpu(actual_cpu_us, p.weight.max(MIN_WEIGHT));
            p.actual_vruntime = p.actual_vruntime.saturating_add(dv);
            self.settled_vtime = self.settled_vtime.saturating_add(dv);
        }
        if update_ewma {
            let next = ((u128::from(p.ewma_cpu_us) * 3).saturating_add(u128::from(actual_cpu_us))
                / 4) as u64;
            p.ewma_cpu_us = next
                .clamp(self.config.min_turn_estimate_us, self.config.max_turn_estimate_us);
        }
        self.finish_slot_mutation(rec.slot, now_us);
        self.maybe_rebase();
    }

    fn retain_all<F>(&mut self, mut keep: F, now_us: u64, out: &mut Vec<T>) -> usize
    where
        F: FnMut(&QueuedTurn<T>) -> bool,
    {
        let slots: Vec<u32> = self.active_index.values().copied().collect();
        slots
            .into_iter()
            .map(|s| self.retain_slot(s, &mut keep, now_us, out))
            .sum()
    }

    fn retain_pinned_lane<F>(
        &mut self,
        slot_idx: u32,
        lane: LaneId,
        mut keep: F,
        now_us: u64,
        out: &mut Vec<T>,
    ) -> usize
    where
        F: FnMut(&QueuedTurn<T>) -> bool,
    {
        let Some(p) = self.slots[slot_idx as usize].as_mut() else {
            return 0;
        };
        let Some(pos) = p.pinned.iter().position(|(l, _)| *l == lane) else {
            return 0;
        };
        let (mut r_cnt, mut r_bytes) = ([0usize; 2], 0usize);
        for q in &mut p.pinned[pos].1 {
            for _ in 0..q.len() {
                if let Some(t) = q.pop_front() {
                    if keep(&t) {
                        q.push_back(t);
                    } else {
                        r_cnt[t.kind as usize] += 1;
                        r_bytes += t.bytes;
                        out.push(t.item);
                    }
                }
            }
        }
        if p.pinned[pos].1.iter().all(VecDeque::is_empty) {
            p.pinned.swap_remove(pos);
        }
        let count = r_cnt[0] + r_cnt[1];
        if count > 0 {
            p.queued[0] -= r_cnt[0];
            p.queued[1] -= r_cnt[1];
            p.queued_bytes = p.queued_bytes.saturating_sub(r_bytes);
            self.queued[0] -= r_cnt[0];
            self.queued[1] -= r_cnt[1];
            self.dec_pinned(lane, count, r_cnt[1]);
            self.queued_bytes = self.queued_bytes.saturating_sub(r_bytes);
            self.finish_slot_mutation(slot_idx, now_us);
        }
        count
    }

    fn retain_slot<F>(&mut self, slot_idx: u32, mut keep: F, now_us: u64, out: &mut Vec<T>) -> usize
    where
        F: FnMut(&QueuedTurn<T>) -> bool,
    {
        let Some(p) = self.slots[slot_idx as usize].as_mut() else {
            return 0;
        };
        let (mut r_cnt, mut r_bytes, mut r_shared) = ([0usize; 2], 0usize, 0usize);
        let mut r_pinned: Vec<(LaneId, usize, usize)> = Vec::new();
        let mut filter = |q: &mut VecDeque<QueuedTurn<T>>| -> (usize, usize) {
            let (mut removed, mut removed_cont) = (0usize, 0usize);
            for _ in 0..q.len() {
                if let Some(t) = q.pop_front() {
                    if keep(&t) {
                        q.push_back(t);
                    } else {
                        r_cnt[t.kind as usize] += 1;
                        r_bytes += t.bytes;
                        if t.kind == TurnKind::Continuation {
                            removed_cont += 1;
                        }
                        out.push(t.item);
                        removed += 1;
                    }
                }
            }
            (removed, removed_cont)
        };
        for q in &mut p.shared {
            r_shared += filter(q).0;
        }
        for (lane, qs) in &mut p.pinned {
            let (mut lane_removed, mut lane_cont) = (0usize, 0usize);
            for q in qs {
                let (rm, rc) = filter(q);
                lane_removed += rm;
                lane_cont += rc;
            }
            if lane_removed > 0 {
                r_pinned.push((*lane, lane_removed, lane_cont));
            }
        }
        p.pinned.retain(|(_, qs)| qs.iter().any(|q| !q.is_empty()));

        let count = r_cnt[0] + r_cnt[1];
        if count > 0 {
            p.queued[0] -= r_cnt[0];
            p.queued[1] -= r_cnt[1];
            p.queued_bytes = p.queued_bytes.saturating_sub(r_bytes);
            self.queued[0] -= r_cnt[0];
            self.queued[1] -= r_cnt[1];
            self.shared_queued -= r_shared;
            for (lane, n, nc) in r_pinned {
                self.dec_pinned(lane, n, nc);
            }
            self.queued_bytes = self.queued_bytes.saturating_sub(r_bytes);
            self.finish_slot_mutation(slot_idx, now_us);
        }
        count
    }

    fn finish_slot_mutation(&mut self, slot_idx: u32, now_us: u64) {
        if self.slots[slot_idx as usize].as_ref().expect("slot").is_idle() {
            self.retire_to_idle_debt(slot_idx, now_us);
        } else {
            self.sync_slot_keys(slot_idx);
        }
    }

    fn sync_slot_keys(&mut self, slot_idx: u32) {
        let p = self.slots[slot_idx as usize].as_mut().expect("slot");
        let eff = p.effective_vruntime();
        for prio in 0..PRIO_COUNT {
            let meta = p.head_meta(prio);
            let next_run = meta.map(|(head_seq, _)| RunKey {
                effective_vruntime: eff,
                head_seq,
                slot: slot_idx,
            });
            if p.run_keys[prio] != next_run {
                if let Some(old) = p.run_keys[prio].take() {
                    self.runnable[prio].remove(&old);
                }
                if let Some(k) = next_run {
                    self.runnable[prio].insert(k);
                    p.run_keys[prio] = Some(k);
                }
            }
            let next_old = meta.map(|(_, enq)| (enq, slot_idx));
            if p.oldest_keys[prio] != next_old {
                if let Some(old) = p.oldest_keys[prio].take() {
                    self.oldest_enqueued[prio].remove(&old);
                }
                if let Some(k) = next_old {
                    self.oldest_enqueued[prio].insert(k);
                    p.oldest_keys[prio] = Some(k);
                }
            }
        }
    }

    fn has_shared_neighbor_ahead(
        &self,
        locked_slot: u32,
        locked_rank: u8,
        locked_eff: u128,
        now_us: u64,
        has_p0: bool,
    ) -> bool {
        for tier in 0..PRIO_COUNT {
            if tier <= locked_rank as usize {
                for key in &self.runnable[tier] {
                    if tier == locked_rank as usize && key.effective_vruntime >= locked_eff {
                        break;
                    }
                    if key.slot == locked_slot {
                        continue;
                    }
                    if let Some(other) = self.slots[key.slot as usize].as_ref()
                        && !other.shared[tier].is_empty()
                    {
                        return true;
                    }
                }
            } else {
                // Lower-priority tiers may still outrank or tie `locked_rank` via aging.
                for &(enq, slot) in &self.oldest_enqueued[tier] {
                    let r = self.config.effective_rank(tier, enq, now_us, has_p0);
                    if r > locked_rank {
                        break;
                    }
                    if slot == locked_slot {
                        continue;
                    }
                    if let Some(other) = self.slots[slot as usize].as_ref()
                        && let Some(front) = other.shared[tier].front()
                    {
                        let fr = self
                            .config
                            .effective_rank(tier, front.enqueued_at_us, now_us, has_p0);
                        if fr < locked_rank
                            || (fr == locked_rank && other.effective_vruntime() < locked_eff)
                        {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }

    fn retire_to_idle_debt(&mut self, slot_idx: u32, now_us: u64) {
        let mut st = self.slots[slot_idx as usize].take().expect("slot");
        for prio in 0..PRIO_COUNT {
            if let Some(old) = st.run_keys[prio].take() {
                self.runnable[prio].remove(&old);
            }
            if let Some(old) = st.oldest_keys[prio].take() {
                self.oldest_enqueued[prio].remove(&old);
            }
        }
        self.active_index.remove(st.project_id.as_ref());
        self.free_slots.push(slot_idx);
        self.insert_idle_debt(st.project_id, st.actual_vruntime, st.ewma_cpu_us, now_us);
    }

    fn insert_idle_debt(&mut self, pid: Arc<str>, raw_vr: u128, ewma_cpu_us: u64, now_us: u64) {
        if self.config.max_idle_projects == 0 {
            return;
        }
        let max_debt = scale_cpu(self.config.max_idle_debt_us, DEFAULT_WEIGHT);
        let bounded_vr = raw_vr.min(self.virtual_clock.saturating_add(max_debt));

        if self.idle_debt.len() >= self.config.max_idle_projects {
            if bounded_vr <= self.virtual_clock {
                return;
            }
            let Some((vr, _, evict_pid)) = self.idle_evict.first() else {
                return;
            };
            if *vr >= bounded_vr {
                return;
            }
            let evict_pid = evict_pid.clone();
            if let Some((k, old)) = self.idle_debt.remove_entry(&evict_pid) {
                self.idle_evict.remove(&(old.actual_vruntime, old.seq, k));
            }
        }

        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        self.idle_evict.insert((bounded_vr, seq, pid.clone()));
        self.idle_debt.insert(
            pid,
            IdleDebt {
                actual_vruntime: bounded_vr,
                settled_vtime_at_idle: self.settled_vtime,
                ewma_cpu_us,
                idle_since_us: now_us,
                seq,
            },
        );
    }

    fn maybe_rebase(&mut self) {
        let max_seen = self
            .runnable
            .iter()
            .filter_map(|r| r.last().map(|k| k.effective_vruntime))
            .fold(self.virtual_clock, u128::max);
        if max_seen < REBASE_THRESHOLD {
            return;
        }
        let mut base = self.virtual_clock;
        for p in self.slots.iter().flatten() {
            base = base.min(p.actual_vruntime);
        }
        if let Some(&(min_idle, _, _)) = self.idle_evict.first() {
            base = base.min(min_idle);
        }
        if base == 0 {
            return;
        }
        self.virtual_clock -= base;
        for r in &mut self.runnable {
            r.clear();
        }
        for (idx, slot) in self.slots.iter_mut().enumerate() {
            let Some(p) = slot.as_mut() else { continue };
            p.actual_vruntime -= base;
            let eff = p.effective_vruntime();
            for prio in 0..PRIO_COUNT {
                p.run_keys[prio] = p.head_meta(prio).map(|(head_seq, _)| {
                    let k = RunKey {
                        effective_vruntime: eff,
                        head_seq,
                        slot: idx as u32,
                    };
                    self.runnable[prio].insert(k);
                    k
                });
            }
        }
        self.idle_evict.clear();
        for (pid, d) in &mut self.idle_debt {
            d.actual_vruntime -= base;
            self.idle_evict
                .insert((d.actual_vruntime, d.seq, pid.clone()));
        }
        self.total_rebased = self.total_rebased.saturating_add(1);
    }
}

#[inline]
fn affinity_rank(
    from_pinned: bool,
    affinity: LaneAffinity,
    query: LaneQuery<'_>,
    project_id: &str,
) -> u8 {
    if from_pinned {
        0
    } else if matches!(affinity, LaneAffinity::Preferred(l) if l == query.lane)
        || query.warm_project.is_some_and(|w| w == project_id)
    {
        1
    } else {
        2
    }
}

#[inline]
fn scale_cpu(cpu_us: u64, weight: u32) -> u128 {
    if cpu_us == 0 {
        return 0;
    }
    ((u128::from(cpu_us) * VTIME_SCALE) / u128::from(weight.max(MIN_WEIGHT))).max(1)
}

#[cfg(test)]
#[cfg_attr(not(feature = "v8"), path = "fair_queue/tests.rs")]
mod tests;
