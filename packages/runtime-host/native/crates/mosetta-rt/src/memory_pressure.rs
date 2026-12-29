//! Process and host memory pressure monitor (observation by default, opt-in enforcement).
//!
//! Samples Linux cgroup v2/v1 (including nested ancestor limits and unlimited),
//! host `MemAvailable`, and process RSS with bounded I/O, or uses a portable
//! fallback on non-Linux hosts. Evaluates worst-case pressure against an explicit
//! system reserve with threshold and sample-count hysteresis across `normal`,
//! `trim`, and `shed` levels.
//!
//! Enforcement (`MOSETTA_RT_MEMORY_ENFORCE=1`) is strictly opt-in and requires the
//! monitor to be enabled: upward transitions into `trim`/`shed` clear only optional
//! pure caches once per transition, and `shed` rejects new dynamic project traffic
//! before body reads or V8 entry until pressure recovers or metrics reset.
//! No private filesystem/cgroup paths are published in logs.

#[cfg_attr(target_os = "linux", allow(dead_code))]
mod fallback;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod linux;
#[cfg(test)]
mod tests;

use anyhow::{Result, anyhow, ensure};
use mosetta_ingress::ControlEventLog;
use serde::Serialize;
use serde_json::json;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::MissedTickBehavior;
use tokio_util::sync::CancellationToken;

const MIB: u64 = 1024 * 1024;
const MIN_POLL_INTERVAL_MS: u64 = 50;
const MAX_POLL_INTERVAL_MS: u64 = 60_000;
const MAX_CONFIG_MIB: u64 = 1_048_576; // 1 TiB
const MAX_HYSTERESIS_SAMPLES: u32 = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryPressureLevel {
    Normal = 0,
    Trim = 1,
    Shed = 2,
}

impl MemoryPressureLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Trim => "trim",
            Self::Shed => "shed",
        }
    }

    fn from_u8(raw: u8) -> Self {
        match raw {
            1 => Self::Trim,
            2 => Self::Shed,
            _ => Self::Normal,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CgroupVersion {
    V1,
    V2,
}

impl CgroupVersion {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::V1 => "v1",
            Self::V2 => "v2",
        }
    }
}

/// Finite cgroup constraint observed at one hierarchy level (leaf or ancestor).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CgroupConstraint {
    pub limit_bytes: u64,
    /// Own raw usage at this level (`None` when missing; never substituted from a child).
    pub current_bytes: Option<u64>,
    /// Own working set (`current - inactive_file`) at this level (`None` when `current_bytes` is missing).
    pub working_set_bytes: Option<u64>,
    pub inactive_file_bytes: Option<u64>,
    pub from_ancestor: bool,
}

/// Raw cgroup readings without private paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CgroupSample {
    pub version: CgroupVersion,
    pub limits: Vec<CgroupConstraint>,
    pub leaf_current_bytes: Option<u64>,
    pub leaf_working_set_bytes: Option<u64>,
    pub malformed_limit: bool,
}

/// Raw OS memory sample produced by the Linux or fallback sampler.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct MemorySample {
    pub process_rss_bytes: Option<u64>,
    pub host_total_bytes: Option<u64>,
    pub host_available_bytes: Option<u64>,
    pub cgroup: Option<CgroupSample>,
    pub source: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PressureDriver {
    None,
    Cgroup,
    HostAvailable,
    ProcessLimit,
    ProcessRss,
}

impl PressureDriver {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Cgroup => "cgroup",
            Self::HostAvailable => "host_available",
            Self::ProcessLimit => "process_limit",
            Self::ProcessRss => "process_rss",
        }
    }

    fn priority_rank(self) -> u8 {
        match self {
            Self::Cgroup => 0,
            Self::ProcessLimit => 1,
            Self::HostAvailable => 2,
            Self::ProcessRss => 3,
            Self::None => 4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MetricsHealth {
    Ok,
    Partial,
    Unavailable,
}

impl MetricsHealth {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Partial => "partial",
            Self::Unavailable => "unavailable",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransitionReason {
    Initial,
    PressureEscalated,
    PressureRecovered,
    MetricsUnavailableReset,
    MetricsHealthChanged,
}

impl TransitionReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Initial => "initial",
            Self::PressureEscalated => "pressure_escalated",
            Self::PressureRecovered => "pressure_recovered",
            Self::MetricsUnavailableReset => "metrics_unavailable_reset",
            Self::MetricsHealthChanged => "metrics_health_changed",
        }
    }
}

