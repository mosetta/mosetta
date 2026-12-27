use crate::error::BackupError;
use crate::manifest::BackupReport;
use crate::service::{BackupService, BackupSource};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex as AsyncMutex, watch};

/// Schedule specification for [`BackupScheduler`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackupSchedule {
    /// Fixed periodic interval between backup attempts.
    Interval(Duration),
    /// Standard 5-field UTC cron expression (`minute hour day-of-month month day-of-week`).
    Cron(CronSchedule),
}

/// Parsed 5-field UTC cron schedule supporting `*`, `*/step`, exact values, ranges `a-b`, and comma lists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronSchedule {
    minutes: [bool; 60],
    hours: [bool; 24],
    days_of_month: [bool; 32], // 1..=31
    months: [bool; 13],        // 1..=12
    days_of_week: [bool; 7],   // 0=Sunday..=6=Saturday
}

impl CronSchedule {
    pub fn parse(expr: &str) -> Result<Self, BackupError> {
        let fields: Vec<&str> = expr.split_whitespace().collect();
        if fields.len() != 5 {
            return Err(BackupError::InvalidConfig(
                "cron schedule must have 5 whitespace-separated fields".into(),
            ));
        }
        let mut minutes = [false; 60];
        let mut hours = [false; 24];
        let mut days_of_month = [false; 32];
        let mut months = [false; 13];
        let mut days_of_week = [false; 7];

        parse_cron_field(fields[0], 0, 59, &mut minutes)?;
        parse_cron_field(fields[1], 0, 23, &mut hours)?;
        parse_cron_field(fields[2], 1, 31, &mut days_of_month)?;
        parse_cron_field(fields[3], 1, 12, &mut months)?;
        parse_cron_field(fields[4], 0, 6, &mut days_of_week)?;

        Ok(Self {
            minutes,
            hours,
            days_of_month,
            months,
            days_of_week,
        })
    }

    /// Check if a UTC Unix timestamp (in seconds) matches this cron schedule.
    pub fn matches_unix_secs(&self, unix_secs: u64) -> bool {
        let (year, month, day, hour, minute, dow) = unix_secs_to_utc_fields(unix_secs);
        let _ = year;
        self.minutes[minute as usize]
            && self.hours[hour as usize]
            && self.days_of_month[day as usize]
            && self.months[month as usize]
            && self.days_of_week[dow as usize]
    }
}

fn parse_cron_field(
    field: &str,
    min: usize,
    max: usize,
    out: &mut [bool],
) -> Result<(), BackupError> {
    for part in field.split(',') {
        let (range_part, step) = match part.split_once('/') {
            Some((lhs, rhs)) => {
                let s: usize = rhs
                    .parse()
                    .ok()
                    .filter(|&v| v > 0)
                    .ok_or_else(|| BackupError::InvalidConfig("invalid cron step".into()))?;
                (lhs, s)
            }
            None => (part, 1),
        };

        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((a, b)) = range_part.split_once('-') {
            let s: usize = a
                .parse()
                .map_err(|_| BackupError::InvalidConfig("invalid cron range start".into()))?;
            let e: usize = b
                .parse()
                .map_err(|_| BackupError::InvalidConfig("invalid cron range end".into()))?;
            (s, e)
        } else {
            let v: usize = range_part
                .parse()
                .map_err(|_| BackupError::InvalidConfig("invalid cron value".into()))?;
            (v, v)
        };

        if start < min || end > max || start > end {
            return Err(BackupError::InvalidConfig(
                "cron field value out of valid range".into(),
            ));
        }
        let mut cur = start;
        while cur <= end {
            out[cur] = true;
            cur += step;
        }
    }
    Ok(())
}

/// Howard Hinnant civil-from-days conversion + weekday (`0 = Sunday ..= 6 = Saturday`).
fn unix_secs_to_utc_fields(secs: u64) -> (i64, u32, u32, u32, u32, u32) {
    let days = (secs / 86_400) as i64;
    let rem = (secs % 86_400) as u32;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    // 1970-01-01 was Thursday (4)
    let dow = ((days + 4).rem_euclid(7)) as u32;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = y + i64::from(m <= 2);
    (year, m, d, hour, minute, dow)
}

/// Configuration for [`BackupScheduler`].
#[derive(Debug, Clone)]
pub struct BackupSchedulerConfig {
    pub schedule: BackupSchedule,
    /// Optional retention count applied automatically after successful backup runs.
    pub keep_snapshots: Option<usize>,
    /// Run one backup immediately upon starting the scheduler (if primary).
    pub run_immediately: bool,
}

impl BackupSchedulerConfig {
    pub fn every(interval: Duration) -> Self {
        Self {
            schedule: BackupSchedule::Interval(interval.max(Duration::from_millis(10))),
            keep_snapshots: None,
            run_immediately: false,
        }
    }

