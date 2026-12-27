use crate::config::{IngressConfig, normalize_host};
use dashmap::DashMap;
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlError, SqlValue};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Instant;

/// System host role served by trusted `PoolClass::System` bundles.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SystemRole {
    Platform,
    Auth,
    Api,
    Idp,
}

impl SystemRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Platform => "platform",
            Self::Auth => "auth",
            Self::Api => "api",
            Self::Idp => "idp",
        }
    }
}

/// Minimal project record resolved from `registry.sqlite`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectRecord {
    pub id: String,
    pub subdomain: String,
    pub status: String,
    pub mode: String,
    pub ready: bool,
}

impl ProjectRecord {
    pub fn is_servable(&self) -> bool {
        self.status == "active" && self.ready && self.mode != "dedicated"
    }
}

/// Classification of an incoming HTTP `Host` header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostRoute {
    CodeStatic,
    CdnStatic,
    S3Api,
    Upstream { target: String },
    System(SystemRole),
    Project(ProjectRecord),
    Unknown,
}

#[derive(Debug, Clone)]
struct CachedLookup {
    project: Option<ProjectRecord>,
    expires_at: Instant,
}

/// Summary of a dynamically registered host route in [`HostRegistry`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredRouteInfo {
    pub host: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

impl RegisteredRouteInfo {
    pub fn from_route(host: String, route: &HostRoute) -> Self {
        match route {
            HostRoute::CodeStatic => Self {
                host,
                kind: "code_static".into(),
                role: None,
                project_id: None,
            },
            HostRoute::CdnStatic => Self {
                host,
                kind: "cdn_static".into(),
                role: None,
                project_id: None,
            },
            HostRoute::S3Api => Self {
                host,
                kind: "s3_api".into(),
                role: None,
                project_id: None,
            },
            HostRoute::Upstream { target } => Self {
                host,
                kind: "upstream".into(),
                role: Some(target.clone()),
                project_id: None,
            },
            HostRoute::System(role) => Self {
                host,
                kind: "system".into(),
                role: Some(role.as_str().into()),
                project_id: None,
            },
            HostRoute::Project(proj) => Self {
                host,
                kind: "project".into(),
                role: None,
                project_id: Some(proj.id.clone()),
            },
            HostRoute::Unknown => Self {
                host,
                kind: "unknown".into(),
                role: None,
                project_id: None,
            },
        }
    }
}

/// Host & TLS-ask resolver backed by `registry.sqlite` (`mosetta-sql`) with an in-memory TTL
/// cache, dynamic Control Plane route overrides, and instant targeted/global invalidation.
pub struct HostRegistry {
    sql: Arc<SqlEngine>,
    config: IngressConfig,
    system_hosts: HashSet<String>,
    cache: DashMap<String, CachedLookup>,
    dynamic_routes: DashMap<String, HostRoute>,
    fallback_route: RwLock<Option<HostRoute>>,
}

impl HostRegistry {
    pub fn new(sql: Arc<SqlEngine>, config: IngressConfig) -> Self {
        let system_hosts: HashSet<String> = config.system_hosts().into_iter().collect();
        Self {
            sql,
            config,
            system_hosts,
            cache: DashMap::new(),
            dynamic_routes: DashMap::new(),
            fallback_route: RwLock::new(None),
        }
    }

    pub fn register_route(&self, raw_host: &str, route: HostRoute) {
        let trimmed = raw_host.trim();
        if trimmed == "*" {
            *self.fallback_route.write() = Some(route);
            return;
        }
        let host = normalize_host(trimmed);
        if host.is_empty() {
            return;
        }
        self.cache.remove(&host);
        self.dynamic_routes.insert(host, route);
    }

    pub fn unregister_route(&self, raw_host: &str) -> bool {
        let trimmed = raw_host.trim();
        if trimmed == "*" {
            return self.fallback_route.write().take().is_some();
        }
        let host = normalize_host(trimmed);
        self.cache.remove(&host);
        self.dynamic_routes.remove(&host).is_some()
    }