/// Evaluated snapshot published after each background poll.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MemoryPressureSnapshot {
    pub level: MemoryPressureLevel,
    pub health: MetricsHealth,
    pub driver: PressureDriver,
    pub source: &'static str,
    pub cgroup_version: Option<CgroupVersion>,
    pub limit_from_ancestor: bool,
    pub effective_limit_bytes: Option<u64>,
    pub system_reserve_bytes: u64,
    pub usable_budget_bytes: Option<u64>,
    pub used_bytes: Option<u64>,
    pub available_bytes: Option<u64>,
    pub available_above_reserve_bytes: Option<u64>,
    pub pressure_ratio: Option<f64>,
    pub process_rss_bytes: Option<u64>,
    pub host_total_bytes: Option<u64>,
    pub host_available_bytes: Option<u64>,
    pub consecutive_missing_samples: u32,
    pub sample_count: u64,
    pub observed_at_ms: u64,
}

impl MemoryPressureSnapshot {
    fn initial(system_reserve_bytes: u64) -> Self {
        Self {
            level: MemoryPressureLevel::Normal,
            health: MetricsHealth::Unavailable,
            driver: PressureDriver::None,
            source: "",
            cgroup_version: None,
            limit_from_ancestor: false,
            effective_limit_bytes: None,
            system_reserve_bytes,
            usable_budget_bytes: None,
            used_bytes: None,
            available_bytes: None,
            available_above_reserve_bytes: None,
            pressure_ratio: None,
            process_rss_bytes: None,
            host_total_bytes: None,
            host_available_bytes: None,
            consecutive_missing_samples: 0,
            sample_count: 0,
            observed_at_ms: 0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MemoryPressureEvent {
    pub previous_level: MemoryPressureLevel,
    pub level: MemoryPressureLevel,
    pub previous_health: MetricsHealth,
    pub health: MetricsHealth,
    pub reason: TransitionReason,
    pub snapshot: MemoryPressureSnapshot,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MemoryPressureConfig {
    pub enabled: bool,
    /// Strictly opt-in enforcement (`MOSETTA_RT_MEMORY_ENFORCE=1`); observation-only when `false`.
    pub enforce: bool,
    pub poll_interval: Duration,
    /// Explicit reserve kept for SQL, TLS, control plane, and system operations.
    pub system_reserve_bytes: u64,
    /// Optional operator ceiling override (`min(detected, override)`).
    pub memory_limit_override_bytes: Option<u64>,
    pub trim_enter_ratio: f64,
    pub trim_exit_ratio: f64,
    pub shed_enter_ratio: f64,
    pub shed_exit_ratio: f64,
    pub escalate_samples: u32,
    pub recover_samples: u32,
    pub missing_metrics_reset_samples: u32,
}

impl Default for MemoryPressureConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            enforce: false,
            poll_interval: Duration::from_secs(1),
            system_reserve_bytes: 128 * MIB,
            memory_limit_override_bytes: None,
            trim_enter_ratio: 0.75,
            trim_exit_ratio: 0.65,
            shed_enter_ratio: 0.90,
            shed_exit_ratio: 0.80,
            escalate_samples: 2,
            recover_samples: 3,
            missing_metrics_reset_samples: 3,
        }
    }
}

impl MemoryPressureConfig {
    pub fn from_env(get: impl Fn(&str) -> Option<String>) -> Result<Self> {
        let mut cfg = Self::default();

        if let Some(raw) = get("MOSETTA_RT_MEMORY_MONITOR") {
            cfg.enabled = parse_bool("MOSETTA_RT_MEMORY_MONITOR", &raw)?;
        }

        if let Some(raw) = get("MOSETTA_RT_MEMORY_ENFORCE") {
            cfg.enforce = parse_bool("MOSETTA_RT_MEMORY_ENFORCE", &raw)?;
        }

        if let Some(raw) = get("MOSETTA_RT_MEMORY_POLL_MS") {
            let ms = raw.parse::<u64>().map_err(|_| {
                anyhow!(
                    "MOSETTA_RT_MEMORY_POLL_MS must be an integer in {MIN_POLL_INTERVAL_MS}..={MAX_POLL_INTERVAL_MS}"
                )
            })?;
            cfg.poll_interval = Duration::from_millis(ms);
        }

        if let Some(raw) = get("MOSETTA_RT_MEMORY_RESERVE_MB") {
            let mb = raw
                .parse::<u64>()
                .ok()
                .filter(|v| (1..=MAX_CONFIG_MIB).contains(v))
                .ok_or_else(|| {
                    anyhow!("MOSETTA_RT_MEMORY_RESERVE_MB must be 1..={MAX_CONFIG_MIB} MiB")
                })?;
            cfg.system_reserve_bytes = mb.saturating_mul(MIB);
        }

        if let Some(raw) = get("MOSETTA_RT_MEMORY_LIMIT_MB") {
            let mb = raw
                .parse::<u64>()
                .ok()
                .filter(|v| (1..=MAX_CONFIG_MIB).contains(v))
                .ok_or_else(|| {
                    anyhow!("MOSETTA_RT_MEMORY_LIMIT_MB must be 1..={MAX_CONFIG_MIB} MiB")
                })?;
            cfg.memory_limit_override_bytes = Some(mb.saturating_mul(MIB));
        }

        if let Some(raw) = get("MOSETTA_RT_MEMORY_TRIM_ENTER_RATIO") {
            cfg.trim_enter_ratio = parse_ratio("MOSETTA_RT_MEMORY_TRIM_ENTER_RATIO", &raw)?;
        }
        if let Some(raw) = get("MOSETTA_RT_MEMORY_TRIM_EXIT_RATIO") {
            cfg.trim_exit_ratio = parse_ratio("MOSETTA_RT_MEMORY_TRIM_EXIT_RATIO", &raw)?;
        }
        if let Some(raw) = get("MOSETTA_RT_MEMORY_SHED_ENTER_RATIO") {
            cfg.shed_enter_ratio = parse_ratio("MOSETTA_RT_MEMORY_SHED_ENTER_RATIO", &raw)?;
        }
        if let Some(raw) = get("MOSETTA_RT_MEMORY_SHED_EXIT_RATIO") {
            cfg.shed_exit_ratio = parse_ratio("MOSETTA_RT_MEMORY_SHED_EXIT_RATIO", &raw)?;
        }

        if let Some(raw) = get("MOSETTA_RT_MEMORY_ESCALATE_SAMPLES") {
            cfg.escalate_samples = parse_samples("MOSETTA_RT_MEMORY_ESCALATE_SAMPLES", &raw)?;
        }
        if let Some(raw) = get("MOSETTA_RT_MEMORY_RECOVER_SAMPLES") {
            cfg.recover_samples = parse_samples("MOSETTA_RT_MEMORY_RECOVER_SAMPLES", &raw)?;
        }
        if let Some(raw) = get("MOSETTA_RT_MEMORY_MISSING_RESET_SAMPLES") {
            cfg.missing_metrics_reset_samples =
                parse_samples("MOSETTA_RT_MEMORY_MISSING_RESET_SAMPLES", &raw)?;
        }

        cfg.validate()?;
        Ok(cfg)
    }

    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.enforce || self.enabled,
            "MOSETTA_RT_MEMORY_ENFORCE requires MOSETTA_RT_MEMORY_MONITOR to be enabled"
        );
        let min_poll = Duration::from_millis(MIN_POLL_INTERVAL_MS);
        let max_poll = Duration::from_millis(MAX_POLL_INTERVAL_MS);
        ensure!(
            self.poll_interval >= min_poll && self.poll_interval <= max_poll,
            "poll_interval must be within {MIN_POLL_INTERVAL_MS}..={MAX_POLL_INTERVAL_MS} ms"
        );
        ensure!(
            self.system_reserve_bytes > 0,
            "system_reserve_bytes must be greater than zero"
        );
        if let Some(limit) = self.memory_limit_override_bytes {
            ensure!(
                limit > self.system_reserve_bytes,
                "memory_limit_override_bytes ({limit}) must exceed system_reserve_bytes ({})",
                self.system_reserve_bytes
            );
        }