    pub fn cron(expr: &str) -> Result<Self, BackupError> {
        Ok(Self {
            schedule: BackupSchedule::Cron(CronSchedule::parse(expr)?),
            keep_snapshots: None,
            run_immediately: false,
        })
    }

    pub fn with_keep_snapshots(mut self, keep: usize) -> Self {
        self.keep_snapshots = Some(keep);
        self
    }

    pub fn with_run_immediately(mut self, immediate: bool) -> Self {
        self.run_immediately = immediate;
        self
    }
}

/// Structured observability snapshot for [`BackupScheduler`] (strictly zero secrets).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupSchedulerMetrics {
    pub runs_started: u64,
    pub runs_succeeded: u64,
    pub runs_failed: u64,
    pub skipped_not_primary: u64,
    pub skipped_in_flight: u64,
    pub last_snapshot_id: Option<String>,
    pub last_duration_ms: Option<u64>,
    pub last_error_kind: Option<String>,
}

struct SharedSchedulerMetrics {
    runs_started: AtomicU64,
    runs_succeeded: AtomicU64,
    runs_failed: AtomicU64,
    skipped_not_primary: AtomicU64,
    skipped_in_flight: AtomicU64,
    last_snapshot_id: Mutex<Option<String>>,
    last_duration_ms: Mutex<Option<u64>>,
    last_error_kind: Mutex<Option<String>>,
}

impl Default for SharedSchedulerMetrics {
    fn default() -> Self {
        Self {
            runs_started: AtomicU64::new(0),
            runs_succeeded: AtomicU64::new(0),
            runs_failed: AtomicU64::new(0),
            skipped_not_primary: AtomicU64::new(0),
            skipped_in_flight: AtomicU64::new(0),
            last_snapshot_id: Mutex::new(None),
            last_duration_ms: Mutex::new(None),
            last_error_kind: Mutex::new(None),
        }
    }
}

impl SharedSchedulerMetrics {
    fn snapshot(&self) -> BackupSchedulerMetrics {
        BackupSchedulerMetrics {
            runs_started: self.runs_started.load(Ordering::Relaxed),
            runs_succeeded: self.runs_succeeded.load(Ordering::Relaxed),
            runs_failed: self.runs_failed.load(Ordering::Relaxed),
            skipped_not_primary: self.skipped_not_primary.load(Ordering::Relaxed),
            skipped_in_flight: self.skipped_in_flight.load(Ordering::Relaxed),
            last_snapshot_id: self.last_snapshot_id.lock().clone(),
            last_duration_ms: *self.last_duration_ms.lock(),
            last_error_kind: self.last_error_kind.lock().clone(),
        }
    }
}

/// Outcome of a single scheduler trigger attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScheduledRunOutcome {
    Completed(BackupReport),
    SkippedNotPrimary,
    SkippedInFlight,
}