    pub fn list_routes(&self) -> Vec<RegisteredRouteInfo> {
        let mut out: Vec<RegisteredRouteInfo> = self
            .dynamic_routes
            .iter()
            .map(|entry| RegisteredRouteInfo::from_route(entry.key().clone(), entry.value()))
            .collect();
        if let Some(fb) = self.fallback_route.read().as_ref() {
            out.push(RegisteredRouteInfo::from_route("*".to_string(), fb));
        }
        out.sort_by(|a, b| a.host.cmp(&b.host));
        out
    }

    pub fn config(&self) -> &IngressConfig {
        &self.config
    }

    pub fn invalidate_all(&self) {
        self.cache.clear();
    }

    pub fn invalidate_host(&self, host: &str) {
        self.cache.remove(&normalize_host(host));
    }

    pub fn invalidate_project(&self, project_id: &str) {
        self.cache
            .retain(|_, v| v.project.as_ref().map(|p| p.id.as_str()) != Some(project_id));
    }

    /// Resolve an incoming `Host` header into a static/S3/system/project route.
    pub async fn resolve_host(&self, raw_host: &str) -> Result<HostRoute, SqlError> {
        let host = normalize_host(raw_host);
        if host.is_empty() {
            return Ok(HostRoute::Unknown);
        }

        if let Some(dynamic) = self.dynamic_routes.get(&host) {
            return Ok(dynamic.value().clone());
        }

        if let Some(target) = self.config.upstream_routes.get(&host) {
            return Ok(HostRoute::Upstream {
                target: target.clone(),
            });
        }

        if host == self.config.code_host() {
            return Ok(HostRoute::CodeStatic);
        }
        if host == self.config.cdn_host() {
            return Ok(HostRoute::CdnStatic);
        }
        if host == self.config.s3_host() {
            return Ok(HostRoute::S3Api);
        }
        if host == self.config.cabinet_host() || host == self.config.normalized_platform_domain() {
            return Ok(HostRoute::System(SystemRole::Platform));
        }
        if host == self.config.auth_host() {
            return Ok(HostRoute::System(SystemRole::Auth));
        }
        if host == self.config.api_host() {
            return Ok(HostRoute::System(SystemRole::Api));
        }
        if host == self.config.idp_host() {
            return Ok(HostRoute::System(SystemRole::Idp));
        }

        match self.lookup_project_for_host(&host).await? {
            Some(proj) if proj.is_servable() => Ok(HostRoute::Project(proj)),
            _ => {
                if let Some(fb) = self.fallback_route.read().clone() {
                    Ok(fb)
                } else {
                    Ok(HostRoute::Unknown)
                }
            }
        }
    }

    /// Fail-closed approval check for Caddy's `on_demand_tls` (`/__mosetta_vps_tls_ask__?domain=...`).
    ///
    /// Returns:
    /// - `Ok(true)` for trusted system hosts and active/ready projects (subdomain or verified custom domain)
    /// - `Ok(false)` for unknown, suspended, unready, dedicated, or unverified domains
    /// - `Err(SqlError)` on transient SQL failure (caller must fail closed with `503`)
    pub async fn check_tls_ask(&self, raw_domain: &str) -> Result<bool, SqlError> {
        let domain = normalize_host(raw_domain);
        if domain.is_empty() {
            return Ok(false);
        }
        if self.system_hosts.contains(&domain) {
            return Ok(true);
        }
        match self.lookup_project_for_host(&domain).await? {
            Some(proj) => Ok(proj.is_servable()),
            None => Ok(false),
        }
    }

    async fn lookup_project_for_host(&self, host: &str) -> Result<Option<ProjectRecord>, SqlError> {
        let now = Instant::now();
        if let Some(entry) = self.cache.get(host)
            && entry.expires_at > now
        {
            return Ok(entry.project.clone());
        }

        let project = if let Some(sub) = self.extract_project_subdomain(host) {
            self.query_project_by_subdomain(&sub).await?
        } else {
            self.query_project_by_custom_domain(host).await?
        };

        let ttl = if project.is_some() {
            self.config.registry_positive_ttl
        } else {
            self.config.registry_negative_ttl
        };
        if !ttl.is_zero() {
            self.cache.insert(
                host.to_string(),
                CachedLookup {
                    project: project.clone(),
                    expires_at: now + ttl,
                },
            );
        }

        Ok(project)
    }