        for (name, val) in [
            ("trim_exit_ratio", self.trim_exit_ratio),
            ("trim_enter_ratio", self.trim_enter_ratio),
            ("shed_exit_ratio", self.shed_exit_ratio),
            ("shed_enter_ratio", self.shed_enter_ratio),
        ] {
            ensure!(
                val.is_finite() && val > 0.0 && val < 1.0,
                "{name} must be finite and strictly between 0.0 and 1.0"
            );
        }

        ensure!(
            self.trim_exit_ratio < self.trim_enter_ratio,
            "trim_exit_ratio ({}) must be strictly less than trim_enter_ratio ({}) for hysteresis",
            self.trim_exit_ratio,
            self.trim_enter_ratio
        );
        ensure!(
            self.shed_exit_ratio < self.shed_enter_ratio,
            "shed_exit_ratio ({}) must be strictly less than shed_enter_ratio ({}) for hysteresis",
            self.shed_exit_ratio,
            self.shed_enter_ratio
        );
        ensure!(
            self.trim_enter_ratio < self.shed_enter_ratio,
            "trim_enter_ratio ({}) must be strictly less than shed_enter_ratio ({})",
            self.trim_enter_ratio,
            self.shed_enter_ratio
        );
        ensure!(
            self.trim_exit_ratio < self.shed_exit_ratio,
            "trim_exit_ratio ({}) must be strictly less than shed_exit_ratio ({})",
            self.trim_exit_ratio,
            self.shed_exit_ratio
        );