/// Background DR backup scheduler embedded in `mosetta-rt`:
/// - Runs ONLY on primary nodes (`is_primary()` check before each run).
/// - Guarantees singleflight execution (never overlaps two backups concurrently).
/// - Supports graceful shutdown, interval/cron scheduling, optional auto-prune, and safe metrics.
pub struct BackupScheduler {
    service: Arc<BackupService>,
    source: Arc<BackupSource>,
    is_primary: Arc<dyn Fn() -> bool + Send + Sync>,
    keep_snapshots: Option<usize>,
    singleflight: Arc<AsyncMutex<()>>,
    metrics: Arc<SharedSchedulerMetrics>,
    shutdown_tx: Mutex<Option<watch::Sender<bool>>>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl BackupScheduler {
    /// Start the background backup scheduler task.
    pub fn start<F>(
        service: Arc<BackupService>,
        source: Arc<BackupSource>,
        config: BackupSchedulerConfig,
        is_primary: F,
    ) -> Arc<Self>
    where
        F: Fn() -> bool + Send + Sync + 'static,
    {
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let scheduler = Arc::new(Self {
            service,
            source,
            is_primary: Arc::new(is_primary),
            keep_snapshots: config.keep_snapshots,
            singleflight: Arc::new(AsyncMutex::new(())),
            metrics: Arc::new(SharedSchedulerMetrics::default()),
            shutdown_tx: Mutex::new(Some(shutdown_tx)),
            task: Mutex::new(None),
        });

        let sched_bg = scheduler.clone();
        let schedule = config.schedule;
        let run_immediately = config.run_immediately;

        let handle = tokio::spawn(async move {
            if run_immediately && !*shutdown_rx.borrow() {
                let _ = sched_bg.trigger_once().await;
            }

            match schedule {
                BackupSchedule::Interval(interval) => {
                    let mut ticker = tokio::time::interval(interval);
                    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                    // Consume the immediate first tick so `run_immediately` controls initial fire
                    ticker.tick().await;
                    loop {
                        tokio::select! {
                            _ = shutdown_rx.changed() => {
                                if *shutdown_rx.borrow() {
                                    break;
                                }
                            }
                            _ = ticker.tick() => {
                                if *shutdown_rx.borrow() {
                                    break;
                                }
                                let _ = sched_bg.trigger_once().await;
                            }
                        }
                    }
                }
                BackupSchedule::Cron(cron) => {
                    let mut last_fired_minute: Option<u64> = None;
                    let mut ticker = tokio::time::interval(Duration::from_secs(1));
                    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                    loop {
                        tokio::select! {
                            _ = shutdown_rx.changed() => {
                                if *shutdown_rx.borrow() {
                                    break;
                                }
                            }
                            _ = ticker.tick() => {
                                if *shutdown_rx.borrow() {
                                    break;
                                }
                                let now_secs = SystemTime::now()
                                    .duration_since(UNIX_EPOCH)
                                    .unwrap_or_default()
                                    .as_secs();
                                let cur_minute = now_secs / 60;
                                if last_fired_minute != Some(cur_minute) && cron.matches_unix_secs(now_secs) {
                                    last_fired_minute = Some(cur_minute);
                                    let _ = sched_bg.trigger_once().await;
                                }
                            }
                        }
                    }
                }
            }
        });

        *scheduler.task.lock() = Some(handle);
        scheduler
    }

    /// Execute one singleflight, primary-gated backup run (safe to invoke concurrently with ticks).
    pub async fn trigger_once(&self) -> Result<ScheduledRunOutcome, BackupError> {
        if !(self.is_primary)() {
            self.metrics
                .skipped_not_primary
                .fetch_add(1, Ordering::Relaxed);
            tracing::debug!(
                target: "mosetta_backup",
                "skipping scheduled backup on non-primary node"
            );
            return Ok(ScheduledRunOutcome::SkippedNotPrimary);
        }

        let Ok(_guard) = self.singleflight.try_lock() else {
            self.metrics
                .skipped_in_flight
                .fetch_add(1, Ordering::Relaxed);
            tracing::warn!(
                target: "mosetta_backup",
                "skipping scheduled backup because another backup run is still in flight"
            );
            return Ok(ScheduledRunOutcome::SkippedInFlight);
        };

        // Re-check primary role after acquiring singleflight guard
        if !(self.is_primary)() {
            self.metrics
                .skipped_not_primary
                .fetch_add(1, Ordering::Relaxed);
            return Ok(ScheduledRunOutcome::SkippedNotPrimary);
        }

        self.metrics.runs_started.fetch_add(1, Ordering::Relaxed);
        let started = Instant::now();

        match self.service.backup(&self.source).await {
            Ok(report) => {
                if let Some(keep) = self.keep_snapshots
                    && let Err(prune_err) = self.service.prune(keep).await
                {
                    tracing::warn!(
                        target: "mosetta_backup",
                        error_kind = prune_err.kind(),
                        "post-backup prune failed"
                    );
                }
                let elapsed_ms = started.elapsed().as_millis() as u64;
                self.metrics.runs_succeeded.fetch_add(1, Ordering::Relaxed);
                *self.metrics.last_snapshot_id.lock() = Some(report.snapshot_id.clone());
                *self.metrics.last_duration_ms.lock() = Some(elapsed_ms);
                *self.metrics.last_error_kind.lock() = None;
                Ok(ScheduledRunOutcome::Completed(report))
            }
            Err(err) => {
                let elapsed_ms = started.elapsed().as_millis() as u64;
                self.metrics.runs_failed.fetch_add(1, Ordering::Relaxed);
                *self.metrics.last_duration_ms.lock() = Some(elapsed_ms);
                *self.metrics.last_error_kind.lock() = Some(err.kind().to_string());
                tracing::error!(
                    target: "mosetta_backup",
                    error_kind = err.kind(),
                    duration_ms = elapsed_ms,
                    "scheduled backup failed"
                );
                Err(err)
            }
        }
    }

    /// Snapshot current safe observability counters.
    pub fn metrics(&self) -> BackupSchedulerMetrics {
        self.metrics.snapshot()
    }

    /// Signal the background loop to stop and wait cleanly for any active run to finish.
    pub async fn shutdown(&self) {
        if let Some(tx) = self.shutdown_tx.lock().take() {
            let _ = tx.send(true);
        }
        let handle = self.task.lock().take();
        if let Some(h) = handle {
            let _ = h.await;
        }
    }
}
