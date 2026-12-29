use crate::balancer::BalancerConfig;
use crate::cluster::ClusterBusConfig;
use crate::compression::CompressionConfig;
use crate::edge_cache::EdgeCacheConfig;
use crate::rate_limit::RateLimitConfig;
use crate::slow_client::SlowClientConfig;
use mosetta_storage::S3GatewayConfig;
use std::collections::BTreeMap;
use std::time::Duration;

/// Full domain, bucket, security, caching, and cluster configuration for [`crate::IngressServer`].
#[derive(Debug, Clone)]
pub struct IngressConfig {
    /// Base platform domain (e.g. `mosetta.link`).
    pub platform_domain: String,
    /// Base projects wildcard domain (e.g. `sites.mosetta.link` or `mosetta.link`).
    pub projects_domain: String,
    /// Optional explicit cabinet host (defaults to `platform.<platform_domain>`).
    pub cabinet_host: Option<String>,
    /// Optional explicit auth host (defaults to `auth.<platform_domain>`).
    pub auth_host: Option<String>,
    /// Optional explicit API host (defaults to `api.<platform_domain>`).
    pub api_host: Option<String>,
    /// Optional explicit IdP host (defaults to `idp.<platform_domain>`).
    pub idp_host: Option<String>,
    /// Bucket backing `code.<platform_domain>`.
    pub code_bucket: String,
    /// Private code bucket name (protected by SQL mutable object guard on `s3.*`).
    pub code_private_bucket: String,
    /// Bucket backing `cdn.<platform_domain>`.
    pub cdn_bucket: String,
    /// Bucket backing project content manifests (`projects/<id>/manifest.json`).
    pub projects_bucket: String,
    /// SQL namespace containing `projects`, `project_domains`, and `vps_mutable_objects`.
    pub registry_namespace: String,
    /// When true, mutable JSON pointers & release bindings are served/written via `SqlMutableObjects`.
    pub mutable_objects_sql: bool,
    /// Positive cache TTL for host-to-project registry lookups.
    pub registry_positive_ttl: Duration,
    /// Negative cache TTL for unknown host registry lookups.
    pub registry_negative_ttl: Duration,
    /// Master switch. Only peers in `trusted_proxy_ips` may supply forwarding headers.
    pub trust_proxy_headers: bool,
    /// Exact socket peers that overwrite client IP headers. Empty by default.
    pub trusted_proxy_ips: Vec<std::net::IpAddr>,
    /// Maximum incoming request body size accepted on the public HTTP listener (bytes).
    pub max_request_body_bytes: usize,
    /// Edge HTML cache configuration.
    pub edge_cache: EdgeCacheConfig,
    /// HTTP response compression (`zstd`/`br`/`gzip`) and immutable asset cache configuration.
    pub compression: CompressionConfig,
    /// Built-in rate limiter configuration.
    pub rate_limit: RateLimitConfig,
    /// Slow HTTP client protection (connection/buffer/stream limits and idle timeouts).
    pub slow_client: SlowClientConfig,
    /// S3 gateway SigV4 configuration (required for `s3.<platform_domain>`).
    pub s3_gateway: Option<S3GatewayConfig>,
    /// Inter-node cluster invalidation bus configuration.
    pub cluster: ClusterBusConfig,
    /// Node SQL role (`"primary"`, `"worker"`, `"replica"`, or `"edge"`), surfaced in `/__mosetta_vps_health__`.
    pub node_role: String,
    /// Optional explicit raw concurrency capacity for cluster balancing (`None` = auto from CPU count).
    pub local_node_cap: Option<u32>,
    /// Soft headroom multiplier on `primary` nodes to reserve room for SQL writes/WAL (default `0.8`).
    pub primary_headroom: f64,
    /// Optional Mosetta-aware cluster load balancer configuration (enabled when peers are configured).
    pub balancer: Option<BalancerConfig>,
    /// Declarative external HTTP reverse-proxy upstream routes (`normalized_host -> base_url`),
    /// e.g. `idp.mosetta.link -> http://pocket-id:1411`. Every configured host is automatically
    /// allowlisted in `HostRegistry` / ACME TLS without needing Caddy.
    pub upstream_routes: BTreeMap<String, String>,
}

