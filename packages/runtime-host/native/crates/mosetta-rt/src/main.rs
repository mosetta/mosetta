mod bench_root;
mod bundles;
mod fd_budget;
mod memory_pressure;
mod policy;

use anyhow::{Context, Result, anyhow, ensure};
use http_body_util::{BodyExt, Empty};
use hyper_util::rt::{TokioExecutor, TokioIo};
use mosetta_backup::{
    BackupConfig, BackupScheduler, BackupSchedulerConfig, BackupService, BackupSource, BackupStore,
    FsBackupStore, S3BackupConfig, S3BackupStore,
};
use mosetta_engine_v8::{V8Engine, V8EngineConfig};
use mosetta_host_api::{
    EngineError, ExecutionLimits, HostOps, HttpRequest, HttpResponseData, InvocationGrant,
    InvocationRequest, JsEngine, LogLevel, MockEngine, MockHostOps, ModuleEntry, ModuleGraph,
};
#[cfg(unix)]
use mosetta_host_api::ResponseBody;
use mosetta_host_ops::{RealHostOps, RealHostOpsConfig};
use mosetta_ingress::{
    AcmeConfig, AcmeManager, AcmeMode, BalancerConfig, CLOUDFLARE_API_BASE, ClusterBusConfig,
    ControlEventLog, ControlPlaneContext, DynamicModuleResolver, EdgeCacheConfig, IngressConfig,
    IngressServer, IngressState, LETS_ENCRYPT_PRODUCTION_DIRECTORY, NodeRole, PeerNodeConfig,
    RateLimitConfig, StaticModuleResolver, SystemRole, bind_tls_listeners, parse_upstream_routes,
};
use mosetta_orchestrator::{
    FairAdmissionConfig, LruConfig, OrchestratedInvocation, Orchestrator, OrchestratorConfig,
};
use mosetta_sql::{
    MtlsPemBundle, PreparedSql, QueryPriority, ReconnectConfig, ReplicaManager, ReplicationServer,
    SqlEngine, SqlEngineConfig, SqlValue, SyncMode,
};
use mosetta_storage::{
    ObjectStore, ObjectStoreConfig, PutOptions, S3Credentials, S3GatewayConfig, StorageLayout,
};
use serde_json::{Value as JsonValue, json};
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};
#[cfg(unix)]
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version") | Some("-V") | Some("version") => {
            if args.iter().any(|v| v == "--json") {
                println!(
                    "{}",
                    json!({
                        "version": env!("CARGO_PKG_VERSION"),
                        "v8": V8Engine::is_v8_enabled(),
                        "peerRouting": true,
                        "drainExitStatus": true,
                        "trustedProxyIps": true,
                    })
                );
                return Ok(());
            }
            println!(
                "mosetta-rt {} (v8={})",
                env!("CARGO_PKG_VERSION"),
                V8Engine::is_v8_enabled()
            );
            Ok(())
        }
        Some("selftest") => {
            let force_mock = args.iter().any(|a| a == "--mock");
            run_selftest(force_mock).await
        }
        Some("serve") => {
            let public_bind: SocketAddr = parse_flag_string(&args, "--public")
                .unwrap_or_else(|| "127.0.0.1:9000".to_string())
                .parse()
                .context("invalid --public address")?;
            let internal_bind: SocketAddr = parse_flag_string(&args, "--internal")
                .unwrap_or_else(|| "127.0.0.1:9001".to_string())
                .parse()
                .context("invalid --internal address")?;
            let data_dir = parse_flag_string(&args, "--data-dir")
                .map(PathBuf::from)
                .unwrap_or_else(|| std::env::temp_dir().join("mosetta-rt-data"));
            let sql_dir = parse_flag_string(&args, "--sql-dir")
                .or_else(|| env_nonempty("MOSETTA_SQL_DATA"))
                .map(PathBuf::from)
                .unwrap_or_else(|| data_dir.join("sql"));
            let storage_dir = parse_flag_string(&args, "--storage-dir")
                .or_else(|| env_nonempty("MOSETTA_STORAGE_PATH"))
                .map(PathBuf::from)
                .unwrap_or_else(|| data_dir.join("storage"));
            let platform_domain = parse_flag_string(&args, "--platform-domain")
                .or_else(|| env_nonempty("PLATFORM_DOMAIN"))
                .unwrap_or_else(|| "mosetta.local".to_string());
            let projects_domain = parse_flag_string(&args, "--projects-domain")
                .or_else(|| env_nonempty("PROJECTS_DOMAIN"))
                .unwrap_or_else(|| format!("sites.{platform_domain}"));
            let workers = parse_flag_usize(&args, "--workers")
                .or_else(|| env_nonempty("MOSETTA_RT_WORKERS").and_then(|v| v.parse().ok()))
                .unwrap_or(4);
            let force_mock = args.iter().any(|a| a == "--mock");
            let announce_json = args.iter().any(|a| a == "--announce-json");
            let disable_rate_limit = args.iter().any(|a| a == "--disable-rate-limit");
            let disable_edge_cache = args.iter().any(|a| a == "--disable-edge-cache");
            let sync_mode = match parse_flag_string(&args, "--sync-mode")
                .or_else(|| env_nonempty("MOSETTA_SQL_SYNC_MODE"))
                .unwrap_or_else(|| "full".to_string())
                .to_ascii_lowercase()
                .as_str()
            {
                "fullfsync" | "full_fsync" => SyncMode::FullFsync,
                "normal" => SyncMode::Normal,
                _ => SyncMode::Full,
            };
            let explicit_control_token = match parse_flag_string(&args, "--control-token") {
                Some(raw) => Some(raw.trim().to_string()),
                None => env_nonempty("MOSETTA_RT_CONTROL_TOKEN"),
            };
            let has_explicit_control_token = explicit_control_token
                .as_deref()
                .is_some_and(|s| !s.is_empty());
            let control_token = explicit_control_token
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
                });
            let is_primary = parse_flag_string(&args, "--role")
                .or_else(|| env_nonempty("MOSETTA_ROLE"))
                .map(|r| !r.eq_ignore_ascii_case("replica") && !r.eq_ignore_ascii_case("worker"))
                .unwrap_or(true);
            let https_bind = parse_flag_string(&args, "--https")
                .or_else(|| env_nonempty("MOSETTA_HTTPS_BIND"))
                .map(|s| s.parse::<SocketAddr>().context("invalid --https address"))
                .transpose()?;
            let http_redirect_bind = parse_flag_string(&args, "--http-redirect")
                .or_else(|| env_nonempty("MOSETTA_HTTP_REDIRECT_BIND"))
                .map(|s| {
                    s.parse::<SocketAddr>()
                        .context("invalid --http-redirect address")
                })
                .transpose()?;
            let bundles_dir = parse_flag_string(&args, "--bundles-dir")
                .or_else(|| env_nonempty("MOSETTA_BUNDLES_DIR"))
                .map(PathBuf::from)
                .or_else(|| {
                    let default_path = PathBuf::from("/opt/mosetta/bundles");
                    default_path.is_dir().then_some(default_path)
                });
            let profile = parse_flag_string(&args, "--profile")
                .or_else(|| env_nonempty("MOSETTA_PROFILE"))
                .unwrap_or_else(|| "dev".to_string())
                .to_ascii_lowercase();
            let require_bundles = args.iter().any(|a| a == "--require-bundles")
                || env_nonempty("MOSETTA_REQUIRE_BUNDLES")
                    .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                || profile == "stage"
                || profile == "prod"
                || profile == "production";
            let upstream_routes = match parse_flag_string(&args, "--upstream-routes")
                .or_else(|| env_nonempty("MOSETTA_UPSTREAM_ROUTES"))
            {
                Some(raw) => parse_upstream_routes(&raw)
                    .map_err(|e| anyhow!("invalid upstream routes: {e}"))?,
                None => BTreeMap::new(),
            };
            run_serve(ServeOptions {
                public_bind,
                internal_bind,
                https_bind,
                http_redirect_bind,
                data_dir,
                sql_dir,
                storage_dir,
                bundles_dir,
                require_bundles,
                upstream_routes,
                platform_domain,
                projects_domain,
                workers,
                force_mock,
                announce_json,
                disable_rate_limit,
                disable_edge_cache,
                sync_mode,
                control_token,
                has_explicit_control_token,
                is_primary,
            })
            .await
        }
        Some("bench-stage2") => {
            let concurrency = parse_flag_usize(&args, "--concurrency").unwrap_or(16);
            let orders = parse_flag_usize(&args, "--orders").unwrap_or(640);
            let reads = parse_flag_usize(&args, "--reads").unwrap_or(2000);
            let workers = parse_flag_usize(&args, "--workers").unwrap_or(4);
            let repo_root = bench_root::resolve(&args)?;
            run_bench_stage2(repo_root, workers, concurrency, orders, reads).await
        }
        Some("bench-stage3") => {
            let concurrency = parse_flag_usize(&args, "--concurrency").unwrap_or(16);
            let ssr_concurrency = parse_flag_usize(&args, "--ssr-concurrency").unwrap_or(8);
            let orders = parse_flag_usize(&args, "--orders").unwrap_or(640);
            let reads = parse_flag_usize(&args, "--reads").unwrap_or(2000);
            let workers = parse_flag_usize(&args, "--workers").unwrap_or(4);
            let repo_root = bench_root::resolve(&args)?;
            run_bench_stage3(
                repo_root,
                workers,
                concurrency,
                ssr_concurrency,
                orders,
                reads,
            )
            .await
        }
        Some("lab-bridge") => {
            let memory_mb = args
                .get(1)
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(128);
            let cpu_ms = args.get(2).and_then(|s| s.parse::<u64>().ok()).unwrap_or(1000);
            let wall_ms = args.get(3).and_then(|s| s.parse::<u64>().ok()).unwrap_or(4000);
            run_lab_bridge(memory_mb, cpu_ms, wall_ms).await
        }
        Some("backup") => run_backup_cli(&args[1..]).await,
        Some("verify") => run_verify_cli(&args[1..]).await,
        Some("restore") => run_restore_cli(&args[1..]).await,
        Some("backup-prune") => run_backup_prune_cli(&args[1..]).await,
        _ => {
            println!(
                "mosetta-rt {} — Mosetta unified runtime (v8={})",
                env!("CARGO_PKG_VERSION"),
                V8Engine::is_v8_enabled()
            );
            println!("Usage:");
            println!("  mosetta-rt version [--json]");
            println!("  mosetta-rt selftest [--mock]");
            println!("  mosetta-rt serve [--public 127.0.0.1:9000] [--internal 127.0.0.1:9001] [--data-dir <dir>] [--platform-domain mosetta.local] [--projects-domain sites.mosetta.local] [--workers 4] [--mock] [--announce-json] [--disable-rate-limit] [--disable-edge-cache] [--role primary|replica]");
            println!("  mosetta-rt bench-stage2 [--concurrency 16] [--orders 640] [--reads 2000] [--workers 4] [--repo-root <path>]");
            println!("  mosetta-rt bench-stage3 [--concurrency 16] [--ssr-concurrency 8] [--orders 640] [--reads 2000] [--workers 4] [--repo-root <path>]");
            println!("  mosetta-rt lab-bridge <memory_mb> <cpu_ms> <wall_ms>");
            println!("  mosetta-rt backup --data-dir <dir> [--sql-dir <dir>] [--storage-dir <dir>] [--layout path|digest] [--node-id <id>]");
            println!("  mosetta-rt verify --snapshot <id|latest>");
            println!("  mosetta-rt restore --snapshot <id|latest> --data-dir <dir> [--sql-dir <dir>] [--storage-dir <dir>]");
            println!("  mosetta-rt backup-prune --keep <N>");
            println!("Env for backup commands: BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY, BACKUP_S3_REGION, BACKUP_S3_PREFIX, BACKUP_S3_FORCE_PATH_STYLE, BACKUP_ENCRYPTION_KEY, BACKUP_NODE_ID");
            Ok(())
        }
    }
}

fn parse_flag_string(args: &[String], name: &str) -> Option<String> {
    args.windows(2)
        .find(|w| w[0] == name)
        .map(|w| w[1].clone())
}

