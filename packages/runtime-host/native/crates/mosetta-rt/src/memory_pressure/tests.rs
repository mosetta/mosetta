use super::linux::{
    CGROUP_V1_UNLIMITED_THRESHOLD, LinuxMemoryRoots, MAX_SINGLE_VALUE_BYTES,
    MAX_STRUCTURED_FILE_BYTES, parse_meminfo, parse_proc_statm_rss, parse_proc_status_vm_rss,
    read_bounded_exact, read_bounded_lines, sample_linux_from_roots,
};
use super::*;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::AtomicUsize;

fn write_file(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

fn linux_sample(
    cgroup_limit: Option<u64>,
    cgroup_ws: Option<u64>,
    host_total: Option<u64>,
    host_avail: Option<u64>,
    rss: Option<u64>,
) -> MemorySample {
    let limits = cgroup_limit
        .map(|limit_bytes| {
            vec![CgroupConstraint {
                limit_bytes,
                current_bytes: cgroup_ws,
                working_set_bytes: cgroup_ws,
                inactive_file_bytes: Some(0),
                from_ancestor: false,
            }]
        })
        .unwrap_or_default();

    MemorySample {
        process_rss_bytes: rss,
        host_total_bytes: host_total,
        host_available_bytes: host_avail,
        cgroup: Some(CgroupSample {
            version: CgroupVersion::V2,
            limits,
            leaf_current_bytes: cgroup_ws,
            leaf_working_set_bytes: cgroup_ws,
            malformed_limit: false,
        }),
        source: "linux",
    }
}

fn test_config() -> MemoryPressureConfig {
    MemoryPressureConfig {
        enabled: true,
        enforce: false,
        poll_interval: Duration::from_millis(50),
        system_reserve_bytes: 200 * MIB,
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

#[test]
fn config_validation_rejects_invalid_parameters() {
    assert!(MemoryPressureConfig::default().validate().is_ok());

    assert!(
        MemoryPressureConfig {
            poll_interval: Duration::from_millis(10),
            ..Default::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        MemoryPressureConfig {
            poll_interval: Duration::from_secs(61),
            ..Default::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        MemoryPressureConfig {
            system_reserve_bytes: 0,
            ..Default::default()
        }
        .validate()
        .is_err()
    );

    let default_reserve = MemoryPressureConfig::default().system_reserve_bytes;
    assert!(
        MemoryPressureConfig {
            memory_limit_override_bytes: Some(default_reserve),
            ..Default::default()
        }
        .validate()
        .is_err()
    );

    for v in [f64::NAN, f64::INFINITY, 0.0, 1.0, -0.1, 1.2] {
        assert!(
            MemoryPressureConfig {
                trim_enter_ratio: v,
                ..Default::default()
            }
            .validate()
            .is_err()
        );
    }

    assert!(
        MemoryPressureConfig {
            trim_exit_ratio: 0.75,
            trim_enter_ratio: 0.75,
            ..Default::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        MemoryPressureConfig {
            shed_exit_ratio: 0.91,
            shed_enter_ratio: 0.90,
            ..Default::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        MemoryPressureConfig {
            trim_enter_ratio: 0.92,
            shed_enter_ratio: 0.90,
            ..Default::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        MemoryPressureConfig {
            trim_exit_ratio: 0.82,
            shed_exit_ratio: 0.80,
            ..Default::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        MemoryPressureConfig {
            escalate_samples: 0,
            ..Default::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        MemoryPressureConfig {
            recover_samples: 61,
            ..Default::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        MemoryPressureConfig {
            enabled: false,
            enforce: true,
            ..Default::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        MemoryPressureConfig {
            enabled: true,
            enforce: true,
            ..Default::default()
        }
        .validate()
        .is_ok()
    );
}

#[test]
fn config_from_env_parses_valid_and_rejects_invalid_values() {
    let default_cfg = MemoryPressureConfig::from_env(|_| None).unwrap();
    assert!(!default_cfg.enforce, "enforcement must be strictly opt-in");

    let valid = MemoryPressureConfig::from_env(|k| match k {
        "MOSETTA_RT_MEMORY_MONITOR" => Some("true".into()),
        "MOSETTA_RT_MEMORY_ENFORCE" => Some("1".into()),
        "MOSETTA_RT_MEMORY_POLL_MS" => Some("250".into()),
        "MOSETTA_RT_MEMORY_RESERVE_MB" => Some("256".into()),
        "MOSETTA_RT_MEMORY_LIMIT_MB" => Some("1024".into()),
        "MOSETTA_RT_MEMORY_TRIM_ENTER_RATIO" => Some("0.70".into()),
        "MOSETTA_RT_MEMORY_TRIM_EXIT_RATIO" => Some("0.60".into()),
        "MOSETTA_RT_MEMORY_SHED_ENTER_RATIO" => Some("0.88".into()),
        "MOSETTA_RT_MEMORY_SHED_EXIT_RATIO" => Some("0.78".into()),
        "MOSETTA_RT_MEMORY_ESCALATE_SAMPLES" => Some("1".into()),
        "MOSETTA_RT_MEMORY_RECOVER_SAMPLES" => Some("4".into()),
        "MOSETTA_RT_MEMORY_MISSING_RESET_SAMPLES" => Some("5".into()),
        _ => None,
    })
    .unwrap();

    assert!(valid.enabled);
    assert!(valid.enforce);
    assert_eq!(valid.poll_interval, Duration::from_millis(250));
    assert_eq!(valid.system_reserve_bytes, 256 * MIB);
    assert_eq!(valid.memory_limit_override_bytes, Some(1024 * MIB));
    assert_eq!(valid.escalate_samples, 1);
    assert_eq!(valid.recover_samples, 4);
    assert_eq!(valid.missing_metrics_reset_samples, 5);

    for (key, value) in [
        ("MOSETTA_RT_MEMORY_MONITOR", "maybe"),
        ("MOSETTA_RT_MEMORY_ENFORCE", "always"),
        ("MOSETTA_RT_MEMORY_POLL_MS", "5"),
        ("MOSETTA_RT_MEMORY_RESERVE_MB", "0"),
        ("MOSETTA_RT_MEMORY_LIMIT_MB", "64"),
        ("MOSETTA_RT_MEMORY_TRIM_ENTER_RATIO", "abc"),
        ("MOSETTA_RT_MEMORY_SHED_ENTER_RATIO", "1.0"),
        ("MOSETTA_RT_MEMORY_ESCALATE_SAMPLES", "0"),
    ] {
        assert!(
            MemoryPressureConfig::from_env(|k| (k == key).then(|| value.into())).is_err(),
            "expected {key}={value} to be rejected"
        );
    }

    // Opt-in enforcement cannot be enabled when the monitor is disabled.
    assert!(
        MemoryPressureConfig::from_env(|k| match k {
            "MOSETTA_RT_MEMORY_MONITOR" => Some("0".into()),
            "MOSETTA_RT_MEMORY_ENFORCE" => Some("1".into()),
            _ => None,
        })
        .is_err()
    );
}

#[test]
fn review_counterexample_parent_shed_pressure_beats_leaf_smaller_free_bytes() {
    // Leaf: 300 / 600 MiB (300 MiB free, ratio = 300 / (600 - 128) = 0.6356 -> Normal).
    // Parent: 9600 / 10000 MiB (400 MiB free, ratio = 9600 / (10000 - 128) = 0.9724 -> Shed).
    // Even though 300 < 400 free bytes, parent has much higher actual pressure and must win.
    let tmp = tempfile::tempdir().unwrap();
    let proc_root = tmp.path().join("proc");
    let cgroup_root = tmp.path().join("cgroup");

    write_file(
        &proc_root.join("meminfo"),
        "MemTotal:       32768000 kB\nMemAvailable:   20000000 kB\n",
    );
    write_file(&proc_root.join("self/status"), "VmRSS:   307200 kB\n");
    write_file(&proc_root.join("self/cgroup"), "0::/tenant-pool/app\n");

    write_file(
        &cgroup_root.join("tenant-pool/memory.max"),
        &format!("{}\n", 10_000 * MIB),
    );
    write_file(
        &cgroup_root.join("tenant-pool/memory.current"),
        &format!("{}\n", 9_600 * MIB),
    );
    write_file(
        &cgroup_root.join("tenant-pool/app/memory.max"),
        &format!("{}\n", 600 * MIB),
    );
    write_file(
        &cgroup_root.join("tenant-pool/app/memory.current"),
        &format!("{}\n", 300 * MIB),
    );

    let cfg = MemoryPressureConfig {
        system_reserve_bytes: 128 * MIB,
        escalate_samples: 1,
        ..Default::default()
    };
    let mut eval = MemoryPressureEvaluator::new(cfg).unwrap();
    let sample = sample_linux_from_roots(&LinuxMemoryRoots::synthetic(&proc_root, &cgroup_root));
    let (snap, ev) = eval.observe_at(sample, 1);

    assert_eq!(snap.level, MemoryPressureLevel::Shed);
    assert_eq!(snap.health, MetricsHealth::Ok);
    assert_eq!(snap.driver, PressureDriver::Cgroup);
    assert!(snap.limit_from_ancestor);
    assert_eq!(snap.effective_limit_bytes, Some(10_000 * MIB));
    assert_eq!(snap.used_bytes, Some(9_600 * MIB));
    assert!(snap.pressure_ratio.unwrap() > 0.97);
    assert_eq!(ev.unwrap().reason, TransitionReason::PressureEscalated);
}

#[test]
fn missing_parent_current_is_never_substituted_with_leaf_usage_and_recovers() {
    let tmp = tempfile::tempdir().unwrap();
    let proc_root = tmp.path().join("proc");
    let cgroup_root = tmp.path().join("cgroup");

    write_file(
        &proc_root.join("meminfo"),
        "MemTotal:       32768000 kB\nMemAvailable:   24000000 kB\n",
    );
    write_file(&proc_root.join("self/status"), "VmRSS:   307200 kB\n");
    write_file(&proc_root.join("self/cgroup"), "0::/pool/app\n");

    // Parent has a finite limit, but its `memory.current` is missing.
    write_file(
        &cgroup_root.join("pool/memory.max"),
        &format!("{}\n", 10_000 * MIB),
    );
    write_file(
        &cgroup_root.join("pool/app/memory.max"),
        &format!("{}\n", 600 * MIB),
    );
    write_file(
        &cgroup_root.join("pool/app/memory.current"),
        &format!("{}\n", 300 * MIB),
    );

    let roots = LinuxMemoryRoots::synthetic(&proc_root, &cgroup_root);
    let cfg = MemoryPressureConfig {
        system_reserve_bytes: 128 * MIB,
        escalate_samples: 1,
        ..Default::default()
    };
    let mut eval = MemoryPressureEvaluator::new(cfg).unwrap();

    // 1. Parent usage is missing: must NOT fabricate parent usage = leaf (300 MiB).
    //    Leaf is evaluated cleanly while health is Partial because parent usage is missing.
    let s1 = sample_linux_from_roots(&roots);
    let parent_c = s1
        .cgroup
        .as_ref()
        .unwrap()
        .limits
        .iter()
        .find(|c| c.from_ancestor)
        .unwrap();
    assert_eq!(parent_c.current_bytes, None);
    assert_eq!(parent_c.working_set_bytes, None);

    let (snap1, _) = eval.observe_at(s1, 1);
    assert_eq!(snap1.health, MetricsHealth::Partial);
    assert_eq!(snap1.level, MemoryPressureLevel::Normal);
    assert!(!snap1.limit_from_ancestor);
    assert_eq!(snap1.effective_limit_bytes, Some(600 * MIB));

    // 2. Parent `memory.current` returns with real neighbor load -> health Ok, Shed triggered.
    write_file(
        &cgroup_root.join("pool/memory.current"),
        &format!("{}\n", 9_600 * MIB),
    );
    let s2 = sample_linux_from_roots(&roots);
    let (snap2, ev2) = eval.observe_at(s2, 2);
    assert_eq!(snap2.health, MetricsHealth::Ok);
    assert_eq!(snap2.level, MemoryPressureLevel::Shed);
    assert!(snap2.limit_from_ancestor);
    assert_eq!(ev2.unwrap().reason, TransitionReason::PressureEscalated);

    // 3. When leaf is unlimited (`max`), parent `memory.current` is missing, and meminfo is
    //    absent, evaluator must report Unavailable rather than using leaf's current for parent.
    write_file(&cgroup_root.join("pool/app/memory.max"), "max\n");
    fs::remove_file(cgroup_root.join("pool/memory.current")).unwrap();
    fs::remove_file(proc_root.join("meminfo")).unwrap();
    let s3 = sample_linux_from_roots(&roots);
    let (snap3, _) = eval.observe_at(s3, 3);
    assert_eq!(snap3.health, MetricsHealth::Unavailable);
    assert_eq!(snap3.pressure_ratio, None);
}

#[test]
fn container_with_noisy_neighbors_on_host_and_shared_cgroup() {
    let tmp = tempfile::tempdir().unwrap();
    let proc_root = tmp.path().join("proc");
    let cgroup_root = tmp.path().join("cgroup");

    // Our container uses only 150 MiB of its 1000 MiB leaf limit, while a neighbor container
    // on the same host drains host MemAvailable to 250 MiB out of 4000 MiB.
    write_file(
        &proc_root.join("meminfo"),
        &format!(
            "MemTotal: {} kB\nMemAvailable: {} kB\n",
            4000 * 1024,
            250 * 1024
        ),
    );
    write_file(&proc_root.join("self/status"), "VmRSS: 153600 kB\n");
    write_file(&proc_root.join("self/cgroup"), "0::/pods/our-site\n");
    write_file(
        &cgroup_root.join("pods/memory.max"),
        &format!("{}\n", 3000 * MIB),
    );
    write_file(
        &cgroup_root.join("pods/memory.current"),
        &format!("{}\n", 800 * MIB),
    );
    write_file(
        &cgroup_root.join("pods/our-site/memory.max"),
        &format!("{}\n", 1000 * MIB),
    );
    write_file(
        &cgroup_root.join("pods/our-site/memory.current"),
        &format!("{}\n", 150 * MIB),
    );

    let roots = LinuxMemoryRoots::synthetic(&proc_root, &cgroup_root);
    let cfg = MemoryPressureConfig {
        system_reserve_bytes: 128 * MIB,
        escalate_samples: 1,
        recover_samples: 1,
        ..Default::default()
    };
    let mut eval = MemoryPressureEvaluator::new(cfg).unwrap();

    // Host neighbor triggers Shed via HostAvailable (used 3750 / 3872 = 0.968).
    let (snap_host, _) = eval.observe_at(sample_linux_from_roots(&roots), 1);
    assert_eq!(snap_host.level, MemoryPressureLevel::Shed);
    assert_eq!(snap_host.driver, PressureDriver::HostAvailable);

    // Host recovers, but sibling inside `/pods` grows to 2750 / 3000 MiB -> Shed via ancestor cgroup.
    write_file(
        &proc_root.join("meminfo"),
        &format!(
            "MemTotal: {} kB\nMemAvailable: {} kB\n",
            8000 * 1024,
            5000 * 1024
        ),
    );
    write_file(
        &cgroup_root.join("pods/memory.current"),
        &format!("{}\n", 2750 * MIB),
    );
    let (snap_sibling, _) = eval.observe_at(sample_linux_from_roots(&roots), 2);
    assert_eq!(snap_sibling.level, MemoryPressureLevel::Shed);
    assert_eq!(snap_sibling.driver, PressureDriver::Cgroup);
    assert!(snap_sibling.limit_from_ancestor);
}

#[test]
fn single_metric_loss_and_return_for_memavailable_rss_and_cgroup_current() {
    let tmp = tempfile::tempdir().unwrap();
    let proc_root = tmp.path().join("proc");
    let cgroup_root = tmp.path().join("cgroup");

    let meminfo_full = format!(
        "MemTotal: {} kB\nMemAvailable: {} kB\n",
        4000 * 1024,
        3000 * 1024
    );
    write_file(&proc_root.join("meminfo"), &meminfo_full);
    write_file(&proc_root.join("self/status"), "VmRSS: 204800 kB\n");
    write_file(&proc_root.join("self/cgroup"), "0::/app\n");
    write_file(
        &cgroup_root.join("app/memory.max"),
        &format!("{}\n", 1000 * MIB),
    );
    write_file(
        &cgroup_root.join("app/memory.current"),
        &format!("{}\n", 300 * MIB),
    );

    let roots = LinuxMemoryRoots::synthetic(&proc_root, &cgroup_root);
    let mut eval = MemoryPressureEvaluator::new(test_config()).unwrap();

    // Baseline Ok.
    let (s, _) = eval.observe_at(sample_linux_from_roots(&roots), 1);
    assert_eq!(s.health, MetricsHealth::Ok);

    // 1. Lose only MemAvailable -> Partial, cgroup still drives ratio; return -> Ok.
    write_file(
        &proc_root.join("meminfo"),
        &format!("MemTotal: {} kB\n", 4000 * 1024),
    );
    let (s, ev) = eval.observe_at(sample_linux_from_roots(&roots), 2);
    assert_eq!(s.health, MetricsHealth::Partial);
    assert_eq!(s.driver, PressureDriver::Cgroup);
    assert_eq!(ev.unwrap().reason, TransitionReason::MetricsHealthChanged);

    write_file(&proc_root.join("meminfo"), &meminfo_full);
    let (s, ev) = eval.observe_at(sample_linux_from_roots(&roots), 3);
    assert_eq!(s.health, MetricsHealth::Ok);
    assert_eq!(ev.unwrap().reason, TransitionReason::MetricsHealthChanged);

    // 2. Lose only VmRSS -> Partial; return -> Ok.
    fs::remove_file(proc_root.join("self/status")).unwrap();
    let (s, ev) = eval.observe_at(sample_linux_from_roots(&roots), 4);
    assert_eq!(s.health, MetricsHealth::Partial);
    assert_eq!(s.process_rss_bytes, None);
    assert_eq!(ev.unwrap().reason, TransitionReason::MetricsHealthChanged);

    write_file(&proc_root.join("self/status"), "VmRSS: 204800 kB\n");
    let (s, ev) = eval.observe_at(sample_linux_from_roots(&roots), 5);
    assert_eq!(s.health, MetricsHealth::Ok);
    assert_eq!(ev.unwrap().reason, TransitionReason::MetricsHealthChanged);

    // 3. Lose only cgroup `memory.current` -> Partial, falls back to HostAvailable (no VmRSS substitution); return -> Ok.
    fs::remove_file(cgroup_root.join("app/memory.current")).unwrap();
    let (s, ev) = eval.observe_at(sample_linux_from_roots(&roots), 6);
    assert_eq!(s.health, MetricsHealth::Partial);
    assert_eq!(s.driver, PressureDriver::HostAvailable);
    assert_eq!(ev.unwrap().reason, TransitionReason::MetricsHealthChanged);

    write_file(
        &cgroup_root.join("app/memory.current"),
        &format!("{}\n", 300 * MIB),
    );
    let (s, ev) = eval.observe_at(sample_linux_from_roots(&roots), 7);
    assert_eq!(s.health, MetricsHealth::Ok);
    assert_eq!(s.driver, PressureDriver::Cgroup);
    assert_eq!(ev.unwrap().reason, TransitionReason::MetricsHealthChanged);
}

#[test]
fn explicit_system_reserve_shrinks_usable_budget_and_handles_tiny_ceilings() {
    let mut cfg = test_config();
    cfg.escalate_samples = 1;
    let mut eval = MemoryPressureEvaluator::new(cfg).unwrap();

    let (snap, ev) = eval.observe_at(
        linux_sample(
            Some(1000 * MIB),
            Some(600 * MIB),
            Some(8000 * MIB),
            Some(6000 * MIB),
            Some(500 * MIB),
        ),
        100,
    );
    assert_eq!(snap.level, MemoryPressureLevel::Trim);
    assert_eq!(snap.driver, PressureDriver::Cgroup);
    assert_eq!(snap.usable_budget_bytes, Some(800 * MIB));
    assert_eq!(snap.available_bytes, Some(400 * MIB));
    assert_eq!(snap.available_above_reserve_bytes, Some(200 * MIB));
    assert!((snap.pressure_ratio.unwrap() - 0.75).abs() < 1e-9);
    assert_eq!(ev.unwrap().reason, TransitionReason::PressureEscalated);

    // Container ceiling <= reserve -> no divide-by-zero, immediate Shed.
    let (snap_tiny, _) = eval.observe_at(
        linux_sample(
            Some(150 * MIB),
            Some(50 * MIB),
            Some(8000 * MIB),
            Some(6000 * MIB),
            Some(50 * MIB),
        ),
        200,
    );
    assert_eq!(snap_tiny.level, MemoryPressureLevel::Shed);
    assert_eq!(snap_tiny.usable_budget_bytes, Some(0));
    assert_eq!(snap_tiny.pressure_ratio, Some(1.0));
}

#[test]
fn hysteresis_prevents_flapping_and_recovers_smoothly() {
    let mut eval = MemoryPressureEvaluator::new(test_config()).unwrap();

    let feed = |eval: &mut MemoryPressureEvaluator, used_mib: u64, ts: u64| {
        eval.observe_at(
            linux_sample(
                Some(1000 * MIB),
                Some(used_mib * MIB),
                Some(8000 * MIB),
                Some(6000 * MIB),
                Some(used_mib * MIB),
            ),
            ts,
        )
    };

    let (s, e) = feed(&mut eval, 400, 1);
    assert_eq!(s.level, MemoryPressureLevel::Normal);
    assert_eq!(e.unwrap().reason, TransitionReason::Initial);

    // Single brief spike ignored.
    assert!(feed(&mut eval, 620, 2).1.is_none());
    assert_eq!(feed(&mut eval, 500, 3).0.level, MemoryPressureLevel::Normal);

    // Two consecutive Trim polls -> Trim.
    assert_eq!(feed(&mut eval, 610, 4).0.level, MemoryPressureLevel::Normal);
    let (s, e) = feed(&mut eval, 615, 5);
    assert_eq!(s.level, MemoryPressureLevel::Trim);
    assert_eq!(e.unwrap().reason, TransitionReason::PressureEscalated);

    // Deadband holds Trim.
    for ts in 6..10 {
        let (s, e) = feed(&mut eval, 560, ts);
        assert_eq!(s.level, MemoryPressureLevel::Trim);
        assert!(e.is_none());
    }

    // Two consecutive Shed polls -> Shed.
    assert_eq!(feed(&mut eval, 740, 10).0.level, MemoryPressureLevel::Trim);
    let (s, e) = feed(&mut eval, 750, 11);
    assert_eq!(s.level, MemoryPressureLevel::Shed);
    assert_eq!(e.unwrap().reason, TransitionReason::PressureEscalated);

    // Mixed recovery window (Trim, Normal, Trim) steps down to Trim, not Normal.
    assert_eq!(feed(&mut eval, 630, 12).0.level, MemoryPressureLevel::Shed);
    assert_eq!(feed(&mut eval, 450, 13).0.level, MemoryPressureLevel::Shed);
    let (s, e) = feed(&mut eval, 620, 14);
    assert_eq!(s.level, MemoryPressureLevel::Trim);
    assert_eq!(e.unwrap().reason, TransitionReason::PressureRecovered);

    // Three consecutive Normal polls -> Normal.
    assert_eq!(feed(&mut eval, 500, 15).0.level, MemoryPressureLevel::Trim);
    assert_eq!(feed(&mut eval, 480, 16).0.level, MemoryPressureLevel::Trim);
    let (s, e) = feed(&mut eval, 470, 17);
    assert_eq!(s.level, MemoryPressureLevel::Normal);
    assert_eq!(e.unwrap().reason, TransitionReason::PressureRecovered);
}

#[test]
fn complete_metrics_loss_holds_briefly_then_fails_open_and_recovers() {
    let mut cfg = test_config();
    cfg.escalate_samples = 1;
    cfg.missing_metrics_reset_samples = 3;
    let mut eval = MemoryPressureEvaluator::new(cfg).unwrap();

    let (s, _) = eval.observe_at(
        linux_sample(
            Some(1000 * MIB),
            Some(760 * MIB),
            Some(4000 * MIB),
            Some(3000 * MIB),
            Some(700 * MIB),
        ),
        1,
    );
    assert_eq!(s.level, MemoryPressureLevel::Shed);

    let empty = MemorySample {
        source: "linux",
        ..MemorySample::default()
    };

    let (s, ev) = eval.observe_at(empty.clone(), 2);
    assert_eq!(s.level, MemoryPressureLevel::Shed);
    assert_eq!(s.health, MetricsHealth::Unavailable);
    assert_eq!(ev.unwrap().reason, TransitionReason::MetricsHealthChanged);

    let (s, ev) = eval.observe_at(empty.clone(), 3);
    assert_eq!(s.level, MemoryPressureLevel::Shed);
    assert!(ev.is_none());

    let (s, ev) = eval.observe_at(empty.clone(), 4);
    assert_eq!(s.level, MemoryPressureLevel::Normal);
    assert_eq!(ev.unwrap().reason, TransitionReason::MetricsUnavailableReset);

    assert!(eval.observe_at(empty, 5).1.is_none());

    let (s, ev) = eval.observe_at(
        linux_sample(
            Some(1000 * MIB),
            Some(300 * MIB),
            Some(4000 * MIB),
            Some(3000 * MIB),
            Some(250 * MIB),
        ),
        6,
    );
    assert_eq!(s.level, MemoryPressureLevel::Normal);
    assert_eq!(s.health, MetricsHealth::Ok);
    assert_eq!(ev.unwrap().reason, TransitionReason::MetricsHealthChanged);
}

#[test]
fn linux_cgroup_v2_unlimited_statm_fallback_and_inactive_file_subtraction() {
    let tmp = tempfile::tempdir().unwrap();
    let proc_root = tmp.path().join("proc");
    let cgroup_root = tmp.path().join("cgroup");

    write_file(
        &proc_root.join("meminfo"),
        "MemTotal:        4096000 kB\nMemAvailable:    2048000 kB\n",
    );
    write_file(&proc_root.join("self/status"), "Name:\tmosetta-rt\n");
    write_file(&proc_root.join("self/statm"), "5000 1000 200 10 0 800 0\n");
    write_file(&proc_root.join("self/cgroup"), "0::/user.slice/app\n");

    write_file(&cgroup_root.join("user.slice/memory.max"), "max\n");
    write_file(&cgroup_root.join("user.slice/app/memory.max"), "max\n");
    write_file(
        &cgroup_root.join("user.slice/app/memory.current"),
        &format!("{}\n", 250 * MIB),
    );
    write_file(
        &cgroup_root.join("user.slice/app/memory.stat"),
        &format!("inactive_file {}\n", 100 * MIB),
    );

    let sample = sample_linux_from_roots(&LinuxMemoryRoots::synthetic(&proc_root, &cgroup_root));
    assert_eq!(sample.process_rss_bytes, Some(1000 * 4096));
    let cg = sample.cgroup.expect("cgroup v2 sample");
    assert_eq!(cg.version, CgroupVersion::V2);
    assert!(cg.limits.is_empty());
    assert_eq!(cg.leaf_current_bytes, Some(250 * MIB));
    assert_eq!(cg.leaf_working_set_bytes, Some(150 * MIB));
}

#[test]
fn linux_cgroup_v1_hybrid_nested_unlimited_and_namespaced_hierarchical_limit() {
    let tmp = tempfile::tempdir().unwrap();
    let proc_root = tmp.path().join("proc");
    let cgroup_root = tmp.path().join("cgroup");
    let v1_mount = cgroup_root.join("memory");

    write_file(
        &proc_root.join("meminfo"),
        "MemTotal:        8192000 kB\nMemAvailable:    6000000 kB\n",
    );
    write_file(&proc_root.join("self/status"), "VmRSS: 102400 kB\n");
    write_file(
        &proc_root.join("self/cgroup"),
        "8:memory:/kubepods/pod1/container1\n0::/kubepods/pod1/container1\n",
    );
    write_file(
        &proc_root.join("self/mountinfo"),
        &format!(
            "30 22 0:26 / {} rw,nosuid,nodev - cgroup cgroup rw,memory\n",
            v1_mount.display()
        ),
    );

    // Parent pod1 has 1024 MiB, leaf is unlimited sentinel, hierarchical_memory_limit is tighter 512 MiB.
    write_file(
        &v1_mount.join("kubepods/pod1/memory.limit_in_bytes"),
        &format!("{}\n", 1024 * MIB),
    );
    write_file(
        &v1_mount.join("kubepods/pod1/memory.usage_in_bytes"),
        &format!("{}\n", 450 * MIB),
    );
    write_file(
        &v1_mount.join("kubepods/pod1/container1/memory.limit_in_bytes"),
        "9223372036854771712\n",
    );
    write_file(
        &v1_mount.join("kubepods/pod1/container1/memory.usage_in_bytes"),
        &format!("{}\n", 420 * MIB),
    );
    write_file(
        &v1_mount.join("kubepods/pod1/container1/memory.stat"),
        &format!(
            "total_inactive_file {}\nhierarchical_memory_limit {}\n",
            20 * MIB,
            512 * MIB
        ),
    );

    let roots = LinuxMemoryRoots::synthetic(&proc_root, &cgroup_root);
    let mut cfg = test_config();
    cfg.system_reserve_bytes = 128 * MIB;
    cfg.escalate_samples = 1;
    let mut eval = MemoryPressureEvaluator::new(cfg).unwrap();

    // 400 MiB working set / (512 - 128 = 384 MiB usable) -> 1.0 -> Shed.
    let (snap, _) = eval.observe_at(sample_linux_from_roots(&roots), 1);
    assert_eq!(snap.cgroup_version, Some(CgroupVersion::V1));
    assert_eq!(snap.level, MemoryPressureLevel::Shed);
    assert_eq!(snap.effective_limit_bytes, Some(512 * MIB));
    assert!(snap.limit_from_ancestor);

    // Pure v1 unlimited when both limit_in_bytes and hierarchical_memory_limit are sentinel values.
    write_file(
        &v1_mount.join("kubepods/pod1/memory.limit_in_bytes"),
        &format!("{}\n", CGROUP_V1_UNLIMITED_THRESHOLD),
    );
    write_file(
        &v1_mount.join("kubepods/pod1/container1/memory.stat"),
        &format!(
            "total_inactive_file {}\nhierarchical_memory_limit 9223372036854771712\n",
            20 * MIB
        ),
    );
    let unlimited = sample_linux_from_roots(&roots);
    let cg_unlim = unlimited.cgroup.expect("v1 unlimited");
    assert_eq!(cg_unlim.version, CgroupVersion::V1);
    assert!(cg_unlim.limits.is_empty());
    assert_eq!(cg_unlim.leaf_working_set_bytes, Some(400 * MIB));
}

#[test]
fn control_event_logs_never_publish_private_cgroup_or_host_paths() {
    let tmp = tempfile::tempdir().unwrap();
    let proc_root = tmp.path().join("proc");
    let cgroup_root = tmp.path().join("cgroup");
    let secret_path_segment = "tenant-secret-unit-9f8e7d";

    write_file(
        &proc_root.join("meminfo"),
        "MemTotal:        4096000 kB\nMemAvailable:    3000000 kB\n",
    );
    write_file(&proc_root.join("self/status"), "VmRSS: 100000 kB\n");
    write_file(
        &proc_root.join("self/cgroup"),
        &format!("0::/docker/{secret_path_segment}/sub\n"),
    );
    write_file(
        &proc_root.join("self/mountinfo"),
        &format!(
            "42 25 0:31 /docker/{secret_path_segment} {} rw,nosuid - cgroup2 cgroup2 rw\n",
            cgroup_root.display()
        ),
    );
    write_file(
        &cgroup_root.join("sub/memory.max"),
        &format!("{}\n", 1000 * MIB),
    );
    write_file(
        &cgroup_root.join("sub/memory.current"),
        &format!("{}\n", 750 * MIB),
    );

    let mut cfg = test_config();
    cfg.escalate_samples = 1;
    let mut eval = MemoryPressureEvaluator::new(cfg).unwrap();
    let sample = sample_linux_from_roots(&LinuxMemoryRoots::synthetic(&proc_root, &cgroup_root));
    let (_, event) = eval.observe_at(sample, 1);

    let event_log = ControlEventLog::new();
    let mut rx = event_log.subscribe();
    emit_control_event(
        &event_log,
        &event.expect("initial/escalated event"),
        true,
        Some((2, 1, 3)),
    );
    let logged = rx.try_recv().expect("control log event emitted");
    let serialized = serde_json::to_string(&logged).unwrap();
    assert!(serialized.contains(r#""trimmedDynamicGraphs":3"#));

    assert!(
        !serialized.contains(secret_path_segment),
        "private cgroup path leaked into log: {serialized}"
    );
    assert!(
        !serialized.contains("/docker"),
        "container mount path leaked into log: {serialized}"
    );
    assert!(
        !serialized.contains(&tmp.path().display().to_string()),
        "filesystem root leaked into log: {serialized}"
    );
}

#[test]
fn linux_bounded_io_and_path_traversal_guards() {
    let tmp = tempfile::tempdir().unwrap();

    let huge_single = tmp.path().join("huge.max");
    write_file(
        &huge_single,
        &"9".repeat((MAX_SINGLE_VALUE_BYTES + 16) as usize),
    );
    assert!(read_bounded_exact(&huge_single, MAX_SINGLE_VALUE_BYTES).is_none());

    let huge_multi = tmp.path().join("huge.meminfo");
    let mut body = String::from("MemTotal:       2097152 kB\nMemAvailable:   1048576 kB\n");
    while body.len() < (MAX_STRUCTURED_FILE_BYTES as usize) + 1024 {
        body.push_str("ExtraLine:            0 kB\n");
    }
    write_file(&huge_multi, &body);
    let read = read_bounded_lines(&huge_multi, MAX_STRUCTURED_FILE_BYTES).unwrap();
    assert!((read.len() as u64) <= MAX_STRUCTURED_FILE_BYTES);
    assert!(read.ends_with('\n'));
    assert_eq!(
        parse_meminfo(&read),
        (Some(2_097_152 * 1024), Some(1_048_576 * 1024))
    );

    let proc_root = tmp.path().join("proc");
    let cgroup_root = tmp.path().join("cgroup");
    write_file(&proc_root.join("self/cgroup"), "0::/../../etc\n");
    let sample = sample_linux_from_roots(&LinuxMemoryRoots::synthetic(&proc_root, &cgroup_root));
    assert!(sample.cgroup.is_none());

    assert_eq!(
        parse_meminfo("MemTotal: notanumber kB\nMemAvailable: 0 kB\n"),
        (None, Some(0))
    );
    assert_eq!(parse_proc_status_vm_rss("VmRSS: bad\n"), None);
    assert_eq!(parse_proc_statm_rss("onlyone", 4096), None);
    assert_eq!(parse_proc_statm_rss("100 50", 0), None);
}

#[test]
fn memory_limit_override_clamps_larger_cgroup_and_host_ceilings() {
    let mut cfg = test_config();
    cfg.escalate_samples = 1;
    cfg.memory_limit_override_bytes = Some(600 * MIB);
    let mut eval = MemoryPressureEvaluator::new(cfg).unwrap();

    let (snap, _) = eval.observe_at(
        linux_sample(
            Some(2000 * MIB),
            Some(360 * MIB),
            Some(8000 * MIB),
            Some(7000 * MIB),
            Some(360 * MIB),
        ),
        1,
    );
    assert_eq!(snap.level, MemoryPressureLevel::Shed);
    assert_eq!(snap.effective_limit_bytes, Some(600 * MIB));
    assert_eq!(snap.usable_budget_bytes, Some(400 * MIB));
}

#[test]
fn portable_fallback_sampler_reports_live_rss_on_macos_or_explicitly_unavailable() {
    let sample = fallback::sample_fallback();
    assert_eq!(sample.source, "fallback");
    assert!(sample.cgroup.is_none());
    assert!(sample.host_available_bytes.is_none());

    let mut eval = MemoryPressureEvaluator::new(MemoryPressureConfig::default()).unwrap();
    let (snap, _) = eval.observe_at(sample.clone(), 1);

    #[cfg(target_os = "macos")]
    {
        let rss = sample
            .process_rss_bytes
            .expect("macOS fallback measures live process RSS via proc_pid_rusage");
        assert!(rss > 0);
        assert!(sample.host_total_bytes.is_some());
        assert_eq!(snap.driver, PressureDriver::ProcessRss);
        assert_eq!(snap.health, MetricsHealth::Partial);
    }

    #[cfg(not(target_os = "macos"))]
    {
        assert!(sample.process_rss_bytes.is_none());
        assert_eq!(snap.health, MetricsHealth::Unavailable);
    }
}

#[tokio::test]
async fn background_monitor_tracks_transitions_metric_loss_recovery_and_clean_shutdown() {
    let mut cfg = test_config();
    cfg.poll_interval = Duration::from_millis(50);
    cfg.escalate_samples = 1;
    cfg.recover_samples = 2;
    cfg.missing_metrics_reset_samples = 2;

    let sequence = Arc::new(vec![
        linux_sample(Some(1000 * MIB), Some(300 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(250 * MIB)),
        linux_sample(Some(1000 * MIB), Some(640 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(600 * MIB)),
        linux_sample(Some(1000 * MIB), Some(760 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(700 * MIB)),
        MemorySample { source: "linux", ..MemorySample::default() },
        MemorySample { source: "linux", ..MemorySample::default() },
        linux_sample(Some(1000 * MIB), Some(250 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(220 * MIB)),
    ]);

    let idx = Arc::new(AtomicUsize::new(0));
    let sampler = {
        let seq = sequence.clone();
        let idx = idx.clone();
        Arc::new(move || {
            let i = idx.fetch_add(1, Ordering::Relaxed);
            seq[i.min(seq.len() - 1)].clone()
        })
    };

    let event_log = Arc::new(ControlEventLog::new());
    let events = Arc::new(Mutex::new(Vec::<MemoryPressureEvent>::new()));
    let on_event = {
        let events = events.clone();
        let event_log = event_log.clone();
        Arc::new(move |ev: MemoryPressureEvent| {
            emit_control_event(&event_log, &ev, false, None);
            events.lock().unwrap().push(ev);
        })
    };

    let handle = start_with_sampler(cfg, sampler, on_event).unwrap();
    let reader = handle.reader();
    let mut sub = reader.subscribe();

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if sub.borrow().sample_count >= 6 {
                break;
            }
            sub.changed().await.unwrap();
        }
    })
    .await
    .expect("background monitor observed sequence");

    assert_eq!(reader.level(), MemoryPressureLevel::Normal);
    assert_eq!(reader.snapshot().health, MetricsHealth::Ok);

    tokio::time::timeout(Duration::from_secs(2), handle.shutdown())
        .await
        .expect("monitor shuts down cleanly");

    let count_after_shutdown = idx.load(Ordering::Relaxed);
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        idx.load(Ordering::Relaxed),
        count_after_shutdown,
        "no further polls after shutdown"
    );

    let recorded = events.lock().unwrap();
    let summary: Vec<(MemoryPressureLevel, MetricsHealth, TransitionReason)> = recorded
        .iter()
        .map(|e| (e.level, e.health, e.reason))
        .collect();
    assert_eq!(
        summary,
        vec![
            (MemoryPressureLevel::Normal, MetricsHealth::Ok, TransitionReason::Initial),
            (MemoryPressureLevel::Trim, MetricsHealth::Ok, TransitionReason::PressureEscalated),
            (MemoryPressureLevel::Shed, MetricsHealth::Ok, TransitionReason::PressureEscalated),
            (MemoryPressureLevel::Shed, MetricsHealth::Unavailable, TransitionReason::MetricsHealthChanged),
            (MemoryPressureLevel::Normal, MetricsHealth::Unavailable, TransitionReason::MetricsUnavailableReset),
            (MemoryPressureLevel::Normal, MetricsHealth::Ok, TransitionReason::MetricsHealthChanged),
        ]
    );
}

#[tokio::test]
async fn disabled_monitor_spawns_no_background_work_and_shuts_down_cleanly() {
    let mut cfg = test_config();
    cfg.enabled = false;
    let polls = Arc::new(AtomicUsize::new(0));
    let sampler = {
        let polls = polls.clone();
        Arc::new(move || {
            polls.fetch_add(1, Ordering::Relaxed);
            MemorySample::default()
        })
    };
    let handle = start_with_sampler(cfg, sampler, Arc::new(|_| {})).unwrap();
    assert_eq!(handle.level(), MemoryPressureLevel::Normal);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(polls.load(Ordering::Relaxed), 0);
    handle.shutdown().await;
}

#[test]
fn enforcement_actions_cover_direct_normal_to_shed_hysteresis_degradation_and_reset() {
    let mut cfg = test_config();
    cfg.enforce = true;
    cfg.escalate_samples = 2;
    cfg.recover_samples = 2;
    cfg.missing_metrics_reset_samples = 2;
    let mut eval = MemoryPressureEvaluator::new(cfg).unwrap();

    // Limit 1000 MiB, reserve 200 MiB -> usable 800 MiB.
    // 1. Initial Normal: no trim, no shed.
    let (_, ev) = eval.observe_at(
        linux_sample(Some(1000 * MIB), Some(200 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(200 * MIB)),
        1,
    );
    assert_eq!(
        enforcement_action(true, &ev.unwrap()),
        PressureAction {
            trim_optional_caches: false,
            shed_project_load: false,
        }
    );

    // 2. Direct spike Normal -> Shed (2 consecutive samples >= 0.90 = 720 MiB):
    //    1st sample held by hysteresis (no event); 2nd transitions Normal -> Shed and triggers BOTH trim + shed!
    assert!(
        eval.observe_at(
            linux_sample(Some(1000 * MIB), Some(760 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(700 * MIB)),
            2,
        )
        .1
        .is_none()
    );
    let (_, ev) = eval.observe_at(
        linux_sample(Some(1000 * MIB), Some(760 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(700 * MIB)),
        3,
    );
    let ev = ev.expect("direct Normal -> Shed transition");
    assert_eq!(ev.previous_level, MemoryPressureLevel::Normal);
    assert_eq!(ev.level, MemoryPressureLevel::Shed);
    assert_eq!(
        enforcement_action(false, &ev),
        PressureAction::default(),
        "observation-only mode must take no action"
    );
    assert_eq!(
        enforcement_action(true, &ev),
        PressureAction {
            trim_optional_caches: true,
            shed_project_load: true,
        }
    );

    // 3. Steady-state Shed poll emits NO event (no periodic cache clears).
    assert!(
        eval.observe_at(
            linux_sample(Some(1000 * MIB), Some(760 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(700 * MIB)),
            4,
        )
        .1
        .is_none()
    );

    // 4. Health-only degradation while staying in Shed does NOT re-trim caches.
    let (_, ev) = eval.observe_at(
        linux_sample(Some(1000 * MIB), Some(760 * MIB), Some(4000 * MIB), None, Some(700 * MIB)),
        5,
    );
    let ev = ev.expect("health Ok -> Partial");
    assert_eq!(ev.reason, TransitionReason::MetricsHealthChanged);
    assert_eq!(
        enforcement_action(true, &ev),
        PressureAction {
            trim_optional_caches: false,
            shed_project_load: true,
        }
    );

    // 5. Complete metric loss for 2 samples triggers MetricsUnavailableReset -> lifts shed (no stickiness!).
    let empty = MemorySample {
        source: "linux",
        ..MemorySample::default()
    };
    let (_, ev1) = eval.observe_at(empty.clone(), 6);
    assert_eq!(
        enforcement_action(true, &ev1.unwrap()),
        PressureAction {
            trim_optional_caches: false,
            shed_project_load: true,
        }
    );
    let (_, ev2) = eval.observe_at(empty, 7);
    let ev2 = ev2.expect("MetricsUnavailableReset");
    assert_eq!(ev2.reason, TransitionReason::MetricsUnavailableReset);
    assert_eq!(
        enforcement_action(true, &ev2),
        PressureAction {
            trim_optional_caches: false,
            shed_project_load: false,
        }
    );

    // 6. Normal -> Trim -> Shed -> Trim recovery lifts shed without re-trimming.
    assert!(
        eval.observe_at(
            linux_sample(Some(1000 * MIB), Some(640 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(600 * MIB)),
            8,
        )
        .1
        .is_some() // MetricsHealthChanged (Unavailable -> Ok)
    );
    let (_, ev_trim) = eval.observe_at(
        linux_sample(Some(1000 * MIB), Some(640 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(600 * MIB)),
        9,
    );
    assert_eq!(
        enforcement_action(true, &ev_trim.unwrap()),
        PressureAction {
            trim_optional_caches: true,
            shed_project_load: false,
        }
    );

    assert!(
        eval.observe_at(
            linux_sample(Some(1000 * MIB), Some(760 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(700 * MIB)),
            10,
        )
        .1
        .is_none()
    );
    let (_, ev_shed) = eval.observe_at(
        linux_sample(Some(1000 * MIB), Some(760 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(700 * MIB)),
        11,
    );
    assert_eq!(
        enforcement_action(true, &ev_shed.unwrap()),
        PressureAction {
            trim_optional_caches: true,
            shed_project_load: true,
        }
    );

    assert!(
        eval.observe_at(
            linux_sample(Some(1000 * MIB), Some(620 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(580 * MIB)),
            12,
        )
        .1
        .is_none()
    );
    let (_, ev_recover) = eval.observe_at(
        linux_sample(Some(1000 * MIB), Some(620 * MIB), Some(4000 * MIB), Some(3000 * MIB), Some(580 * MIB)),
        13,
    );
    let ev_recover = ev_recover.expect("Shed -> Trim recovery");
    assert_eq!(ev_recover.level, MemoryPressureLevel::Trim);
    assert_eq!(
        enforcement_action(true, &ev_recover),
        PressureAction {
            trim_optional_caches: false,
            shed_project_load: false,
        }
    );
}
