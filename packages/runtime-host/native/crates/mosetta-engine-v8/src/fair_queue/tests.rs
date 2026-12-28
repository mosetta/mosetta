use super::*;
use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::time::Instant;

const SEC_US: u64 = 1_000_000;
const MS_US: u64 = 1_000;
const SIM_DURATION_US: u64 = 60 * SEC_US;

impl<T> FairTurnQueue<T> {
    fn assert_invariants(&self) {
        let (mut sum_new, mut sum_cont, mut sum_bytes, mut sum_if, mut active, mut runnable) =
            (0, 0, 0, 0, 0, 0);
        let mut sum_shared = 0usize;
        let mut sum_pinned_by_lane: HashMap<LaneId, (usize, usize)> = HashMap::new();

        for (idx, slot_opt) in self.slots.iter().enumerate() {
            let Some(p) = slot_opt.as_ref() else { continue };
            let slot_idx = idx as u32;
            active += 1;
            assert!(!p.is_idle(), "inactive slot not retired");
            assert_eq!(self.active_index.get(p.project_id.as_ref()), Some(&slot_idx));
            assert!(!self.idle_debt.contains_key(p.project_id.as_ref()));
            assert_eq!(p.weight, self.project_weight(p.project_id.as_ref()));

            let (mut an, mut ac, mut ab) = (0, 0, 0);
            for q in &p.shared {
                sum_shared += q.len();
                for t in q {
                    match t.kind {
                        TurnKind::New => an += 1,
                        TurnKind::Continuation => ac += 1,
                    }
                    ab += t.bytes;
                }
            }
            for &(lane, ref qs) in &p.pinned {
                assert!(qs.iter().any(|q| !q.is_empty()), "empty pinned queue retained");
                for q in qs {
                    for t in q {
                        let entry = sum_pinned_by_lane.entry(lane).or_default();
                        entry.0 += 1;
                        match t.kind {
                            TurnKind::New => an += 1,
                            TurnKind::Continuation => {
                                ac += 1;
                                entry.1 += 1;
                            }
                        }
                        ab += t.bytes;
                    }
                }
            }
            assert_eq!((p.queued[0], p.queued[1], p.queued_bytes), (an, ac, ab));
            assert!(p.queued[0] <= self.config.max_queued_new_per_project);
            assert!(p.queued[1] <= self.config.max_queued_continuations_per_project);
            assert!(p.queued_bytes <= self.config.max_bytes_per_project);

            let lease_sum: u128 = self
                .leases
                .values()
                .filter(|r| r.slot == slot_idx)
                .map(|r| r.reserved_vruntime)
                .sum();
            let lease_cnt = self.leases.values().filter(|r| r.slot == slot_idx).count();
            assert_eq!(p.in_flight, lease_cnt);
            assert_eq!(p.reserved_vruntime, lease_sum);

            sum_new += an;
            sum_cont += ac;
            sum_bytes += ab;
            sum_if += p.in_flight;

            for prio in 0..PRIO_COUNT {
                if let Some((head_seq, enq)) = p.head_meta(prio) {
                    runnable += 1;
                    let k = RunKey {
                        effective_vruntime: p.effective_vruntime(),
                        head_seq,
                        slot: slot_idx,
                    };
                    assert_eq!(p.run_keys[prio], Some(k));
                    assert!(self.runnable[prio].contains(&k));
                    assert_eq!(p.oldest_keys[prio], Some((enq, slot_idx)));
                    assert!(self.oldest_enqueued[prio].contains(&(enq, slot_idx)));
                } else {
                    assert!(p.run_keys[prio].is_none());
                    assert!(p.oldest_keys[prio].is_none());
                }
            }
        }

        let runnable_total: usize = self.runnable.iter().map(BTreeSet::len).sum();
        let oldest_total: usize = self.oldest_enqueued.iter().map(BTreeSet::len).sum();
        assert_eq!(self.queued[0], sum_new);
        assert_eq!(self.queued[1], sum_cont);
        assert_eq!(self.shared_queued, sum_shared);
        let tracked_pinned: HashMap<LaneId, (usize, usize)> = self
            .pinned_by_lane
            .iter()
            .map(|&(l, n, nc)| (l, (n, nc)))
            .collect();
        assert_eq!(tracked_pinned.len(), self.pinned_by_lane.len());
        assert_eq!(tracked_pinned, sum_pinned_by_lane);
        assert_eq!(self.queued_bytes, sum_bytes);
        assert_eq!(self.leases.len(), sum_if);
        assert_eq!(self.active_index.len(), active);
        assert_eq!(runnable_total, runnable);
        assert_eq!(oldest_total, runnable);
        assert_eq!(self.idle_debt.len(), self.idle_evict.len());
        assert!(self.queued[0] <= self.config.max_queued_new);
        assert!(self.queued[1] <= self.config.max_queued_continuations);
        assert!(self.queued_bytes <= self.config.max_total_bytes);
        assert!(self.active_index.len() <= self.config.max_active_projects);
        assert!(self.idle_debt.len() <= self.config.max_idle_projects);
        assert!(self.weights.len() <= self.config.max_weight_overrides);
    }
}

// -----------------------------------------------------------------------------
// Deterministic discrete-event multi-lane simulator (60 s scenarios)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct SimTurn {
    project: &'static str,
    cpu_us: u64,
    workload_idx: usize,
}

#[derive(Debug, Clone)]
struct Workload {
    project: &'static str,
    weight: u32,
    costs_us: Vec<u64>,
    /// `None` = continuously backlogged up to `backlog_depth`.
    /// `Some(period_us)` = periodic arrivals.
    period_us: Option<u64>,
    start_us: u64,
    end_us: u64,
    aliases: usize,
    backlog_depth: usize,
}

#[derive(Debug, Default)]
struct ProjectSimStats {
    cpu_us: u64,
    turns: u64,
    wait_samples_us: Vec<u64>,
    rejected: u64,
    expired: u64,
}

#[derive(Debug)]
struct SimResult {
    per_project: HashMap<&'static str, ProjectSimStats>,
    total_cpu_us: u64,
    total_capacity_us: u64,
    idle_with_ready_work: u64,
}