impl Default for IngressConfig {
    fn default() -> Self {
        Self {
            platform_domain: "mosetta.local".to_string(),
            projects_domain: "sites.mosetta.local".to_string(),
            cabinet_host: None,
            auth_host: None,
            api_host: None,
            idp_host: None,
            code_bucket: "code".to_string(),
            code_private_bucket: "code-private".to_string(),
            cdn_bucket: "cdn".to_string(),
            projects_bucket: "projects".to_string(),
            registry_namespace: "registry".to_string(),
            mutable_objects_sql: true,
            registry_positive_ttl: Duration::from_secs(5),
            registry_negative_ttl: Duration::from_secs(1),
            trust_proxy_headers: true,
            trusted_proxy_ips: Vec::new(),
            max_request_body_bytes: 16 * 1024 * 1024,
            edge_cache: EdgeCacheConfig::default(),
            compression: CompressionConfig::default(),
            rate_limit: RateLimitConfig::default(),
            slow_client: SlowClientConfig::default(),
            s3_gateway: None,
            cluster: ClusterBusConfig::default(),
            node_role: "primary".to_string(),
            local_node_cap: None,
            primary_headroom: 0.8,
            balancer: None,
            upstream_routes: BTreeMap::new(),
        }
    }
}

impl IngressConfig {
    pub fn normalized_platform_domain(&self) -> String {
        normalize_host(&self.platform_domain)
    }

    pub fn normalized_projects_domain(&self) -> String {
        normalize_host(&self.projects_domain)
    }

    pub fn cabinet_host(&self) -> String {
        self.cabinet_host
            .as_deref()
            .map(normalize_host)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("platform.{}", self.normalized_platform_domain()))
    }

    pub fn auth_host(&self) -> String {
        self.auth_host
            .as_deref()
            .map(normalize_host)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("auth.{}", self.normalized_platform_domain()))
    }

    pub fn api_host(&self) -> String {
        self.api_host
            .as_deref()
            .map(normalize_host)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("api.{}", self.normalized_platform_domain()))
    }

    pub fn idp_host(&self) -> String {
        self.idp_host
            .as_deref()
            .map(normalize_host)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("idp.{}", self.normalized_platform_domain()))
    }

    pub fn code_host(&self) -> String {
        format!("code.{}", self.normalized_platform_domain())
    }

    pub fn cdn_host(&self) -> String {
        format!("cdn.{}", self.normalized_platform_domain())
    }

    pub fn s3_host(&self) -> String {
        format!("s3.{}", self.normalized_platform_domain())
    }

    /// All trusted platform/static hostnames always approved by `/__mosetta_vps_tls_ask__`.
    pub fn system_hosts(&self) -> Vec<String> {
        let base = self.normalized_platform_domain();
        let mut out = vec![
            base.clone(),
            self.cabinet_host(),
            self.auth_host(),
            self.api_host(),
            self.idp_host(),
        ];
        if !base.is_empty() {
            out.push(format!("s3.{base}"));
            out.push(format!("code.{base}"));
            out.push(format!("cdn.{base}"));
            out.push(format!("sites.{base}"));
        }
        for host in self.upstream_routes.keys() {
            let norm = normalize_host(host);
            if !norm.is_empty() {
                out.push(norm);
            }
        }
        out.sort();
        out.dedup();
        out
    }
}

/// Parse comma-separated `host=http(s)://upstream` pairs (from `MOSETTA_UPSTREAM_ROUTES`).
pub fn parse_upstream_routes(raw: &str) -> Result<BTreeMap<String, String>, String> {
    let mut routes = BTreeMap::new();
    for entry in raw.split(',') {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((raw_host, raw_target)) = trimmed.split_once('=') else {
            return Err(format!(
                "invalid upstream route '{trimmed}': expected '<host>=<http(s)://target>'"
            ));
        };
        let host = normalize_host(raw_host);
        if host.is_empty() || host.contains('/') || host.contains(char::is_whitespace) {
            return Err(format!("invalid upstream route host '{raw_host}'"));
        }
        let target = raw_target.trim().trim_end_matches('/');
        let parsed = url::Url::parse(target)
            .map_err(|e| format!("invalid upstream target URL '{target}' for host '{host}': {e}"))?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err(format!(
                "unsupported upstream target scheme '{}' for host '{host}' (expected http or https)",
                parsed.scheme()
            ));
        }
        if parsed.host_str().is_none() {
            return Err(format!("upstream target URL '{target}' for host '{host}' has no host"));
        }
        routes.insert(host, target.to_string());
    }
    Ok(routes)
}

/// Normalize a Host header or domain name: strip port, trailing dot, whitespace, and lowercase.
pub fn normalize_host(raw: &str) -> String {
    let trimmed = raw.trim();
    // Handle IPv6 bracketed hosts like `[::1]:8080`
    let without_port = if let Some(rest) = trimmed.strip_prefix('[') {
        rest.split(']').next().unwrap_or(trimmed)
    } else {
        trimmed.split(':').next().unwrap_or(trimmed)
    };
    without_port.trim_end_matches('.').to_ascii_lowercase()
}