fn parse_flag_usize(args: &[String], name: &str) -> Option<usize> {
    parse_flag_string(args, name).and_then(|v| v.parse::<usize>().ok())
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn trusted_proxy_ips(value: Option<String>) -> Result<Vec<std::net::IpAddr>> {
    let Some(raw) = value else {
        return Ok(Vec::new());
    };
    raw.split(',')
        .map(|entry| {
            let ip = entry
                .trim()
                .parse::<std::net::IpAddr>()
                .context("Expected exact IP addresses in MOSETTA_RT_TRUSTED_PROXY_IPS")?
                .to_canonical();
            ensure!(
                !ip.is_unspecified() && !ip.is_multicast(),
                "Expected a unicast proxy address"
            );
            Ok(ip)
        })
        .collect()
}

struct ServeOptions {
    public_bind: SocketAddr,
    internal_bind: SocketAddr,
    https_bind: Option<SocketAddr>,
    http_redirect_bind: Option<SocketAddr>,
    data_dir: PathBuf,
    sql_dir: PathBuf,
    storage_dir: PathBuf,
    bundles_dir: Option<PathBuf>,
    require_bundles: bool,
    upstream_routes: BTreeMap<String, String>,
    platform_domain: String,
    projects_domain: String,
    workers: usize,
    force_mock: bool,
    announce_json: bool,
    disable_rate_limit: bool,
    disable_edge_cache: bool,
    sync_mode: SyncMode,
    control_token: String,
    has_explicit_control_token: bool,
    is_primary: bool,
}

/// Resolve and validate opt-in `MOSETTA_RT_FAIR_SCHEDULING` for `serve`.
///
/// Project CPU weights applied via `POST /__mosetta_rt_control__/project-weight`
/// are local to this process until restart and must be re-supplied by the trusted host.
fn resolve_fair_scheduling(
    raw_env: Option<String>,
    force_mock: bool,
    v8_enabled: bool,
    requested_workers: usize,
    system_threads: Option<usize>,
    has_control_token: bool,
) -> Result<bool> {
    let enabled = match raw_env.as_deref() {
        None => false,
        Some(raw) => match raw.to_ascii_lowercase().as_str() {
            "1" | "true" | "on" | "yes" => true,
            "0" | "false" | "off" | "no" => false,
            _ => {
                return Err(anyhow!(
                    "MOSETTA_RT_FAIR_SCHEDULING must be true/false/1/0/on/off"
                ));
            }
        },
    };
    if !enabled {
        return Ok(false);
    }
    ensure!(
        !force_mock,
        "MOSETTA_RT_FAIR_SCHEDULING=1 cannot be used with --mock"
    );
    ensure!(
        v8_enabled,
        "MOSETTA_RT_FAIR_SCHEDULING=1 requires the v8 engine feature"
    );
    ensure!(
        requested_workers >= 2,
        "MOSETTA_RT_FAIR_SCHEDULING=1 requires at least 2 worker threads"
    );
    ensure!(
        system_threads != Some(0),
        "MOSETTA_RT_FAIR_SCHEDULING=1 is incompatible with MOSETTA_RT_SYSTEM_THREADS=dynamic"
    );
    ensure!(
        has_control_token,
        "MOSETTA_RT_FAIR_SCHEDULING=1 requires a non-empty control token (--control-token or MOSETTA_RT_CONTROL_TOKEN)"
    );
    Ok(true)
}

fn load_optional_mtls_from_env() -> Result<Option<MtlsPemBundle>> {
    let Some(ca_path) = env_nonempty("MOSETTA_SQL_TLS_CA") else {
        return Ok(None);
    };
    let cert_path = env_nonempty("MOSETTA_SQL_TLS_CERT")
        .ok_or_else(|| anyhow!("MOSETTA_SQL_TLS_CERT is required when MOSETTA_SQL_TLS_CA is set"))?;
    let key_path = env_nonempty("MOSETTA_SQL_TLS_KEY")
        .ok_or_else(|| anyhow!("MOSETTA_SQL_TLS_KEY is required when MOSETTA_SQL_TLS_CA is set"))?;
    Ok(Some(MtlsPemBundle {
        ca_cert_pem: std::fs::read(&ca_path).with_context(|| format!("read CA cert {ca_path}"))?,
        cert_chain_pem: std::fs::read(&cert_path).with_context(|| format!("read cert {cert_path}"))?,
        private_key_pem: std::fs::read(&key_path).with_context(|| format!("read key {key_path}"))?,
    }))
}

fn s3_gateway_config_from_env() -> Option<S3GatewayConfig> {
    let access_key_id = env_nonempty("S3_ACCESS_KEY_ID")?;
    let secret_access_key = env_nonempty("S3_SECRET_ACCESS_KEY")?;
    let region = env_nonempty("S3_REGION").unwrap_or_else(|| "auto".to_string());
    Some(S3GatewayConfig {
        credentials: S3Credentials {
            access_key_id,
            secret_access_key,
        },
        read_only_credentials: None,
        region,
    })
}

fn cluster_bus_config_from_env(is_primary: bool) -> ClusterBusConfig {
    let mut cfg = ClusterBusConfig::default();
    if let Some(node_id) = env_nonempty("MOSETTA_NODE_ID") {
        cfg.node_id = node_id;
    } else {
        cfg.node_id = if is_primary {
            "primary".to_string()
        } else {
            "replica".to_string()
        };
    }
    cfg.shared_secret = env_nonempty("MOSETTA_CLUSTER_TOKEN");
    if let Some(raw_peers) = env_nonempty("MOSETTA_CLUSTER_PEERS") {
        cfg.peers = raw_peers
            .split(',')
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();
    }
    cfg
}

fn balancer_config_from_env(is_primary: bool, local_node_id: &str) -> Option<BalancerConfig> {
    let raw_peers = env_nonempty("MOSETTA_BALANCER_PEERS")?;
    let mut peers = Vec::new();
    for entry in raw_peers.split(',') {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Format: `<node_id>=<role>@<proxy_url>|<internal_url>[@cap]`
        let (node_id, rest) = trimmed.split_once('=')?;
        let (role_str, urls) = rest.split_once('@')?;
        let (proxy_url, internal_part) = urls.split_once('|').unwrap_or((urls, urls));
        let (internal_url, cap_hint) = match internal_part.rsplit_once('#') {
            Some((u, c)) => (u, c.parse::<u32>().unwrap_or(16)),
            None => (internal_part, 16),
        };
        peers.push(PeerNodeConfig {
            node_id: node_id.trim().to_string(),
            role: NodeRole::from_str_lossy(role_str),
            proxy_url: proxy_url.trim().to_string(),
            internal_url: internal_url.trim().to_string(),
            effective_cap_hint: cap_hint,
        });
    }
    if peers.is_empty() {
        return None;
    }
    let local_raw_cap = env_nonempty("MOSETTA_NODE_CAP").and_then(|v| v.parse::<u32>().ok());
    let primary_headroom = env_nonempty("MOSETTA_PRIMARY_HEADROOM")
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(0.8);
    Some(BalancerConfig {
        local_node_id: local_node_id.to_string(),
        local_role: if is_primary {
            NodeRole::Primary
        } else {
            NodeRole::Worker
        },
        local_raw_cap,
        primary_headroom,
        peers,
        ..BalancerConfig::default()
    })
}

fn acme_config_from_env(data_dir: &std::path::Path, projects_domain: &str) -> Result<AcmeConfig> {
    let provider = env_nonempty("ACME_DNS_PROVIDER")
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mode_raw = env_nonempty("ACME_MODE")
        .unwrap_or_else(|| {
            if provider == "cloudflare" {
                "cloudflare".to_string()
            } else {
                "http01".to_string()
            }
        })
        .to_ascii_lowercase();

    let mode = match mode_raw.as_str() {
        "local" | "local-ca" | "dev" => AcmeMode::LocalCa,
        "cloudflare" | "dns01" | "dns-01" => {
            let api_token = env_nonempty("CLOUDFLARE_DNS_API_TOKEN")
                .ok_or_else(|| anyhow!("CLOUDFLARE_DNS_API_TOKEN is required for Cloudflare DNS-01 ACME mode"))?;
            let api_base = env_nonempty("CLOUDFLARE_API_BASE")
                .unwrap_or_else(|| CLOUDFLARE_API_BASE.to_string());
            let wildcard_base = env_nonempty("ACME_WILDCARD_BASE_DOMAIN")
                .or_else(|| (!projects_domain.is_empty()).then(|| projects_domain.to_string()));
            AcmeMode::CloudflareDns01 {
                api_token,
                api_base,
                wildcard_base_domain: wildcard_base,
            }
        }
        "http01" | "http-01" => AcmeMode::Http01,
        _ => {
            return Err(anyhow!(
                "Unknown ACME_MODE. Use http01, cloudflare or local-ca"
            ));
        }
    };

    let certs_dir = env_nonempty("MOSETTA_CERTS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| data_dir.join("certs"));

    let dns_delay = env_nonempty("ACME_DNS_PROPAGATION_SECS")
        .unwrap_or_else(|| "20".into())
        .parse::<u64>()
        .ok()
        .filter(|s| (15..=300).contains(s))
        .ok_or_else(|| anyhow!("ACME_DNS_PROPAGATION_SECS must be 15..300 seconds"))?;
    Ok(AcmeConfig {
        mode,
        dns_propagation_delay: Duration::from_secs(dns_delay),
        directory_url: env_nonempty("ACME_DIRECTORY_URL")
            .unwrap_or_else(|| LETS_ENCRYPT_PRODUCTION_DIRECTORY.to_string()),
        contact_email: env_nonempty("ACME_EMAIL"),
        certs_dir: Some(certs_dir),
        ..AcmeConfig::default()
    })
}

async fn run_serve(opts: ServeOptions) -> Result<()> {
    use std::io::Write as _;
    use tokio_util::sync::CancellationToken;

    let trusted_proxy_ips = trusted_proxy_ips(env_nonempty("MOSETTA_RT_TRUSTED_PROXY_IPS"))?;
    let drain_ms = env_nonempty("MOSETTA_RT_DRAIN_MS")
        .map(|value| value.parse::<u64>().context("Invalid MOSETTA_RT_DRAIN_MS"))
        .transpose()?
        .unwrap_or(5_000);
    ensure!(
        (1..=3_600_000).contains(&drain_ms),
        "MOSETTA_RT_DRAIN_MS must be 1..3600000 milliseconds"
    );
    let peers_start_paused = match env_nonempty("MOSETTA_RT_PEERS_START_PAUSED").as_deref() {
        None | Some("0" | "false") => false,
        Some("1" | "true") => true,
        _ => {
            return Err(anyhow!(
                "MOSETTA_RT_PEERS_START_PAUSED must be 0, 1, false or true"
            ));
        }
    };
    ensure!(
        !peers_start_paused || (opts.is_primary && opts.has_explicit_control_token),
        "Paused peer routing requires a primary and explicit control token"
    );
    let worker_threads = opts.workers.max(2);
    let policy = policy::RuntimePolicy::read(worker_threads, env_nonempty)?;
    let fair_scheduling = resolve_fair_scheduling(
        env_nonempty("MOSETTA_RT_FAIR_SCHEDULING"),
        opts.force_mock,
        V8Engine::is_v8_enabled(),
        opts.workers,
        policy.engine.system_threads,
        opts.has_explicit_control_token && !opts.control_token.trim().is_empty(),
    )?;
    let memory_pressure_cfg = memory_pressure::MemoryPressureConfig::from_env(env_nonempty)?;
    std::fs::create_dir_all(&opts.data_dir)?;
    std::fs::create_dir_all(&opts.sql_dir)?;
    std::fs::create_dir_all(&opts.storage_dir)?;
    let enable_wal_capture = opts.is_primary && env_nonempty("MOSETTA_SQL_REPL_LISTEN").is_some();
    let repl_tls_enabled = if opts.is_primary {
        enable_wal_capture
    } else {
        env_nonempty("MOSETTA_SQL_REPL_PRIMARY").is_some()
    };
    let mut sql_cfg = SqlEngineConfig::new(&opts.sql_dir)
        .with_sync_mode(opts.sync_mode)
        .with_wal_capture(enable_wal_capture);
    let fd_budget = fd_budget::FdBudget::resolve(fd_budget::FdBudgetInput {
        soft_nofile: fd_budget::current_soft_nofile(),
        is_primary: opts.is_primary,
        https_tls_enabled: opts.https_bind.is_some(),
        repl_tls_enabled,
        requested_max_open_dbs: sql_cfg.max_open_dbs,
        readers_per_db: sql_cfg.readers_per_db,
        high_priority_readers_per_db: sql_cfg.high_priority_readers_per_db,
        requested_max_connections: IngressConfig::default().slow_client.max_connections,
    });
    fd_budget.log_if_clamped();
    sql_cfg = sql_cfg.with_max_open_dbs(fd_budget.max_open_dbs);
    if let Some(mb) =
        env_nonempty("MOSETTA_SQL_WAL_CHECKPOINT_MB").and_then(|v| v.parse::<u64>().ok())
    {
        sql_cfg = sql_cfg.with_wal_checkpoint_threshold_bytes(mb.saturating_mul(1024 * 1024));
    }
    if let Some(mb) =
        env_nonempty("MOSETTA_SQL_WAL_HISTORY_MB").and_then(|v| v.parse::<usize>().ok())
    {
        sql_cfg = sql_cfg.with_wal_history_max_bytes(mb.saturating_mul(1024 * 1024));
    }
    let sql = if opts.is_primary {
        SqlEngine::open_primary(sql_cfg)?
    } else {
        SqlEngine::open_replica(sql_cfg)?
    };
    let storage = ObjectStore::open(
        ObjectStoreConfig::new(&opts.storage_dir).with_layout(StorageLayout::Digest),
    )?;
    let code_bucket = env_nonempty("S3_BUCKET_CODE").unwrap_or_else(|| "code".to_string());
    let code_private_bucket =
        env_nonempty("S3_BUCKET_CODE_PRIVATE").unwrap_or_else(|| "code-private".to_string());
    let cdn_bucket = env_nonempty("S3_BUCKET_CDN").unwrap_or_else(|| "cdn".to_string());
    let projects_bucket =
        env_nonempty("S3_BUCKET_PROJECTS").unwrap_or_else(|| "projects".to_string());

    let mut trusted_internal_origins = Vec::new();
    let mut trusted_builder_origins = Vec::new();
    if let Some(builder_url) = env_nonempty("BUILDER_URL") {
        trusted_builder_origins.push(builder_url);
    }
    if let Some(ch_url) = env_nonempty("CLICKHOUSE_URL") {
        trusted_internal_origins.push(ch_url);
    }
    let builder_timeout_secs = env_nonempty("MOSETTA_BUILDER_TIMEOUT_SECS")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(600)
        .clamp(10, 3600);
    let builder_max_mb = env_nonempty("MOSETTA_BUILDER_MAX_RESPONSE_MB")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(64)
        .clamp(16, 256);
    let api_bundle_limits = bundles::ApiBundleLimits {
        wall_timeout_ms: builder_timeout_secs.saturating_mul(1000),
        max_response_bytes: builder_max_mb.saturating_mul(1024 * 1024),
    };
    // Only a configured replica may use this fixed, private signed read channel.
    let primary_objects = match env_nonempty("MOSETTA_RT_OBJECT_PRIMARY") {
        Some(raw) => {
            ensure!(!opts.is_primary, "Object primary must not forward its own reads");
            let addr = raw.parse().context("invalid MOSETTA_RT_OBJECT_PRIMARY")?;
            let auth = s3_gateway_config_from_env().context("Object reader needs S3 credentials")?;
            Some(Arc::new(mosetta_host_ops::PrimaryObjects::new(addr, auth)?))
        }
        None => None,
    };
    let host_ops_cfg = RealHostOpsConfig {
        primary_objects: primary_objects.clone(),
        replica: !opts.is_primary,
        code_bucket: code_bucket.clone(),
        code_private_bucket: code_private_bucket.clone(),
        cdn_bucket: cdn_bucket.clone(),
        projects_bucket: projects_bucket.clone(),
        trusted_internal_rewrites: opts.upstream_routes.clone(),
        trusted_internal_origins,
        telemetry_ingest: mosetta_host_ops::TelemetryIngest::configured(
            &env_nonempty("TELEMETRY_INGEST_URL").unwrap_or_default(),
            std::env::var_os("MOSETTA_RT_TELEMETRY_SOCKET").as_deref().map(std::path::Path::new),
        )?,
        trusted_builder_origins,
        trusted_builder_fetch_timeout: Duration::from_secs(builder_timeout_secs),
        trusted_builder_max_response_bytes: api_bundle_limits.max_response_bytes,
        ..RealHostOpsConfig::default()
    };
    let real_host_ops = RealHostOps::new(sql.clone(), storage.clone(), host_ops_cfg)?;
    let host_ops: Arc<dyn HostOps> = real_host_ops.clone();

    // Optional mTLS WAL replication (primary listener or multi-DB reconnecting replica manager)
    let mtls_bundle = load_optional_mtls_from_env()?;
    let mut repl_server: Option<ReplicationServer> = None;
    let mut repl_manager: Option<ReplicaManager> = None;
    if opts.is_primary {
        if let Some(repl_addr_raw) = env_nonempty("MOSETTA_SQL_REPL_LISTEN") {
            let mtls = mtls_bundle.as_ref().ok_or_else(|| {
                anyhow!("MOSETTA_SQL_TLS_CA/CERT/KEY required for MOSETTA_SQL_REPL_LISTEN")
            })?;
            let repl_addr: SocketAddr = repl_addr_raw
                .parse()
                .context("invalid MOSETTA_SQL_REPL_LISTEN address")?;
            repl_server = Some(ReplicationServer::bind(repl_addr, sql.clone(), mtls).await?);
        }
    } else if let Some(primary_raw) = env_nonempty("MOSETTA_SQL_REPL_PRIMARY") {
        let mtls = mtls_bundle.ok_or_else(|| {
            anyhow!("MOSETTA_SQL_TLS_CA/CERT/KEY required for MOSETTA_SQL_REPL_PRIMARY")
        })?;
        let primary_addr: SocketAddr = primary_raw
            .parse()
            .context("invalid MOSETTA_SQL_REPL_PRIMARY address")?;
        let server_name =
            env_nonempty("MOSETTA_SQL_REPL_SERVER_NAME").unwrap_or_else(|| "sqld".to_string());
        let discovery_ms = env_nonempty("MOSETTA_SQL_REPL_DISCOVERY_MS")
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(1_000);
        repl_manager = Some(
            ReplicaManager::start(
                primary_addr,
                server_name,
                sql.clone(),
                mtls,
                Duration::from_millis(discovery_ms),
                ReconnectConfig::default(),
            )
            .await?,
        );
    }

    let (engine, project_weight_setter): (
        Arc<dyn JsEngine>,
        Option<mosetta_ingress::control::ProjectWeightSetterFn>,
    ) = if !opts.force_mock && V8Engine::is_v8_enabled() {
        let v8_cfg = V8EngineConfig {
            worker_threads,
            max_cached_contexts_per_thread: 32,
            max_concurrent_per_thread: 16,
        };
        #[cfg(feature = "v8")]
        {
            let v8_engine = if fair_scheduling {
                Arc::new(V8Engine::with_fair_scheduling(
                    v8_cfg,
                    policy.engine,
                    mosetta_engine_v8::FairQueueConfig::default(),
                )?)
            } else {
                Arc::new(V8Engine::with_options(v8_cfg, policy.engine)?)
            };
            let setter: Option<mosetta_ingress::control::ProjectWeightSetterFn> =
                if fair_scheduling {
                    // Weights are local to this process until restart and must be re-supplied
                    // by the trusted host after restart. Use Weak to avoid strong cycles.
                    let weak_engine = Arc::downgrade(&v8_engine);
                    Some(Arc::new(move |project_id, weight| {
                        let Some(eng) = weak_engine.upgrade() else {
                            return Err("V8 engine is shutting down".to_string());
                        };
                        eng.set_project_weight(project_id, weight)
                            .map_err(|e| e.to_string())
                    }))
                } else {
                    None
                };
            (v8_engine, setter)
        }
        #[cfg(not(feature = "v8"))]
        {
            let _ = fair_scheduling;
            (
                Arc::new(V8Engine::with_options(v8_cfg, policy.engine)?),
                None,
            )
        }
    } else {
        let _ = fair_scheduling;
        (Arc::new(MockEngine::new()), None)
    };

    let orchestrator = Orchestrator::new(
        engine,
        host_ops,
        OrchestratorConfig {
            admission: FairAdmissionConfig::default(),
            lru: LruConfig {
                affinity_lanes: worker_threads,
                ..LruConfig::default()
            },
            lru_sweep_interval: Some(Duration::from_secs(30)),
        },
    );

    let resolver = DynamicModuleResolver::with_context_policies(
        policy.system,
        policy.project,
        opts.disable_edge_cache,
        policy.isolated_projects,
    );
    let event_log = Arc::new(ControlEventLog::new());
    let shutdown_trigger = CancellationToken::new();

    // Seed system secrets from process environment and auto-load platform bundles if present.
    bundles::seed_system_secrets_from_env(
        &real_host_ops,
        &opts.platform_domain,
        &opts.projects_domain,
        &code_bucket,
        &code_private_bucket,
        &cdn_bucket,
        &projects_bucket,
    );
    let dev_idp_enabled = env_nonempty("DEV_IDP_ENABLED").is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let load_from_code = env_nonempty("MOSETTA_BUNDLES_FROM_CODE")
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let startup_bundles_loaded = bundles::load_startup_bundles(
        opts.bundles_dir.as_deref(),
        &resolver,
        &storage,
        &code_bucket,
        load_from_code,
        dev_idp_enabled,
        opts.require_bundles,
        api_bundle_limits,
    )
    .await?;

    // Wire native dynamic sub-isolate execution (`FactoryGate` `IWorkerLoader`) into `RealHostOps`.
    let graph_cache =
        bundles::wire_eval_dynamic_handler(&real_host_ops, orchestrator.clone(), resolver.clone());

    // Wire zero-hop inter-worker `env.INVOKE.fetch(...)` callback into `RealHostOps`.
    {
        let invoke_orch = orchestrator.clone();
        let invoke_resolver = resolver.clone();
        real_host_ops.set_invoke_handler(Arc::new(move |target_worker, _version, req, parent| {
            let orch = invoke_orch.clone();
            let res = invoke_resolver.clone();
            let target = target_worker.to_string();
            let http_req = req.clone();
            Box::pin(async move {
                let Some(resolved) = res.resolve_by_worker_name(&target) else {
                    return Err(EngineError::HostOpError(format!(
                        "worker target not deployed: {target}"
                    )));
                };
                let read = mosetta_host_ops::TelemetryIngest::delegated_read(&parent, &target, &http_req);
                let mut inv = OrchestratedInvocation::new(resolved.tenant, resolved.module, http_req)
                    .with_grant_spec(resolved.grant_spec)
                    .with_limits(resolved.limits)
                    .with_parent(parent);
                inv.collector_read = read;
                let out = orch
                    .invoke(inv)
                    .await
                    .map_err(|e| EngineError::HostOpError(e.to_string()))?;
                let (head, body) = out.into_buffered_response().await?;
                Ok(HttpResponseData {
                    status: head.status,
                    headers: head.headers,
                    body,
                })
            })
        }));
    }

    // Forward worker `console.*` logs into the structured Control Plane log stream.
    {
        let sink_log = event_log.clone();
        real_host_ops.set_log_sink(Arc::new(move |project, level, msg| {
            let lvl = match level {
                LogLevel::Debug => "debug",
                LogLevel::Log | LogLevel::Info => "info",
                LogLevel::Warn => "warn",
                LogLevel::Error => "error",
            };
            sink_log.emit(
                lvl,
                "worker.log",
                msg.to_string(),
                json!({ "project": project }),
            );
        }));
    }

    // Optional background DR BackupScheduler when BACKUP_S3_* is configured (primary-only).
    let backup_scheduler: Option<Arc<BackupScheduler>> = start_optional_backup_scheduler(
        sql.clone(),
        storage.clone(),
        opts.is_primary,
        event_log.clone(),
    )?;

    let secret_ops = real_host_ops.clone();
    let secret_resolver = resolver.clone();
    let secret_orchestrator = Arc::downgrade(&orchestrator);
    let backup_metrics_fn: Option<mosetta_ingress::BackupMetricsFn> =
        backup_scheduler.as_ref().map(|sched| {
            let s = sched.clone();
            Arc::new(move || serde_json::to_value(s.metrics()).unwrap_or(JsonValue::Null))
                as mosetta_ingress::BackupMetricsFn
        });

    let ctrl_ctx = Arc::new(ControlPlaneContext {
        control_token: Some(opts.control_token),
        resolver: resolver.clone(),
        event_log: event_log.clone(),
        shutdown_trigger: shutdown_trigger.clone(),
        public_addr: Default::default(),
        internal_addr: Default::default(),
        data_dir: Some(opts.data_dir.display().to_string()),
        secret_setter: Some(Arc::new(move |project_id, name, value| {
            secret_ops.set_secret(project_id, name, value);
            // A warm platform caches its sink and credential. Invalidate only
            // that module after replacing the key. Already running requests
            // retain their own state and the transport rejects stale tokens.
            if project_id == "sys:platform"
                && name == "TELEMETRY_INGEST_SECRET"
                && let Some(module) = secret_resolver.resolve_by_worker_name(project_id)
                && let Some(orch) = secret_orchestrator.upgrade()
            {
                orch.invalidate_module(&module.module.id, None);
            }
        })),
        backup_metrics: backup_metrics_fn,
        project_weight_setter,
    });

    let cluster_cfg = cluster_bus_config_from_env(opts.is_primary);
    let balancer_cfg = balancer_config_from_env(opts.is_primary, &cluster_cfg.node_id);
    let local_node_cap = env_nonempty("MOSETTA_NODE_CAP").and_then(|v| v.parse::<u32>().ok());
    let primary_headroom = env_nonempty("MOSETTA_PRIMARY_HEADROOM")
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(0.8);
    let projects_domain_for_acme = opts.projects_domain.clone();

    let mut cfg = IngressConfig {
        platform_domain: opts.platform_domain,
        projects_domain: opts.projects_domain,
        code_bucket,
        code_private_bucket,
        cdn_bucket,
        projects_bucket,
        s3_gateway: s3_gateway_config_from_env(),
        cluster: cluster_cfg,
        trusted_proxy_ips,
        node_role: if opts.is_primary {
            "primary".to_string()
        } else {
            "replica".to_string()
        },
        local_node_cap,
        primary_headroom,
        balancer: balancer_cfg,
        upstream_routes: opts.upstream_routes,
        ..IngressConfig::default()
    };
    cfg.slow_client.max_connections = cfg
        .slow_client
        .max_connections
        .min(fd_budget.max_connections);
    if opts.disable_rate_limit {
        cfg.rate_limit.enabled = false;
    }
    if opts.disable_edge_cache {
        cfg.edge_cache.enabled = false;
    }
    if env_nonempty("MOSETTA_DISABLE_COMPRESSION")
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
    {
        cfg.compression.enabled = false;
    }
    if let Some(mb) =
        env_nonempty("MOSETTA_COMPRESSION_CACHE_MB").and_then(|v| v.parse::<usize>().ok())
    {
        cfg.compression.cache_max_bytes = mb.saturating_mul(1024 * 1024);
    }

    let state = IngressState::new_with_control_plane(
        cfg,
        sql.clone(),
        storage,
        orchestrator.clone(),
        resolver,
        Some(ctrl_ctx),
    );
    // Establish the startup policy before any listener can admit traffic.
    if peers_start_paused {
        state
            .balancer
            .as_ref()
            .context("Paused peer routing requires MOSETTA_BALANCER_PEERS")?
            .set_peer_routing(false);
    }
    // Hold only a Weak<IngressState> in the background monitor callback to avoid strong cycles.
    let memory_monitor = {
        let log = event_log.clone();
        let weak_state = Arc::downgrade(&state);
        let enforce = memory_pressure_cfg.enforce;
        memory_pressure::start_system_monitor(
            memory_pressure_cfg,
            Arc::new(move |ev| {
                let action = memory_pressure::enforcement_action(enforce, &ev);
                let mut trimmed = None;
                if enforce
                    && let Some(ingress) = weak_state.upgrade()
                {
                    if action.trim_optional_caches {
                        let (edge, compression) = ingress.trim_optional_caches();
                        trimmed = Some((edge, compression, graph_cache.trim()));
                    }
                    ingress.set_memory_shed_project_load(action.shed_project_load);
                }
                memory_pressure::emit_control_event(&log, &ev, enforce, trimmed);
            }),
        )?
    };
    if !opts.is_primary {
        state.local_node.set_storage_ready(false);
        if let Some(reader) = primary_objects {
            let node = Arc::downgrade(&state.local_node);
            let private_code = state.config.code_private_bucket.clone();
            let projects = state.config.projects_bucket.clone();
            tokio::spawn(async move {
                while let Some(tracker) = node.upgrade() {
                    let (code_ok, content_ok) = tokio::join!(
                        reader.probe(&private_code), reader.probe(&projects),
                    );
                    tracker.set_storage_ready(code_ok && content_ok);
                    drop(tracker);
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            });
        }
    }
    if let Some(ref mgr) = repl_manager {
        let tracker = mgr.tracker();
        state
            .local_node
            .set_replication_positions_provider(Arc::new(move || {
                let snap = tracker.health_snapshot();
                (
                    snap.synced,
                    snap.max_wal_lag_ms,
                    snap.db_lsns,
                    Some(snap.db_generations),
                )
            }));
    } else if opts.is_primary {
        let sql_pos = sql.clone();
        state
            .local_node
            .set_replication_positions_provider(Arc::new(move || {
                let mut lsns = BTreeMap::new();
                let mut generations = BTreeMap::new();
                for (ns, generation, lsn) in sql_pos.namespace_positions() {
                    if generation != 0 {
                        generations.insert(ns.clone(), generation);
                    }
                    lsns.insert(ns, lsn);
                }
                (true, 0, lsns, Some(generations))
            }));
    } else {
        // Replica running without an active replication primary cannot claim synced state.
        state.local_node.set_replication_synced(false);
        state.local_node.set_wal_lag_ms(u64::MAX);
    }
    let running = IngressServer::bind(opts.public_bind, opts.internal_bind, state.clone()).await?;

    let tls_running = if let Some(https_bind) = opts.https_bind {
        let acme_cfg = acme_config_from_env(&opts.data_dir, &projects_domain_for_acme)?;
        let acme_mgr = AcmeManager::new(acme_cfg, Some(sql.clone()))?;
        acme_mgr.init_storage().await?;
        state.set_acme_manager(acme_mgr.clone());
        Some(bind_tls_listeners(https_bind, opts.http_redirect_bind, state.clone(), acme_mgr).await?)
    } else {
        None
    };

    event_log.emit(
        "info",
        "server.started",
        format!(
            "mosetta-rt listening public=http://{} internal=http://{}",
            running.public_addr, running.internal_addr
        ),
        json!({
            "httpAddr": running.public_addr.to_string(),
            "internalAddr": running.internal_addr.to_string(),
            "engine": orchestrator.engine().name(),
            "workers": opts.workers,
            "isPrimary": opts.is_primary,
            "backupSchedulerEnabled": backup_scheduler.is_some(),
            "fdBudget": fd_budget.to_diagnostic_json(),
        }),
    );

    if opts.announce_json {
        let ready = json!({
            "event": "ready",
            "pid": std::process::id(),
            "httpAddr": running.public_addr.to_string(),
            "internalAddr": running.internal_addr.to_string(),
            "httpsAddr": tls_running.as_ref().map(|t| t.https_addr.to_string()),
            "httpRedirectAddr": tls_running.as_ref().and_then(|t| t.http_addr.map(|a| a.to_string())),
            "engine": orchestrator.engine().name(),
            "workers": worker_threads,
            "dataDir": opts.data_dir.display().to_string(),
            "backupSchedulerEnabled": backup_scheduler.is_some(),
            "startupBundlesLoaded": startup_bundles_loaded,
            "walCaptureEnabled": enable_wal_capture,
        });
        println!("{}", serde_json::to_string(&ready)?);
        let _ = std::io::stdout().flush();
    } else {
        println!(
            "mosetta-rt serving public=http://{} internal=http://{} (engine={}, workers={}, bundles={}, wal_capture={})",
            running.public_addr,
            running.internal_addr,
            orchestrator.engine().name(),
            worker_threads,
            startup_bundles_loaded,
            enable_wal_capture,
        );
    }

    tokio::select! {
        _ = wait_for_shutdown_signal() => {}
        _ = shutdown_trigger.cancelled() => {}
    }

    if !opts.announce_json {
        println!("mosetta-rt shutting down gracefully...");
    }
    // Keep SQL and replication alive until the last admitted response and
    // background grant finish. Never start a second writer on this signal.
    let drained = running
        .shutdown_with_tls(tls_running, Duration::from_millis(drain_ms))
        .await;
    // Even when the grace period expired, release the writer and its
    // background tasks before reporting failure to the service manager.
    orchestrator.shutdown().await;
    if let Some(sched) = backup_scheduler {
        sched.shutdown().await;
    }
    if let Some(mgr) = repl_manager {
        mgr.shutdown().await;
    }
    if let Some(server) = repl_server {
        server.shutdown().await;
    }
    memory_monitor.shutdown().await;
    state.set_memory_shed_project_load(false);
    sql.shutdown();
    ensure!(
        drained,
        "mosetta-rt drain incomplete after grace period {drain_ms} ms. Verify pending writes before retrying"
    );
    Ok(())
}

fn start_optional_backup_scheduler(
    sql: Arc<SqlEngine>,
    storage: Arc<ObjectStore>,
    is_primary: bool,
    event_log: Arc<ControlEventLog>,
) -> Result<Option<Arc<BackupScheduler>>> {
    let has_s3 = std::env::var("BACKUP_S3_ENDPOINT")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .is_some()
        && std::env::var("BACKUP_S3_BUCKET")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .is_some();
    if !has_s3 {
        return Ok(None);
    }

    let service = Arc::new(build_backup_service_from_env(None)?);
    let source = Arc::new(BackupSource::live(sql, storage));

    let mut sched_cfg = if let Some(cron_expr) = std::env::var("BACKUP_CRON")
        .ok()
        .filter(|v| !v.trim().is_empty())
    {
        BackupSchedulerConfig::cron(&cron_expr)?
    } else {
        let secs = std::env::var("BACKUP_INTERVAL_SECS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(3600);
        BackupSchedulerConfig::every(Duration::from_secs(secs.max(10)))
    };
    if let Some(keep) = std::env::var("BACKUP_KEEP_SNAPSHOTS")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
    {
        sched_cfg = sched_cfg.with_keep_snapshots(keep);
    }
    if std::env::var("BACKUP_RUN_IMMEDIATELY")
        .ok()
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
    {
        sched_cfg = sched_cfg.with_run_immediately(true);
    }

    event_log.emit(
        "info",
        "backup.scheduler_started",
        format!("started DR backup scheduler (primary={is_primary})"),
        json!({ "isPrimary": is_primary }),
    );

    Ok(Some(BackupScheduler::start(
        service,
        source,
        sched_cfg,
        move || is_primary,
    )))
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

async fn run_selftest(force_mock: bool) -> Result<()> {
    let host = MockHostOps::new();
    host.set_secret("default", "SELFTEST_SECRET", "mosetta-ok");

    let engine: Arc<dyn JsEngine> = if !force_mock && V8Engine::is_v8_enabled() {
        Arc::new(V8Engine::new(V8EngineConfig {
            worker_threads: 2,
            max_cached_contexts_per_thread: 8,
            ..V8EngineConfig::default()
        })?)
    } else {
        Arc::new(MockEngine::new())
    };

    let mut modules = BTreeMap::new();
    modules.insert(
        "util.mjs".to_string(),
        ModuleEntry::esm("export const add = (a, b) => a + b;"),
    );
    modules.insert(
        "index.mjs".to_string(),
        ModuleEntry::esm(
            r#"
import { add } from './util.mjs';
export default {
  async fetch(request, env) {
    const secret = await env.SECRETS.get('SELFTEST_SECRET');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('mosetta'));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return Response.json({
      ok: true,
      sum: add(20, 22),
      secret,
      sha256Prefix: hex.slice(0, 8),
      url: request.url,
    });
  },
};
"#,
        ),
    );
    let graph = Arc::new(ModuleGraph::multi_esm("selftest", 1, "index.mjs", modules));
    let req = InvocationRequest::new(graph, HttpRequest::get("https://selftest.invalid/check"));
    let resp = engine.invoke(req, host).await?;
    let (head, body, stats) = resp.into_buffered().await?;
    ensure!(head.status == 200, "unexpected selftest status {}", head.status);
    let parsed: JsonValue = serde_json::from_slice(&body)?;
    if engine.name() == "v8" {
        ensure!(parsed["ok"] == true, "selftest payload ok != true: {parsed}");
        ensure!(parsed["sum"] == 42, "selftest sum != 42: {parsed}");
        ensure!(parsed["secret"] == "mosetta-ok", "selftest secret mismatch: {parsed}");
    }
    engine.shutdown().await;
    println!(
        "mosetta-rt selftest PASS (engine={}, cpu={}us, wall={}us)",
        engine.name(),
        stats.cpu_time_us,
        stats.wall_time_us
    );
    Ok(())
}

/// Reproducible end-to-end Stage 3 TCP/HTTP/1.1 + HTTP/2 benchmark:
/// - Single unified `IngressServer` -> `Orchestrator` -> `V8Engine` (4 threads by default,
///   with cooperative I/O multiplexing for dense SQL Group Commit) -> `RealHostOps` ->
///   `mosetta-sql` + `mosetta-storage` on real disk.
/// - `htmlCache=0` on all dynamic routes, `100% ok === total`, verified `stock + sold === 1_000_000`.
async fn run_bench_stage3(
    repo_root: PathBuf,
    worker_threads: usize,
    concurrency: usize,
    ssr_concurrency: usize,
    total_orders: usize,
    total_reads: usize,
) -> Result<()> {
    ensure!(
        V8Engine::is_v8_enabled(),
        "bench-stage3 requires the `v8` feature to be enabled"
    );

    let tmp_dir = std::env::temp_dir().join(format!("mosetta-bench-stage3-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir)?;

    let perf_bundle = bundle_unmodified_perf_catalog(&repo_root, &tmp_dir)?;
    let ssr_bundle = bundle_react19_ssr(&repo_root, &tmp_dir)?;

    let ping_mod = Arc::new(ModuleGraph::single_esm(
        "sys:api",
        1,
        "index.mjs",
        "export default { fetch() { return Response.json({ ok: true }); } };",
    ));
    let perf_mod = Arc::new(ModuleGraph::single_esm(
        "prj:perf-catalog:main",
        1,
        "perfCatalog.esm.mjs",
        std::fs::read_to_string(&perf_bundle)?,
    ));
    let ssr_mod = Arc::new(ModuleGraph::single_esm(
        "prj:react-ssr:main",
        1,
        "reactSsr.esm.mjs",
        std::fs::read_to_string(&ssr_bundle)?,
    ));

    let engine: Arc<dyn JsEngine> = Arc::new(V8Engine::new(V8EngineConfig {
        worker_threads,
        max_cached_contexts_per_thread: 16,
        max_concurrent_per_thread: 8,
    })?);

    println!(
        "=== PM-0148 Stage 3 End-to-End HTTP Benchmark (Ingress HTTP/1.1+2 + Orchestrator + V8Engine {} threads, c={}, SSR c={}, htmlCache=0) ===",
        worker_threads, concurrency, ssr_concurrency
    );

    // Phase 1: FullFsync suite (Ping H1/H2, listCatalog, order+receipt F_FULLFSYNC, React 19 SSR, code.* 16KB)
    run_stage3_http_suite(
        "F_FULLFSYNC",
        SyncMode::FullFsync,
        true,
        &tmp_dir.join("fullfsync"),
        &engine,
        &ping_mod,
        &perf_mod,
        &ssr_mod,
        concurrency,
        ssr_concurrency,
        total_orders,
        total_reads,
    )
    .await?;

    // Phase 2: POSIX FULL order+receipt suite
    run_stage3_http_suite(
        "POSIX FULL",
        SyncMode::Full,
        false,
        &tmp_dir.join("posix-full"),
        &engine,
        &ping_mod,
        &perf_mod,
        &ssr_mod,
        concurrency,
        ssr_concurrency,
        total_orders,
        total_reads,
    )
    .await?;

    let rss_mb = current_rss_mb();
    let bin_mb = std::env::current_exe()
        .ok()
        .and_then(|p| std::fs::metadata(p).ok())
        .map(|m| (m.len() as f64) / (1024.0 * 1024.0))
        .unwrap_or(0.0);
    println!(
        "Process RSS: {:.1} MiB | Binary size: {:.1} MiB",
        rss_mb, bin_mb
    );

    engine.shutdown().await;
    let _ = std::fs::remove_dir_all(&tmp_dir);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_stage3_http_suite(
    mode_label: &str,
    sync_mode: SyncMode,
    run_full_matrix: bool,
    base_dir: &std::path::Path,
    engine: &Arc<dyn JsEngine>,
    ping_mod: &Arc<ModuleGraph>,
    perf_mod: &Arc<ModuleGraph>,
    ssr_mod: &Arc<ModuleGraph>,
    concurrency: usize,
    ssr_concurrency: usize,
    total_orders: usize,
    total_reads: usize,
) -> Result<()> {
    let sql = SqlEngine::open_primary(
        SqlEngineConfig::new(base_dir.join("sql"))
            .with_sync_mode(sync_mode)
            .with_readers_per_db(concurrency.clamp(4, 16)),
    )?;
    let storage = ObjectStore::open(
        ObjectStoreConfig::new(base_dir.join("store")).with_layout(StorageLayout::Digest),
    )?;

    // Seed registry with active projects
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, subdomain TEXT NOT NULL UNIQUE, status TEXT NOT NULL, mode TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 1)",
            vec![],
        ),
        QueryPriority::High,
    )
    .await?;
    for (id, sub) in [("perf-catalog", "perf"), ("react-ssr", "ssr")] {
        sql.query_prepared(
            "registry",
            PreparedSql::new(
                "INSERT OR REPLACE INTO projects (id, subdomain, status, mode, ready) VALUES (?, ?, 'active', 'shared', 1)",
                vec![SqlValue::Text(id.into()), SqlValue::Text(sub.into())],
            ),
            QueryPriority::High,
        )
        .await?;
    }

    // Seed 16 KB immutable static JS bundle in `code` bucket
    let static_16k = vec![b'a'; 16 * 1024];
    storage
        .put_bytes(
            "code",
            "projects/perf-catalog/assets/bundle-16k.js",
            &static_16k,
            PutOptions {
                content_type: Some("application/javascript".into()),
                ..PutOptions::default()
            },
        )
        .await?;

    let host_ops: Arc<dyn HostOps> =
        RealHostOps::new(sql.clone(), storage.clone(), RealHostOpsConfig::default())?;
    let orch = Orchestrator::new(
        engine.clone(),
        host_ops,
        OrchestratorConfig {
            admission: FairAdmissionConfig {
                max_system_inflight: 64,
                max_project_inflight: 128,
                max_inflight_per_project: concurrency.max(32),
                max_queue_per_project: 128,
                ..FairAdmissionConfig::default()
            },
            lru_sweep_interval: None,
            ..OrchestratorConfig::default()
        },
    );

    let resolver = StaticModuleResolver::new();
    resolver.register_system(SystemRole::Api, ping_mod.clone(), ExecutionLimits::default());
    resolver.register_project(
        "perf-catalog",
        "main",
        perf_mod.clone(),
        ExecutionLimits::default(),
    );
    resolver.register_project(
        "react-ssr",
        "main",
        ssr_mod.clone(),
        ExecutionLimits::default(),
    );

    let cfg = IngressConfig {
        platform_domain: "mosetta.link".into(),
        projects_domain: "sites.mosetta.link".into(),
        edge_cache: EdgeCacheConfig {
            enabled: false, // htmlCache=0 on all dynamic benchmarks
            ..EdgeCacheConfig::default()
        },
        rate_limit: RateLimitConfig {
            enabled: false,
            ..RateLimitConfig::default()
        },
        ..IngressConfig::default()
    };
    let state = IngressState::new(cfg, sql.clone(), storage, orch.clone(), resolver);
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let server = IngressServer::bind(bind, bind, state).await?;
    let pub_addr = server.public_addr;
    let base_url = format!("http://{pub_addr}");

    let client = reqwest::Client::builder()
        .pool_max_idle_per_host(concurrency * 2)
        .build()?;

    if run_full_matrix {
        // 1. 0-RPC Ping (HTTP/1.1)
        for _ in 0..concurrency {
            let r = client
                .get(format!("{base_url}/ping"))
                .header("host", "api.mosetta.link")
                .send()
                .await?;
            ensure!(r.status() == 200);
        }
        let per_w = total_reads / concurrency;
        let t0 = Instant::now();
        let mut hs = Vec::with_capacity(concurrency);
        for _ in 0..concurrency {
            let c = client.clone();
            let u = format!("{base_url}/ping");
            hs.push(tokio::spawn(async move {
                let mut lats = Vec::with_capacity(per_w);
                for _ in 0..per_w {
                    let s = Instant::now();
                    let r = c.get(&u).header("host", "api.mosetta.link").send().await?;
                    ensure!(r.status() == 200);
                    let _ = r.bytes().await?;
                    lats.push(s.elapsed().as_micros() as u64);
                }
                Ok::<Vec<u64>, anyhow::Error>(lats)
            }));
        }
        let mut lats = Vec::with_capacity(total_reads);
        for h in hs {
            lats.extend(h.await??);
        }
        print_latency_row("0-RPC Ping (HTTP/1.1, c=16)", &mut lats, t0.elapsed().as_secs_f64(), "");

        // 2. 0-RPC Ping (HTTP/2 h2c over a single multiplexed connection per worker pool)
        let h2_lats = bench_h2c_ping(pub_addr, "api.mosetta.link", "/ping", concurrency, total_reads).await?;
        let (mut h2_v, h2_elapsed) = h2_lats;
        print_latency_row("0-RPC Ping (HTTP/2 h2c, c=16)", &mut h2_v, h2_elapsed, "");
    }

    // 3. Seed perfCatalog via real HTTP POST
    let owner_hdr = r#"{"id":"__LEASED_OWNER__"}"#;
    let seed_resp = client
        .post(format!("{base_url}/perfCatalog/catalogOrder"))
        .header("host", "perf.sites.mosetta.link")
        .header("content-type", "application/json")
        .header("x-mosetta-identity", owner_hdr)
        .body(serde_json::to_vec(&json!({ "op": "seed", "marker": "A", "i": 0, "hot": false }))?)
        .send()
        .await?;
    ensure!(seed_resp.status() == 200, "HTTP seed failed: {}", seed_resp.status());

    if run_full_matrix {
        // 4. perfCatalog listCatalog JOIN (HTTP/1.1, real WAL)
        for i in 0..concurrency {
            let r = client
                .post(format!("{base_url}/perfCatalog/listCatalog"))
                .header("host", "perf.sites.mosetta.link")
                .header("content-type", "application/json")
                .body(serde_json::to_vec(&json!({ "i": i }))?)
                .send()
                .await?;
            ensure!(r.status() == 200);
        }
        let per_w = total_reads / concurrency;
        let t0 = Instant::now();
        let mut hs = Vec::with_capacity(concurrency);
        for w in 0..concurrency {
            let c = client.clone();
            let u = format!("{base_url}/perfCatalog/listCatalog");
            hs.push(tokio::spawn(async move {
                let mut lats = Vec::with_capacity(per_w);
                for k in 0..per_w {
                    let s = Instant::now();
                    let r = c
                        .post(&u)
                        .header("host", "perf.sites.mosetta.link")
                        .header("content-type", "application/json")
                        .body(serde_json::to_vec(&json!({ "i": w * per_w + k }))?)
                        .send()
                        .await?;
                    ensure!(r.status() == 200);
                    let _ = r.bytes().await?;
                    lats.push(s.elapsed().as_micros() as u64);
                }
                Ok::<Vec<u64>, anyhow::Error>(lats)
            }));
        }
        let mut lats = Vec::with_capacity(total_reads);
        for h in hs {
            lats.extend(h.await??);
        }
        print_latency_row(
            "perfCatalog listCatalog JOIN (HTTP, WAL)",
            &mut lats,
            t0.elapsed().as_secs_f64(),
            "",
        );
    }

    // 5. perfCatalog order+receipt via HTTP (`F_FULLFSYNC` / `POSIX FULL`)
    let metrics_before = sql.metrics_snapshot();
    let per_w = (total_orders / concurrency).max(1);
    let t0 = Instant::now();
    let mut hs = Vec::with_capacity(concurrency);
    for w in 0..concurrency {
        let c = client.clone();
        let u = format!("{base_url}/perfCatalog/catalogOrder");
        hs.push(tokio::spawn(async move {
            let mut lats = Vec::with_capacity(per_w);
            for k in 0..per_w {
                let order_id = 20_000 + w * per_w + k;
                let s = Instant::now();
                let r1 = c
                    .post(&u)
                    .header("host", "perf.sites.mosetta.link")
                    .header("content-type", "application/json")
                    .header("x-mosetta-identity", owner_hdr)
                    .body(serde_json::to_vec(&json!({ "op": "order", "marker": "A", "i": order_id, "hot": false }))?)
                    .send()
                    .await?;
                ensure!(r1.status() == 200, "order failed: {}", r1.status());
                let _ = r1.bytes().await?;

                let r2 = c
                    .post(&u)
                    .header("host", "perf.sites.mosetta.link")
                    .header("content-type", "application/json")
                    .header("x-mosetta-identity", owner_hdr)
                    .body(serde_json::to_vec(&json!({ "op": "receipt", "marker": "A", "i": order_id, "hot": false }))?)
                    .send()
                    .await?;
                ensure!(r2.status() == 200, "receipt failed: {}", r2.status());
                let b2 = r2.bytes().await?;
                let parsed: JsonValue = serde_json::from_slice(&b2)?;
                let lines = parsed["lines"]
                    .as_array()
                    .ok_or_else(|| anyhow!("missing receipt lines"))?;
                ensure!(lines.len() == 2);
                for line in lines {
                    let stock = line["stock"].as_i64().unwrap_or(-1);
                    let sold = line["sold"].as_i64().unwrap_or(-1);
                    ensure!(stock + sold == 1_000_000, "INVARIANT BROKEN: {stock}+{sold}");
                }
                lats.push(s.elapsed().as_micros() as u64);
            }
            Ok::<Vec<u64>, anyhow::Error>(lats)
        }));
    }
    let mut lats = Vec::with_capacity(per_w * concurrency);
    for h in hs {
        lats.extend(h.await??);
    }
    let elapsed = t0.elapsed().as_secs_f64();
    let metrics_after = sql.metrics_snapshot();

    let inv_qr = sql
        .query_json(
            "app_perf-catalog",
            "SELECT COUNT(*) FROM products p WHERE p.stock + (SELECT SUM(l.qty) FROM lines l WHERE l.product = p.id) != 1000000",
            &[],
        )
        .await?;
    let broken = match inv_qr.rows.first().and_then(|r| r.first()) {
        Some(SqlValue::Integer(n)) => *n,
        other => return Err(anyhow!("unexpected invariant result: {other:?}")),
    };
    ensure!(broken == 0, "GLOBAL INVARIANT VIOLATED: {broken}");

    let delta_writes = metrics_after
        .total_writes
        .saturating_sub(metrics_before.total_writes);
    let delta_groups = metrics_after
        .total_groups
        .saturating_sub(metrics_before.total_groups);
    let avg_grp = if delta_groups > 0 {
        delta_writes as f64 / delta_groups as f64
    } else {
        0.0
    };
    let extra = format!(
        " | avgGroup={avg_grp:.2} maxGroup={} inv=1000000 OK",
        metrics_after.max_group_size
    );
    print_latency_row(
        &format!("perfCatalog order+receipt (HTTP, {mode_label})"),
        &mut lats,
        elapsed,
        &extra,
    );

    if run_full_matrix {
        // 6. Real React 19 SSR uncached (~20 KB HTML, c=8)
        let warm = client
            .get(format!("{base_url}/"))
            .header("host", "ssr.sites.mosetta.link")
            .send()
            .await?;
        ensure!(warm.status() == 200);
        let warm_bytes = warm.bytes().await?;
        ensure!(warm_bytes.starts_with(b"<!doctype html>"));
        let html_len = warm_bytes.len();

        let ssr_total = 400usize;
        let per_w = (ssr_total / ssr_concurrency).max(1);
        let t0 = Instant::now();
        let mut hs = Vec::with_capacity(ssr_concurrency);
        for _ in 0..ssr_concurrency {
            let c = client.clone();
            let u = format!("{base_url}/");
            hs.push(tokio::spawn(async move {
                let mut lats = Vec::with_capacity(per_w);
                for _ in 0..per_w {
                    let s = Instant::now();
                    let r = c
                        .get(&u)
                        .header("host", "ssr.sites.mosetta.link")
                        .send()
                        .await?;
                    ensure!(r.status() == 200);
                    let b = r.bytes().await?;
                    ensure!(b.len() == html_len);
                    lats.push(s.elapsed().as_micros() as u64);
                }
                Ok::<Vec<u64>, anyhow::Error>(lats)
            }));
        }
        let mut lats = Vec::with_capacity(per_w * ssr_concurrency);
        for h in hs {
            lats.extend(h.await??);
        }
        print_latency_row(
            &format!("React 19 SSR uncached ({html_len} B, c={ssr_concurrency})"),
            &mut lats,
            t0.elapsed().as_secs_f64(),
            "",
        );

        // 7. Public code.* 16 KB (direct mosetta-storage, 0 V8 invocations!)
        let v8_before = engine.stats().total_invocations;
        let per_w = total_reads / concurrency;
        let t0 = Instant::now();
        let mut hs = Vec::with_capacity(concurrency);
        for _ in 0..concurrency {
            let c = client.clone();
            let u = format!("{base_url}/projects/perf-catalog/assets/bundle-16k.js");
            hs.push(tokio::spawn(async move {
                let mut lats = Vec::with_capacity(per_w);
                for _ in 0..per_w {
                    let s = Instant::now();
                    let r = c.get(&u).header("host", "code.mosetta.link").send().await?;
                    ensure!(r.status() == 200);
                    let b = r.bytes().await?;
                    ensure!(b.len() == 16 * 1024);
                    lats.push(s.elapsed().as_micros() as u64);
                }
                Ok::<Vec<u64>, anyhow::Error>(lats)
            }));
        }
        let mut lats = Vec::with_capacity(total_reads);
        for h in hs {
            lats.extend(h.await??);
        }
        let v8_after = engine.stats().total_invocations;
        ensure!(
            v8_after == v8_before,
            "code.* static must have 0 V8 invocations, got {}",
            v8_after - v8_before
        );
        print_latency_row(
            "Public code.* 16 KB (direct storage, 0 V8)",
            &mut lats,
            t0.elapsed().as_secs_f64(),
            " | v8=0",
        );
    }

    server.shutdown().await;
    sql.shutdown();
    Ok(())
}

async fn bench_h2c_ping(
    addr: SocketAddr,
    host: &str,
    path: &str,
    concurrency: usize,
    total_requests: usize,
) -> Result<(Vec<u64>, f64)> {
    let stream = TcpStream::connect(addr).await?;
    let _ = stream.set_nodelay(true);
    let io = TokioIo::new(stream);
    let (sender, conn) = hyper::client::conn::http2::handshake(TokioExecutor::new(), io).await?;
    let conn_task = tokio::spawn(async move {
        let _ = conn.await;
    });

    // Warmup
    for _ in 0..concurrency {
        let mut s = sender.clone();
        let req = http::Request::builder()
            .version(http::Version::HTTP_2)
            .uri(format!("http://{host}{path}"))
            .body(Empty::<bytes::Bytes>::new())?;
        let resp = s.send_request(req).await?;
        ensure!(resp.status() == 200);
        let _ = resp.into_body().collect().await?;
    }

    let per_w = total_requests / concurrency;
    let t0 = Instant::now();
    let mut hs = Vec::with_capacity(concurrency);
    for _ in 0..concurrency {
        let s_clone = sender.clone();
        let uri = format!("http://{host}{path}");
        hs.push(tokio::spawn(async move {
            let mut lats = Vec::with_capacity(per_w);
            for _ in 0..per_w {
                let mut s = s_clone.clone();
                let st = Instant::now();
                let req = http::Request::builder()
                    .version(http::Version::HTTP_2)
                    .uri(&uri)
                    .body(Empty::<bytes::Bytes>::new())?;
                let resp = s.send_request(req).await?;
                ensure!(resp.status() == 200);
                let _ = resp.into_body().collect().await?;
                lats.push(st.elapsed().as_micros() as u64);
            }
            Ok::<Vec<u64>, anyhow::Error>(lats)
        }));
    }
    let mut all = Vec::with_capacity(total_requests);
    for h in hs {
        all.extend(h.await??);
    }
    let elapsed = t0.elapsed().as_secs_f64();
    drop(sender);
    conn_task.abort();
    Ok((all, elapsed))
}

fn current_rss_mb() -> f64 {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("ps")
            .args(["-o", "rss=", "-p", &std::process::id().to_string()])
            .output()
            && let Ok(text) = String::from_utf8(out.stdout)
            && let Ok(kb) = text.trim().parse::<f64>()
        {
            return kb / 1024.0;
        }
        0.0
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmRSS:")
                    && let Some(kb_str) = rest.split_whitespace().next()
                    && let Ok(kb) = kb_str.parse::<f64>()
                {
                    return kb / 1024.0;
                }
            }
        }
        0.0
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        0.0
    }
}

/// Reproducible end-to-end Stage 2 benchmark:
/// - Real unmodified `tools/performance/fixtures/tiles/perfCatalog/perfCatalog.server.ts`
///   (`seed` -> `listCatalog` JOIN -> concurrent `order+receipt` under `F_FULLFSYNC` and POSIX `FULL`)
///   through `V8Engine + RealHostOps + mosetta-sql` on real disk.
/// - `3-RPC Object Store` through `V8Engine + RealHostOps + mosetta-storage` on real disk.
async fn run_bench_stage2(
    repo_root: PathBuf,
    worker_threads: usize,
    concurrency: usize,
    total_orders: usize,
    total_reads: usize,
) -> Result<()> {
    ensure!(
        V8Engine::is_v8_enabled(),
        "bench-stage2 requires the `v8` feature to be enabled"
    );

    let tmp_dir = std::env::temp_dir().join(format!(
        "mosetta-bench-stage2-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir)?;

    let bundle_path = bundle_unmodified_perf_catalog(&repo_root, &tmp_dir)?;
    let perf_esm = std::fs::read_to_string(&bundle_path)?;
    let perf_mod = Arc::new(ModuleGraph::single_esm(
        "bench-perf-catalog-stage2",
        1,
        "perfCatalog.esm.mjs",
        perf_esm,
    ));

    let store3_mod = Arc::new(ModuleGraph::single_esm(
        "bench-store3-stage2",
        1,
        "index.mjs",
        r#"
export default {
  async fetch(_req, env) {
    let total = 0;
    for (let i = 0; i < 3; i++) {
      const obj = await env.STORE.get('bench/asset-' + i + '.json');
      if (!obj.found) return new Response('missing', { status: 500 });
      total += obj.size;
    }
    return Response.json({ ok: true, bytes: total });
  },
};
"#,
    ));

    let engine: Arc<dyn JsEngine> = Arc::new(V8Engine::new(V8EngineConfig {
        worker_threads,
        max_cached_contexts_per_thread: 16,
        ..V8EngineConfig::default()
    })?);

    println!(
        "=== PM-0148 Stage 2 End-to-End Benchmark (V8Engine {} threads + RealHostOps + real disk, c={}) ===",
        worker_threads, concurrency
    );

    run_perf_catalog_suite(
        "F_FULLFSYNC",
        SyncMode::FullFsync,
        &tmp_dir.join("sql-fullfsync"),
        &tmp_dir.join("store-fullfsync"),
        &engine,
        &perf_mod,
        concurrency,
        total_orders,
        total_reads,
    )
    .await?;

    run_perf_catalog_suite(
        "POSIX FULL",
        SyncMode::Full,
        &tmp_dir.join("sql-full"),
        &tmp_dir.join("store-full"),
        &engine,
        &perf_mod,
        concurrency,
        total_orders,
        total_reads,
    )
    .await?;

    let store_sql = SqlEngine::open_primary(SqlEngineConfig::new(tmp_dir.join("sql-store3")))?;
    let store_obj = ObjectStore::open(
        ObjectStoreConfig::new(tmp_dir.join("store-bench3")).with_layout(StorageLayout::Digest),
    )?;
    for i in 0..3 {
        let payload = format!("{{\"ok\":true,\"asset\":{i},\"data\":\"{}\"}}", "x".repeat(512));
        store_obj
            .put_bytes(
                "code",
                &format!("bench/asset-{i}.json"),
                payload.as_bytes(),
                PutOptions {
                    content_type: Some("application/json".into()),
                    ..PutOptions::default()
                },
            )
            .await?;
    }
    let store_host: Arc<dyn HostOps> =
        RealHostOps::new(store_sql.clone(), store_obj.clone(), RealHostOpsConfig::default())?;

    for _ in 0..concurrency {
        let r = engine
            .invoke(
                InvocationRequest::new(store3_mod.clone(), HttpRequest::get("https://bench.invalid/")),
                store_host.clone(),
            )
            .await?;
        let (head, _, _) = r.into_buffered().await?;
        ensure!(head.status == 200);
    }

    let per_worker = total_reads / concurrency;
    let t0 = Instant::now();
    let mut handles = Vec::with_capacity(concurrency);
    for _ in 0..concurrency {
        let eng = engine.clone();
        let m = store3_mod.clone();
        let h = store_host.clone();
        handles.push(tokio::spawn(async move {
            let mut lats = Vec::with_capacity(per_worker);
            for _ in 0..per_worker {
                let s = Instant::now();
                let resp = eng
                    .invoke(
                        InvocationRequest::new(m.clone(), HttpRequest::get("https://bench.invalid/")),
                        h.clone(),
                    )
                    .await?;
                let (head, _, _) = resp.into_buffered().await?;
                ensure!(head.status == 200);
                lats.push(s.elapsed().as_micros() as u64);
            }
            Ok::<Vec<u64>, anyhow::Error>(lats)
        }));
    }
    let mut lats = Vec::with_capacity(total_reads);
    for h in handles {
        lats.extend(h.await??);
    }
    print_latency_row(
        "3-RPC Object Store (real disk, digest)",
        &mut lats,
        t0.elapsed().as_secs_f64(),
        "",
    );

    engine.shutdown().await;
    store_sql.shutdown();
    let _ = std::fs::remove_dir_all(&tmp_dir);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_perf_catalog_suite(
    mode_label: &str,
    sync_mode: SyncMode,
    sql_dir: &std::path::Path,
    store_dir: &std::path::Path,
    engine: &Arc<dyn JsEngine>,
    perf_mod: &Arc<ModuleGraph>,
    concurrency: usize,
    total_orders: usize,
    total_reads: usize,
) -> Result<()> {
    let sql = SqlEngine::open_primary(
        SqlEngineConfig::new(sql_dir)
            .with_sync_mode(sync_mode)
            .with_readers_per_db(concurrency.clamp(4, 16)),
    )?;
    let storage = ObjectStore::open(ObjectStoreConfig::new(store_dir))?;
    let host = RealHostOps::new(sql.clone(), storage, RealHostOpsConfig::default())?;
    let host_dyn: Arc<dyn HostOps> = host.clone();

    let owner_hdr = r#"{"id":"__LEASED_OWNER__"}"#;
    let project = "perf-catalog";

    let seed_req = HttpRequest::post(
        "https://bench.invalid/perfCatalog/catalogOrder",
        serde_json::to_vec(&json!({ "op": "seed", "marker": "A", "i": 0, "hot": false }))?,
    )
    .with_header("content-type", "application/json")
    .with_header("x-mosetta-identity", owner_hdr);
    let seed_inv = InvocationRequest::new(perf_mod.clone(), seed_req)
        .with_grant(InvocationGrant::for_project(project, 50));
    let (head, body, _) = engine
        .invoke(seed_inv, host_dyn.clone())
        .await?
        .into_buffered()
        .await?;
    ensure!(
        head.status == 200,
        "seed failed ({}): {}",
        head.status,
        String::from_utf8_lossy(&body)
    );

    if sync_mode == SyncMode::FullFsync {
        for i in 0..concurrency {
            let req = HttpRequest::post(
                "https://bench.invalid/perfCatalog/listCatalog",
                serde_json::to_vec(&json!({ "i": i }))?,
            )
            .with_header("content-type", "application/json");
            let inv = InvocationRequest::new(perf_mod.clone(), req)
                .with_grant(InvocationGrant::for_project(project, 50));
            let (h, _, _) = engine
                .invoke(inv, host_dyn.clone())
                .await?
                .into_buffered()
                .await?;
            ensure!(h.status == 200);
        }

        let per_worker = total_reads / concurrency;
        let t0 = Instant::now();
        let mut handles = Vec::with_capacity(concurrency);
        for w in 0..concurrency {
            let eng = engine.clone();
            let m = perf_mod.clone();
            let hd = host_dyn.clone();
            handles.push(tokio::spawn(async move {
                let mut lats = Vec::with_capacity(per_worker);
                for k in 0..per_worker {
                    let s = Instant::now();
                    let req = HttpRequest::post(
                        "https://bench.invalid/perfCatalog/listCatalog",
                        serde_json::to_vec(&json!({ "i": w * per_worker + k }))?,
                    )
                    .with_header("content-type", "application/json");
                    let inv = InvocationRequest::new(m.clone(), req)
                        .with_grant(InvocationGrant::for_project(project, 50));
                    let (h, body, _) = eng.invoke(inv, hd.clone()).await?.into_buffered().await?;
                    ensure!(
                        h.status == 200,
                        "listCatalog failed: {}",
                        String::from_utf8_lossy(&body)
                    );
                    lats.push(s.elapsed().as_micros() as u64);
                }
                Ok::<Vec<u64>, anyhow::Error>(lats)
            }));
        }
        let mut lats = Vec::with_capacity(total_reads);
        for h in handles {
            lats.extend(h.await??);
        }
        print_latency_row(
            "perfCatalog listCatalog JOIN (real WAL)",
            &mut lats,
            t0.elapsed().as_secs_f64(),
            "",
        );
    }

    let metrics_before = sql.metrics_snapshot();
    let per_worker = (total_orders / concurrency).max(1);
    let t0 = Instant::now();
    let mut handles = Vec::with_capacity(concurrency);
    for w in 0..concurrency {
        let eng = engine.clone();
        let m = perf_mod.clone();
        let hd = host_dyn.clone();
        handles.push(tokio::spawn(async move {
            let mut lats = Vec::with_capacity(per_worker);
            for k in 0..per_worker {
                let order_id = 10_000 + w * per_worker + k;
                let s = Instant::now();
                let order_req = HttpRequest::post(
                    "https://bench.invalid/perfCatalog/catalogOrder",
                    serde_json::to_vec(&json!({ "op": "order", "marker": "A", "i": order_id, "hot": false }))?,
                )
                .with_header("content-type", "application/json")
                .with_header("x-mosetta-identity", owner_hdr);
                let inv = InvocationRequest::new(m.clone(), order_req)
                    .with_grant(InvocationGrant::for_project(project, 50));
                let (h1, b1, _) = eng.invoke(inv, hd.clone()).await?.into_buffered().await?;
                ensure!(
                    h1.status == 200,
                    "order failed ({}): {}",
                    h1.status,
                    String::from_utf8_lossy(&b1)
                );

                let rec_req = HttpRequest::post(
                    "https://bench.invalid/perfCatalog/catalogOrder",
                    serde_json::to_vec(&json!({ "op": "receipt", "marker": "A", "i": order_id, "hot": false }))?,
                )
                .with_header("content-type", "application/json")
                .with_header("x-mosetta-identity", owner_hdr);
                let inv2 = InvocationRequest::new(m.clone(), rec_req)
                    .with_grant(InvocationGrant::for_project(project, 50));
                let (h2, b2, _) = eng.invoke(inv2, hd.clone()).await?.into_buffered().await?;
                ensure!(
                    h2.status == 200,
                    "receipt failed ({}): {}",
                    h2.status,
                    String::from_utf8_lossy(&b2)
                );
                let parsed: JsonValue = serde_json::from_slice(&b2)?;
                let lines = parsed["lines"]
                    .as_array()
                    .ok_or_else(|| anyhow!("missing receipt lines"))?;
                ensure!(lines.len() == 2, "expected 2 receipt lines");
                for line in lines {
                    let stock = line["stock"].as_i64().unwrap_or(-1);
                    let sold = line["sold"].as_i64().unwrap_or(-1);
                    ensure!(
                        stock + sold == 1_000_000,
                        "INVARIANT BROKEN in receipt: stock={stock}, sold={sold}"
                    );
                }
                lats.push(s.elapsed().as_micros() as u64);
            }
            Ok::<Vec<u64>, anyhow::Error>(lats)
        }));
    }
    let mut lats = Vec::with_capacity(per_worker * concurrency);
    for h in handles {
        lats.extend(h.await??);
    }
    let elapsed = t0.elapsed().as_secs_f64();
    let metrics_after = sql.metrics_snapshot();

    let inv_qr = sql
        .query_json(
            &format!("app_{project}"),
            "SELECT COUNT(*) FROM products p WHERE p.stock + (SELECT SUM(l.qty) FROM lines l WHERE l.product = p.id) != 1000000",
            &[],
        )
        .await?;
    let broken_count = match inv_qr.rows.first().and_then(|r| r.first()) {
        Some(SqlValue::Integer(n)) => *n,
        other => return Err(anyhow!("unexpected invariant query result: {other:?}")),
    };
    ensure!(
        broken_count == 0,
        "GLOBAL INVARIANT VIOLATED: {broken_count} products have stock + sold != 1_000_000"
    );

    let delta_writes = metrics_after
        .total_writes
        .saturating_sub(metrics_before.total_writes);
    let delta_groups = metrics_after
        .total_groups
        .saturating_sub(metrics_before.total_groups);
    let avg_grp = if delta_groups > 0 {
        delta_writes as f64 / delta_groups as f64
    } else {
        0.0
    };
    let extra = format!(
        " | avgGroup={avg_grp:.2} maxGroup={} invariant=1000000 OK",
        metrics_after.max_group_size
    );
    print_latency_row(
        &format!("perfCatalog order+receipt ({mode_label})"),
        &mut lats,
        elapsed,
        &extra,
    );

    sql.shutdown();
    Ok(())
}

fn print_latency_row(label: &str, lats: &mut [u64], elapsed_secs: f64, extra: &str) {
    lats.sort_unstable();
    let n = lats.len();
    let rps = (n as f64) / elapsed_secs.max(1e-9);
    let p50 = (lats[n / 2] as f64) / 1000.0;
    let p95 = (lats[(n * 95) / 100] as f64) / 1000.0;
    println!(
        "{label:<46} | {rps:>9.1} r/s | p50={p50:>6.2} ms | p95={p95:>6.2} ms | ok={n}/{n}{extra}"
    );
}

fn bundle_unmodified_perf_catalog(
    repo_root: &std::path::Path,
    tmp_dir: &std::path::Path,
) -> Result<PathBuf> {
    let build_mjs = tmp_dir.join("bundle_perf.mjs");
    let out_file = tmp_dir.join("perfCatalog.esm.mjs");
    std::fs::write(
        &build_mjs,
        r#"
import { createRequire } from 'node:module';
import path from 'node:path';
const repoRoot = process.argv[2];
const outFile = process.argv[3];
const require = createRequire(path.join(repoRoot, 'packages/cli/package.json'));
const esbuild = require('esbuild');
const mosettaResolve = {
  name: 'mosetta-resolve',
  setup(build) {
    const map = {
      '@mosetta/server-action/core': path.join(repoRoot, 'packages/server-action/src/core/core.ts'),
      '@mosetta/server-action/server': path.join(repoRoot, 'packages/server-action/src/server/server.ts'),
      '@mosetta/server-action': path.join(repoRoot, 'packages/server-action/src/server-action.ts'),
      '@mosetta/di': path.join(repoRoot, 'packages/di/src/di.ts'),
      '@mosetta/core': path.join(repoRoot, 'packages/core/src/core.ts'),
      '@mosetta/core/naming': path.join(repoRoot, 'packages/core/src/naming.mjs'),
      '@mosetta/runtime/naming': path.join(repoRoot, 'packages/runtime/src/naming.js'),
    };
    build.onResolve({ filter: /^@mosetta\// }, (args) => (map[args.path] ? { path: map[args.path] } : null));
  },
};
await esbuild.build({
  entryPoints: [path.join(repoRoot, 'tools/performance/fixtures/tiles/perfCatalog/perfCatalog.server.ts')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  target: 'es2022',
  tsconfigRaw: JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
  nodePaths: [
    path.join(repoRoot, 'node_modules'),
    path.join(repoRoot, 'packages/server-action/node_modules'),
  ],
  plugins: [mosettaResolve],
  outfile: outFile,
  logLevel: 'error',
});
"#,
    )?;
    let status = Command::new("node")
        .arg(&build_mjs)
        .arg(repo_root)
        .arg(&out_file)
        .status()
        .context("failed to execute node esbuild bundler for perfCatalog.server.ts")?;
    ensure!(status.success(), "esbuild bundling of perfCatalog.server.ts failed");
    Ok(out_file)
}

fn bundle_react19_ssr(
    repo_root: &std::path::Path,
    tmp_dir: &std::path::Path,
) -> Result<PathBuf> {
    let src_file = tmp_dir.join("reactSsr.tsx");
    let build_mjs = tmp_dir.join("bundle_ssr.mjs");
    let out_file = tmp_dir.join("reactSsr.esm.mjs");
    std::fs::write(
        &src_file,
        r#"
import React from 'react';
import { renderToString } from 'react-dom/server';

const items = Array.from({ length: 160 }, (_, i) => ({
  id: i + 1,
  sku: 'MOS-' + String(1000 + i),
  name: 'Mosetta Tile Component #' + (i + 1),
  category: ['Layout', 'Commerce', 'Editorial', 'Analytics'][i % 4],
  price: 19 + (i % 25) * 5,
}));

function Page() {
  return React.createElement(
    'html',
    { lang: 'en' },
    React.createElement(
      'head',
      null,
      React.createElement('meta', { charSet: 'utf-8' }),
      React.createElement('title', null, 'Mosetta React 19 SSR Stage 3 Benchmark'),
    ),
    React.createElement(
      'body',
      null,
      React.createElement(
        'main',
        { className: 'catalog' },
        React.createElement('h1', null, 'Mosetta React 19 SSR Uncached Benchmark'),
        React.createElement(
          'section',
          { className: 'grid' },
          items.map((it) =>
            React.createElement(
              'article',
              { key: it.id, 'data-sku': it.sku, className: 'card' },
              React.createElement('h2', null, it.name),
              React.createElement('span', { className: 'cat' }, it.category),
              React.createElement('strong', null, '$' + it.price + '.00'),
            ),
          ),
        ),
      ),
    ),
  );
}

export default {
  fetch() {
    const html = '<!doctype html>' + renderToString(React.createElement(Page));
    return new Response(html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  },
};
"#,
    )?;
    std::fs::write(
        &build_mjs,
        r#"
import { createRequire } from 'node:module';
import path from 'node:path';
const repoRoot = process.argv[2];
const srcFile = process.argv[3];
const outFile = process.argv[4];
const require = createRequire(path.join(repoRoot, 'packages/cli/package.json'));
const esbuild = require('esbuild');
await esbuild.build({
  entryPoints: [srcFile],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  conditions: ['browser', 'import', 'default'],
  mainFields: ['module', 'main'],
  target: 'es2022',
  nodePaths: [
    path.join(repoRoot, 'node_modules'),
    path.join(repoRoot, 'packages/react/node_modules'),
  ],
  outfile: outFile,
  logLevel: 'error',
});
"#,
    )?;
    let status = Command::new("node")
        .arg(&build_mjs)
        .arg(repo_root)
        .arg(&src_file)
        .arg(&out_file)
        .status()
        .context("failed to execute node esbuild bundler for React 19 SSR")?;
    ensure!(status.success(), "esbuild bundling of React 19 SSR failed");
    Ok(out_file)
}

/// Framed stdio bridge over fd 3 compatible with `mosetta-runtime-lab/bridge/runtime.mjs`.
#[cfg(unix)]
async fn run_lab_bridge(memory_mb: usize, cpu_ms: u64, wall_ms: u64) -> Result<()> {
    use std::os::unix::io::FromRawFd;

    let raw_read = unsafe { libc::dup(3) };
    ensure!(raw_read >= 0, "lab-bridge requires fd 3 pipe");
    let raw_write = unsafe { libc::dup(3) };
    ensure!(raw_write >= 0, "lab-bridge failed to dup fd 3");

    let std_read = unsafe { std::fs::File::from_raw_fd(raw_read) };
    let std_write = unsafe { std::fs::File::from_raw_fd(raw_write) };
    let mut reader = tokio::fs::File::from_std(std_read);
    let mut writer = tokio::fs::File::from_std(std_write);

    let script_bytes = read_frame(&mut reader)
        .await
        .context("failed to read initial script frame")?;
    let source = String::from_utf8(script_bytes).context("script is not UTF-8")?;

    let is_esm = looks_like_esm(&source);
    let graph = if is_esm {
        Arc::new(ModuleGraph::single_esm("lab-worker", 1, "worker.mjs", source))
    } else {
        let mut g = ModuleGraph::single_classic("lab-worker", 1, source);
        g.bindings = Vec::new();
        Arc::new(g)
    };

    let engine: Arc<dyn JsEngine> = if V8Engine::is_v8_enabled() {
        Arc::new(V8Engine::new(V8EngineConfig {
            worker_threads: 1,
            max_cached_contexts_per_thread: 4,
            ..V8EngineConfig::default()
        })?)
    } else {
        Arc::new(MockEngine::new())
    };
    let host = MockHostOps::new();
    let limits = ExecutionLimits {
        context_policy: Default::default(),
        startup_cpu_ms: cpu_ms.max(500),
        request_cpu_ms: cpu_ms,
        wall_timeout_ms: wall_ms,
        heap_initial_mb: 8,
        heap_max_mb: memory_mb,
        max_array_buffer_mb: memory_mb,
        max_subrequests: 50,
        max_response_bytes: 16 * 1024 * 1024,
    };

    write_tagged_frame(&mut writer, b'R', &[]).await?;

    loop {
        let meta_bytes = match read_frame(&mut reader).await {
            Ok(b) => b,
            Err(_) => break,
        };
        let body_bytes = match read_frame(&mut reader).await {
            Ok(b) => b,
            Err(_) => break,
        };

        let meta: Vec<JsonValue> = serde_json::from_slice(&meta_bytes)?;
        let method = meta
            .first()
            .and_then(|v| v.as_str())
            .unwrap_or("GET")
            .to_string();
        let url = meta
            .get(1)
            .and_then(|v| v.as_str())
            .unwrap_or("https://lab.invalid/")
            .to_string();
        let mut headers = Vec::new();
        if let Some(obj) = meta.get(2).and_then(|v| v.as_object()) {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    headers.push((k.clone(), s.to_string()));
                }
            }
        }

        let http_req = HttpRequest {
            method,
            url,
            headers,
            body: body_bytes,
        };
        let inv = InvocationRequest::new(graph.clone(), http_req).with_limits(limits.clone());
        match engine.invoke(inv, host.clone()).await {
            Ok(resp) => {
                let head_payload = serde_json::to_vec(&serde_json::json!([
                    resp.head.status,
                    resp.head.headers
                ]))?;
                write_tagged_frame(&mut writer, b'H', &head_payload).await?;

                match resp.body {
                    ResponseBody::Empty => {}
                    ResponseBody::Bytes(b) => {
                        if !b.is_empty() {
                            write_tagged_frame(&mut writer, b'B', &b).await?;
                        }
                    }
                    ResponseBody::Stream(mut stream) => {
                        while let Some(chunk_res) = stream.next_chunk().await {
                            match chunk_res {
                                Ok(chunk) if !chunk.is_empty() => {
                                    write_tagged_frame(&mut writer, b'B', &chunk).await?;
                                }
                                Ok(_) => {}
                                Err(e) => {
                                    write_tagged_frame(&mut writer, b'E', e.to_string().as_bytes())
                                        .await?;
                                    return Ok(());
                                }
                            }
                        }
                    }
                }

                let engine_ns: u64 = match resp.completion.await {
                    Ok(Ok(stats)) => stats.wall_time_us.saturating_mul(1_000),
                    Ok(Err(e)) => {
                        write_tagged_frame(&mut writer, b'E', e.to_string().as_bytes()).await?;
                        return Ok(());
                    }
                    Err(_) => 0,
                };
                write_tagged_frame(&mut writer, b'D', &engine_ns.to_be_bytes()).await?;
            }
            Err(e) => {
                write_tagged_frame(&mut writer, b'E', e.to_string().as_bytes()).await?;
                break;
            }
        }
    }

    engine.shutdown().await;
    Ok(())
}

#[cfg(not(unix))]
async fn run_lab_bridge(_memory_mb: usize, _cpu_ms: u64, _wall_ms: u64) -> Result<()> {
    Err(anyhow!("lab-bridge requires a Unix platform with fd 3"))
}

#[cfg(unix)]
fn looks_like_esm(src: &str) -> bool {
    let trimmed = src.trim_start();
    trimmed.starts_with("export ")
        || trimmed.starts_with("import ")
        || src.contains("\nexport default")
        || src.contains("\nexport {")
}

#[cfg(unix)]
async fn read_frame<R: AsyncReadExt + Unpin>(r: &mut R) -> Result<Vec<u8>> {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf).await?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len > 16 * 1024 * 1024 {
        return Err(anyhow!("frame exceeds 16 MiB limit"));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).await?;
    Ok(buf)
}

#[cfg(unix)]
async fn write_tagged_frame<W: AsyncWriteExt + Unpin>(
    w: &mut W,
    tag: u8,
    payload: &[u8],
) -> Result<()> {
    let mut header = [0u8; 5];
    header[0] = tag;
    header[1..5].copy_from_slice(&(payload.len() as u32).to_be_bytes());
    w.write_all(&header).await?;
    if !payload.is_empty() {
        w.write_all(payload).await?;
    }
    w.flush().await?;
    Ok(())
}

fn build_backup_service_from_env(node_id_override: Option<String>) -> Result<BackupService> {
    let mut cfg = BackupConfig::from_env()?;
    if let Some(node_id) = node_id_override
        && !node_id.trim().is_empty()
    {
        cfg.node_id = node_id;
    }

    let store: Arc<dyn BackupStore> =
        if std::env::var("BACKUP_S3_ENDPOINT").ok().filter(|v| !v.trim().is_empty()).is_some() {
            let s3_cfg = S3BackupConfig::from_env()?;
            if cfg.prefix.is_empty() && !s3_cfg.prefix.is_empty() {
                cfg.prefix = s3_cfg.prefix.clone();
            }
            Arc::new(S3BackupStore::new(s3_cfg)?)
        } else if let Some(fs_dir) = std::env::var("BACKUP_FS_DIR")
            .ok()
            .filter(|v| !v.trim().is_empty())
        {
            Arc::new(FsBackupStore::open(fs_dir)?)
        } else {
            return Err(anyhow!(
                "backup destination not configured: set BACKUP_S3_ENDPOINT/BACKUP_S3_BUCKET/BACKUP_S3_ACCESS_KEY_ID/BACKUP_S3_SECRET_ACCESS_KEY (or BACKUP_FS_DIR)"
            ));
        };

    Ok(BackupService::new(store, cfg))
}

fn resolve_data_dirs(args: &[String]) -> Result<(PathBuf, PathBuf)> {
    let data_dir = parse_flag_string(args, "--data-dir")
        .or_else(|| std::env::var("BACKUP_DATA_DIR").ok().filter(|v| !v.trim().is_empty()))
        .map(PathBuf::from);
    let sql_dir = parse_flag_string(args, "--sql-dir")
        .map(PathBuf::from)
        .or_else(|| data_dir.as_ref().map(|d| d.join("sql")))
        .ok_or_else(|| anyhow!("--data-dir or --sql-dir is required"))?;
    let storage_dir = parse_flag_string(args, "--storage-dir")
        .map(PathBuf::from)
        .or_else(|| data_dir.as_ref().map(|d| d.join("storage")))
        .ok_or_else(|| anyhow!("--data-dir or --storage-dir is required"))?;
    Ok((sql_dir, storage_dir))
}

async fn run_backup_cli(args: &[String]) -> Result<()> {
    let (sql_dir, storage_dir) = resolve_data_dirs(args)?;
    let layout = match parse_flag_string(args, "--layout").as_deref() {
        Some("digest") => StorageLayout::Digest,
        _ => StorageLayout::Path,
    };
    let node_id = parse_flag_string(args, "--node-id");
    let service = build_backup_service_from_env(node_id)?;
    let source = BackupSource::offline(sql_dir, storage_dir, layout);
    let report = service.backup(&source).await?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

async fn run_verify_cli(args: &[String]) -> Result<()> {
    let snapshot = parse_flag_string(args, "--snapshot")
        .or_else(|| args.first().filter(|a| !a.starts_with("--")).cloned())
        .unwrap_or_else(|| "latest".to_string());
    let service = build_backup_service_from_env(None)?;
    let report = service.verify(&snapshot).await?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

async fn run_restore_cli(args: &[String]) -> Result<()> {
    let snapshot = parse_flag_string(args, "--snapshot")
        .or_else(|| args.first().filter(|a| !a.starts_with("--")).cloned())
        .unwrap_or_else(|| "latest".to_string());
    let (sql_dir, storage_dir) = resolve_data_dirs(args)?;
    let service = build_backup_service_from_env(None)?;
    let report = service.restore(&snapshot, &sql_dir, &storage_dir).await?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

async fn run_backup_prune_cli(args: &[String]) -> Result<()> {
    let keep = parse_flag_usize(args, "--keep")
        .or_else(|| {
            std::env::var("BACKUP_KEEP_SNAPSHOTS")
                .ok()
                .and_then(|v| v.trim().parse::<usize>().ok())
        })
        .ok_or_else(|| anyhow!("--keep <N> (or BACKUP_KEEP_SNAPSHOTS) is required"))?;
    let service = build_backup_service_from_env(None)?;
    let report = service.prune(keep).await?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

#[cfg(test)]
mod fair_scheduling_tests {
    use super::resolve_fair_scheduling;

    #[test]
    fn fair_scheduling_flag_defaults_off_and_validates_prerequisites() {
        // Default is off even with mock / no v8 / 1 worker / dynamic / no token.
        assert!(!resolve_fair_scheduling(None, true, false, 1, Some(0), false).unwrap());
        assert!(!resolve_fair_scheduling(Some("0".into()), true, false, 1, Some(0), false).unwrap());
        assert!(!resolve_fair_scheduling(Some("false".into()), false, true, 4, None, true).unwrap());

        // Valid opt-in configuration.
        assert!(resolve_fair_scheduling(Some("1".into()), false, true, 4, None, true).unwrap());
        assert!(resolve_fair_scheduling(Some("true".into()), false, true, 2, Some(1), true).unwrap());

        // Invalid values rejected.
        assert!(resolve_fair_scheduling(Some("2".into()), false, true, 4, None, true).is_err());
        assert!(resolve_fair_scheduling(Some("maybe".into()), false, true, 4, None, true).is_err());

        // Incompatible runtime prerequisites rejected when enabled.
        assert!(resolve_fair_scheduling(Some("1".into()), true, true, 4, None, true).is_err()); // --mock
        assert!(resolve_fair_scheduling(Some("1".into()), false, false, 4, None, true).is_err()); // no v8
        assert!(resolve_fair_scheduling(Some("1".into()), false, true, 1, None, true).is_err()); // <2 workers
        assert!(resolve_fair_scheduling(Some("1".into()), false, true, 4, Some(0), true).is_err()); // dynamic
        assert!(resolve_fair_scheduling(Some("1".into()), false, true, 4, None, false).is_err()); // no token
    }
}

#[test]
fn trusted_proxy_configuration_is_explicit_and_exact() {
    assert!(trusted_proxy_ips(None).unwrap().is_empty());
    let ips = trusted_proxy_ips(Some(" ::ffff:192.0.2.1,2001:db8::1 ".into())).unwrap();
    assert_eq!(ips[0].to_string(), "192.0.2.1");
    assert_eq!(ips[1].to_string(), "2001:db8::1");
    for value in [
        "proxy",
        "*",
        "0.0.0.0",
        "::",
        "ff02::1",
        "192.0.2.0/24",
        "127.0.0.1,",
    ] {
        assert!(trusted_proxy_ips(Some(value.into())).is_err());
    }
}