impl SimResult {
    fn share(&self, project: &'static str) -> f64 {
        let used = self.per_project.get(project).map_or(0, |s| s.cpu_us);
        if self.total_cpu_us == 0 {
            0.0
        } else {
            used as f64 / self.total_cpu_us as f64
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum SimEventKind {
    WeightChange { idx: usize },
    PeriodicArrival { workload_idx: usize },
    LaneFinished { lane: LaneId },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct SimEvent {
    at_us: u64,
    order: u64,
    kind: SimEventKind,
}

struct WeightEvent {
    at_us: u64,
    project: &'static str,
    weight: u32,
}

fn run_simulation(
    lanes: usize,
    duration_us: u64,
    config: FairQueueConfig,
    workloads: &[Workload],
    weight_events: &[WeightEvent],
    window: (u64, u64),
) -> SimResult {
    let mut q: FairTurnQueue<SimTurn> = FairTurnQueue::new(config).expect("valid config");
    for w in workloads {
        if w.weight != DEFAULT_WEIGHT {
            q.set_project_weight(w.project, w.weight).expect("valid weight");
        }
    }

    let mut events: BinaryHeap<Reverse<SimEvent>> = BinaryHeap::new();
    let mut next_order = 1u64;
    let mut push_evt = |ev: &mut BinaryHeap<Reverse<SimEvent>>, at_us: u64, kind| {
        let order = next_order;
        next_order += 1;
        ev.push(Reverse(SimEvent { at_us, order, kind }));
    };

    for (idx, we) in weight_events.iter().enumerate() {
        push_evt(&mut events, we.at_us, SimEventKind::WeightChange { idx });
    }

    let mut cost_cur = vec![0usize; workloads.len()];
    let mut alias_cur = vec![0usize; workloads.len()];
    let mut backlog_q = vec![0usize; workloads.len()];
    let mut stats: HashMap<&'static str, ProjectSimStats> = HashMap::new();
    for (idx, w) in workloads.iter().enumerate() {
        stats.entry(w.project).or_default();
        if w.period_us.is_some() || w.start_us > 0 {
            push_evt(
                &mut events,
                w.start_us,
                SimEventKind::PeriodicArrival { workload_idx: idx },
            );
        }
    }

    let mut lane_running: Vec<Option<(TurnLease, &'static str, u64, u64)>> =
        (0..lanes).map(|_| None).collect();
    let mut lane_warm: Vec<Option<&'static str>> = vec![None; lanes];
    let mut expired_buf = Vec::new();
    let mut total_cpu_us = 0u64;
    let mut idle_with_ready_work = 0u64;

    let refill = |now_us: u64,
                  q: &mut FairTurnQueue<SimTurn>,
                  backlog_q: &mut [usize],
                  cost_cur: &mut [usize],
                  alias_cur: &mut [usize],
                  stats: &mut HashMap<&'static str, ProjectSimStats>| {
        for (idx, w) in workloads.iter().enumerate() {
            if w.period_us.is_some() || now_us < w.start_us || now_us >= w.end_us {
                continue;
            }
            while backlog_q[idx] < w.backlog_depth {
                let cost = w.costs_us[cost_cur[idx] % w.costs_us.len()];
                cost_cur[idx] += 1;
                let alias = alias_cur[idx] % w.aliases.max(1);
                alias_cur[idx] += 1;
                let affinity = if w.aliases > 1 {
                    LaneAffinity::Preferred(alias % lanes)
                } else {
                    LaneAffinity::Any
                };
                let spec = TurnSpec {
                    project_id: w.project,
                    kind: TurnKind::New,
                    priority: 1,
                    affinity,
                    deadline_us: now_us.saturating_add(5 * SEC_US),
                    estimated_bytes: 256,
                    estimated_cpu_us: None,
                    invocation_id: None,
                };
                match q.enqueue(
                    spec,
                    SimTurn {
                        project: w.project,
                        cpu_us: cost,
                        workload_idx: idx,
                    },
                    now_us,
                ) {
                    Ok(_) => backlog_q[idx] += 1,
                    Err(_) => {
                        stats.entry(w.project).or_default().rejected += 1;
                        break;
                    }
                }
            }
        }
    };

    let dispatch = |now_us: u64,
                    q: &mut FairTurnQueue<SimTurn>,
                    lane_running: &mut [Option<(TurnLease, &'static str, u64, u64)>],
                    lane_warm: &mut [Option<&'static str>],
                    backlog_q: &mut [usize],
                    events: &mut BinaryHeap<Reverse<SimEvent>>,
                    next_order: &mut u64,
                    expired_buf: &mut Vec<SimTurn>,
                    stats: &mut HashMap<&'static str, ProjectSimStats>,
                    idle_with_ready_work: &mut u64| {
        for lane in 0..lanes {
            if lane_running[lane].is_some() {
                continue;
            }
            let mut query = LaneQuery::open(lane);
            if let Some(warm) = lane_warm[lane] {
                query = query.with_warm_project(warm);
            }
            if let Some(d) = q.pop_for_lane(query, now_us, expired_buf) {
                for exp in expired_buf.drain(..) {
                    stats.entry(exp.project).or_default().expired += 1;
                }
                let proj = d.item.project;
                let cpu_us = d.item.cpu_us;
                let w_idx = d.item.workload_idx;
                if workloads[w_idx].period_us.is_none() && backlog_q[w_idx] > 0 {
                    backlog_q[w_idx] -= 1;
                }
                if now_us >= window.0 && now_us < window.1 {
                    stats
                        .entry(proj)
                        .or_default()
                        .wait_samples_us
                        .push(now_us.saturating_sub(d.enqueued_at_us));
                }
                let finish_us = now_us.saturating_add(cpu_us);
                lane_running[lane] = Some((d.lease, proj, now_us, finish_us));
                lane_warm[lane] = Some(proj);
                let order = *next_order;
                *next_order += 1;
                events.push(Reverse(SimEvent {
                    at_us: finish_us,
                    order,
                    kind: SimEventKind::LaneFinished { lane },
                }));
            } else if !q.is_empty() {
                *idle_with_ready_work += 1;
            }
        }
    };

    refill(0, &mut q, &mut backlog_q, &mut cost_cur, &mut alias_cur, &mut stats);
    dispatch(
        0,
        &mut q,
        &mut lane_running,
        &mut lane_warm,
        &mut backlog_q,
        &mut events,
        &mut next_order,
        &mut expired_buf,
        &mut stats,
        &mut idle_with_ready_work,
    );

    let mut steps = 0u64;
    while let Some(Reverse(evt)) = events.pop() {
        if evt.at_us > duration_us {
            break;
        }
        let now_us = evt.at_us;
        match evt.kind {
            SimEventKind::WeightChange { idx } => {
                let we = &weight_events[idx];
                q.set_project_weight(we.project, we.weight).unwrap();
            }
            SimEventKind::PeriodicArrival { workload_idx } => {
                let w = &workloads[workload_idx];
                if let Some(period) = w.period_us
                    && now_us < w.end_us
                {
                    let cost = w.costs_us[cost_cur[workload_idx] % w.costs_us.len()];
                    cost_cur[workload_idx] += 1;
                    let spec = TurnSpec {
                        project_id: w.project,
                        kind: TurnKind::New,
                        priority: 1,
                        affinity: LaneAffinity::Any,
                        deadline_us: now_us.saturating_add(5 * SEC_US),
                        estimated_bytes: 256,
                        estimated_cpu_us: None,
                        invocation_id: None,
                    };
                    if q.enqueue(
                        spec,
                        SimTurn {
                            project: w.project,
                            cpu_us: cost,
                            workload_idx,
                        },
                        now_us,
                    )
                    .is_err()
                    {
                        stats.entry(w.project).or_default().rejected += 1;
                    }
                    let next_at = now_us.saturating_add(period);
                    if next_at < w.end_us && next_at <= duration_us {
                        let order = next_order;
                        next_order += 1;
                        events.push(Reverse(SimEvent {
                            at_us: next_at,
                            order,
                            kind: SimEventKind::PeriodicArrival { workload_idx },
                        }));
                    }
                }
            }
            SimEventKind::LaneFinished { lane } => {
                if let Some((lease, proj, start_us, end_us)) = lane_running[lane].take() {
                    let actual_cpu_us = end_us.saturating_sub(start_us);
                    assert!(q.settle(lease, TurnOutcome::Completed { actual_cpu_us }, now_us));
                    let ov_s = start_us.max(window.0);
                    let ov_e = end_us.min(window.1);
                    if ov_e > ov_s {
                        let credited = ov_e - ov_s;
                        let entry = stats.entry(proj).or_default();
                        entry.cpu_us += credited;
                        entry.turns += 1;
                        total_cpu_us += credited;
                    }
                }
            }
        }
        refill(now_us, &mut q, &mut backlog_q, &mut cost_cur, &mut alias_cur, &mut stats);
        dispatch(
            now_us,
            &mut q,
            &mut lane_running,
            &mut lane_warm,
            &mut backlog_q,
            &mut events,
            &mut next_order,
            &mut expired_buf,
            &mut stats,
            &mut idle_with_ready_work,
        );
        steps += 1;
        if steps.is_multiple_of(5_000) {
            q.assert_invariants();
        }
    }

    for slot in &mut lane_running {
        if let Some((lease, proj, start_us, _)) = slot.take() {
            let ov_s = start_us.max(window.0);
            let ov_e = duration_us.min(window.1);
            if ov_e > ov_s {
                let credited = ov_e - ov_s;
                stats.entry(proj).or_default().cpu_us += credited;
                total_cpu_us += credited;
            }
            let ran = duration_us.saturating_sub(start_us);
            assert!(q.settle(lease, TurnOutcome::Completed { actual_cpu_us: ran }, duration_us));
        }
    }
    let mut drained = Vec::new();
    q.drain_all(duration_us, &mut drained);
    q.assert_invariants();
    assert_eq!(q.stats().in_flight, 0);
    assert!(q.is_empty());

    SimResult {
        per_project: stats,
        total_cpu_us,
        total_capacity_us: (lanes as u64) * window.1.saturating_sub(window.0),
        idle_with_ready_work,
    }
}

// -----------------------------------------------------------------------------
// 60-second deterministic scenarios (PM-0183)
// -----------------------------------------------------------------------------

#[test]
fn sim_60s_equal_weights_1_to_1_different_costs() {
    let workloads = vec![
        Workload {
            project: "heavy",
            weight: 1,
            costs_us: vec![20 * MS_US, 25 * MS_US, 15 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
        Workload {
            project: "light",
            weight: 1,
            costs_us: vec![MS_US, 2 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
    ];
    let res = run_simulation(4, SIM_DURATION_US, FairQueueConfig::default(), &workloads, &[], (0, SIM_DURATION_US));
    assert_eq!(res.idle_with_ready_work, 0);
    assert!(res.total_cpu_us >= res.total_capacity_us * 99 / 100);
    assert!((res.share("heavy") - 0.50).abs() < 0.015, "heavy={:.4}", res.share("heavy"));
    assert!((res.share("light") - 0.50).abs() < 0.015, "light={:.4}", res.share("light"));
}

#[test]
fn sim_60s_weights_1_to_2_different_costs() {
    let workloads = vec![
        Workload {
            project: "w1",
            weight: 1,
            costs_us: vec![18 * MS_US, 12 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
        Workload {
            project: "w2",
            weight: 2,
            costs_us: vec![2 * MS_US, 3 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
    ];
    let res = run_simulation(4, SIM_DURATION_US, FairQueueConfig::default(), &workloads, &[], (0, SIM_DURATION_US));
    assert_eq!(res.idle_with_ready_work, 0);
    assert!((res.share("w1") - (1.0 / 3.0)).abs() < 0.015);
    assert!((res.share("w2") - (2.0 / 3.0)).abs() < 0.015);
}

#[test]
fn sim_60s_weights_1_to_2_reversed_costs_and_single_lane() {
    let workloads = vec![
        Workload {
            project: "w1-cheap",
            weight: 1,
            costs_us: vec![2 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
        Workload {
            project: "w2-heavy",
            weight: 2,
            costs_us: vec![18 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
    ];
    let res = run_simulation(1, SIM_DURATION_US, FairQueueConfig::default(), &workloads, &[], (0, SIM_DURATION_US));
    assert_eq!(res.idle_with_ready_work, 0);
    assert!((res.share("w1-cheap") - (1.0 / 3.0)).abs() < 0.01);
    assert!((res.share("w2-heavy") - (2.0 / 3.0)).abs() < 0.01);
}

#[test]
fn sim_60s_weights_1_to_2_to_4_different_costs() {
    let workloads = vec![
        Workload {
            project: "w1",
            weight: 1,
            costs_us: vec![25 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
        Workload {
            project: "w2",
            weight: 2,
            costs_us: vec![6 * MS_US, 4 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
        Workload {
            project: "w4",
            weight: 4,
            costs_us: vec![MS_US, 2 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
    ];
    let res = run_simulation(4, SIM_DURATION_US, FairQueueConfig::default(), &workloads, &[], (0, SIM_DURATION_US));
    assert_eq!(res.idle_with_ready_work, 0);
    assert!((res.share("w1") - (1.0 / 7.0)).abs() < 0.015);
    assert!((res.share("w2") - (2.0 / 7.0)).abs() < 0.015);
    assert!((res.share("w4") - (4.0 / 7.0)).abs() < 0.015);
}

#[test]
fn sim_60s_small_neighbor_does_not_starve_and_spares_are_reused() {
    let workloads = vec![
        Workload {
            project: "hog-1",
            weight: 1,
            costs_us: vec![15 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 24,
        },
        Workload {
            project: "hog-2",
            weight: 1,
            costs_us: vec![15 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 24,
        },
        Workload {
            project: "hog-3",
            weight: 1,
            costs_us: vec![15 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 24,
        },
        Workload {
            project: "small",
            weight: 1,
            costs_us: vec![MS_US],
            period_us: Some(50 * MS_US),
            start_us: 10 * MS_US,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 1,
        },
    ];
    let res = run_simulation(4, SIM_DURATION_US, FairQueueConfig::default(), &workloads, &[], (0, SIM_DURATION_US));
    assert_eq!(res.idle_with_ready_work, 0);
    assert!(res.total_cpu_us >= res.total_capacity_us * 99 / 100);
    let small = &res.per_project["small"];
    assert_eq!(small.rejected, 0);
    assert_eq!(small.expired, 0);
    assert!(small.turns >= 1199);
    let mut waits = small.wait_samples_us.clone();
    waits.sort_unstable();
    let p99 = waits[(waits.len() * 99) / 100];
    assert!(p99 <= 20 * MS_US, "small neighbor p99 too high: {p99} us");
    for hog in ["hog-1", "hog-2", "hog-3"] {
        assert!((res.share(hog) - 0.3317).abs() < 0.015);
    }
}

#[test]
fn sim_60s_idle_gives_no_future_credit_and_fast_wakeup() {
    let workloads = vec![
        Workload {
            project: "steady",
            weight: 1,
            costs_us: vec![10 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
        Workload {
            project: "sleeper",
            weight: 1,
            costs_us: vec![4 * MS_US, 6 * MS_US],
            period_us: None,
            start_us: 30 * SEC_US,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
    ];
    let p1 = run_simulation(4, SIM_DURATION_US, FairQueueConfig::default(), &workloads, &[], (0, 30 * SEC_US));
    assert!(p1.total_cpu_us >= p1.total_capacity_us * 99 / 100);
    assert!(p1.share("steady") > 0.999);

    let p2_early = run_simulation(4, SIM_DURATION_US, FairQueueConfig::default(), &workloads, &[], (30 * SEC_US, 35 * SEC_US));
    assert!(
        (p2_early.share("sleeper") - 0.50).abs() < 0.03,
        "sleeper got idle credit: {:.4}",
        p2_early.share("sleeper")
    );
    assert!(p2_early.per_project["sleeper"].wait_samples_us[0] <= 15 * MS_US);

    let p2 = run_simulation(4, SIM_DURATION_US, FairQueueConfig::default(), &workloads, &[], (30 * SEC_US, SIM_DURATION_US));
    assert!((p2.share("steady") - 0.50).abs() < 0.015);
    assert!((p2.share("sleeper") - 0.50).abs() < 0.015);
}

#[test]
fn sim_60s_many_aliases_do_not_multiply_share() {
    let workloads = vec![
        Workload {
            project: "multi-alias",
            weight: 1,
            costs_us: vec![2 * MS_US, 5 * MS_US, 9 * MS_US, 12 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 64,
            backlog_depth: 24,
        },
        Workload {
            project: "single-alias",
            weight: 1,
            costs_us: vec![5 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
    ];
    let cfg = FairQueueConfig {
        affinity_slack_us: 200,
        ..FairQueueConfig::default()
    };
    let res = run_simulation(4, SIM_DURATION_US, cfg, &workloads, &[], (0, SIM_DURATION_US));
    assert_eq!(res.idle_with_ready_work, 0);
    assert!((res.share("multi-alias") - 0.50).abs() < 0.015);
    assert!((res.share("single-alias") - 0.50).abs() < 0.015);
}

#[test]
fn sim_60s_dynamic_weight_change_mid_peak() {
    let workloads = vec![
        Workload {
            project: "alpha",
            weight: 1,
            costs_us: vec![8 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
        Workload {
            project: "beta",
            weight: 1,
            costs_us: vec![3 * MS_US],
            period_us: None,
            start_us: 0,
            end_us: SIM_DURATION_US,
            aliases: 1,
            backlog_depth: 16,
        },
    ];
    let changes = vec![
        WeightEvent { at_us: 20 * SEC_US, project: "beta", weight: 3 },
        WeightEvent { at_us: 40 * SEC_US, project: "beta", weight: DEFAULT_WEIGHT },
    ];
    let w1 = run_simulation(4, SIM_DURATION_US, FairQueueConfig::default(), &workloads, &changes, (0, 20 * SEC_US));
    let w2 = run_simulation(4, SIM_DURATION_US, FairQueueConfig::default(), &workloads, &changes, (20 * SEC_US, 40 * SEC_US));
    let w3 = run_simulation(4, SIM_DURATION_US, FairQueueConfig::default(), &workloads, &changes, (40 * SEC_US, 60 * SEC_US));
    assert!((w1.share("alpha") - 0.50).abs() < 0.02);
    assert!((w2.share("alpha") - 0.25).abs() < 0.02);
    assert!((w2.share("beta") - 0.75).abs() < 0.02);
    assert!((w3.share("alpha") - 0.50).abs() < 0.02);
}

#[test]
fn sim_60s_saturation_bounded_memory_expiry_and_recovery() {
    let cfg = FairQueueConfig {
        max_queued_new: 48,
        max_queued_new_per_project: 16,
        max_total_bytes: 32 * 1024,
        max_bytes_per_project: 12 * 1024,
        max_active_projects: 64,
        max_idle_projects: 16,
        ..FairQueueConfig::default()
    };
    let mut q: FairTurnQueue<u64> = FairTurnQueue::new(cfg).unwrap();
    let lanes = 4;
    let mut lane_free = [0u64; 4];
    let mut lane_leases: [Option<(TurnLease, u64)>; 4] = [None, None, None, None];
    let (mut now_us, mut small_done, mut small_rej, mut hog_rej, mut tid) = (0u64, 0u64, 0u64, 0u64, 0u64);
    let mut exp = Vec::new();

    while now_us < SIM_DURATION_US {
        for lane in 0..lanes {
            if lane_free[lane] <= now_us
                && let Some((lease, cpu)) = lane_leases[lane].take()
            {
                let out = match (now_us / (5 * MS_US)) % 20 {
                    0 => TurnOutcome::Failed { actual_cpu_us: cpu / 2 },
                    1 => TurnOutcome::CancelledBeforeRun,
                    _ => TurnOutcome::Completed { actual_cpu_us: cpu },
                };
                assert!(q.settle(lease, out, now_us));
            }
        }
        for hog in ["hog-a", "hog-b"] {
            for _ in 0..8 {
                let mut spec = TurnSpec::new_turn(hog, now_us + 200 * MS_US);
                spec.estimated_bytes = 512;
                if q.enqueue(spec, 15 * MS_US, now_us).is_err() {
                    hog_rej += 1;
                }
            }
        }
        tid += 1;
        let tname = format!("transient-{}", tid % 200);
        let mut tspec = TurnSpec::new_turn(&tname, now_us + 100 * MS_US);
        tspec.estimated_bytes = 512;
        let _ = q.enqueue(tspec, 2 * MS_US, now_us);

        if now_us % (100 * MS_US) == 0 {
            let mut sspec = TurnSpec::new_turn("small", now_us + 2 * SEC_US);
            sspec.estimated_bytes = 256;
            if q.enqueue(sspec, MS_US, now_us).is_err() {
                small_rej += 1;
            }
        }
        if now_us % (50 * MS_US) == 0 {
            q.drain_expired(now_us, &mut exp);
            exp.clear();
        }
        for lane in 0..lanes {
            if lane_leases[lane].is_none()
                && let Some(d) = q.pop_for_lane(LaneQuery::open(lane), now_us, &mut exp)
            {
                exp.clear();
                if d.project_id.as_ref() == "small" {
                    small_done += 1;
                }
                lane_free[lane] = now_us + d.item;
                lane_leases[lane] = Some((d.lease, d.item));
            }
        }
        let st = q.stats();
        assert!(st.queued_new <= cfg.max_queued_new);
        assert!(st.queued_bytes <= cfg.max_total_bytes);
        assert!(st.active_projects <= cfg.max_active_projects);
        assert!(st.idle_debt_projects <= cfg.max_idle_projects);
        if now_us % (5 * SEC_US) == 0 {
            q.assert_invariants();
        }
        now_us += 5 * MS_US;
    }

    for slot in &mut lane_leases {
        if let Some((lease, cpu)) = slot.take() {
            assert!(q.settle(lease, TurnOutcome::Completed { actual_cpu_us: cpu }, now_us));
        }
    }
    let mut left = Vec::new();
    q.drain_all(now_us, &mut left);
    q.assert_invariants();
    assert!(hog_rej > 1_000);
    assert!(small_done >= 550 && small_rej < 50, "done={small_done} rej={small_rej}");
    assert_eq!(q.stats().in_flight, 0);
    assert!(q.is_empty());
}

// -----------------------------------------------------------------------------
// Review-critical scenarios: 1us pause debt preservation, multi-lane bursts,
// pinned continuations + weights across multiple lanes
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum BurstEvtKind {
    BurstWake { proj_idx: usize },
    LaneDone { lane: LaneId },
    IoReady { lane: LaneId, inv_id: u64, proj_idx: usize, cont_cpu_us: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct BurstEvt {
    at_us: u64,
    order: u64,
    kind: BurstEvtKind,
}

/// Simulates a bursty project sending `burst_size` expensive turns per wave,
/// waiting until the wave settles (so its queue and in-flight drop to 0),
/// pausing 1 us, and sending the next wave — competing against a cheap neighbor.
/// When `per_turn_pause` is true, each of the `burst_size` concurrent workers
/// independently pauses 1 us after its own turn settles (full multi-lane demand
/// with zero queue buildup).
#[allow(clippy::too_many_arguments)]
fn run_burst_1us_pause_sim(
    lanes: usize,
    burst_size: usize,
    burst_cpu_us: u64,
    burst_weight: u32,
    steady_cpu_us: u64,
    steady_weight: u32,
    both_pause_1us: bool,
    per_turn_pause: bool,
) -> (f64, f64) {
    let mut q: FairTurnQueue<(&'static str, u64)> = FairTurnQueue::default();
    if burst_weight != 1 {
        q.set_project_weight("bursty", burst_weight).unwrap();
    }
    if steady_weight != 1 {
        q.set_project_weight("steady", steady_weight).unwrap();
    }

    let mut events: BinaryHeap<Reverse<BurstEvt>> = BinaryHeap::new();
    let mut next_order = 1u64;
    let push = |ev: &mut BinaryHeap<Reverse<BurstEvt>>, next_order: &mut u64, at_us: u64, kind| {
        let order = *next_order;
        *next_order += 1;
        ev.push(Reverse(BurstEvt { at_us, order, kind }));
    };

    let mut bursty_outstanding = 0usize;
    let mut steady_outstanding = 0usize;
    let mut lane_running: Vec<Option<(TurnLease, &'static str, u64, u64)>> =
        (0..lanes).map(|_| None).collect();
    let mut cpu_bursty = 0u64;
    let mut cpu_steady = 0u64;
    let mut exp = Vec::new();

    // Seed initial work at t=0.
    for _ in 0..burst_size {
        q.enqueue(TurnSpec::new_turn("bursty", 5 * SEC_US), ("bursty", burst_cpu_us), 0)
            .unwrap();
        bursty_outstanding += 1;
    }
    let steady_target = if both_pause_1us { 1 } else { 16 };
    for _ in 0..steady_target {
        q.enqueue(TurnSpec::new_turn("steady", 5 * SEC_US), ("steady", steady_cpu_us), 0)
            .unwrap();
        steady_outstanding += 1;
    }

    let dispatch = |now_us: u64,
                    q: &mut FairTurnQueue<(&'static str, u64)>,
                    lane_running: &mut [Option<(TurnLease, &'static str, u64, u64)>],
                    events: &mut BinaryHeap<Reverse<BurstEvt>>,
                    next_order: &mut u64,
                    exp: &mut Vec<(&'static str, u64)>| {
        for (lane, slot) in lane_running.iter_mut().enumerate().take(lanes) {
            if slot.is_some() {
                continue;
            }
            if let Some(d) = q.pop_for_lane(LaneQuery::open(lane), now_us, exp) {
                let (proj, cpu) = d.item;
                let end_us = now_us + cpu;
                *slot = Some((d.lease, proj, now_us, end_us));
                let order = *next_order;
                *next_order += 1;
                events.push(Reverse(BurstEvt {
                    at_us: end_us,
                    order,
                    kind: BurstEvtKind::LaneDone { lane },
                }));
            }
        }
    };

    dispatch(0, &mut q, &mut lane_running, &mut events, &mut next_order, &mut exp);

    let mut steps = 0u64;
    while let Some(Reverse(evt)) = events.pop() {
        if evt.at_us > SIM_DURATION_US {
            break;
        }
        let now_us = evt.at_us;
        match evt.kind {
            BurstEvtKind::BurstWake { proj_idx } => {
                if proj_idx == 0 {
                    let count = if per_turn_pause { 1 } else { burst_size };
                    for _ in 0..count {
                        q.enqueue(
                            TurnSpec::new_turn("bursty", now_us + 5 * SEC_US),
                            ("bursty", burst_cpu_us),
                            now_us,
                        )
                        .unwrap();
                        bursty_outstanding += 1;
                    }
                } else {
                    q.enqueue(
                        TurnSpec::new_turn("steady", now_us + 5 * SEC_US),
                        ("steady", steady_cpu_us),
                        now_us,
                    )
                    .unwrap();
                    steady_outstanding += 1;
                }
            }
            BurstEvtKind::LaneDone { lane } => {
                if let Some((lease, proj, start_us, end_us)) = lane_running[lane].take() {
                    let cpu = end_us - start_us;
                    assert!(q.settle(lease, TurnOutcome::Completed { actual_cpu_us: cpu }, now_us));
                    if proj == "bursty" {
                        cpu_bursty += cpu;
                        bursty_outstanding -= 1;
                        if per_turn_pause || bursty_outstanding == 0 {
                            // Absent from ready for 1 us after settlement!
                            push(&mut events, &mut next_order, now_us + 1, BurstEvtKind::BurstWake { proj_idx: 0 });
                        }
                    } else {
                        cpu_steady += cpu;
                        steady_outstanding -= 1;
                        if both_pause_1us {
                            if steady_outstanding == 0 {
                                push(&mut events, &mut next_order, now_us + 1, BurstEvtKind::BurstWake { proj_idx: 1 });
                            }
                        } else {
                            while steady_outstanding < steady_target {
                                q.enqueue(
                                    TurnSpec::new_turn("steady", now_us + 5 * SEC_US),
                                    ("steady", steady_cpu_us),
                                    now_us,
                                )
                                .unwrap();
                                steady_outstanding += 1;
                            }
                        }
                    }
                }
            }
            BurstEvtKind::IoReady { .. } => unreachable!(),
        }
        dispatch(now_us, &mut q, &mut lane_running, &mut events, &mut next_order, &mut exp);
        steps += 1;
        if steps.is_multiple_of(5_000) {
            q.assert_invariants();
        }
    }

    for slot in &mut lane_running {
        if let Some((lease, _, start_us, _)) = slot.take() {
            let ran = SIM_DURATION_US.saturating_sub(start_us);
            assert!(q.settle(lease, TurnOutcome::Completed { actual_cpu_us: ran }, SIM_DURATION_US));
        }
    }
    let mut left = Vec::new();
    q.drain_all(SIM_DURATION_US, &mut left);
    q.assert_invariants();

    let total = (cpu_bursty + cpu_steady) as f64;
    (cpu_bursty as f64 / total, cpu_steady as f64 / total)
}

#[test]
fn sim_60s_expensive_single_turn_1us_pause_preserves_debt_1_lane() {
    // 1 lane: bursty submits 1x20ms turn -> settles -> 1us idle -> next 20ms turn
    // vs continuously ready 1ms steady neighbor. Without positive debt retention
    // bursty would steal ~95% CPU; with it, both get 50/50.
    let (sb, ss) = run_burst_1us_pause_sim(1, 1, 20 * MS_US, 1, MS_US, 1, false, false);
    assert!((sb - 0.50).abs() < 0.015, "1-lane 1us-pause debt lost: bursty={sb:.4} steady={ss:.4}");
}

#[test]
fn sim_60s_empty_queue_1us_pause_preserves_positive_debt() {
    // 1 lane, 60s: after every completed wave `active_projects` genuinely drops to 0
    // for 1 us (entire scheduler completely empty!). When both projects submit again
    // 1 us later (heavy 20ms vs light 2ms), heavy's retained positive debt must NOT
    // be wiped by the empty-queue pause -> exact 50/50 CPU share.
    let mut q: FairTurnQueue<(&'static str, u64)> = FairTurnQueue::default();
    let mut exp = Vec::new();
    let mut now_us = 0u64;
    let mut cpu_heavy = 0u64;
    let mut cpu_light = 0u64;
    let mut empty_gaps = 0u64;

    while now_us < SIM_DURATION_US {
        assert_eq!(q.stats().active_projects, 0);
        // Both arrive after a 1 us completely-idle gap.
        now_us += 1;
        empty_gaps += 1;
        q.enqueue(TurnSpec::new_turn("heavy", now_us + 5 * SEC_US), ("heavy", 20 * MS_US), now_us)
            .unwrap();
        q.enqueue(TurnSpec::new_turn("light", now_us + 5 * SEC_US), ("light", 2 * MS_US), now_us)
            .unwrap();

        // Dispatch exactly 1 turn, then cancel/drain the unchosen turn? No: run the
        // chosen turn and let the other wait? If we run 1 turn and let the other expire
        // or cancel, that's artificial; instead, run the chosen turn while the loser
        // cancels and re-submits after a 1 us gap, OR run a batch of 1 turn per project:
        // Specifically: pop the winner, cancel the unchosen one (simulating a client
        // retrying after 1 us), settle winner -> active_projects hits 0 again!
        let d = q.pop_for_lane(LaneQuery::open(0), now_us, &mut exp).unwrap();
        let (winner, dur) = d.item;
        let loser = if winner == "heavy" { "light" } else { "heavy" };
        let mut dropped = Vec::new();
        assert_eq!(q.cancel_project(loser, now_us, &mut dropped), 1);
        now_us += dur;
        assert!(q.settle(d.lease, TurnOutcome::Completed { actual_cpu_us: dur }, now_us));
        if winner == "heavy" {
            cpu_heavy += dur;
        } else {
            cpu_light += dur;
        }
    }

    assert!(empty_gaps > 10_000);
    let total = (cpu_heavy + cpu_light) as f64;
    let sh = cpu_heavy as f64 / total;
    let sl = cpu_light as f64 / total;
    assert!(
        (sh - 0.50).abs() < 0.015,
        "positive debt wiped across active_projects==0 1us gaps: heavy={sh:.4} light={sl:.4}"
    );
    q.assert_invariants();
}

#[test]
fn sim_60s_expensive_short_bursts_1us_pause_multi_lane_and_weights() {
    // 4 lanes: 4 concurrent bursty senders each pausing 1us after settlement (no queue
    // backlog) vs continuously ready 1ms steady neighbor, for weights 1:1 and 1:2.
    let (sb1, ss1) = run_burst_1us_pause_sim(4, 4, 20 * MS_US, 1, MS_US, 1, false, true);
    assert!((sb1 - 0.50).abs() < 0.02, "4-lane 1:1 1us-pause: bursty={sb1:.4} steady={ss1:.4}");

    let (sb2, ss2) = run_burst_1us_pause_sim(4, 4, 20 * MS_US, 1, MS_US, 2, false, true);
    assert!(
        (sb2 - (1.0 / 3.0)).abs() < 0.02,
        "4-lane 1:2 1us-pause: bursty={sb2:.4} steady={ss2:.4}"
    );
    assert!((ss2 - (2.0 / 3.0)).abs() < 0.02);

    // Synchronized wave barrier (4x20ms wave drains to 0 -> 1us pause -> next wave):
    // bursty never exceeds its fair share (50%) and idle tail lanes are work-conserving.
    let (sb_wave, ss_wave) = run_burst_1us_pause_sim(4, 4, 20 * MS_US, 1, MS_US, 1, false, false);
    assert!(
        (0.38..=0.51).contains(&sb_wave) && (sb_wave + ss_wave - 1.0).abs() < 1e-6,
        "4-lane wave barrier exceeded fair share or starved: bursty={sb_wave:.4} steady={ss_wave:.4}"
    );
}

#[test]
fn sim_60s_pinned_continuations_and_weights_multi_lane() {
    // 4 lanes, 60s, weights 1:2. Each request runs:
    //   New turn -> 500us async I/O -> Pinned(lane) continuation on same lane.
    // While an invocation is in async I/O on `lane`, the isolate stays locked to that
    // project (matching V8 tenant-isolate boundaries in worker.rs) and only unlocks
    // once all active invocations on that lane complete.
    let lanes = 4usize;
    let mut q: FairTurnQueue<(usize, u64, bool)> = FairTurnQueue::default();
    let names = ["p-w1", "p-w2"];
    let new_costs = [12 * MS_US, 2 * MS_US];
    let cont_costs = [6 * MS_US, MS_US];
    q.set_project_weight("p-w2", 2).unwrap();

    type PinnedRunning = Option<(TurnLease, usize, u64, u64, bool)>;
    let mut events: BinaryHeap<Reverse<BurstEvt>> = BinaryHeap::new();
    let mut next_order = 1u64;
    let mut next_inv_id = 1u64;
    let mut queued_new = [0usize; 2];
    let mut lane_running: Vec<PinnedRunning> = (0..lanes).map(|_| None).collect();
    let mut lane_active_proj: Vec<Option<(usize, usize)>> = vec![None; lanes]; // (proj_idx, live_invs)
    let mut cpu = [0u64; 2];
    let mut exp = Vec::new();

    let refill = |now_us: u64, q: &mut FairTurnQueue<(usize, u64, bool)>, queued_new: &mut [usize; 2]| {
        for p in 0..2 {
            while queued_new[p] < 16 {
                q.enqueue(
                    TurnSpec::new_turn(names[p], now_us + 5 * SEC_US),
                    (p, new_costs[p], true),
                    now_us,
                )
                .unwrap();
                queued_new[p] += 1;
            }
        }
    };

    let dispatch = |now_us: u64,
                    q: &mut FairTurnQueue<(usize, u64, bool)>,
                    queued_new: &mut [usize; 2],
                    lane_running: &mut [PinnedRunning],
                    lane_active_proj: &mut [Option<(usize, usize)>],
                    events: &mut BinaryHeap<Reverse<BurstEvt>>,
                    next_order: &mut u64,
                    exp: &mut Vec<(usize, u64, bool)>| {
        for lane in 0..lanes {
            if lane_running[lane].is_some() {
                continue;
            }
            let query = match lane_active_proj[lane] {
                Some((p_idx, live)) if live >= 4 => LaneQuery::locked(lane, names[p_idx]).only_pinned(),
                Some((p_idx, _)) => LaneQuery::locked(lane, names[p_idx]),
                None => LaneQuery::open(lane),
            };
            if let Some(d) = q.pop_for_lane(query, now_us, exp) {
                let (p_idx, turn_cpu, is_new) = d.item;
                if is_new {
                    queued_new[p_idx] -= 1;
                    match &mut lane_active_proj[lane] {
                        Some((cur, cnt)) => {
                            assert_eq!(*cur, p_idx);
                            *cnt += 1;
                        }
                        slot @ None => *slot = Some((p_idx, 1)),
                    }
                }
                let end_us = now_us + turn_cpu;
                lane_running[lane] = Some((d.lease, p_idx, now_us, end_us, is_new));
                let order = *next_order;
                *next_order += 1;
                events.push(Reverse(BurstEvt {
                    at_us: end_us,
                    order,
                    kind: BurstEvtKind::LaneDone { lane },
                }));
            }
        }
    };

    refill(0, &mut q, &mut queued_new);
    dispatch(
        0,
        &mut q,
        &mut queued_new,
        &mut lane_running,
        &mut lane_active_proj,
        &mut events,
        &mut next_order,
        &mut exp,
    );

    let mut steps = 0u64;
    while let Some(Reverse(evt)) = events.pop() {
        if evt.at_us > SIM_DURATION_US {
            break;
        }
        let now_us = evt.at_us;
        match evt.kind {
            BurstEvtKind::LaneDone { lane } => {
                if let Some((lease, p_idx, start_us, end_us, is_new)) = lane_running[lane].take() {
                    let dur = end_us - start_us;
                    assert!(q.settle(lease, TurnOutcome::Completed { actual_cpu_us: dur }, now_us));
                    cpu[p_idx] += dur;
                    if is_new {
                        let inv_id = next_inv_id;
                        next_inv_id += 1;
                        let order = next_order;
                        next_order += 1;
                        events.push(Reverse(BurstEvt {
                            at_us: now_us + 500,
                            order,
                            kind: BurstEvtKind::IoReady {
                                lane,
                                inv_id,
                                proj_idx: p_idx,
                                cont_cpu_us: cont_costs[p_idx],
                            },
                        }));
                    } else if let Some((_, cnt)) = &mut lane_active_proj[lane] {
                        *cnt -= 1;
                        if *cnt == 0 {
                            lane_active_proj[lane] = None;
                        }
                    }
                }
            }
            BurstEvtKind::IoReady {
                lane,
                inv_id,
                proj_idx,
                cont_cpu_us,
            } => {
                q.enqueue(
                    TurnSpec::continuation(names[proj_idx], lane, inv_id, now_us + 5 * SEC_US),
                    (proj_idx, cont_cpu_us, false),
                    now_us,
                )
                .unwrap();
            }
            BurstEvtKind::BurstWake { .. } => unreachable!(),
        }
        refill(now_us, &mut q, &mut queued_new);
        dispatch(
            now_us,
            &mut q,
            &mut queued_new,
            &mut lane_running,
            &mut lane_active_proj,
            &mut events,
            &mut next_order,
            &mut exp,
        );
        steps += 1;
        if steps.is_multiple_of(5_000) {
            q.assert_invariants();
        }
    }

    for slot in &mut lane_running {
        if let Some((lease, _, start_us, _, _)) = slot.take() {
            let ran = SIM_DURATION_US.saturating_sub(start_us);
            assert!(q.settle(lease, TurnOutcome::Completed { actual_cpu_us: ran }, SIM_DURATION_US));
        }
    }
    let mut left = Vec::new();
    q.drain_all(SIM_DURATION_US, &mut left);
    q.assert_invariants();

    let total = (cpu[0] + cpu[1]) as f64;
    let s1 = cpu[0] as f64 / total;
    let s2 = cpu[1] as f64 / total;
    assert!(
        (s1 - (1.0 / 3.0)).abs() < 0.03,
        "4-lane pinned continuation 1:2 drifted: p-w1={s1:.4} p-w2={s2:.4}"
    );
    assert!((s2 - (2.0 / 3.0)).abs() < 0.03);
}

// -----------------------------------------------------------------------------
// Unit tests for core invariants
// -----------------------------------------------------------------------------

#[test]
fn positive_debt_survives_idle_churn_and_is_bounded() {
    let cfg = FairQueueConfig {
        max_idle_projects: 4,
        max_idle_debt_us: 100 * MS_US,
        idle_debt_ttl_us: 5 * SEC_US,
        ..FairQueueConfig::default()
    };
    let mut q: FairTurnQueue<&'static str> = FairTurnQueue::new(cfg).unwrap();
    let mut exp = Vec::new();

    // Hog burns 500ms in one turn -> capped to max_idle_debt_us (100ms) when idle.
    q.enqueue(TurnSpec::new_turn("hog", 10 * SEC_US), "h", 0).unwrap();
    let d = q.pop_for_lane(LaneQuery::open(0), 0, &mut exp).unwrap();
    assert!(q.settle(d.lease, TurnOutcome::Completed { actual_cpu_us: 500 * MS_US }, 500 * MS_US));
    assert_eq!(q.idle_debt["hog"].actual_vruntime, scale_cpu(100 * MS_US, 1));

    // Churn 20 tiny 1ms transient projects to fill and overflow the 4-entry idle table.
    // Because zero/small-debt entries evict before larger positive debt, "hog" stays!
    for i in 0..20u64 {
        let name = format!("t-{i}");
        let t = 500 * MS_US + i * 2 * MS_US;
        q.enqueue(TurnSpec::new_turn(&name, t + SEC_US), "t", t).unwrap();
        let dt = q.pop_for_lane(LaneQuery::open(0), t, &mut exp).unwrap();
        assert!(q.settle(dt.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, t + MS_US));
    }
    assert!(
        q.idle_debt.contains_key("hog"),
        "cheap transient churn evicted hog's positive debt!"
    );

    // After idle_debt_ttl_us elapses, stale debt expires cleanly to virtual_clock (no credit).
    let after_ttl = 500 * MS_US + cfg.idle_debt_ttl_us + 100 * MS_US;
    q.enqueue(TurnSpec::new_turn("hog", after_ttl + SEC_US), "h2", after_ttl)
        .unwrap();
    let slot = q.active_index["hog"] as usize;
    assert_eq!(q.slots[slot].as_ref().unwrap().actual_vruntime, q.virtual_clock);
    let mut left = Vec::new();
    q.drain_all(after_ttl, &mut left);
    q.assert_invariants();
}

#[test]
fn fifo_preserved_within_project() {
    let mut q = FairTurnQueue::default();
    for i in 1..=10u64 {
        let mut spec = TurnSpec::new_turn("p1", 10 * SEC_US);
        spec.affinity = match i % 3 {
            0 => LaneAffinity::Pinned(0),
            1 => LaneAffinity::Any,
            _ => LaneAffinity::Preferred(1),
        };
        q.enqueue(spec, i, 100).unwrap();
    }
    let mut exp = Vec::new();
    let mut seen = Vec::new();
    while let Some(d) = q.pop_for_lane(LaneQuery::open(0), 200, &mut exp) {
        seen.push(d.item);
        assert!(q.settle(d.lease, TurnOutcome::Completed { actual_cpu_us: 500 }, 700));
    }
    assert_eq!(seen, (1..=10).collect::<Vec<_>>());
    assert!(exp.is_empty());
    q.assert_invariants();
}

#[test]
fn reconciliation_refunds_overestimate_and_charges_underestimate() {
    let mut q = FairTurnQueue::default();
    let mut s1 = TurnSpec::new_turn("p1", 10 * SEC_US);
    s1.estimated_cpu_us = Some(50 * MS_US);
    let mut s2 = TurnSpec::new_turn("p2", 10 * SEC_US);
    s2.estimated_cpu_us = Some(MS_US);
    q.enqueue(s1, "a", 0).unwrap();
    q.enqueue(s2, "b", 0).unwrap();

    let mut exp = Vec::new();
    let d1 = q.pop_for_lane(LaneQuery::open(0), 0, &mut exp).unwrap();
    let d2 = q.pop_for_lane(LaneQuery::open(1), 0, &mut exp).unwrap();
    assert_eq!(d1.lease.estimated_cpu_us, 50 * MS_US);
    assert_eq!(d2.lease.estimated_cpu_us, MS_US);

    assert!(q.settle(d1.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, MS_US));
    q.enqueue(TurnSpec::new_turn("p2", 10 * SEC_US), "p2-next", MS_US).unwrap();
    q.enqueue(TurnSpec::new_turn("p1", 10 * SEC_US), "p1-next", MS_US).unwrap();
    assert!(q.settle(d2.lease, TurnOutcome::Failed { actual_cpu_us: 40 * MS_US }, 40 * MS_US));

    let first = q.pop_for_lane(LaneQuery::open(0), 40 * MS_US, &mut exp).unwrap();
    assert_eq!(first.item, "p1-next");
    assert!(q.settle(first.lease, TurnOutcome::CancelledBeforeRun, 40 * MS_US));
    let mut left = Vec::new();
    q.drain_all(40 * MS_US, &mut left);
    q.assert_invariants();
}

#[test]
fn long_inflight_turn_does_not_freeze_virtual_clock_for_idle_wakeup() {
    let mut q = FairTurnQueue::default();
    let mut exp = Vec::new();
    let mut sa = TurnSpec::new_turn("long-a", 10 * SEC_US);
    sa.estimated_cpu_us = Some(400 * MS_US);
    q.enqueue(sa, "a0", 0).unwrap();
    let da = q.pop_for_lane(LaneQuery::open(0), 0, &mut exp).unwrap();

    for i in 0..300u64 {
        let t = i * MS_US;
        q.enqueue(TurnSpec::new_turn("fast-b", 10 * SEC_US), "b", t).unwrap();
        let db = q.pop_for_lane(LaneQuery::open(1), t, &mut exp).unwrap();
        assert!(q.settle(db.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, t + MS_US));
    }
    assert!(q.virtual_clock >= scale_cpu(295 * MS_US, 1));

    q.enqueue(TurnSpec::new_turn("wake-c", 10 * SEC_US), "c", 300 * MS_US).unwrap();
    let slot_c = q.active_index["wake-c"] as usize;
    assert!(q.slots[slot_c].as_ref().unwrap().actual_vruntime >= scale_cpu(295 * MS_US, 1));

    assert!(q.settle(da.lease, TurnOutcome::Completed { actual_cpu_us: 400 * MS_US }, 400 * MS_US));
    let mut left = Vec::new();
    q.drain_all(400 * MS_US, &mut left);
    q.assert_invariants();
}

#[test]
fn lane_affinity_pinned_locked_preferred_and_abort_lane() {
    let mut q = FairTurnQueue::default();
    let mut exp = Vec::new();

    // Soft preferred tie-break + work-conservation fallback.
    let mut s1 = TurnSpec::new_turn("p1", 10 * SEC_US);
    s1.affinity = LaneAffinity::Preferred(0);
    let mut s2 = TurnSpec::new_turn("p2", 10 * SEC_US);
    s2.affinity = LaneAffinity::Preferred(1);
    q.enqueue(s1, "p1-t", 0).unwrap();
    q.enqueue(s2, "p2-t", 0).unwrap();
    let d1 = q.pop_for_lane(LaneQuery::open(1), 0, &mut exp).unwrap();
    assert_eq!(d1.item, "p2-t");
    let d2 = q.pop_for_lane(LaneQuery::open(1), 0, &mut exp).unwrap();
    assert_eq!(d2.item, "p1-t");
    assert!(q.settle(d1.lease, TurnOutcome::Completed { actual_cpu_us: 1000 }, 1000));
    assert!(q.settle(d2.lease, TurnOutcome::Completed { actual_cpu_us: 1000 }, 1000));

    // Pinned(1) skipped by lane 0, run on locked lane 1, and cleaned by abort_lane(1).
    q.enqueue(TurnSpec::continuation("p1", 1, 42, 10 * SEC_US), "c1", 2000).unwrap();
    q.enqueue(TurnSpec::new_turn("p2", 10 * SEC_US), "n2", 2000).unwrap();
    let dn = q.pop_for_lane(LaneQuery::open(0), 2000, &mut exp).unwrap();
    assert_eq!(dn.item, "n2");
    let dc = q.pop_for_lane(LaneQuery::locked(1, "p1").only_pinned(), 2000, &mut exp).unwrap();
    assert_eq!(dc.item, "c1");

    q.enqueue(TurnSpec::continuation("p1", 1, 42, 10 * SEC_US), "c2", 2010).unwrap();
    let mut dropped = Vec::new();
    assert_eq!(q.abort_lane(1, 3 * MS_US, 2020, &mut dropped), 2);
    assert_eq!(dropped, vec!["c2"]);
    assert!(!q.settle(dc.lease, TurnOutcome::CancelledBeforeRun, 2020));
    assert!(q.settle(dn.lease, TurnOutcome::Completed { actual_cpu_us: 1000 }, 2020));
    q.assert_invariants();
}

#[test]
fn cancellation_deadlines_and_continuation_headroom() {
    let cfg = FairQueueConfig {
        max_queued_new: 2,
        max_queued_new_per_project: 2,
        max_queued_continuations: 2,
        max_queued_continuations_per_project: 2,
        ..FairQueueConfig::default()
    };
    let mut q = FairTurnQueue::new(cfg).unwrap();
    let err = q.enqueue(TurnSpec::new_turn("p1", 100), "dead", 100).unwrap_err();
    assert_eq!(err.reason, RejectReason::Expired);
    assert_eq!(err.item, "dead");

    let t1 = q.enqueue(TurnSpec::new_turn("p1", 500), "n1", 100).unwrap();
    let _t2 = q.enqueue(TurnSpec::new_turn("p1", 200), "n2", 100).unwrap();
    assert_eq!(
        q.enqueue(TurnSpec::new_turn("p2", 500), "n3", 100).unwrap_err().reason,
        RejectReason::GlobalQueueFull
    );
    q.enqueue(TurnSpec::continuation("p1", 0, 7, 500), "c1", 100).unwrap();

    assert_eq!(q.cancel_turn(t1, 150), Some("n1"));
    assert_eq!(q.cancel_turn(t1, 150), None);
    let mut cancelled = Vec::new();
    assert_eq!(q.cancel_invocation("p1", 0, 7, 150, &mut cancelled), 1);
    assert_eq!(cancelled, vec!["c1"]);

    let mut exp = Vec::new();
    assert!(q.pop_for_lane(LaneQuery::open(0), 250, &mut exp).is_none());
    assert_eq!(exp, vec!["n2"]);
    q.assert_invariants();
}

#[test]
fn safe_arithmetic_weight_validation_persistence_and_rebase() {
    let cfg = FairQueueConfig {
        max_idle_projects: 2,
        max_weight_overrides: 2,
        ..FairQueueConfig::default()
    };
    let mut q: FairTurnQueue<&'static str> = FairTurnQueue::new(cfg).unwrap();
    assert_eq!(q.set_project_weight("p1", 0), Err(FairQueueError::InvalidWeight(0)));
    assert_eq!(
        q.set_project_weight("p1", MAX_WEIGHT + 1),
        Err(FairQueueError::InvalidWeight(MAX_WEIGHT + 1))
    );
    assert_eq!(q.set_project_weight("", 2), Err(FairQueueError::InvalidProjectId));

    q.set_project_weight("vip", 4).unwrap();
    q.set_project_weight("p1", MAX_WEIGHT).unwrap();
    assert_eq!(q.set_project_weight("p2", 2), Err(FairQueueError::WeightTableFull(2)));

    // Checked byte addition prevents usize::MAX wraparound.
    let mut huge = TurnSpec::new_turn("p1", u64::MAX);
    huge.estimated_bytes = usize::MAX;
    assert_eq!(q.enqueue(huge, "x", 0).unwrap_err().reason, RejectReason::GlobalMemoryLimit);

    // Extreme u64::MAX CPU & timestamp never panic or overflow.
    let mut exp = Vec::new();
    q.enqueue(TurnSpec::new_turn("p1", u64::MAX), "big", u64::MAX - 10).unwrap();
    let d = q.pop_for_lane(LaneQuery::open(0), u64::MAX - 5, &mut exp).unwrap();
    assert!(q.settle(d.lease, TurnOutcome::Completed { actual_cpu_us: u64::MAX }, u64::MAX));

    // Churn 500 projects: slab stays bounded, and "vip" weight override persists!
    for i in 0..500u64 {
        let name = format!("s-{i}");
        q.enqueue(TurnSpec::new_turn(&name, (i + 1) * SEC_US), "s", i * MS_US).unwrap();
        let ds = q.pop_for_lane(LaneQuery::open(0), i * MS_US, &mut exp).unwrap();
        assert!(q.settle(ds.lease, TurnOutcome::Completed { actual_cpu_us: 500 }, i * MS_US + 500));
    }
    assert!(q.slots.len() <= cfg.max_active_projects + 1);
    assert_eq!(q.project_weight("vip"), 4);
    q.reset_project_weight("p1");
    assert_eq!(q.project_weight("p1"), DEFAULT_WEIGHT);

    // Trigger rebase near REBASE_THRESHOLD and verify ordering & idle_debt rebase.
    q.virtual_clock = REBASE_THRESHOLD;
    q.enqueue(TurnSpec::new_turn("a", 10 * SEC_US), "a1", 0).unwrap();
    q.enqueue(TurnSpec::new_turn("b", 10 * SEC_US), "b1", 0).unwrap();
    let da = q.pop_for_lane(LaneQuery::open(0), 0, &mut exp).unwrap();
    assert!(q.stats().total_rebased >= 1);
    assert!(q.virtual_clock < REBASE_THRESHOLD);
    assert!(q.settle(da.lease, TurnOutcome::Completed { actual_cpu_us: 1000 }, 1000));
    let db = q.pop_for_lane(LaneQuery::open(0), 1000, &mut exp).unwrap();
    assert_eq!(db.item, "b1");
    assert!(q.settle(db.lease, TurnOutcome::Completed { actual_cpu_us: 1000 }, 2000));
    q.assert_invariants();
}

// -----------------------------------------------------------------------------
// Overhead measurement for 1 / 10 / 1000 active projects (including errors & cancels)
// -----------------------------------------------------------------------------

#[test]
fn bench_overhead_1_10_1000_active_projects() {
    let iters = 20_000usize;
    let mut exp = Vec::new();
    let mut scratch = Vec::new();

    for &active_n in &[1usize, 10, 1_000] {
        let cfg = FairQueueConfig {
            max_queued_new: (active_n * 4).max(512),
            max_queued_new_per_project: 32,
            max_queued_continuations: (active_n * 2).max(512),
            max_queued_continuations_per_project: 32,
            max_active_projects: active_n.max(64),
            max_idle_projects: active_n.min(512),
            ..FairQueueConfig::default()
        };
        let mut q: FairTurnQueue<u64> = FairTurnQueue::new(cfg).unwrap();
        let names: Vec<String> = (0..active_n).map(|i| format!("proj-{i}")).collect();

        // Warm up with `active_n` simultaneously active projects (2 queued turns each).
        for (i, name) in names.iter().enumerate() {
            q.enqueue(TurnSpec::new_turn(name, 100 * SEC_US), i as u64, 0).unwrap();
            q.enqueue(TurnSpec::new_turn(name, 100 * SEC_US), i as u64, 0).unwrap();
        }
        assert_eq!(q.stats().active_projects, active_n);

        // 1. Steady hot-path: enqueue + pop_for_lane + settle(Completed).
        let t0 = Instant::now();
        for step in 0..iters {
            let now = (step as u64) * 100;
            let d = q.pop_for_lane(LaneQuery::open(step % 4), now, &mut exp).unwrap();
            let pid = d.project_id.clone();
            assert!(q.settle(d.lease, TurnOutcome::Completed { actual_cpu_us: 1_000 + (step as u64 % 500) }, now + 50));
            q.enqueue(TurnSpec::new_turn(&pid, now + 10 * SEC_US), step as u64, now + 50).unwrap();
        }
        let steady_ns = t0.elapsed().as_nanos() as f64 / iters as f64;

        // 2. Error & cancellation burst: rejected enqueue, cancel_turn, Failed,
        //    CancelledBeforeRun, and expired turn purge.
        let err_iters = 10_000usize;
        let t1 = Instant::now();
        for step in 0..err_iters {
            let now = 50 * SEC_US + (step as u64) * 100;
            let name = &names[step % active_n];
            match step % 4 {
                0 => {
                    // Already-expired rejection.
                    let _ = q.enqueue(TurnSpec::new_turn(name, now), step as u64, now);
                }
                1 => {
                    // Enqueue + immediate cancel_turn.
                    if let Ok(tk) = q.enqueue(TurnSpec::new_turn(name, now + SEC_US), step as u64, now) {
                        let _ = q.cancel_turn(tk, now + 1);
                    }
                }
                2 => {
                    // Pop + Failed settlement + re-enqueue.
                    if let Some(d) = q.pop_for_lane(LaneQuery::open(step % 4), now, &mut exp) {
                        let pid = d.project_id.clone();
                        let _ = q.settle(d.lease, TurnOutcome::Failed { actual_cpu_us: 250 }, now + 10);
                        let _ = q.enqueue(TurnSpec::new_turn(&pid, now + 10 * SEC_US), step as u64, now + 10);
                    }
                }
                _ => {
                    // Pop + CancelledBeforeRun settlement + re-enqueue.
                    if let Some(d) = q.pop_for_lane(LaneQuery::open(step % 4), now, &mut exp) {
                        let pid = d.project_id.clone();
                        let _ = q.settle(d.lease, TurnOutcome::CancelledBeforeRun, now + 5);
                        let _ = q.enqueue(TurnSpec::new_turn(&pid, now + 10 * SEC_US), step as u64, now + 5);
                    }
                }
            }
        }
        let err_ns = t1.elapsed().as_nanos() as f64 / err_iters as f64;

        println!(
            "[fair_queue bench] active={active_n:4} | steady(pop+settle+enq)={steady_ns:7.1} ns/op | err+cancel={err_ns:7.1} ns/op"
        );

        q.drain_all(200 * SEC_US, &mut scratch);
        scratch.clear();
        q.assert_invariants();
    }
}

#[test]
fn priority_tiers_aging_and_unleased_cpu_charge() {
    let cfg = FairQueueConfig {
        promote_normal_after_us: 50 * MS_US,
        promote_background_after_us: 100 * MS_US,
        ..FairQueueConfig::default()
    };
    let mut q: FairTurnQueue<&'static str> = FairTurnQueue::new(cfg).unwrap();
    let mut exp = Vec::new();

    // Fresh turns follow strict P0 > P1 > P2 order.
    let mut bg = TurnSpec::new_turn("p-bg", 10 * SEC_US);
    bg.priority = 2;
    let mut norm = TurnSpec::new_turn("p-norm", 10 * SEC_US);
    norm.priority = 1;
    let mut crit = TurnSpec::new_turn("p-crit", 10 * SEC_US);
    crit.priority = 0;

    q.enqueue(bg, "bg", 0).unwrap();
    q.enqueue(norm, "norm", 0).unwrap();
    q.enqueue(crit, "crit", 0).unwrap();

    for expected in ["crit", "norm", "bg"] {
        let d = q.pop_for_lane(LaneQuery::open(0), 0, &mut exp).unwrap();
        assert_eq!(d.item, expected);
        assert!(q.settle(d.lease, TurnOutcome::Completed { actual_cpu_us: 1000 }, 1000));
    }

    // Aged P2 (waited 160ms >= 100ms + 50ms -> effective P0 when P0 is present) beats
    // a fresh P0 with higher/equal vruntime via earlier seq, preventing starvation.
    q.enqueue(bg, "bg-aged", 2_000).unwrap();
    q.enqueue(crit, "crit-fresh", 162 * MS_US).unwrap();
    let first = q.pop_for_lane(LaneQuery::open(0), 162 * MS_US, &mut exp).unwrap();
    assert_eq!(first.item, "bg-aged");
    assert!(q.settle(first.lease, TurnOutcome::Completed { actual_cpu_us: 1000 }, 163 * MS_US));
    let second = q.pop_for_lane(LaneQuery::open(0), 163 * MS_US, &mut exp).unwrap();
    assert_eq!(second.item, "crit-fresh");
    assert!(q.settle(second.lease, TurnOutcome::Completed { actual_cpu_us: 1000 }, 164 * MS_US));

    // Unleased CPU charge advances actual_vruntime so a project cannot hide CPU in platform_pump.
    q.enqueue(TurnSpec::new_turn("p-a", 10 * SEC_US), "a", 200 * MS_US).unwrap();
    q.enqueue(TurnSpec::new_turn("p-b", 10 * SEC_US), "b", 200 * MS_US).unwrap();
    q.charge_unleased_cpu("p-a", 50 * MS_US, 200 * MS_US);
    let win = q.pop_for_lane(LaneQuery::open(0), 200 * MS_US, &mut exp).unwrap();
    assert_eq!(win.item, "b");
    assert!(q.settle(win.lease, TurnOutcome::Completed { actual_cpu_us: 1000 }, 201 * MS_US));
    let mut left = Vec::new();
    q.drain_all(201 * MS_US, &mut left);
    q.assert_invariants();
}

#[test]
fn cancel_invocation_and_abort_lane_isolate_identical_ids_across_lanes() {
    // Two lanes share the exact same project_id ("p1"), invocation_id (1),
    // and local continuation token (1). Cancelling or aborting lane 0 must never
    // remove or collide with lane 1's continuation.
    let mut q: FairTurnQueue<(LaneId, u64)> = FairTurnQueue::default();
    q.enqueue(TurnSpec::continuation("p1", 0, 1, 10 * SEC_US), (0, 1), 0)
        .unwrap();
    q.enqueue(TurnSpec::continuation("p1", 1, 1, 10 * SEC_US), (1, 1), 0)
        .unwrap();

    // Cancel (project="p1", lane=0, inv_id=1) -> removes ONLY lane 0's (0, 1).
    let mut removed = Vec::new();
    assert_eq!(q.cancel_invocation("p1", 0, 1, 100, &mut removed), 1);
    assert_eq!(removed, vec![(0, 1)]);

    // Lane 1's (1, 1) is completely untouched and still dispatches on lane 1.
    let mut exp = Vec::new();
    let d1 = q
        .pop_for_lane(LaneQuery::locked(1, "p1").only_pinned(), 100, &mut exp)
        .expect("lane 1 continuation must survive lane 0 cancel");
    assert_eq!(d1.item, (1, 1));
    assert!(q.settle(d1.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 200));

    // Repeat with abort_lane(0) and lane-0 expiry while lane 1 holds identical IDs.
    q.enqueue(TurnSpec::continuation("p1", 0, 1, 500), (0, 1), 200)
        .unwrap();
    q.enqueue(TurnSpec::continuation("p1", 1, 1, 10 * SEC_US), (1, 1), 200)
        .unwrap();
    assert!(q.pop_for_lane(LaneQuery::locked(0, "p1").only_pinned(), 600, &mut exp).is_none());
    assert_eq!(exp, vec![(0, 1)]);

    // Lane 1 still pops its live (1, 1) cleanly.
    exp.clear();
    let d2 = q
        .pop_for_lane(LaneQuery::locked(1, "p1").only_pinned(), 600, &mut exp)
        .expect("lane 1 continuation must survive lane 0 expiry");
    assert_eq!(d2.item, (1, 1));
    assert!(q.settle(d2.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 700));
    q.assert_invariants();
}

#[test]
fn charge_unleased_cpu_charges_evicted_and_never_forgives_via_stale_idle_debt() {
    let cfg = FairQueueConfig {
        max_idle_projects: 2,
        idle_debt_ttl_us: 100 * MS_US,
        ..FairQueueConfig::default()
    };
    let mut q: FairTurnQueue<&'static str> = FairTurnQueue::new(cfg).unwrap();
    let mut exp = Vec::new();

    // Advance virtual_clock to 50ms via active traffic on "driver".
    q.enqueue(TurnSpec::new_turn("driver", 10 * SEC_US), "d1", 0)
        .unwrap();
    let d = q.pop_for_lane(LaneQuery::open(0), 0, &mut exp).unwrap();
    assert!(q.settle(d.lease, TurnOutcome::Completed { actual_cpu_us: 50 * MS_US }, 50 * MS_US));
    // Re-activate "driver" and "peer" so virtual_clock advances to 50ms.
    q.enqueue(TurnSpec::new_turn("driver", 10 * SEC_US), "d2", 50 * MS_US)
        .unwrap();
    let d = q.pop_for_lane(LaneQuery::open(0), 50 * MS_US, &mut exp).unwrap();
    assert!(q.settle(d.lease, TurnOutcome::Completed { actual_cpu_us: 10 * MS_US }, 60 * MS_US));

    // Case 1: Forgotten/evicted project ID gets charged on top of current virtual_clock.
    q.charge_unleased_cpu("evicted", 20 * MS_US, 60 * MS_US);
    q.enqueue(TurnSpec::new_turn("evicted", 10 * SEC_US), "ev", 60 * MS_US)
        .unwrap();
    q.enqueue(TurnSpec::new_turn("fresh", 10 * SEC_US), "fr", 60 * MS_US)
        .unwrap();
    let first = q.pop_for_lane(LaneQuery::open(0), 60 * MS_US, &mut exp).unwrap();
    assert_eq!(
        first.item, "fr",
        "evicted project charged unleased CPU must trail fresh neighbor"
    );
    assert!(q.settle(first.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 61 * MS_US));
    let second = q.pop_for_lane(LaneQuery::open(0), 61 * MS_US, &mut exp).unwrap();
    assert_eq!(second.item, "ev");
    assert!(q.settle(second.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 62 * MS_US));

    // Case 2: Project retires into idle_debt, virtual_clock advances far ahead, and idle_debt
    // becomes lagging/expired; fresh charge_unleased_cpu MUST NOT be forgiven by stale debt.
    q.enqueue(TurnSpec::new_turn("stale", 10 * SEC_US), "s0", 62 * MS_US)
        .unwrap();
    let ds = q.pop_for_lane(LaneQuery::open(0), 62 * MS_US, &mut exp).unwrap();
    assert!(q.settle(ds.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 63 * MS_US));

    // Advance virtual_clock well past "stale"'s recorded actual_vruntime AND past idle_debt_ttl_us.
    let mut now = 200 * MS_US;
    for _ in 0..4 {
        q.enqueue(TurnSpec::new_turn("mover", 10 * SEC_US), "m", now)
            .unwrap();
        let dm = q.pop_for_lane(LaneQuery::open(0), now, &mut exp).unwrap();
        now += 30 * MS_US;
        assert!(q.settle(dm.lease, TurnOutcome::Completed { actual_cpu_us: 30 * MS_US }, now));
    }

    q.charge_unleased_cpu("stale", 15 * MS_US, now);
    q.enqueue(TurnSpec::new_turn("stale", 10 * SEC_US), "stale-next", now)
        .unwrap();
    q.enqueue(TurnSpec::new_turn("clean", 10 * SEC_US), "clean-next", now)
        .unwrap();
    let winner = q.pop_for_lane(LaneQuery::open(0), now, &mut exp).unwrap();
    assert_eq!(
        winner.item, "clean-next",
        "stale/lagging idle_debt must never forgive fresh unleased CPU spend"
    );
    assert!(q.settle(winner.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, now + MS_US));
    let mut left = Vec::new();
    q.drain_all(now + MS_US, &mut left);
    q.assert_invariants();
}

#[test]
fn locked_admission_yields_to_p0_neighbor_and_aged_background_without_throttling_pinned() {
    let cfg = FairQueueConfig {
        promote_background_after_us: 50 * MS_US,
        promote_normal_after_us: 50 * MS_US,
        ..FairQueueConfig::default()
    };
    let mut q: FairTurnQueue<&'static str> = FairTurnQueue::new(cfg).unwrap();
    let mut exp = Vec::new();

    // Give project "hog" higher vruntime than neighbors.
    q.enqueue(TurnSpec::new_turn("hog", 10 * SEC_US), "hog-seed", 0)
        .unwrap();
    let seed = q.pop_for_lane(LaneQuery::open(0), 0, &mut exp).unwrap();
    assert!(q.settle(seed.lease, TurnOutcome::Completed { actual_cpu_us: 40 * MS_US }, 40 * MS_US));

    // Case 1: Both "hog" and "p0-neighbor" submit P0 New turns. Locked lane for "hog" MUST
    // stop admitting hog's P0 New turn when p0-neighbor has lower eff, yet MUST still run
    // hog's real pinned continuation on lane 0.
    let mut hog_p0 = TurnSpec::new_turn("hog", 10 * SEC_US);
    hog_p0.priority = 0;
    let mut peer_p0 = TurnSpec::new_turn("p0-neighbor", 10 * SEC_US);
    peer_p0.priority = 0;
    q.enqueue(hog_p0, "hog-p0-new", 40 * MS_US).unwrap();
    q.enqueue(peer_p0, "peer-p0-new", 40 * MS_US).unwrap();

    assert!(
        q.pop_for_lane(LaneQuery::locked(0, "hog"), 40 * MS_US, &mut exp)
            .is_none(),
        "locked lane must yield hog's fresh P0 New turn to lower-eff P0 neighbor"
    );
    // Real pinned continuation on lane 0 MUST NOT be throttled.
    q.enqueue(TurnSpec::continuation("hog", 0, 1, 10 * SEC_US), "hog-cont", 40 * MS_US)
        .unwrap();
    let cont = q
        .pop_for_lane(LaneQuery::locked(0, "hog"), 40 * MS_US, &mut exp)
        .expect("real pinned continuation must never be throttled");
    assert_eq!(cont.item, "hog-cont");
    assert!(q.settle(cont.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 41 * MS_US));

    // Clear the P0 peer, then test Case 2: aged Background neighbor vs locked Normal hog.
    let peer = q.pop_for_lane(LaneQuery::open(1), 41 * MS_US, &mut exp).unwrap();
    assert_eq!(peer.item, "peer-p0-new");
    assert!(q.settle(peer.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 42 * MS_US));
    let hog_left = q.pop_for_lane(LaneQuery::open(0), 42 * MS_US, &mut exp).unwrap();
    assert_eq!(hog_left.item, "hog-p0-new");
    assert!(q.settle(hog_left.lease, TurnOutcome::Completed { actual_cpu_us: 20 * MS_US }, 62 * MS_US));

    // Enqueue Background turn for "bg-neighbor" at t=62ms; by t=130ms it ages into Normal rank.
    let mut bg = TurnSpec::new_turn("bg-neighbor", 10 * SEC_US);
    bg.priority = 2;
    q.enqueue(bg, "bg-aged-peer", 62 * MS_US).unwrap();
    q.enqueue(TurnSpec::new_turn("hog", 10 * SEC_US), "hog-norm-new", 130 * MS_US)
        .unwrap();

    assert!(
        q.pop_for_lane(LaneQuery::locked(0, "hog"), 130 * MS_US, &mut exp)
            .is_none(),
        "locked lane must yield hog's fresh Normal New turn to aged Background neighbor"
    );
    // Again, hog's real pinned continuation still drains immediately.
    q.enqueue(TurnSpec::continuation("hog", 0, 2, 10 * SEC_US), "hog-cont-2", 130 * MS_US)
        .unwrap();
    let cont2 = q
        .pop_for_lane(LaneQuery::locked(0, "hog"), 130 * MS_US, &mut exp)
        .expect("pinned continuation must still drain while aged Background waits");
    assert_eq!(cont2.item, "hog-cont-2");
    assert!(q.settle(cont2.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 131 * MS_US));

    let mut left = Vec::new();
    q.drain_all(131 * MS_US, &mut left);
    q.assert_invariants();
}

#[test]
fn open_lane_gives_atomic_priority_to_pinned_over_lower_vruntime_p0_and_aged_normal_and_clears_on_expiry_cancel()
{
    let cfg = FairQueueConfig {
        promote_normal_after_us: 50 * MS_US,
        affinity_slack_us: 0,
        ..FairQueueConfig::default()
    };
    let mut q: FairTurnQueue<&'static str> = FairTurnQueue::new(cfg).unwrap();
    let mut exp = Vec::new();

    // Give "heavy-parent" a very large vruntime (500ms) so foreign P0 / aged Normal
    // have vastly lower vruntime.
    q.enqueue(TurnSpec::new_turn("heavy-parent", 10 * SEC_US), "seed", 0)
        .unwrap();
    let s = q.pop_for_lane(LaneQuery::open(0), 0, &mut exp).unwrap();
    assert!(q.settle(
        s.lease,
        TurnOutcome::Completed {
            actual_cpu_us: 500 * MS_US
        },
        500 * MS_US
    ));

    // Foreign lower-vruntime P0 AND aged Normal sit in shared.
    let mut foreign_p0 = TurnSpec::new_turn("foreign-p0", 10 * SEC_US);
    foreign_p0.priority = 0;
    q.enqueue(foreign_p0, "foreign-p0", 500 * MS_US).unwrap();
    q.enqueue(
        TurnSpec::new_turn("foreign-aged-norm", 10 * SEC_US),
        "foreign-aged-norm",
        500 * MS_US,
    )
    .unwrap();

    // Promised nested child of heavy-parent is Pinned to lane 2 (e.g. Idle->Waking or
    // parent just unlocked lane 2). Open lane 2 MUST run its Pinned child before foreign P0
    // or aged Normal, even at t = 600ms when Normal has aged into P0.
    let mut child = TurnSpec::continuation("heavy-parent", 2, 1, 10 * SEC_US);
    child.priority = 0;
    q.enqueue(child, "promised-child", 600 * MS_US).unwrap();

    let d = q
        .pop_for_lane(LaneQuery::open(2), 600 * MS_US, &mut exp)
        .expect("open lane 2 must pop its promised Pinned child first");
    assert_eq!(d.item, "promised-child");
    assert!(q.settle(d.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 601 * MS_US));

    // Expiry case: an expired Pinned child on lane 2 is purged and lane 2 seamlessly
    // falls through to serve foreign-p0 in the same pop_for_lane call.
    let mut expired_child = TurnSpec::continuation("heavy-parent", 2, 2, 605 * MS_US);
    expired_child.priority = 0;
    q.enqueue(expired_child, "expired-child", 601 * MS_US).unwrap();
    exp.clear();
    let d2 = q
        .pop_for_lane(LaneQuery::open(2), 610 * MS_US, &mut exp)
        .expect("after purging expired pinned child, lane 2 must serve shared foreign-p0");
    assert_eq!(exp, vec!["expired-child"]);
    assert_eq!(d2.item, "foreign-p0");
    assert!(q.settle(d2.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 611 * MS_US));

    // Cancel case: cancelling a Pinned child clears pinned_by_lane and lets open lane 2
    // pop the remaining aged Normal turn immediately.
    let mut cancel_child = TurnSpec::continuation("heavy-parent", 2, 3, 10 * SEC_US);
    cancel_child.priority = 0;
    let ticket = q
        .enqueue(cancel_child, "cancelled-child", 611 * MS_US)
        .unwrap();
    assert!(q.has_pinned_for_lane(2));
    assert_eq!(q.cancel_turn(ticket, 612 * MS_US), Some("cancelled-child"));
    assert!(!q.has_pinned_for_lane(2));

    let d3 = q
        .pop_for_lane(LaneQuery::open(2), 612 * MS_US, &mut exp)
        .expect("lane 2 must serve remaining shared turn after pinned cancel");
    assert_eq!(d3.item, "foreign-aged-norm");
    assert!(q.settle(d3.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 613 * MS_US));
    q.assert_invariants();
}

#[test]
fn aging_uses_eligible_front_timestamp_not_foreign_pinned_and_keeps_min_actual_floor() {
    let cfg = FairQueueConfig {
        promote_background_after_us: 100 * MS_US,
        promote_normal_after_us: 100 * MS_US,
        affinity_slack_us: 0,
        ..FairQueueConfig::default()
    };
    let mut q: FairTurnQueue<&'static str> = FairTurnQueue::new(cfg).unwrap();
    let mut exp = Vec::new();

    // Project A has a VERY OLD Pinned continuation on foreign lane 9 (t=0) in Background (P2),
    // PLUS a FRESH shared Background turn at t=200ms.
    let mut a_old_pinned = TurnSpec::continuation("proj-a", 9, 1, 10 * SEC_US);
    a_old_pinned.priority = 2;
    q.enqueue(a_old_pinned, "a-foreign-pinned", 0).unwrap();

    // Project B has a TRULY AGED shared Background turn at t=10ms (aged to P1 by t=200ms),
    // and Project C has a TRULY AGED shared Background turn at t=20ms with LOWER actual_vruntime
    // than B (or lower eff), plus Project N has a fresh Normal turn at t=200ms.
    let mut b_aged = TurnSpec::new_turn("proj-b", 10 * SEC_US);
    b_aged.priority = 2;
    q.enqueue(b_aged, "b-truly-aged-high-vr", 10 * MS_US).unwrap();
    // Give proj-b higher vruntime than proj-c so proj-c should beat proj-b among aged entries.
    q.charge_unleased_cpu("proj-b", 40 * MS_US, 10 * MS_US);

    let mut c_aged = TurnSpec::new_turn("proj-c", 10 * SEC_US);
    c_aged.priority = 2;
    q.enqueue(c_aged, "c-truly-aged-low-vr", 20 * MS_US).unwrap();
    q.charge_unleased_cpu("proj-c", 5 * MS_US, 20 * MS_US);

    let mut a_fresh_shared = TurnSpec::new_turn("proj-a", 10 * SEC_US);
    a_fresh_shared.priority = 2;
    q.enqueue(a_fresh_shared, "a-fresh-shared", 200 * MS_US).unwrap();

    // Open lane 0 at t=200ms:
    // - proj-a's fresh shared MUST NOT be falsely promoted by its old foreign Pinned(lane 9);
    // - proj-a MUST NOT cause an early `break` hiding truly aged proj-b and proj-c;
    // - between truly aged proj-b (vr=40ms) and proj-c (vr=5ms), proj-c MUST win!
    let first = q
        .pop_for_lane(LaneQuery::open(0), 200 * MS_US, &mut exp)
        .expect("lane 0 must pick truly aged proj-c");
    assert_eq!(first.item, "c-truly-aged-low-vr");
    assert!(q.settle(first.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 201 * MS_US));

    // Next must be truly aged proj-b (rank 1), NOT proj-a's fresh shared (still rank 2!).
    let second = q
        .pop_for_lane(LaneQuery::open(0), 201 * MS_US, &mut exp)
        .expect("lane 0 must pick truly aged proj-b before fresh proj-a");
    assert_eq!(second.item, "b-truly-aged-high-vr");
    assert!(q.settle(second.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 202 * MS_US));

    // Also verify `first_actual_in_best_rank` preserves the minimum `actual_vruntime`:
    // Project X has actual=10ms + huge reserved=100ms (eff=110ms, aged rank 1);
    // Project Y has actual=30ms + reserved=0 (eff=30ms, aged rank 1) -> Y wins by eff,
    // but virtual_clock must NOT jump above min(actual_X=10ms, actual_Y=30ms) = 10ms!
    let mut q2: FairTurnQueue<&'static str> = FairTurnQueue::new(cfg).unwrap();
    q2.enqueue(TurnSpec::new_turn("x", 10 * SEC_US), "x-inflight", 0)
        .unwrap();
    let lx = q2.pop_for_lane(LaneQuery::open(0), 0, &mut exp).unwrap();
    assert!(q2.settle(lx.lease, TurnOutcome::Completed { actual_cpu_us: 10 * MS_US }, 10 * MS_US));
    // Put x in-flight with 100ms reservation while its actual_vruntime stays 10ms.
    let mut x_big = TurnSpec::new_turn("x", 10 * SEC_US);
    x_big.estimated_cpu_us = Some(100 * MS_US);
    q2.enqueue(x_big, "x-big", 10 * MS_US).unwrap();
    let x_inflight = q2
        .pop_for_lane(LaneQuery::open(0), 10 * MS_US, &mut exp)
        .unwrap();
    let mut x_aged = TurnSpec::new_turn("x", 10 * SEC_US);
    x_aged.priority = 2;
    q2.enqueue(x_aged, "x-aged", 10 * MS_US).unwrap();

    // Give y actual_vruntime = 30ms (reserved = 0), aged at t=15ms.
    let mut y_aged = TurnSpec::new_turn("y", 10 * SEC_US);
    y_aged.priority = 2;
    q2.enqueue(y_aged, "y-aged", 15 * MS_US).unwrap();
    q2.charge_unleased_cpu("y", 30 * MS_US, 15 * MS_US);

    // At t=200ms both x-aged (actual=10ms, eff=110ms) and y-aged (actual=30ms, eff=30ms)
    // are aged to rank 1. y-aged wins by eff, while virtual_clock floor stays <= 10ms.
    let win = q2
        .pop_for_lane(LaneQuery::open(1), 200 * MS_US, &mut exp)
        .unwrap();
    assert_eq!(win.item, "y-aged");
    assert!(
        q2.virtual_clock <= scale_cpu(10 * MS_US, DEFAULT_WEIGHT),
        "virtual_clock jumped above min actual_vruntime in winning aged rank"
    );
    assert!(q2.settle(win.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 201 * MS_US));
    assert!(q2.settle(x_inflight.lease, TurnOutcome::Completed { actual_cpu_us: MS_US }, 202 * MS_US));

    let mut left = Vec::new();
    q.drain_all(202 * MS_US, &mut left);
    q.assert_invariants();
    q2.drain_all(202 * MS_US, &mut left);
    q2.assert_invariants();
}