        ensure!(
            (1..=MAX_HYSTERESIS_SAMPLES).contains(&self.escalate_samples),
            "escalate_samples must be in 1..={MAX_HYSTERESIS_SAMPLES}"
        );
        ensure!(
            (1..=MAX_HYSTERESIS_SAMPLES).contains(&self.recover_samples),
            "recover_samples must be in 1..={MAX_HYSTERESIS_SAMPLES}"
        );
        ensure!(
            (1..=MAX_HYSTERESIS_SAMPLES).contains(&self.missing_metrics_reset_samples),
            "missing_metrics_reset_samples must be in 1..={MAX_HYSTERESIS_SAMPLES}"
        );

        Ok(())
    }
}

fn parse_bool(name: &str, raw: &str) -> Result<bool> {
    match raw.to_ascii_lowercase().as_str() {
        "1" | "true" | "on" | "yes" => Ok(true),
        "0" | "false" | "off" | "no" => Ok(false),
        _ => Err(anyhow!("{name} must be true/false/1/0/on/off")),
    }
}

fn parse_ratio(name: &str, raw: &str) -> Result<f64> {
    raw.parse::<f64>()
        .map_err(|_| anyhow!("{name} must be a finite floating-point number in (0.0, 1.0)"))
}

fn parse_samples(name: &str, raw: &str) -> Result<u32> {
    raw.parse::<u32>()
        .map_err(|_| anyhow!("{name} must be an integer in 1..={MAX_HYSTERESIS_SAMPLES}"))
}

/// Pure deterministic state machine evaluating samples with hysteresis.
pub struct MemoryPressureEvaluator {
    config: MemoryPressureConfig,
    level: MemoryPressureLevel,
    health: MetricsHealth,
    has_observed: bool,
    escalation_streak: u32,
    recovery_streak: u32,
    recovery_floor: Option<MemoryPressureLevel>,
    consecutive_missing_samples: u32,
    sample_count: u64,
}

impl MemoryPressureEvaluator {
    pub fn new(config: MemoryPressureConfig) -> Result<Self> {
        config.validate()?;
        Ok(Self {
            config,
            level: MemoryPressureLevel::Normal,
            health: MetricsHealth::Unavailable,
            has_observed: false,
            escalation_streak: 0,
            recovery_streak: 0,
            recovery_floor: None,
            consecutive_missing_samples: 0,
            sample_count: 0,
        })
    }

    pub fn observe(
        &mut self,
        sample: MemorySample,
    ) -> (MemoryPressureSnapshot, Option<MemoryPressureEvent>) {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        self.observe_at(sample, now_ms)
    }

