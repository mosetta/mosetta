//! Process file-descriptor budget resolution for `mosetta-rt serve`.
//!
//! Queries the current Unix soft `RLIMIT_NOFILE` (without modifying OS limits)
//! and clamps SQL `max_open_dbs` and ingress `max_connections` strictly downward
//! while reserving descriptors for runtime internals, the pinned `registry` DB,
//! and optional HTTPS/ACME and mTLS replication listeners.
//!
//! When mTLS WAL replication is enabled (`repl_tls_enabled`), active streams pin
//! `Arc` handles to open databases on both sides, so SQL `max_open_dbs` is kept
//! at the requested cap; HTTP `max_connections` uses the same budget formula
//! (25% after fixed reserves with 1-DB headroom), while 1 socket per DB plus
//! `registry` for a single peer pair is added to `worst_case_fds` / `deficit_fds`.

use serde_json::{Value as JsonValue, json};

/// Fraction of Unix soft `RLIMIT_NOFILE` budgeted for steady-state pools
/// (leaves 15% headroom for transient eviction overlap, checkpoints, and OS FDs).
const USABLE_NOFILE_PCT: u128 = 85;

/// Fixed FD reserve for stdio, Tokio reactor, public/internal listeners,
/// `.objects.sqlite` WAL, and V8 runtime internals.
const BASE_RESERVE_FDS: usize = 64;

/// Additional FD reserve when HTTPS/ACME TLS (and optional HTTP-01 redirect) is enabled.
const HTTPS_TLS_RESERVE_FDS: usize = 32;

/// Worst-case FDs per SQLite connection on primary (WAL mode: `.sqlite`, `-wal`, `-shm`).
const PRIMARY_FDS_PER_CONN: usize = 3;

/// Worst-case FDs per SQLite connection on replica (read-only rollback-journal mode).
const REPLICA_FDS_PER_CONN: usize = 1;

/// Minimum normal reader pool size pinned for `registry` (matches `mosetta-sql`).
const REGISTRY_MIN_READERS: usize = 8;

/// Minimum high-priority reader pool size pinned for `registry` (matches `mosetta-sql`).
const REGISTRY_MIN_HIGH_READERS: usize = 4;

/// Maximum share of remaining FDs (after fixed reserves) allocated to public `max_connections`
/// (`remaining / CONNECTION_BUDGET_DIVISOR` = 25%).
const CONNECTION_BUDGET_DIVISOR: usize = 4;

/// Reads the process Unix soft `RLIMIT_NOFILE` without mutating system limits.
/// Returns `None` when `RLIM_INFINITY`, unavailable (`getrlimit` error), or on non-Unix platforms.
#[cfg(unix)]
pub(crate) fn current_soft_nofile() -> Option<u64> {
    let mut lim = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `lim` is a valid mutable `libc::rlimit` passed to `getrlimit`.
    let rc = unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) };
    if rc != 0 || lim.rlim_cur == libc::RLIM_INFINITY {
        return None;
    }
    #[allow(clippy::unnecessary_cast)]
    Some(lim.rlim_cur as u64)
}