    fn extract_project_subdomain(&self, host: &str) -> Option<String> {
        let base = self.config.normalized_projects_domain();
        if base.is_empty() {
            return None;
        }
        let suffix = format!(".{base}");
        let sub = host.strip_suffix(&suffix)?;
        if sub.is_empty() || sub.contains('.') {
            return None;
        }
        Some(sub.to_string())
    }

    async fn query_project_by_subdomain(
        &self,
        subdomain: &str,
    ) -> Result<Option<ProjectRecord>, SqlError> {
        let res = self
            .sql
            .query_prepared(
                &self.config.registry_namespace,
                PreparedSql::new(
                    "SELECT id, subdomain, status, mode, COALESCE(ready, 1) FROM projects WHERE subdomain = ? LIMIT 1",
                    vec![SqlValue::Text(subdomain.to_string())],
                ),
                QueryPriority::High,
            )
            .await;

        match res {
            Ok(qr) => Ok(parse_project_row(qr.rows.first())),
            Err(e) if e.to_string().contains("no such table") => Ok(None),
            Err(e) if e.to_string().contains("no such column: ready") => {
                // Backward-compatible minimal `projects` schema without `ready` column
                let qr = self
                    .sql
                    .query_prepared(
                        &self.config.registry_namespace,
                        PreparedSql::new(
                            "SELECT id, subdomain, status, mode, 1 FROM projects WHERE subdomain = ? LIMIT 1",
                            vec![SqlValue::Text(subdomain.to_string())],
                        ),
                        QueryPriority::High,
                    )
                    .await?;
                Ok(parse_project_row(qr.rows.first()))
            }
            Err(e) => Err(e),
        }
    }

    async fn query_project_by_custom_domain(
        &self,
        domain: &str,
    ) -> Result<Option<ProjectRecord>, SqlError> {
        // Primary tenancy table: `project_domains` (`packages/tenancy/src/projectDomains.ts`)
        let res = self
            .sql
            .query_prepared(
                &self.config.registry_namespace,
                PreparedSql::new(
                    "SELECT p.id, p.subdomain, p.status, p.mode, COALESCE(p.ready, 1) \
                     FROM project_domains d \
                     JOIN projects p ON p.id = d.project_id \
                     WHERE d.domain = ? AND d.status = 'verified' \
                     LIMIT 1",
                    vec![SqlValue::Text(domain.to_string())],
                ),
                QueryPriority::High,
            )
            .await;

        match res {
            Ok(qr) => {
                if let Some(proj) = parse_project_row(qr.rows.first()) {
                    return Ok(Some(proj));
                }
            }
            Err(e) if e.to_string().contains("no such table") => {}
            Err(e) => return Err(e),
        }

        // Compatibility fallback if a caller populates a `custom_domains` table
        let fallback = self
            .sql
            .query_prepared(
                &self.config.registry_namespace,
                PreparedSql::new(
                    "SELECT p.id, p.subdomain, p.status, p.mode, COALESCE(p.ready, 1) \
                     FROM custom_domains d \
                     JOIN projects p ON p.id = d.project_id \
                     WHERE d.domain = ? AND d.status = 'verified' \
                     LIMIT 1",
                    vec![SqlValue::Text(domain.to_string())],
                ),
                QueryPriority::High,
            )
            .await;

        match fallback {
            Ok(qr) => Ok(parse_project_row(qr.rows.first())),
            Err(e) if e.to_string().contains("no such table") => Ok(None),
            Err(e) => Err(e),
        }
    }
}

fn parse_project_row(row: Option<&Vec<SqlValue>>) -> Option<ProjectRecord> {
    let row = row?;
    let id = as_text(row.first())?;
    let subdomain = as_text(row.get(1))?;
    let status = as_text(row.get(2))?;
    let mode = as_text(row.get(3))?;
    let ready = match row.get(4) {
        Some(SqlValue::Integer(n)) => *n != 0,
        _ => true,
    };
    Some(ProjectRecord {
        id,
        subdomain,
        status,
        mode,
        ready,
    })
}

fn as_text(val: Option<&SqlValue>) -> Option<String> {
    match val {
        Some(SqlValue::Text(s)) => Some(s.clone()),
        _ => None,
    }
}