    pub fn observe_at(
        &mut self,
        sample: MemorySample,
        observed_at_ms: u64,
    ) -> (MemoryPressureSnapshot, Option<MemoryPressureEvent>) {
        self.sample_count = self.sample_count.saturating_add(1);
        let previous_level = self.level;
        let previous_health = self.health;
        let was_observed = self.has_observed;
        self.has_observed = true;

        let (winner, health) = evaluate_worst_pressure(&sample, &self.config);
        self.health = health;

        let mut transition_reason: Option<TransitionReason> = None;

        match winner.as_ref().map(|c| c.pressure_ratio) {
            None => {
                self.consecutive_missing_samples =
                    self.consecutive_missing_samples.saturating_add(1);
                self.escalation_streak = 0;
                self.recovery_streak = 0;
                self.recovery_floor = None;

                if self.level != MemoryPressureLevel::Normal
                    && self.consecutive_missing_samples >= self.config.missing_metrics_reset_samples
                {
                    self.level = MemoryPressureLevel::Normal;
                    transition_reason = Some(TransitionReason::MetricsUnavailableReset);
                }
            }
            Some(ratio) => {
                self.consecutive_missing_samples = 0;
                let desired = desired_level(self.level, ratio, &self.config);
                if desired == self.level {
                    self.escalation_streak = 0;
                    self.recovery_streak = 0;
                    self.recovery_floor = None;
                } else if desired > self.level {
                    self.recovery_streak = 0;
                    self.recovery_floor = None;
                    self.escalation_streak = self.escalation_streak.saturating_add(1);
                    if self.escalation_streak >= self.config.escalate_samples {
                        self.level = desired;
                        self.escalation_streak = 0;
                        transition_reason = Some(TransitionReason::PressureEscalated);
                    }
                } else {
                    self.escalation_streak = 0;
                    self.recovery_streak = self.recovery_streak.saturating_add(1);
                    self.recovery_floor = Some(
                        self.recovery_floor
                            .map_or(desired, |prev| prev.max(desired)),
                    );
                    if self.recovery_streak >= self.config.recover_samples {
                        self.level = self.recovery_floor.unwrap_or(desired);
                        self.recovery_streak = 0;
                        self.recovery_floor = None;
                        transition_reason = Some(TransitionReason::PressureRecovered);
                    }
                }
            }
        }

        let reason = if let Some(r) = transition_reason {
            Some(r)
        } else if !was_observed {
            Some(TransitionReason::Initial)
        } else if health != previous_health {
            Some(TransitionReason::MetricsHealthChanged)
        } else {
            None
        };

        let snapshot = MemoryPressureSnapshot {
            level: self.level,
            health: self.health,
            driver: winner.as_ref().map_or(PressureDriver::None, |c| c.driver),
            source: sample.source,
            cgroup_version: sample.cgroup.as_ref().map(|c| c.version),
            limit_from_ancestor: winner.as_ref().is_some_and(|c| c.from_ancestor),
            effective_limit_bytes: winner.as_ref().map(|c| c.effective_limit_bytes),
            system_reserve_bytes: self.config.system_reserve_bytes,
            usable_budget_bytes: winner.as_ref().map(|c| c.usable_budget_bytes),
            used_bytes: winner.as_ref().map(|c| c.used_bytes),
            available_bytes: winner.as_ref().map(|c| c.available_bytes),
            available_above_reserve_bytes: winner.as_ref().map(|c| c.available_above_reserve_bytes),
            pressure_ratio: winner.as_ref().map(|c| c.pressure_ratio),
            process_rss_bytes: sample.process_rss_bytes,
            host_total_bytes: sample.host_total_bytes,
            host_available_bytes: sample.host_available_bytes,
            consecutive_missing_samples: self.consecutive_missing_samples,
            sample_count: self.sample_count,
            observed_at_ms,
        };

        let event = reason.map(|r| MemoryPressureEvent {
            previous_level,
            level: self.level,
            previous_health,
            health: self.health,
            reason: r,
            snapshot: snapshot.clone(),
        });

        (snapshot, event)
    }
}

fn desired_level(
    current: MemoryPressureLevel,
    ratio: f64,
    cfg: &MemoryPressureConfig,
) -> MemoryPressureLevel {
    match current {
        MemoryPressureLevel::Normal => {
            if ratio >= cfg.shed_enter_ratio {
                MemoryPressureLevel::Shed
            } else if ratio >= cfg.trim_enter_ratio {
                MemoryPressureLevel::Trim
            } else {
                MemoryPressureLevel::Normal
            }
        }
        MemoryPressureLevel::Trim => {
            if ratio >= cfg.shed_enter_ratio {
                MemoryPressureLevel::Shed
            } else if ratio <= cfg.trim_exit_ratio {
                MemoryPressureLevel::Normal
            } else {
                MemoryPressureLevel::Trim
            }
        }
        MemoryPressureLevel::Shed => {
            if ratio <= cfg.trim_exit_ratio {
                MemoryPressureLevel::Normal
            } else if ratio <= cfg.shed_exit_ratio {
                MemoryPressureLevel::Trim
            } else {
                MemoryPressureLevel::Shed
            }
        }
    }
}

struct EvaluatedCandidate {
    effective_limit_bytes: u64,
    usable_budget_bytes: u64,
    used_bytes: u64,
    available_bytes: u64,
    available_above_reserve_bytes: u64,
    pressure_ratio: f64,
    driver: PressureDriver,
    from_ancestor: bool,
}