#[cfg(not(unix))]
pub(crate) fn current_soft_nofile() -> Option<u64> {
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FdBudgetInput {
    pub soft_nofile: Option<u64>,
    pub is_primary: bool,
    pub https_tls_enabled: bool,
    pub repl_tls_enabled: bool,
    pub requested_max_open_dbs: usize,
    pub readers_per_db: usize,
    pub high_priority_readers_per_db: usize,
    pub requested_max_connections: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FdBudget {
    pub soft_nofile: Option<u64>,
    pub usable_fds: Option<usize>,
    pub base_reserve_fds: usize,
    pub registry_fds: usize,
    pub tls_reserve_fds: usize,
    pub repl_tls_enabled: bool,
    pub repl_sockets_estimate: usize,
    pub sql_clamp_skipped: bool,
    pub fds_per_db: usize,
    pub worst_case_fds: usize,
    pub deficit_fds: usize,
    pub requested_max_open_dbs: usize,
    pub max_open_dbs: usize,
    pub requested_max_connections: usize,
    pub max_connections: usize,
    pub clamped: bool,
}

impl FdBudget {
    /// Resolves effective `max_open_dbs` and `max_connections` from the soft `NOFILE` limit.
    /// Never inflates requested settings and never fails fast on small limits.
    pub(crate) fn resolve(input: FdBudgetInput) -> Self {
        let fds_per_conn = if input.is_primary {
            PRIMARY_FDS_PER_CONN
        } else {
            REPLICA_FDS_PER_CONN
        };
        let writer_conns = usize::from(input.is_primary);
        let readers = input.readers_per_db.max(1);
        let high_readers = input.high_priority_readers_per_db.max(1);

        let conns_per_db = writer_conns
            .saturating_add(readers)
            .saturating_add(high_readers);
        let fds_per_db = conns_per_db.saturating_mul(fds_per_conn).max(1);

        let registry_conns = writer_conns
            .saturating_add(readers.max(REGISTRY_MIN_READERS))
            .saturating_add(high_readers.max(REGISTRY_MIN_HIGH_READERS));
        let registry_fds = registry_conns.saturating_mul(fds_per_conn);

        let https_reserve_fds = if input.https_tls_enabled {
            HTTPS_TLS_RESERVE_FDS
        } else {
            0
        };
        // Single primary<->replica pair estimate: 1 mTLS socket per DB plus pinned `registry`.
        // Counted in `worst_case_fds` / `deficit_fds`, not subtracted from the HTTP share.
        let repl_sockets_estimate = if input.repl_tls_enabled {
            input.requested_max_open_dbs.saturating_add(1)
        } else {
            0
        };
        let tls_reserve_fds = https_reserve_fds.saturating_add(repl_sockets_estimate);
        let fixed_reserve = BASE_RESERVE_FDS
            .saturating_add(registry_fds)
            .saturating_add(https_reserve_fds);

        let Some(soft_nofile) = input.soft_nofile else {
            let worst_case_fds = fixed_reserve
                .saturating_add(repl_sockets_estimate)
                .saturating_add(input.requested_max_connections)
                .saturating_add(input.requested_max_open_dbs.saturating_mul(fds_per_db));
            return Self {
                soft_nofile: None,
                usable_fds: None,
                base_reserve_fds: BASE_RESERVE_FDS,
                registry_fds,
                tls_reserve_fds,
                repl_tls_enabled: input.repl_tls_enabled,
                repl_sockets_estimate,
                sql_clamp_skipped: input.repl_tls_enabled,
                fds_per_db,
                worst_case_fds,
                deficit_fds: 0,
                requested_max_open_dbs: input.requested_max_open_dbs,
                max_open_dbs: input.requested_max_open_dbs,
                requested_max_connections: input.requested_max_connections,
                max_connections: input.requested_max_connections,
                clamped: false,
            };
        };

        let usable_u128 = u128::from(soft_nofile).saturating_mul(USABLE_NOFILE_PCT) / 100;
        let usable_fds = usize::try_from(usable_u128).unwrap_or(usize::MAX);
        let remaining = usable_fds.saturating_sub(fixed_reserve);

        // Shared HTTP connection formula for both modes: 25% of post-fixed budget, leaving
        // room for at least 1 DB when requested_max_open_dbs > 0.
        let min_sql_fds = if input.requested_max_open_dbs > 0 {
            fds_per_db
        } else {
            0
        };
        let conn_headroom = remaining.saturating_sub(min_sql_fds);
        let max_conn_cap = (remaining / CONNECTION_BUDGET_DIVISOR)
            .min(conn_headroom)
            .max(1);
        let max_connections = input.requested_max_connections.min(max_conn_cap);

        let max_open_dbs = if input.repl_tls_enabled {
            input.requested_max_open_dbs
        } else {
            let sql_fds = remaining.saturating_sub(max_connections);
            let max_dbs_cap = (sql_fds / fds_per_db).max(1);
            input.requested_max_open_dbs.min(max_dbs_cap)
        };

        let worst_case_fds = fixed_reserve
            .saturating_add(repl_sockets_estimate)
            .saturating_add(max_connections)
            .saturating_add(max_open_dbs.saturating_mul(fds_per_db));
        let deficit_fds = worst_case_fds.saturating_sub(usable_fds);
        let clamped = max_open_dbs < input.requested_max_open_dbs
            || max_connections < input.requested_max_connections;

        Self {
            soft_nofile: Some(soft_nofile),
            usable_fds: Some(usable_fds),
            base_reserve_fds: BASE_RESERVE_FDS,
            registry_fds,
            tls_reserve_fds,
            repl_tls_enabled: input.repl_tls_enabled,
            repl_sockets_estimate,
            sql_clamp_skipped: input.repl_tls_enabled,
            fds_per_db,
            worst_case_fds,
            deficit_fds,
            requested_max_open_dbs: input.requested_max_open_dbs,
            max_open_dbs,
            requested_max_connections: input.requested_max_connections,
            max_connections,
            clamped,
        }
    }

    /// Returns a concise warning when limits were lowered, a deficit remains, or replication
    /// skips SQL clamping using a single-peer-pair socket estimate.
    pub(crate) fn warning_message(self) -> Option<&'static str> {
        match (self.repl_tls_enabled, self.deficit_fds > 0, self.clamped) {
            (true, true, _) => Some(
                "mTLS replication skips SQL clamp (estimate: 1 socket/DB + registry for 1 peer pair); FD deficit remains, EMFILE risk",
            ),
            (true, false, true) => Some(
                "clamped HTTP max_connections only; mTLS replication skips SQL clamp (estimate: 1 socket/DB + registry for 1 peer pair, EMFILE risk with extra peers/DBs)",
            ),
            (true, false, false) => Some(
                "mTLS replication skips SQL clamp (estimate: 1 socket/DB + registry for 1 peer pair, EMFILE risk with extra peers/DBs)",
            ),
            (false, true, _) => Some(
                "soft RLIMIT_NOFILE is below reserves plus 1 DB and 1 connection; FD deficit remains",
            ),
            (false, false, true) => Some(
                "clamped SQL max_open_dbs and/or HTTP max_connections to fit Unix soft RLIMIT_NOFILE",
            ),
            (false, false, false) => None,
        }
    }

    /// Emits a single structured warning when `warning_message()` is present.
    pub(crate) fn log_if_clamped(self) {
        let Some(message) = self.warning_message() else {
            return;
        };
        tracing::warn!(
            target: "mosetta.fd_budget",
            soft_nofile = self.soft_nofile,
            usable_fds = self.usable_fds,
            worst_case_fds = self.worst_case_fds,
            deficit_fds = self.deficit_fds,
            base_reserve_fds = self.base_reserve_fds,
            registry_fds = self.registry_fds,
            tls_reserve_fds = self.tls_reserve_fds,
            repl_tls_enabled = self.repl_tls_enabled,
            repl_sockets_estimate = self.repl_sockets_estimate,
            sql_clamp_skipped = self.sql_clamp_skipped,
            fds_per_db = self.fds_per_db,
            requested_max_open_dbs = self.requested_max_open_dbs,
            max_open_dbs = self.max_open_dbs,
            requested_max_connections = self.requested_max_connections,
            max_connections = self.max_connections,
            "{message}"
        );
    }

    pub(crate) fn to_diagnostic_json(self) -> JsonValue {
        json!({
            "softNofile": self.soft_nofile,
            "usableFds": self.usable_fds,
            "baseReserveFds": self.base_reserve_fds,
            "registryFds": self.registry_fds,
            "tlsReserveFds": self.tls_reserve_fds,
            "replTlsEnabled": self.repl_tls_enabled,
            "replSocketsEstimate": self.repl_sockets_estimate,
            "sqlClampSkipped": self.sql_clamp_skipped,
            "fdsPerDb": self.fds_per_db,
            "worstCaseFds": self.worst_case_fds,
            "deficitFds": self.deficit_fds,
            "requestedMaxOpenDbs": self.requested_max_open_dbs,
            "maxOpenDbs": self.max_open_dbs,
            "requestedMaxConnections": self.requested_max_connections,
            "maxConnections": self.max_connections,
            "clamped": self.clamped,
            "warning": self.warning_message(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn primary_defaults(soft_nofile: Option<u64>) -> FdBudgetInput {
        FdBudgetInput {
            soft_nofile,
            is_primary: true,
            https_tls_enabled: false,
            repl_tls_enabled: false,
            requested_max_open_dbs: 256,
            readers_per_db: 4,
            high_priority_readers_per_db: 2,
            requested_max_connections: 2048,
        }
    }

    #[test]
    fn non_repl_primary_clamps_within_usable_budget_and_leaves_high_or_none_unclamped() {
        let cases = [
            (512_u64, 435_usize, 83_usize, 11_usize, 417_usize),
            (1024, 870, 191, 27, 861),
            (4096, 3481, 844, 120, 3467),
        ];
        for (nofile, usable, conns, dbs, worst) in cases {
            let b = FdBudget::resolve(primary_defaults(Some(nofile)));
            assert!(b.clamped && !b.sql_clamp_skipped);
            assert_eq!(
                (
                    b.usable_fds,
                    b.base_reserve_fds,
                    b.registry_fds,
                    b.tls_reserve_fds,
                    b.repl_sockets_estimate,
                    b.fds_per_db,
                    b.max_connections,
                    b.max_open_dbs,
                    b.worst_case_fds,
                    b.deficit_fds,
                ),
                (Some(usable), 64, 39, 0, 0, 21, conns, dbs, worst, 0)
            );
            assert!(b.worst_case_fds <= usable);
            assert!(b.warning_message().is_some());
        }

        for soft in [Some(10_240), Some(65_536), None] {
            let b = FdBudget::resolve(primary_defaults(soft));
            assert!(!b.clamped && !b.sql_clamp_skipped);
            assert_eq!(
                (b.max_open_dbs, b.max_connections, b.deficit_fds),
                (256, 2048, 0)
            );
            assert_eq!(b.warning_message(), None);
        }
    }

    #[test]
    fn non_repl_https_and_replica_reserves_match_expected_bounds() {
        let base = FdBudget::resolve(primary_defaults(Some(1024)));
        let https = FdBudget::resolve(FdBudgetInput {
            https_tls_enabled: true,
            ..primary_defaults(Some(1024))
        });
        assert_eq!(
            (
                https.tls_reserve_fds,
                https.repl_sockets_estimate,
                https.deficit_fds
            ),
            (32, 0, 0)
        );
        assert_eq!((https.max_connections, https.max_open_dbs), (183, 26));
        assert!(
            https.max_connections < base.max_connections && https.max_open_dbs < base.max_open_dbs
        );
        assert!(https.worst_case_fds <= https.usable_fds.unwrap());

        let replica = FdBudget::resolve(FdBudgetInput {
            is_primary: false,
            ..primary_defaults(Some(512))
        });
        assert!(replica.clamped && !replica.sql_clamp_skipped);
        assert_eq!(
            (
                replica.fds_per_db,
                replica.registry_fds,
                replica.max_connections,
                replica.max_open_dbs,
                replica.worst_case_fds,
                replica.deficit_fds,
            ),
            (6, 12, 89, 45, 435, 0)
        );
    }

    #[test]
    fn repl_keeps_sql_cap_uses_shared_http_formula_and_counts_pair_sockets_in_deficit() {
        // Primary: HTTP share matches non-repl (191 at 1024, 183 with HTTPS, 1715 at 8192, 2048 at 10240).
        let primary_cases = [
            (Some(1024), false, true, 191_usize, 5927_usize, 5057_usize),
            (Some(1024), true, true, 183, 5951, 5081),
            (Some(8192), false, true, 1715, 7451, 488),
            (Some(10_240), false, false, 2048, 7784, 0),
            (None, false, false, 2048, 7784, 0),
        ];
        for (soft, https, clamped, conns, worst, deficit) in primary_cases {
            let b = FdBudget::resolve(FdBudgetInput {
                https_tls_enabled: https,
                repl_tls_enabled: true,
                ..primary_defaults(soft)
            });
            assert_eq!(
                (
                    b.repl_tls_enabled,
                    b.sql_clamp_skipped,
                    b.clamped,
                    b.repl_sockets_estimate,
                    b.tls_reserve_fds,
                    b.max_open_dbs,
                    b.max_connections,
                    b.worst_case_fds,
                    b.deficit_fds,
                ),
                (
                    true,
                    true,
                    clamped,
                    257,
                    usize::from(https) * HTTPS_TLS_RESERVE_FDS + 257,
                    256,
                    conns,
                    worst,
                    deficit,
                )
            );
            assert!(b.warning_message().is_some());
        }

        // Replica: HTTP share matches non-repl (198 at 1024, 851 at 4096), SQL cap stays 256.
        let replica_cases = [
            (1024_u64, 198_usize, 2067_usize, 1197_usize),
            (4096, 851, 2720, 0),
        ];
        for (nofile, conns, worst, deficit) in replica_cases {
            let b = FdBudget::resolve(FdBudgetInput {
                is_primary: false,
                repl_tls_enabled: true,
                ..primary_defaults(Some(nofile))
            });
            assert!(b.sql_clamp_skipped && b.clamped);
            assert_eq!(
                (
                    b.repl_sockets_estimate,
                    b.max_open_dbs,
                    b.max_connections,
                    b.worst_case_fds,
                    b.deficit_fds
                ),
                (257, 256, conns, worst, deficit)
            );
            assert!(b.warning_message().is_some());
        }
    }

    #[test]
    fn reports_deficit_at_minimum_boundary_and_never_inflates_requested_limits() {
        // Primary boundary without repl: fixed=103, 1 DB=21, 1 conn=1 -> 125 usable FDs.
        // 148 -> usable 125 (deficit 0); 147 -> usable 124 (deficit 1).
        let boundary = [
            (148_u64, 125_usize, 0_usize),
            (147, 124, 1),
            (128, 108, 17),
            (100, 85, 40),
            (64, 54, 71),
            (0, 0, 125),
        ];
        for (nofile, usable, deficit) in boundary {
            let b = FdBudget::resolve(primary_defaults(Some(nofile)));
            assert!(b.clamped);
            assert_eq!(
                (
                    b.usable_fds,
                    b.max_open_dbs,
                    b.max_connections,
                    b.worst_case_fds,
                    b.deficit_fds
                ),
                (Some(usable), 1, 1, 125, deficit)
            );
        }

        let lower = FdBudget::resolve(FdBudgetInput {
            requested_max_open_dbs: 8,
            requested_max_connections: 32,
            ..primary_defaults(Some(65_536))
        });
        assert!(!lower.clamped);
        assert_eq!(
            (lower.max_open_dbs, lower.max_connections, lower.deficit_fds),
            (8, 32, 0)
        );

        let zero = FdBudget::resolve(FdBudgetInput {
            requested_max_open_dbs: 0,
            requested_max_connections: 0,
            ..primary_defaults(Some(64))
        });
        assert!(!zero.clamped);
        assert_eq!(
            (
                zero.max_open_dbs,
                zero.max_connections,
                zero.worst_case_fds,
                zero.deficit_fds
            ),
            (0, 0, 103, 49)
        );

        let repl_lower = FdBudget::resolve(FdBudgetInput {
            repl_tls_enabled: true,
            requested_max_open_dbs: 8,
            requested_max_connections: 32,
            ..primary_defaults(Some(65_536))
        });
        assert!(!repl_lower.clamped && repl_lower.sql_clamp_skipped);
        assert_eq!(
            (
                repl_lower.repl_sockets_estimate,
                repl_lower.max_open_dbs,
                repl_lower.max_connections,
                repl_lower.deficit_fds
            ),
            (9, 8, 32, 0)
        );
    }

    #[test]
    fn diagnostic_json_and_warnings_cover_normal_deficit_and_repl_modes() {
        let clamped = FdBudget::resolve(primary_defaults(Some(512))).to_diagnostic_json();
        assert_eq!(clamped["softNofile"], 512);
        assert_eq!(clamped["usableFds"], 435);
        assert_eq!(clamped["baseReserveFds"], 64);
        assert_eq!(clamped["registryFds"], 39);
        assert_eq!(clamped["tlsReserveFds"], 0);
        assert_eq!(clamped["replTlsEnabled"], false);
        assert_eq!(clamped["replSocketsEstimate"], 0);
        assert_eq!(clamped["sqlClampSkipped"], false);
        assert_eq!(clamped["fdsPerDb"], 21);
        assert_eq!(clamped["worstCaseFds"], 417);
        assert_eq!(clamped["deficitFds"], 0);
        assert_eq!(clamped["requestedMaxOpenDbs"], 256);
        assert_eq!(clamped["maxOpenDbs"], 11);
        assert_eq!(clamped["requestedMaxConnections"], 2048);
        assert_eq!(clamped["maxConnections"], 83);
        assert_eq!(clamped["clamped"], true);
        assert!(clamped["warning"].is_string());

        let deficit = FdBudget::resolve(primary_defaults(Some(128))).to_diagnostic_json();
        assert_eq!(
            (
                &deficit["usableFds"],
                &deficit["worstCaseFds"],
                &deficit["deficitFds"]
            ),
            (&json!(108), &json!(125), &json!(17))
        );
        assert!(deficit["warning"].as_str().unwrap().contains("deficit"));

        let repl = FdBudget::resolve(FdBudgetInput {
            repl_tls_enabled: true,
            ..primary_defaults(Some(1024))
        })
        .to_diagnostic_json();
        assert_eq!(
            (
                &repl["replTlsEnabled"],
                &repl["replSocketsEstimate"],
                &repl["sqlClampSkipped"],
                &repl["maxOpenDbs"],
                &repl["maxConnections"],
                &repl["worstCaseFds"],
                &repl["deficitFds"]
            ),
            (
                &json!(true),
                &json!(257),
                &json!(true),
                &json!(256),
                &json!(191),
                &json!(5927),
                &json!(5057)
            )
        );
        let repl_warn = repl["warning"].as_str().unwrap();
        assert!(repl_warn.contains("1 peer pair") && repl_warn.contains("EMFILE"));

        let unknown_nofile_repl = FdBudget::resolve(FdBudgetInput {
            repl_tls_enabled: true,
            ..primary_defaults(None)
        })
        .to_diagnostic_json();
        assert!(unknown_nofile_repl["softNofile"].is_null());
        assert!(unknown_nofile_repl["usableFds"].is_null());
        assert!(unknown_nofile_repl["warning"].is_string());
    }

    #[cfg(unix)]
    #[test]
    fn reads_current_unix_soft_nofile_without_error() {
        if let Some(limit) = current_soft_nofile() {
            assert!(limit > 0);
        }
    }
}