fn evaluate_constraint(
    ceiling_bytes: u64,
    used_bytes: u64,
    reserve_bytes: u64,
    driver: PressureDriver,
    from_ancestor: bool,
) -> EvaluatedCandidate {
    let usable_budget_bytes = ceiling_bytes.saturating_sub(reserve_bytes);
    let available_bytes = ceiling_bytes.saturating_sub(used_bytes);
    let available_above_reserve_bytes = available_bytes.saturating_sub(reserve_bytes);
    let pressure_ratio = if usable_budget_bytes == 0 {
        1.0
    } else {
        (used_bytes as f64 / usable_budget_bytes as f64).clamp(0.0, 1.0)
    };
    EvaluatedCandidate {
        effective_limit_bytes: ceiling_bytes,
        usable_budget_bytes,
        used_bytes,
        available_bytes,
        available_above_reserve_bytes,
        pressure_ratio,
        driver,
        from_ancestor,
    }
}

/// Evaluates all readable physical constraints against the system reserve and returns the worst.
fn evaluate_worst_pressure(
    sample: &MemorySample,
    cfg: &MemoryPressureConfig,
) -> (Option<EvaluatedCandidate>, MetricsHealth) {
    let reserve = cfg.system_reserve_bytes;
    let mut candidates = Vec::with_capacity(4);
    let mut incomplete_cgroup = false;

    // 1. Every finite cgroup level (leaf and ancestors) is evaluated independently using ONLY
    //    its own readable usage — missing ancestor usage is never replaced with leaf usage.
    if let Some(ref cg) = sample.cgroup {
        if cg.malformed_limit {
            incomplete_cgroup = true;
        }
        for c in &cg.limits {
            let Some(used) = c.working_set_bytes.or(c.current_bytes) else {
                incomplete_cgroup = true;
                continue;
            };
            let mut ceiling = c.limit_bytes;
            if let Some(host_total) = sample.host_total_bytes
                && host_total > 0
            {
                ceiling = ceiling.min(host_total);
            }
            if let Some(override_limit) = cfg.memory_limit_override_bytes {
                ceiling = ceiling.min(override_limit);
            }
            candidates.push(evaluate_constraint(
                ceiling,
                used,
                reserve,
                PressureDriver::Cgroup,
                c.from_ancestor,
            ));
        }
        if cg.limits.is_empty() && cg.leaf_current_bytes.is_none() {
            incomplete_cgroup = true;
        }
    }

    // 2. Host MemAvailable (protects against sibling containers / host-level exhaustion).
    if let (Some(host_total), Some(host_avail)) =
        (sample.host_total_bytes, sample.host_available_bytes)
        && host_total > 0
    {
        let host_used = host_total.saturating_sub(host_avail.min(host_total));
        candidates.push(evaluate_constraint(
            host_total,
            host_used,
            reserve,
            PressureDriver::HostAvailable,
            false,
        ));
    }

    // 3. Explicit operator ceiling override against live process RSS (or leaf cgroup working set).
    if let Some(override_limit) = cfg.memory_limit_override_bytes {
        let local_used = sample.process_rss_bytes.or_else(|| {
            sample
                .cgroup
                .as_ref()
                .and_then(|c| c.leaf_working_set_bytes.or(c.leaf_current_bytes))
        });
        if let Some(used) = local_used {
            candidates.push(evaluate_constraint(
                override_limit,
                used,
                reserve,
                PressureDriver::ProcessLimit,
                false,
            ));
        }
    }

    // 4. Fallback: live process RSS against host total RAM (e.g. macOS without host_available).
    if candidates.is_empty()
        && let (Some(host_total), Some(rss)) = (sample.host_total_bytes, sample.process_rss_bytes)
        && host_total > 0
    {
        let ceiling = cfg
            .memory_limit_override_bytes
            .map_or(host_total, |ovr| host_total.min(ovr));
        candidates.push(evaluate_constraint(
            ceiling,
            rss,
            reserve,
            PressureDriver::ProcessRss,
            false,
        ));
    }

    let Some(worst) = candidates.into_iter().max_by(compare_candidate_severity) else {
        return (None, MetricsHealth::Unavailable);
    };

    let missing_host_or_rss = match sample.source {
        "linux" => sample.host_available_bytes.is_none() || sample.process_rss_bytes.is_none(),
        "fallback" => sample.host_available_bytes.is_none(),
        _ => false,
    };

    let health = if incomplete_cgroup || missing_host_or_rss {
        MetricsHealth::Partial
    } else {
        MetricsHealth::Ok
    };

    (Some(worst), health)
}

fn compare_candidate_severity(a: &EvaluatedCandidate, b: &EvaluatedCandidate) -> std::cmp::Ordering {
    a.pressure_ratio
        .total_cmp(&b.pressure_ratio)
        .then_with(|| {
            b.available_above_reserve_bytes
                .cmp(&a.available_above_reserve_bytes)
        })
        .then_with(|| b.available_bytes.cmp(&a.available_bytes))
        .then_with(|| b.driver.priority_rank().cmp(&a.driver.priority_rank()))
}

/// Cloneable read-only view for future Stage 2+ integration (lock-free `level()` + `watch` stream).
#[derive(Clone)]
pub struct MemoryPressureReader {
    level: Arc<AtomicU8>,
    rx: watch::Receiver<MemoryPressureSnapshot>,
}

impl MemoryPressureReader {
    #[allow(dead_code)]
    pub fn level(&self) -> MemoryPressureLevel {
        MemoryPressureLevel::from_u8(self.level.load(Ordering::Acquire))
    }

    #[allow(dead_code)]
    pub fn snapshot(&self) -> MemoryPressureSnapshot {
        self.rx.borrow().clone()
    }

    #[allow(dead_code)]
    pub fn subscribe(&self) -> watch::Receiver<MemoryPressureSnapshot> {
        self.rx.clone()
    }
}

/// Owning handle for the background memory pressure monitor task.
pub struct MemoryPressureHandle {
    reader: MemoryPressureReader,
    cancel: CancellationToken,
    task: Option<JoinHandle<()>>,
}

impl MemoryPressureHandle {
    #[allow(dead_code)]
    pub fn reader(&self) -> MemoryPressureReader {
        self.reader.clone()
    }

    #[allow(dead_code)]
    pub fn level(&self) -> MemoryPressureLevel {
        self.reader.level()
    }

    pub async fn shutdown(mut self) {
        self.cancel.cancel();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for MemoryPressureHandle {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

pub fn start_system_monitor(
    config: MemoryPressureConfig,
    on_event: Arc<dyn Fn(MemoryPressureEvent) + Send + Sync>,
) -> Result<MemoryPressureHandle> {
    #[cfg(target_os = "linux")]
    let sampler: Arc<dyn Fn() -> MemorySample + Send + Sync> = {
        let roots = linux::LinuxMemoryRoots::system();
        Arc::new(move || linux::sample_linux_from_roots(&roots))
    };

    #[cfg(not(target_os = "linux"))]
    let sampler: Arc<dyn Fn() -> MemorySample + Send + Sync> = Arc::new(fallback::sample_fallback);

    start_with_sampler(config, sampler, on_event)
}

pub fn start_with_sampler(
    config: MemoryPressureConfig,
    sampler: Arc<dyn Fn() -> MemorySample + Send + Sync>,
    on_event: Arc<dyn Fn(MemoryPressureEvent) + Send + Sync>,
) -> Result<MemoryPressureHandle> {
    let mut evaluator = MemoryPressureEvaluator::new(config.clone())?;
    let level_atomic = Arc::new(AtomicU8::new(MemoryPressureLevel::Normal as u8));
    let (tx, rx) = watch::channel(MemoryPressureSnapshot::initial(config.system_reserve_bytes));
    let cancel = CancellationToken::new();

    let reader = MemoryPressureReader {
        level: level_atomic.clone(),
        rx,
    };

    if !config.enabled {
        return Ok(MemoryPressureHandle {
            reader,
            cancel,
            task: None,
        });
    }

    let task_cancel = cancel.clone();
    let poll_interval = config.poll_interval;
    let task = tokio::spawn(async move {
        let mut ticker = tokio::time::interval(poll_interval);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);

        loop {
            tokio::select! {
                biased;
                _ = task_cancel.cancelled() => break,
                _ = ticker.tick() => {}
            }

            let sample_fn = sampler.clone();
            let sample = tokio::task::spawn_blocking(move || sample_fn())
                .await
                .unwrap_or_default();

            let (snapshot, maybe_event) = evaluator.observe(sample);
            level_atomic.store(snapshot.level as u8, Ordering::Release);
            tx.send_replace(snapshot);

            if let Some(event) = maybe_event {
                on_event(event);
            }
        }
    });

    Ok(MemoryPressureHandle {
        reader,
        cancel,
        task: Some(task),
    })
}

/// Enforcement actions derived from a single transition event when opt-in enforcement is enabled.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PressureAction {
    pub trim_optional_caches: bool,
    pub shed_project_load: bool,
}

/// Pure transition-to-action mapping.
/// Trims optional pure caches only on upward transitions into `Trim` or `Shed`
/// (including direct `Normal -> Shed`), never on steady-state polls or health-only events.
/// Shedding is active strictly while `event.level == Shed`, so recovery or metric-loss reset
/// (`MetricsUnavailableReset`) always clears it.
pub fn enforcement_action(enforce: bool, event: &MemoryPressureEvent) -> PressureAction {
    if !enforce {
        return PressureAction::default();
    }
    let entered_higher_pressure =
        event.level > event.previous_level && event.level >= MemoryPressureLevel::Trim;
    PressureAction {
        trim_optional_caches: entered_higher_pressure,
        shed_project_load: event.level == MemoryPressureLevel::Shed,
    }
}

/// Emit a safe, path-free observation/enforcement event to `ControlEventLog` and `tracing`.
pub fn emit_control_event(
    event_log: &ControlEventLog,
    event: &MemoryPressureEvent,
    enforced: bool,
    trimmed: Option<(usize, usize, usize)>,
) {
    let log_level = match (event.level, event.health) {
        (MemoryPressureLevel::Normal, MetricsHealth::Ok) => "info",
        _ => "warn",
    };

    let snap = &event.snapshot;
    let ratio_pct = snap.pressure_ratio.map(|r| (r * 1000.0).round() / 10.0);

    let message = format!(
        "memory pressure level={} (prev={}) health={} reason={} driver={} ratio_pct={} enforce={}",
        event.level.as_str(),
        event.previous_level.as_str(),
        event.health.as_str(),
        event.reason.as_str(),
        snap.driver.as_str(),
        ratio_pct
            .map(|p| format!("{p:.1}%"))
            .unwrap_or_else(|| "n/a".to_string()),
        enforced,
    );

    let meta = json!({
        "observationOnly": !enforced,
        "enforced": enforced,
        "trimmedEdgeCacheEntries": trimmed.map(|(edge, _, _)| edge),
        "trimmedCompressionCacheEntries": trimmed.map(|(_, comp, _)| comp),
        "trimmedDynamicGraphs": trimmed.map(|(_, _, graphs)| graphs),
        "level": event.level.as_str(),
        "previousLevel": event.previous_level.as_str(),
        "health": event.health.as_str(),
        "previousHealth": event.previous_health.as_str(),
        "reason": event.reason.as_str(),
        "driver": snap.driver.as_str(),
        "source": snap.source,
        "cgroupVersion": snap.cgroup_version.map(CgroupVersion::as_str),
        "limitFromAncestor": snap.limit_from_ancestor,
        "pressureRatio": snap.pressure_ratio,
        "effectiveLimitBytes": snap.effective_limit_bytes,
        "systemReserveBytes": snap.system_reserve_bytes,
        "usableBudgetBytes": snap.usable_budget_bytes,
        "usedBytes": snap.used_bytes,
        "availableBytes": snap.available_bytes,
        "availableAboveReserveBytes": snap.available_above_reserve_bytes,
        "processRssBytes": snap.process_rss_bytes,
        "hostTotalBytes": snap.host_total_bytes,
        "hostAvailableBytes": snap.host_available_bytes,
        "consecutiveMissingSamples": snap.consecutive_missing_samples,
        "sampleCount": snap.sample_count,
    });

    if log_level == "warn" {
        tracing::warn!(
            target: "mosetta.memory_pressure",
            level = event.level.as_str(),
            previous_level = event.previous_level.as_str(),
            health = event.health.as_str(),
            reason = event.reason.as_str(),
            driver = snap.driver.as_str(),
            pressure_ratio = snap.pressure_ratio,
            "{message}"
        );
    } else {
        tracing::info!(
            target: "mosetta.memory_pressure",
            level = event.level.as_str(),
            previous_level = event.previous_level.as_str(),
            health = event.health.as_str(),
            reason = event.reason.as_str(),
            driver = snap.driver.as_str(),
            pressure_ratio = snap.pressure_ratio,
            "{message}"
        );
    }

    event_log.emit(log_level, "memory.pressure", message, meta);
}
