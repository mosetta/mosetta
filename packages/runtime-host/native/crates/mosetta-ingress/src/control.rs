//! Loopback-only, token-protected JSON Control Plane API (`/__mosetta_rt_control__/*`)
//! for managing dynamic multi-module ESM deployments, hot reload, host routes, cache
//! invalidation, secrets, storage writes, SQL migrations, structured logs, and graceful
//! shutdown without routing any HTTP/SQL/S3 data-plane traffic through Node.js.
//!
//! Strictly **zero** dependencies on `v8`.

use crate::balancer::NodeRole;
use crate::body::IngressBody;
use crate::mutable_keys::is_sql_mutable_object;
use crate::registry::{HostRoute, ProjectRecord, SystemRole};
use crate::server::{IngressState, ModuleResolver, ResolvedModule};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use http::header::{HeaderName, HeaderValue};
use http::{HeaderMap, Method, Request, Response, StatusCode};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use mosetta_host_api::{
    BodyStream, ContextPolicy, EngineError, ExecutionLimits, GrantSpec, ModuleEntry, ModuleFormat,
    ModuleGraph, SqlMigration,
};
use mosetta_orchestrator::TenantKey;
use mosetta_storage::{PutOptions, WriteMutableObject};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;

/// Path prefix for all Control Plane endpoints on the internal loopback listener.
pub const CONTROL_API_PREFIX: &str = "/__mosetta_rt_control__";

const MAX_CONTROL_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_PROJECT_WEIGHT_BODY_BYTES: usize = 4 * 1024;
const MIN_PROJECT_WEIGHT: u32 = 1;
const MAX_PROJECT_WEIGHT: u32 = 10_000;
const MAX_PROJECT_ID_LEN: usize = 128;
const MAX_LOG_HISTORY: usize = 512;

/// Structured, secret-free runtime event emitted to `GET /__mosetta_rt_control__/logs`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlLogEvent {
    pub seq: u64,
    pub ts_ms: u64,
    pub level: String,
    pub category: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "JsonValue::is_null")]
    pub meta: JsonValue,
}

/// Bounded in-memory event ring buffer + live broadcast channel for control-plane logs.
pub struct ControlEventLog {
    next_seq: AtomicU64,
    history: Mutex<VecDeque<ControlLogEvent>>,
    tx: broadcast::Sender<ControlLogEvent>,
}

impl Default for ControlEventLog {
    fn default() -> Self {
        Self::new()
    }
}

impl ControlEventLog {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(256);
        Self {
            next_seq: AtomicU64::new(1),
            history: Mutex::new(VecDeque::with_capacity(MAX_LOG_HISTORY)),
            tx,
        }
    }

    pub fn emit(
        &self,
        level: impl Into<String>,
        category: impl Into<String>,
        message: impl Into<String>,
        meta: JsonValue,
    ) -> ControlLogEvent {
        let ts_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let event = ControlLogEvent {
            seq: self.next_seq.fetch_add(1, Ordering::Relaxed),
            ts_ms,
            level: level.into(),
            category: category.into(),
            message: message.into(),
            meta,
        };
        {
            let mut guard = self.history.lock();
            if guard.len() >= MAX_LOG_HISTORY {
                guard.pop_front();
            }
            guard.push_back(event.clone());
        }
        let _ = self.tx.send(event.clone());
        event
    }

    pub fn snapshot(&self) -> Vec<ControlLogEvent> {
        self.history.lock().iter().cloned().collect()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ControlLogEvent> {
        self.tx.subscribe()
    }
}

/// Summary of a module graph currently loaded in [`DynamicModuleResolver`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployedModuleSummary {
    #[serde(default)]
    pub context_policy: ContextPolicy,
    pub tenant_key: String,
    pub module_id: String,
    pub version: u64,
    pub entry: String,
    pub module_count: usize,
    pub bindings: Vec<String>,
    pub db_namespace: String,
    pub default_bucket: String,
}

#[derive(Clone)]
struct DeployedEntry {
    tenant_key: String,
    resolved: ResolvedModule,
    fingerprint: [u8; 32],
}

/// Hash sources exactly once at deployment. Never publish raw bindings, project IDs
/// or code in the routing revision, and never walk module bytes on a request.
fn entry_fingerprint(resolved: &ResolvedModule) -> [u8; 32] {
    let module = &resolved.module;
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&(
        &module.id,
        module.version,
        &module.entry,
        &module.bindings,
        &resolved.grant_spec,
        &resolved.limits,
    )).expect("serializable deployment metadata"));
    for (name, entry) in &module.modules {
        hash.update(serde_json::to_vec(&(name, entry.format, entry.source.len()))
            .expect("serializable module metadata"));
        hash.update(&entry.source);
    }
    hash.finalize().into()
}

/// Thread-safe dynamic [`ModuleResolver`] supporting hot-reloading system roles and project
/// workers over the Control Plane API without restarting `mosetta-rt`.
#[derive(Default)]
pub struct DynamicModuleResolver {
    // Serialize publication/eviction with the revision advertised by the balancer.
    revision: RwLock<Option<String>>,
    epoch: AtomicU64,
    isolated_projects: HashSet<String>,
    disable_response_cache: bool,
    system_limits: ExecutionLimits,
    project_limits: ExecutionLimits,
    system: RwLock<HashMap<SystemRole, DeployedEntry>>,
    projects: RwLock<HashMap<String, DeployedEntry>>,
    by_tenant: RwLock<HashMap<String, DeployedEntry>>,
    default_project: RwLock<Option<DeployedEntry>>,
}

impl DynamicModuleResolver {
    pub fn with_limits(
        system_limits: ExecutionLimits,
        project_limits: ExecutionLimits,
        disable_response_cache: bool,
    ) -> Arc<Self> {
        Self::with_context_policies(
            system_limits,
            project_limits,
            disable_response_cache,
            HashSet::new(),
        )
    }

    pub fn with_context_policies(
        system_limits: ExecutionLimits,
        project_limits: ExecutionLimits,
        disable_response_cache: bool,
        isolated_projects: HashSet<String>,
    ) -> Arc<Self> {
        Arc::new(Self {
            isolated_projects,
            system_limits,
            project_limits,
            disable_response_cache,
            ..Self::default()
        })
    }

    /// The host may require isolation. A deployment or loader may only strengthen it.
    pub fn project_limits(&self, owner: &str, requested: ContextPolicy) -> ExecutionLimits {
        let mut limits = self.project_limits.clone();
        if requested == ContextPolicy::Isolated || self.isolated_projects.contains(owner) {
            limits.context_policy = ContextPolicy::Isolated;
        }
        limits
    }

    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn deployment_revision(&self) -> String {
        // Include both named entries and the active route for each project. Two
        // palettes may have the same versions but a different last publication.
        let mut isolated: Vec<_> = self.isolated_projects.iter().collect();
        isolated.sort_unstable();
        let mut hash = Sha256::new();
        hash.update(b"mosetta-routing-v1");
        hash.update(serde_json::to_vec(&(
            &self.system_limits, &self.project_limits, self.disable_response_cache, isolated,
        )).expect("serializable runtime policy"));
        let mut entries = Vec::new();
        entries.extend(self.by_tenant.read().values().map(|e| (0u8, e.fingerprint)));
        entries.extend(self.projects.read().values().map(|e| (1u8, e.fingerprint)));
        entries.extend(self.system.read().values().map(|e| (2u8, e.fingerprint)));
        entries.extend(self.default_project.read().iter().map(|e| (3u8, e.fingerprint)));
        entries.sort_unstable();
        for (route, digest) in entries {
            hash.update([route]);
            hash.update(digest);
        }
        format!("{:x}", hash.finalize())
    }

    /// Begin a staged deployment batch that publishes all entries atomically with a single
    /// `deployment_revision` pass on [`DeployBatch::commit`]. Holds no resolver locks across calls.
    pub fn begin_deploy_batch(&self) -> DeployBatch<'_> {
        let base_epoch = {
            let _rev = self.revision.read();
            self.epoch.load(Ordering::Acquire)
        };
        DeployBatch {
            resolver: self,
            base_epoch,
            staged: false,
            failed: false,
            system: HashMap::new(),
            projects: HashMap::new(),
            by_tenant: HashMap::new(),
            default_project: None,
        }
    }

    fn prepare_deploy(
        &self,
        tenant_key: String,
        target: ParsedTenantTarget,
        req: DeployModuleRequest,
        prev_version: u64,
        prev_module_id: Option<String>,
    ) -> Result<
        (
            ParsedTenantTarget,
            DeployedEntry,
            DeployedModuleSummary,
            Option<String>,
        ),
        String,
    > {
        let version = match req.version {
            Some(v) if v > prev_version => v,
            _ => prev_version.saturating_add(1),
        };

        let mut modules = BTreeMap::new();
        for (spec, input) in req.modules {
            let entry = input.into_module_entry()?;
            modules.insert(spec, entry);
        }
        if modules.is_empty() {
            return Err("modules map must contain at least one module".into());
        }
        let mut graph = ModuleGraph::multi_esm(tenant_key.clone(), version, req.entry, modules);
        if !graph.modules.contains_key(&graph.entry) {
            return Err(format!(
                "entrypoint '{}' is not present in modules map",
                graph.entry
            ));
        }
        if let Some(bindings) = req.bindings {
            graph.bindings = bindings;
        }
        graph.share_js_sources();
        let module = Arc::new(graph);
        let defaults = match &target {
            ParsedTenantTarget::System(_) => {
                let mut limits = self.system_limits.clone();
                if req.context_policy == ContextPolicy::Isolated {
                    limits.context_policy = ContextPolicy::Isolated;
                }
                limits
            }
            ParsedTenantTarget::Project { project_id, .. } => {
                self.project_limits(project_id, req.context_policy)
            }
        };
        let limits = match req.limits {
            Some(input) => input.apply(defaults),
            None => defaults,
        };

        let (tenant, default_db_ns, project_id_for_grant) = match &target {
            ParsedTenantTarget::System(role) => (
                TenantKey::system(role.as_str(), version),
                "registry".to_string(),
                format!("sys:{}", role.as_str()),
            ),
            ParsedTenantTarget::Project {
                project_id,
                palette,
            } => (
                TenantKey::project(project_id.clone(), palette.clone(), version),
                format!("app_{project_id}"),
                project_id.clone(),
            ),
        };

        let db_namespace = req
            .db_namespace
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(default_db_ns);
        let default_bucket = req
            .default_bucket
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "code".to_string());

        let mut allowed_bindings = module.bindings.clone();
        if !self.disable_response_cache
            && matches!(target, ParsedTenantTarget::System(SystemRole::Platform))
        {
            allowed_bindings.push("CACHE".into());
        }
        if matches!(target, ParsedTenantTarget::System(SystemRole::Api)) {
            allowed_bindings.push("BUILDER".into());
        }
        let grant_spec = GrantSpec {
            invocation_id: String::new(),
            project_id: project_id_for_grant,
            db_namespace: db_namespace.clone(),
            default_bucket: default_bucket.clone(),
            max_subrequests: limits.max_subrequests,
            allow_outbound_fetch: true,
            allowed_bindings,
        };

        let context_policy = limits.context_policy;
        let resolved = ResolvedModule {
            tenant,
            module: module.clone(),
            grant_spec,
            limits,
        };
        let entry = DeployedEntry {
            fingerprint: entry_fingerprint(&resolved),
            tenant_key: tenant_key.clone(),
            resolved,
        };

        let summary = DeployedModuleSummary {
            context_policy,
            tenant_key,
            module_id: module.id.clone(),
            version,
            entry: module.entry.clone(),
            module_count: module.modules.len(),
            bindings: module.bindings.clone(),
            db_namespace,
            default_bucket,
        };
        Ok((target, entry, summary, prev_module_id))
    }

    /// Deploy or hot-reload a [`ModuleGraph`] for a `TenantKey` (`sys:*` or `prj:<id>[:<palette>]`).
    /// Returns `(summary, previous_module_id_to_evict)`.
    pub fn deploy(
        &self,
        req: DeployModuleRequest,
    ) -> Result<(DeployedModuleSummary, Option<String>), String> {
        let tenant_key = req.tenant_key.trim().to_string();
        if tenant_key.is_empty() {
            return Err("tenantKey must not be empty".into());
        }

        let target = parse_tenant_target(&tenant_key)?;
        let mut revision = self.revision.write();
        let (prev_version, prev_module_id) = self
            .by_tenant
            .read()
            .get(&tenant_key)
            .map(|e| (e.resolved.module.version, Some(e.resolved.module.id.clone())))
            .unwrap_or((0, None));

        let (target, entry, summary, prev_module_id) =
            self.prepare_deploy(tenant_key, target, req, prev_version, prev_module_id)?;

        match target {
            ParsedTenantTarget::System(role) => {
                self.system.write().insert(role, entry.clone());
            }
            ParsedTenantTarget::Project { project_id, .. } => {
                if project_id == "*" {
                    *self.default_project.write() = Some(entry.clone());
                } else {
                    self.projects.write().insert(project_id, entry.clone());
                }
            }
        }
        self.by_tenant
            .write()
            .insert(entry.tenant_key.clone(), entry);
        self.epoch.fetch_add(1, Ordering::AcqRel);
        *revision = Some(self.deployment_revision());
        Ok((summary, prev_module_id))
    }

    /// Remove a module by `tenantKey` or `projectId` and return evicted module IDs.
    pub fn evict(&self, tenant_key: Option<&str>, project_id: Option<&str>) -> Vec<String> {
        let mut revision = self.revision.write();
        let mut evicted = Vec::new();
        if let Some(tk) = tenant_key {
            let tk = tk.trim();
            if let Some(removed) = self.by_tenant.write().remove(tk) {
                evicted.push(removed.resolved.module.id.clone());
                if let Ok(parsed) = parse_tenant_target(tk) {
                    match parsed {
                        ParsedTenantTarget::System(role) => {
                            self.system.write().remove(&role);
                        }
                        ParsedTenantTarget::Project { project_id, .. } => {
                            if project_id == "*" {
                                *self.default_project.write() = None;
                            } else {
                                self.projects.write().remove(&project_id);
                            }
                        }
                    }
                }
            }
        }
        if let Some(pid) = project_id {
            let pid = pid.trim();
            if let Some(removed) = self.projects.write().remove(pid) {
                evicted.push(removed.resolved.module.id.clone());
                self.by_tenant.write().remove(&removed.tenant_key);
            }
        }
        self.epoch.fetch_add(1, Ordering::AcqRel);
        *revision = Some(self.deployment_revision());
        evicted.sort();
        evicted.dedup();
        evicted
    }

    pub fn list(&self) -> Vec<DeployedModuleSummary> {
        let mut out: Vec<DeployedModuleSummary> = self
            .by_tenant
            .read()
            .values()
            .map(|e| DeployedModuleSummary {
                context_policy: e.resolved.limits.context_policy,
                tenant_key: e.tenant_key.clone(),
                module_id: e.resolved.module.id.clone(),
                version: e.resolved.module.version,
                entry: e.resolved.module.entry.clone(),
                module_count: e.resolved.module.modules.len(),
                bindings: e.resolved.module.bindings.clone(),
                db_namespace: e.resolved.grant_spec.db_namespace.clone(),
                default_bucket: e.resolved.grant_spec.default_bucket.clone(),
            })
            .collect();
        out.sort_by(|a, b| a.tenant_key.cmp(&b.tenant_key));
        out
    }

    /// Resolve a target worker name for zero-hop in-process `env.INVOKE.fetch(...)` dispatch.
    pub fn resolve_by_worker_name(&self, target_worker: &str) -> Option<ResolvedModule> {
        let target = target_worker.trim();
        if let Some(entry) = self.by_tenant.read().get(target) {
            return Some(entry.resolved.clone());
        }
        if let Some(role) = parse_system_role(target.strip_prefix("sys:").unwrap_or(target)) {
            return self.resolve_system(role);
        }
        let pid = target.strip_prefix("prj:").unwrap_or(target);
        let pid_only = pid.split(':').next().unwrap_or(pid);
        self.projects
            .read()
            .get(pid_only)
            .map(|e| e.resolved.clone())
    }
}

impl ModuleResolver for DynamicModuleResolver {
    fn routing_revision(&self) -> Option<String> {
        self.revision.read().clone()
    }

    fn requires_project_isolation(&self, owner: &str) -> bool {
        self.project_limits.context_policy == ContextPolicy::Isolated || self.isolated_projects.contains(owner)
    }

    fn resolve_system(&self, role: SystemRole) -> Option<ResolvedModule> {
        self.system.read().get(&role).map(|e| e.resolved.clone())
    }

    fn resolve_project(&self, project: &ProjectRecord) -> Option<ResolvedModule> {
        if let Some(entry) = self.projects.read().get(&project.id) {
            return Some(entry.resolved.clone());
        }
        if let Some(fallback) = self.default_project.read().clone() {
            let mut resolved = fallback.resolved;
            resolved.tenant =
                TenantKey::project(project.id.clone(), "default", resolved.module.version);
            if self.isolated_projects.contains(&project.id) {
                resolved.limits.context_policy = ContextPolicy::Isolated;
            }
            resolved.grant_spec.project_id = project.id.clone();
            resolved.grant_spec.db_namespace = format!("app_{}", project.id);
            return Some(resolved);
        }
        if let Some(platform) = self.system.read().get(&SystemRole::Platform)
            && platform
                .resolved
                .module
                .bindings
                .iter()
                .any(|b| b == "LOADER")
        {
            return Some(platform.resolved.clone());
        }
        None
    }
}

/// Staged deployment batch for [`DynamicModuleResolver`].
///
/// Holds no resolver locks across calls (safe across `.await`), validates, shares JS sources,
/// and fingerprints each module immediately on [`Self::deploy`], and publishes all staged
/// entries atomically with a single `deployment_revision` computation on [`Self::commit`].
/// Any error or dropping without committing leaves the resolver untouched (fail-closed).
pub struct DeployBatch<'a> {
    resolver: &'a DynamicModuleResolver,
    base_epoch: u64,
    staged: bool,
    failed: bool,
    system: HashMap<SystemRole, DeployedEntry>,
    projects: HashMap<String, DeployedEntry>,
    by_tenant: HashMap<String, DeployedEntry>,
    default_project: Option<DeployedEntry>,
}

impl DeployBatch<'_> {
    fn fail(&mut self) {
        self.failed = true;
        self.staged = false;
        self.system.clear();
        self.projects.clear();
        self.by_tenant.clear();
        self.default_project = None;
    }

    pub fn deploy(
        &mut self,
        req: DeployModuleRequest,
    ) -> Result<(DeployedModuleSummary, Option<String>), String> {
        if self.failed {
            return Err("deployment batch has already failed".into());
        }
        if self.resolver.epoch.load(Ordering::Acquire) != self.base_epoch {
            self.fail();
            return Err("concurrent deployment invalidated batch".into());
        }
        let prepared = (|| {
            let tenant_key = req.tenant_key.trim().to_string();
            if tenant_key.is_empty() {
                return Err("tenantKey must not be empty".into());
            }
            let target = parse_tenant_target(&tenant_key)?;
            let prev = self
                .by_tenant
                .get(&tenant_key)
                .map(|e| (e.resolved.module.version, e.resolved.module.id.clone()))
                .or_else(|| {
                    self.resolver
                        .by_tenant
                        .read()
                        .get(&tenant_key)
                        .map(|e| (e.resolved.module.version, e.resolved.module.id.clone()))
                });
            let prev_version = prev.as_ref().map(|(v, _)| *v).unwrap_or(0);
            let prev_module_id = prev.map(|(_, id)| id);
            self.resolver
                .prepare_deploy(tenant_key, target, req, prev_version, prev_module_id)
        })();
        let (target, entry, summary, prev_module_id) = match prepared {
            Ok(v) => v,
            Err(err) => {
                self.fail();
                return Err(err);
            }
        };
        match target {
            ParsedTenantTarget::System(role) => {
                self.system.insert(role, entry.clone());
            }
            ParsedTenantTarget::Project { project_id, .. } => {
                if project_id == "*" {
                    self.default_project = Some(entry.clone());
                } else {
                    self.projects.insert(project_id, entry.clone());
                }
            }
        }
        self.by_tenant.insert(entry.tenant_key.clone(), entry);
        self.staged = true;
        Ok((summary, prev_module_id))
    }

    pub fn has_worker(&self, target_worker: &str) -> bool {
        if self.failed {
            return false;
        }
        let target = target_worker.trim();
        if self.by_tenant.contains_key(target) {
            return true;
        }
        if let Some(role) = parse_system_role(target.strip_prefix("sys:").unwrap_or(target))
            && self.system.contains_key(&role)
        {
            return true;
        }
        let pid = target.strip_prefix("prj:").unwrap_or(target);
        let pid_only = pid.split(':').next().unwrap_or(pid);
        if self.projects.contains_key(pid_only) {
            return true;
        }
        self.resolver.resolve_by_worker_name(target).is_some()
    }

    pub fn commit(mut self) -> Result<(), String> {
        if self.failed {
            return Err("cannot commit failed deployment batch".into());
        }
        if !self.staged {
            return Ok(());
        }
        let mut revision = self.resolver.revision.write();
        if self.resolver.epoch.load(Ordering::Acquire) != self.base_epoch {
            self.fail();
            return Err("concurrent deployment invalidated batch".into());
        }
        {
            let mut system = self.resolver.system.write();
            let mut projects = self.resolver.projects.write();
            let mut default_project = self.resolver.default_project.write();
            let mut by_tenant = self.resolver.by_tenant.write();

            if system.is_empty() {
                *system = std::mem::take(&mut self.system);
            } else {
                system.extend(self.system.drain());
            }
            if projects.is_empty() {
                *projects = std::mem::take(&mut self.projects);
            } else {
                projects.extend(self.projects.drain());
            }
            if let Some(entry) = self.default_project.take() {
                *default_project = Some(entry);
            }
            if by_tenant.is_empty() {
                *by_tenant = std::mem::take(&mut self.by_tenant);
            } else {
                by_tenant.extend(self.by_tenant.drain());
            }
        }
        self.resolver.epoch.fetch_add(1, Ordering::AcqRel);
        *revision = Some(self.resolver.deployment_revision());
        Ok(())
    }
}

/// Optional callback invoked by `POST /__mosetta_rt_control__/secrets/set`.
pub type SecretSetterFn = Arc<dyn Fn(&str, &str, &str) + Send + Sync>;

/// Optional callback providing secret-free backup scheduler metrics in `GET /status`.
pub type BackupMetricsFn = Arc<dyn Fn() -> JsonValue + Send + Sync>;

/// Optional capability callback invoked by `POST /__mosetta_rt_control__/project-weight`.
///
/// Weights are strictly local to the running process until restart and must be
/// re-supplied by the trusted host after process restart.
pub type ProjectWeightSetterFn = Arc<dyn Fn(&str, u32) -> Result<(), String> + Send + Sync>;

/// Runtime Control Plane context attached to [`IngressState`].
pub struct ControlPlaneContext {
    pub control_token: Option<String>,
    pub resolver: Arc<DynamicModuleResolver>,
    pub event_log: Arc<ControlEventLog>,
    pub shutdown_trigger: CancellationToken,
    pub public_addr: RwLock<Option<SocketAddr>>,
    pub internal_addr: RwLock<Option<SocketAddr>>,
    pub data_dir: Option<String>,
    pub secret_setter: Option<SecretSetterFn>,
    pub backup_metrics: Option<BackupMetricsFn>,
    /// Present only when opt-in weighted fair CPU scheduling is active in this process.
    pub project_weight_setter: Option<ProjectWeightSetterFn>,
}

impl ControlPlaneContext {
    pub fn new(
        control_token: Option<String>,
        resolver: Arc<DynamicModuleResolver>,
        event_log: Arc<ControlEventLog>,
        shutdown_trigger: CancellationToken,
    ) -> Arc<Self> {
        Arc::new(Self {
            control_token,
            resolver,
            event_log,
            shutdown_trigger,
            public_addr: RwLock::new(None),
            internal_addr: RwLock::new(None),
            data_dir: None,
            secret_setter: None,
            backup_metrics: None,
            project_weight_setter: None,
        })
    }

    pub fn set_bound_addrs(&self, public_addr: SocketAddr, internal_addr: SocketAddr) {
        *self.public_addr.write() = Some(public_addr);
        *self.internal_addr.write() = Some(internal_addr);
    }
}

// ---------------------------------------------------------------------------
// Wire DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum DeployModuleEntryInput {
    Source(String),
    Detailed {
        #[serde(default)]
        format: Option<String>,
        #[serde(default)]
        source: Option<String>,
        #[serde(default, rename = "sourceBase64")]
        source_base64: Option<String>,
    },
}

impl DeployModuleEntryInput {
    fn into_module_entry(self) -> Result<ModuleEntry, String> {
        match self {
            Self::Source(code) => Ok(ModuleEntry::esm(code)),
            Self::Detailed {
                format,
                source,
                source_base64,
            } => {
                let fmt = match format.as_deref().unwrap_or("esm").to_ascii_lowercase().as_str() {
                    "esm" => ModuleFormat::Esm,
                    "classic" => ModuleFormat::Classic,
                    "json" => ModuleFormat::Json,
                    "text" => ModuleFormat::Text,
                    "wasm" => ModuleFormat::Wasm,
                    "bytes" => ModuleFormat::Bytes,
                    other => return Err(format!("unsupported module format '{other}'")),
                };
                let bytes = if let Some(b64) = source_base64 {
                    BASE64_STD
                        .decode(b64.as_bytes())
                        .map_err(|e| format!("invalid sourceBase64: {e}"))?
                } else if let Some(text) = source {
                    text.into_bytes()
                } else {
                    return Err("module entry must specify 'source' or 'sourceBase64'".into());
                };
                Ok(ModuleEntry {
                    format: fmt,
                    source: bytes.into(),
                })
            }
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployLimitsInput {
    pub cpu_time_ms: Option<u64>,
    pub wall_time_ms: Option<u64>,
    pub memory_mb: Option<usize>,
    pub max_subrequests: Option<u32>,
    #[serde(default)]
    pub max_response_bytes: Option<usize>,
}

impl From<DeployLimitsInput> for ExecutionLimits {
    fn from(v: DeployLimitsInput) -> Self {
        v.apply(ExecutionLimits::default())
    }
}

impl DeployLimitsInput {
    fn apply(self, def: ExecutionLimits) -> ExecutionLimits {
        let v = self;
        ExecutionLimits {
            request_cpu_ms: v.cpu_time_ms.unwrap_or(def.request_cpu_ms),
            wall_timeout_ms: v.wall_time_ms.unwrap_or(def.wall_timeout_ms),
            heap_max_mb: v.memory_mb.unwrap_or(def.heap_max_mb),
            max_subrequests: v.max_subrequests.unwrap_or(def.max_subrequests),
            max_response_bytes: v.max_response_bytes.unwrap_or(def.max_response_bytes),
            ..def
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployModuleRequest {
    #[serde(default)]
    pub context_policy: ContextPolicy,
    pub tenant_key: String,
    #[serde(default = "default_entry_name")]
    pub entry: String,
    pub modules: BTreeMap<String, DeployModuleEntryInput>,
    #[serde(default)]
    pub bindings: Option<Vec<String>>,
    #[serde(default)]
    pub version: Option<u64>,
    #[serde(default)]
    pub db_namespace: Option<String>,
    #[serde(default)]
    pub default_bucket: Option<String>,
    #[serde(default)]
    pub limits: Option<DeployLimitsInput>,
}

fn default_entry_name() -> String {
    "index.mjs".to_string()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvictModuleRequest {
    #[serde(default)]
    tenant_key: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    module_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterRouteRequest {
    host: String,
    #[serde(default)]
    unregister: bool,
    #[serde(default)]
    target: Option<RouteTargetInput>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum RouteTargetInput {
    System {
        role: String,
    },
    Project {
        #[serde(rename = "projectId")]
        project_id: String,
        #[serde(default)]
        subdomain: Option<String>,
    },
    CodeStatic,
    CdnStatic,
    S3Api,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheInvalidateRequest {
    #[serde(default = "default_invalidate_scope")]
    scope: String,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    host: Option<String>,
    #[serde(default)]
    path: Option<String>,
}

fn default_invalidate_scope() -> String {
    "all".to_string()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetSecretRequest {
    project_id: String,
    name: String,
    value: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoragePutRequest {
    bucket: String,
    key: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    body_base64: Option<String>,
    #[serde(default)]
    content_type: Option<String>,
    #[serde(default)]
    cache_control: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SqlMigrateRequest {
    namespace: String,
    migrations: Vec<SqlMigration>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectWeightRequest {
    project_id: String,
    weight: u32,
}

// ---------------------------------------------------------------------------
// HTTP Dispatcher
// ---------------------------------------------------------------------------

pub async fn handle_control_request(
    state: Arc<IngressState>,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    let Some(ref ctrl) = state.control_plane else {
        return control_json(
            StatusCode::NOT_FOUND,
            json!({ "ok": false, "error": "Control Plane API is disabled" }),
        );
    };

    // Defense in depth: reject forwarded requests even on the internal listener.
    if req.headers().contains_key("x-forwarded-for") || req.headers().contains_key("x-real-ip") {
        return control_json(
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "error": "Forwarded control requests are forbidden" }),
        );
    }

    // Constant-time Bearer token check when configured.
    if let Some(ref expected) = ctrl.control_token
        && !verify_bearer_token(req.headers(), expected)
    {
        return control_json(
            StatusCode::UNAUTHORIZED,
            json!({ "ok": false, "error": "Unauthorized" }),
        );
    }

    let subpath = req
        .uri()
        .path()
        .strip_prefix(CONTROL_API_PREFIX)
        .unwrap_or("");
    let method = req.method().clone();

    match (method, subpath) {
        (Method::GET, "/status") => handle_status(&state, ctrl),
        // Keep project identifiers off health checks and tokenless development listeners.
        (Method::GET, "/resources")
            if ctrl.control_token.as_deref().is_some_and(|t| !t.trim().is_empty()) =>
        {
            let orchestrator = state.orchestrator.clone();
            let connections = state.slow_client.metrics();
            let fair_scheduling_enabled = ctrl.project_weight_setter.is_some();
            // Keep histogram aggregation and serialization off the HTTP executor.
            match tokio::task::spawn_blocking(move || {
                control_json(StatusCode::OK, json!({
                    "ok": true,
                    "fairSchedulingEnabled": fair_scheduling_enabled,
                    "accounting": orchestrator.project_accounting_snapshot_top(20),
                    "connections": {
                        "active": connections.active_connections,
                        "uploads": connections.active_uploads,
                        "bodyBytes": connections.reserved_body_bytes,
                        "streams": connections.active_streaming_responses,
                        "rejectedConnections": connections.rejected_connections,
                        "rejectedUploads": connections.rejected_uploads,
                        "rejectedBuffers": connections.rejected_body_buffers,
                        "rejectedStreams": connections.rejected_streams,
                        "readTimeouts": connections.body_read_timeouts,
                        "writeTimeouts": connections.response_write_timeouts,
                    },
                }))
            }).await {
                Ok(response) => response,
                Err(_) => control_json(StatusCode::SERVICE_UNAVAILABLE, json!({ "ok": false })),
            }
        }
        (Method::GET | Method::POST, "/peer-routing") => {
            handle_peer_routing(&state, ctrl, req).await
        }
        (Method::POST, "/project-weight") => handle_project_weight(ctrl, req).await,
        (Method::POST, "/modules/deploy") => handle_deploy_module(&state, ctrl, req).await,
        (Method::POST, "/modules/evict") => handle_evict_module(&state, ctrl, req).await,
        (Method::POST, "/routes/register") => handle_register_route(&state, ctrl, req).await,
        (Method::POST, "/cache/invalidate") => handle_cache_invalidate(&state, ctrl, req).await,
        (Method::POST, "/secrets/set") => handle_set_secret(ctrl, req).await,
        (Method::POST, "/storage/put") => handle_storage_put(&state, ctrl, req).await,
        (Method::POST, "/sql/migrate") => handle_sql_migrate(&state, ctrl, req).await,
        (Method::GET, "/logs") => handle_logs(ctrl, req),
        (Method::POST, "/shutdown") => handle_shutdown(ctrl),
        _ => control_json(
            StatusCode::NOT_FOUND,
            json!({ "ok": false, "error": format!("Unknown control endpoint: {subpath}") }),
        ),
    }
}

fn handle_status(state: &IngressState, ctrl: &ControlPlaneContext) -> Response<IngressBody> {
    let sql_metrics = state.sql.metrics_snapshot();
    let orch_metrics = state.orchestrator.metrics();
    let engine_stats = state.orchestrator.engine_stats();
    let cache_stats = state.edge_cache.stats();
    let http_addr = ctrl.public_addr.read().map(|a| a.to_string());
    let internal_addr = ctrl.internal_addr.read().map(|a| a.to_string());
    let backup = ctrl.backup_metrics.as_ref().map(|f| f());

    control_json(
        StatusCode::OK,
        json!({
            "ok": true,
            "pid": std::process::id(),
            "version": env!("CARGO_PKG_VERSION"),
            "engine": state.orchestrator.engine().name(),
            "httpAddr": http_addr,
            "internalAddr": internal_addr,
            "dataDir": ctrl.data_dir,
            "platformDomain": state.config.platform_domain,
            "projectsDomain": state.config.projects_domain,
            "contextPolicies": [ContextPolicy::Reusable, ContextPolicy::Isolated],
            "modules": ctrl.resolver.list(),
            "routes": state.registry.list_routes(),
            "orchestrator": orch_metrics,
            "engineStats": engine_stats,
            "sql": {
                "openDbs": sql_metrics.open_dbs,
                "totalWrites": sql_metrics.total_writes,
                "totalGroups": sql_metrics.total_groups,
                "maxGroupSize": sql_metrics.max_group_size,
                "totalReads": sql_metrics.total_reads,
            },
            "edgeCache": cache_stats,
            "backup": backup,
        }),
    )
}

async fn handle_deploy_module(
    state: &IngressState,
    ctrl: &ControlPlaneContext,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    let body = match read_json_body::<DeployModuleRequest>(req).await {
        Ok(v) => v,
        Err(resp) => return *resp,
    };

    match ctrl.resolver.deploy(body) {
        Ok((summary, prev_module_id)) => {
            let mut evicted = 0usize;
            if let Some(prev_id) = prev_module_id {
                evicted += state.orchestrator.invalidate_module(&prev_id, None);
            }
            // Also invalidate current module_id on engine to guarantee zero stale warm contexts.
            evicted += state
                .orchestrator
                .invalidate_module(&summary.module_id, None);
            state.edge_cache.clear_all();

            ctrl.event_log.emit(
                "info",
                "module.deployed",
                format!(
                    "deployed {} v{} ({} module(s))",
                    summary.tenant_key, summary.version, summary.module_count
                ),
                json!({
                    "tenantKey": summary.tenant_key,
                    "moduleId": summary.module_id,
                    "version": summary.version,
                    "moduleCount": summary.module_count,
                    "evicted": evicted,
                }),
            );

            control_json(
                StatusCode::OK,
                json!({
                    "ok": true,
                    "tenantKey": summary.tenant_key,
                    "moduleId": summary.module_id,
                    "version": summary.version,
                    "contextPolicy": summary.context_policy,
                    "entry": summary.entry,
                    "moduleCount": summary.module_count,
                    "evicted": evicted,
                }),
            )
        }
        Err(msg) => control_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": msg }),
        ),
    }
}

async fn handle_evict_module(
    state: &IngressState,
    ctrl: &ControlPlaneContext,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    let body = match read_json_body::<EvictModuleRequest>(req).await {
        Ok(v) => v,
        Err(resp) => return *resp,
    };

    let mut evicted_ids = ctrl
        .resolver
        .evict(body.tenant_key.as_deref(), body.project_id.as_deref());
    if let Some(mid) = body.module_id {
        evicted_ids.push(mid);
    }
    evicted_ids.sort();
    evicted_ids.dedup();

    let mut contexts_evicted = 0usize;
    for id in &evicted_ids {
        contexts_evicted += state.orchestrator.invalidate_module(id, None);
    }
    if let Some(ref pid) = body.project_id {
        contexts_evicted += state.orchestrator.invalidate_project(pid);
        state.edge_cache.invalidate_project(pid);
    }

    ctrl.event_log.emit(
        "info",
        "module.evicted",
        format!("evicted {} module(s)", evicted_ids.len()),
        json!({ "evictedIds": evicted_ids, "contextsEvicted": contexts_evicted }),
    );

    control_json(
        StatusCode::OK,
        json!({
            "ok": true,
            "evictedIds": evicted_ids,
            "contextsEvicted": contexts_evicted,
        }),
    )
}

async fn handle_register_route(
    state: &IngressState,
    ctrl: &ControlPlaneContext,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    let body = match read_json_body::<RegisterRouteRequest>(req).await {
        Ok(v) => v,
        Err(resp) => return *resp,
    };

    let host = body.host.trim().to_string();
    if host.is_empty() {
        return control_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "host must not be empty" }),
        );
    }

    if body.unregister {
        let removed = state.registry.unregister_route(&host);
        state.edge_cache.invalidate_host(&host);
        ctrl.event_log.emit(
            "info",
            "route.unregistered",
            format!("unregistered route {host}"),
            json!({ "host": host, "removed": removed }),
        );
        return control_json(
            StatusCode::OK,
            json!({ "ok": true, "host": host, "removed": removed }),
        );
    }

    let Some(target) = body.target else {
        return control_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "target is required when unregister is false" }),
        );
    };

    let route = match target {
        RouteTargetInput::System { role } => match parse_system_role(&role) {
            Some(r) => HostRoute::System(r),
            None => {
                return control_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "ok": false, "error": format!("unknown system role '{role}'") }),
                );
            }
        },
        RouteTargetInput::Project {
            project_id,
            subdomain,
        } => {
            let sub = subdomain.unwrap_or_else(|| project_id.clone());
            HostRoute::Project(ProjectRecord {
                id: project_id,
                subdomain: sub,
                status: "active".to_string(),
                mode: "shared".to_string(),
                ready: true,
            })
        }
        RouteTargetInput::CodeStatic => HostRoute::CodeStatic,
        RouteTargetInput::CdnStatic => HostRoute::CdnStatic,
        RouteTargetInput::S3Api => HostRoute::S3Api,
    };

    state.registry.register_route(&host, route);
    state.edge_cache.invalidate_host(&host);
    ctrl.event_log.emit(
        "info",
        "route.registered",
        format!("registered route {host}"),
        json!({ "host": host }),
    );
    control_json(StatusCode::OK, json!({ "ok": true, "host": host }))
}

async fn handle_cache_invalidate(
    state: &IngressState,
    ctrl: &ControlPlaneContext,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    let body = match read_json_body::<CacheInvalidateRequest>(req).await {
        Ok(v) => v,
        Err(resp) => return *resp,
    };

    match body.scope.as_str() {
        "all" => {
            state.edge_cache.clear_all();
            state.registry.invalidate_all();
        }
        "registry" => {
            state.registry.invalidate_all();
        }
        "project" => {
            let Some(ref pid) = body.project_id else {
                return control_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "ok": false, "error": "projectId is required for scope=project" }),
                );
            };
            state.edge_cache.invalidate_project(pid);
            state.registry.invalidate_project(pid);
        }
        "host" => {
            let Some(ref host) = body.host else {
                return control_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "ok": false, "error": "host is required for scope=host" }),
                );
            };
            state.edge_cache.invalidate_host(host);
            state.registry.invalidate_host(host);
        }
        "path" => {
            let (Some(ref host), Some(ref path)) = (body.host, body.path) else {
                return control_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "ok": false, "error": "host and path are required for scope=path" }),
                );
            };
            state.edge_cache.invalidate_path(host, path);
        }
        other => {
            return control_json(
                StatusCode::BAD_REQUEST,
                json!({ "ok": false, "error": format!("unknown cache invalidation scope '{other}'") }),
            );
        }
    }

    ctrl.event_log.emit(
        "info",
        "cache.invalidated",
        format!("invalidated cache scope={}", body.scope),
        json!({ "scope": body.scope }),
    );
    control_json(StatusCode::OK, json!({ "ok": true, "scope": body.scope }))
}

async fn handle_set_secret(
    ctrl: &ControlPlaneContext,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    let body = match read_json_body::<SetSecretRequest>(req).await {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    let Some(ref setter) = ctrl.secret_setter else {
        return control_json(
            StatusCode::NOT_IMPLEMENTED,
            json!({ "ok": false, "error": "Secret setter is not wired" }),
        );
    };
    if body.project_id.trim().is_empty() || body.name.trim().is_empty() {
        return control_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "projectId and name are required" }),
        );
    }
    setter(&body.project_id, &body.name, &body.value);
    // Explicitly never log the secret value.
    ctrl.event_log.emit(
        "info",
        "secret.set",
        format!("updated secret {} for {}", body.name, body.project_id),
        json!({ "projectId": body.project_id, "name": body.name }),
    );
    control_json(
        StatusCode::OK,
        json!({ "ok": true, "projectId": body.project_id, "name": body.name }),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PeerRoutingRequest {
    enabled: bool,
}

/// Change only the local primary's decision to issue new proxy requests.
/// Never accept a replacement peer list or return private peer addresses.
async fn handle_peer_routing(
    state: &IngressState,
    ctrl: &ControlPlaneContext,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    if ctrl
        .control_token
        .as_deref()
        .is_none_or(|t| t.trim().is_empty())
    {
        return control_json(
            StatusCode::UNAUTHORIZED,
            json!({ "ok": false, "error": "Control token is required" }),
        );
    }
    if req.headers().contains_key("forwarded") {
        return control_json(
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "error": "Forwarded control requests are forbidden" }),
        );
    }
    let Some(balancer) = state.balancer.as_ref().filter(|b| {
        state.config.node_role == "primary"
            && b.config().local_role == NodeRole::Primary
            && !b.config().peers.is_empty()
    }) else {
        return control_json(
            StatusCode::CONFLICT,
            json!({ "ok": false, "error": "Expected a primary with configured peers" }),
        );
    };
    let (enabled, inflight) = if req.method() == Method::POST {
        let bytes = match read_control_body_limited(req, 256).await {
            Ok(bytes) => bytes,
            Err(resp) => return *resp,
        };
        // Serde also accepts positional arrays for structs. This endpoint
        // only accepts a named field, exactly once, even for a one-field request.
        let Some(PeerRoutingRequest { enabled }) = serde_json::from_slice(&bytes)
            .ok()
            .filter(|_| bytes.trim_ascii_start().starts_with(b"{"))
        else {
            return control_json(
                StatusCode::BAD_REQUEST,
                json!({ "ok": false, "error": "Expected a single boolean enabled field" }),
            );
        };
        let inflight = balancer.set_peer_routing(enabled);
        ctrl.event_log.emit(
            "info",
            "balancer.peer_routing",
            "updated process-local peer routing",
            json!({ "enabled": enabled, "inflight": inflight }),
        );
        (enabled, inflight)
    } else {
        balancer.peer_routing()
    };
    control_json(
        StatusCode::OK,
        json!({ "ok": true, "enabled": enabled, "inflight": inflight }),
    )
}

/// Update or reset (`weight == 1`) a project's process-local CPU scheduling weight.
///
/// Weights live only in this process until restart and must be re-supplied by the
/// trusted host after restart.
async fn handle_project_weight(
    ctrl: &ControlPlaneContext,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    if ctrl
        .control_token
        .as_deref()
        .is_none_or(|t| t.trim().is_empty())
    {
        return control_json(
            StatusCode::UNAUTHORIZED,
            json!({ "ok": false, "error": "Control token is required" }),
        );
    }
    if req.headers().contains_key("forwarded") {
        return control_json(
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "error": "Forwarded control requests are forbidden" }),
        );
    }
    let Some(ref setter) = ctrl.project_weight_setter else {
        return control_json(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "ok": false, "error": "Fair CPU scheduling is not enabled" }),
        );
    };

    let body = match read_json_body_limited::<ProjectWeightRequest>(
        req,
        MAX_PROJECT_WEIGHT_BODY_BYTES,
    )
    .await
    {
        Ok(v) => v,
        Err(resp) => return *resp,
    };

    if !is_canonical_project_id(&body.project_id) {
        return control_json(
            StatusCode::BAD_REQUEST,
            json!({
                "ok": false,
                "error": "projectId must be a canonical project ID (1..=128 ASCII [A-Za-z0-9_-], starting with alphanumeric)"
            }),
        );
    }
    if !(MIN_PROJECT_WEIGHT..=MAX_PROJECT_WEIGHT).contains(&body.weight) {
        return control_json(
            StatusCode::BAD_REQUEST,
            json!({
                "ok": false,
                "error": format!("weight must be within {MIN_PROJECT_WEIGHT}..={MAX_PROJECT_WEIGHT} (1 resets to default)")
            }),
        );
    }

    match setter(&body.project_id, body.weight) {
        Ok(()) => {
            let reset = body.weight == MIN_PROJECT_WEIGHT;
            ctrl.event_log.emit(
                "info",
                "scheduler.project_weight",
                format!(
                    "updated process-local CPU weight for {} to {} (reset={})",
                    body.project_id, body.weight, reset
                ),
                json!({
                    "projectId": body.project_id,
                    "weight": body.weight,
                    "reset": reset,
                    "scope": "process_local",
                }),
            );
            control_json(
                StatusCode::OK,
                json!({
                    "ok": true,
                    "projectId": body.project_id,
                    "weight": body.weight,
                    "reset": reset,
                    "scope": "process_local",
                }),
            )
        }
        Err(msg) => control_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": msg }),
        ),
    }
}

fn is_canonical_project_id(id: &str) -> bool {
    if id.is_empty() || id.len() > MAX_PROJECT_ID_LEN || id.trim() != id {
        return false;
    }
    let mut bytes = id.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

async fn handle_storage_put(
    state: &IngressState,
    ctrl: &ControlPlaneContext,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    let body = match read_json_body::<StoragePutRequest>(req).await {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    let bytes = if let Some(b64) = body.body_base64 {
        match BASE64_STD.decode(b64.as_bytes()) {
            Ok(b) => b,
            Err(e) => {
                return control_json(
                    StatusCode::BAD_REQUEST,
                    json!({ "ok": false, "error": format!("invalid bodyBase64: {e}") }),
                );
            }
        }
    } else if let Some(text) = body.body {
        text.into_bytes()
    } else {
        return control_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "body or bodyBase64 is required" }),
        );
    };

    if is_sql_mutable_object(&body.bucket, &body.key, &state.config) {
        match state
            .mutable_objects
            .write(
                &body.bucket,
                &body.key,
                WriteMutableObject {
                    body: Some(bytes.clone()),
                    content_type: body.content_type,
                    cache_control: body.cache_control,
                    ..WriteMutableObject::default()
                },
            )
            .await
        {
            Ok(Some(written)) => {
                let _ = state.storage.delete(&body.bucket, &body.key).await;
                ctrl.event_log.emit(
                    "debug",
                    "storage.put",
                    format!("wrote mutable object {}/{}", body.bucket, body.key),
                    json!({ "bucket": body.bucket, "key": body.key, "size": bytes.len() }),
                );
                return control_json(
                    StatusCode::OK,
                    json!({
                        "ok": true,
                        "bucket": body.bucket,
                        "key": body.key,
                        "size": bytes.len(),
                        "etag": written.etag,
                        "mutable": true,
                    }),
                );
            }
            Ok(None) => {
                return control_json(
                    StatusCode::PRECONDITION_FAILED,
                    json!({ "ok": false, "error": "precondition failed" }),
                );
            }
            Err(e) => {
                return control_json(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "ok": false, "error": e.to_string() }),
                );
            }
        }
    }

    match state
        .storage
        .put_bytes(
            &body.bucket,
            &body.key,
            &bytes,
            PutOptions {
                content_type: body.content_type,
                cache_control: body.cache_control,
                ..PutOptions::default()
            },
        )
        .await
    {
        Ok(meta) => {
            ctrl.event_log.emit(
                "debug",
                "storage.put",
                format!("wrote object {}/{}", body.bucket, body.key),
                json!({ "bucket": body.bucket, "key": body.key, "size": meta.size }),
            );
            control_json(
                StatusCode::OK,
                json!({
                    "ok": true,
                    "bucket": body.bucket,
                    "key": body.key,
                    "size": meta.size,
                    "etag": meta.etag,
                    "mutable": false,
                }),
            )
        }
        Err(e) => control_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "ok": false, "error": e.to_string() }),
        ),
    }
}

async fn handle_sql_migrate(
    state: &IngressState,
    ctrl: &ControlPlaneContext,
    req: Request<Incoming>,
) -> Response<IngressBody> {
    let body = match read_json_body::<SqlMigrateRequest>(req).await {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    if body.namespace.trim().is_empty() {
        return control_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "namespace is required" }),
        );
    }
    match state.sql.migrate(&body.namespace, body.migrations).await {
        Ok(applied) => {
            state.registry.invalidate_all();
            ctrl.event_log.emit(
                "info",
                "sql.migrated",
                format!(
                    "applied {} migration(s) to {}",
                    applied.len(),
                    body.namespace
                ),
                json!({ "namespace": body.namespace, "applied": applied }),
            );
            control_json(
                StatusCode::OK,
                json!({ "ok": true, "namespace": body.namespace, "applied": applied }),
            )
        }
        Err(e) => control_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": e.to_string() }),
        ),
    }
}

fn handle_logs(ctrl: &ControlPlaneContext, req: Request<Incoming>) -> Response<IngressBody> {
    let query = req.uri().query().unwrap_or("");
    let mut format = None::<String>;
    let mut follow = true;
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        if k == "format" {
            format = Some(v.into_owned());
        } else if k == "follow" {
            follow = v != "0" && !v.eq_ignore_ascii_case("false");
        }
    }

    let accept_sse = req
        .headers()
        .get(http::header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.contains("text/event-stream"))
        .unwrap_or(false);
    let use_sse = match format.as_deref() {
        Some("sse") => true,
        Some("ndjson") => false,
        _ => accept_sse,
    };

    let snapshot = ctrl.event_log.snapshot();
    let content_type = if use_sse {
        "text/event-stream; charset=utf-8"
    } else {
        "application/x-ndjson; charset=utf-8"
    };

    if !follow {
        let mut buf = Vec::new();
        for ev in &snapshot {
            append_encoded_log_event(&mut buf, ev, use_sse);
        }
        let mut resp = Response::builder()
            .status(StatusCode::OK)
            .body(IngressBody::from_bytes(buf))
            .unwrap();
        insert_header(resp.headers_mut(), "content-type", content_type);
        insert_header(resp.headers_mut(), "cache-control", "no-store");
        return resp;
    }

    let (tx, rx) = mpsc::channel::<Result<Vec<u8>, EngineError>>(64);
    let cancel = CancellationToken::new();
    let stream_cancel = cancel.clone();
    let shutdown = ctrl.shutdown_trigger.clone();
    let mut sub = ctrl.event_log.subscribe();

    tokio::spawn(async move {
        let mut last_seq = 0u64;
        for ev in snapshot {
            last_seq = ev.seq;
            let mut chunk = Vec::new();
            append_encoded_log_event(&mut chunk, &ev, use_sse);
            if tx.send(Ok(chunk)).await.is_err() {
                return;
            }
        }
        loop {
            tokio::select! {
                biased;
                _ = stream_cancel.cancelled() => break,
                _ = shutdown.cancelled() => break,
                res = sub.recv() => {
                    match res {
                        Ok(ev) => {
                            if ev.seq <= last_seq {
                                continue;
                            }
                            last_seq = ev.seq;
                            let mut chunk = Vec::new();
                            append_encoded_log_event(&mut chunk, &ev, use_sse);
                            if tx.send(Ok(chunk)).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });

    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .body(IngressBody::from_engine_stream(BodyStream::new(rx, cancel)))
        .unwrap();
    insert_header(resp.headers_mut(), "content-type", content_type);
    insert_header(resp.headers_mut(), "cache-control", "no-store");
    resp
}

fn handle_shutdown(ctrl: &ControlPlaneContext) -> Response<IngressBody> {
    ctrl.event_log.emit(
        "info",
        "server.shutdown",
        "graceful shutdown requested via Control Plane API",
        json!({}),
    );
    let trigger = ctrl.shutdown_trigger.clone();
    tokio::spawn(async move {
        // Yield briefly so the HTTP 200 response flushes before tearing down listeners.
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        trigger.cancel();
    });
    control_json(
        StatusCode::OK,
        json!({ "ok": true, "shuttingDown": true }),
    )
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

enum ParsedTenantTarget {
    System(SystemRole),
    Project {
        project_id: String,
        palette: String,
    },
}

fn parse_tenant_target(tenant_key: &str) -> Result<ParsedTenantTarget, String> {
    if let Some(rest) = tenant_key.strip_prefix("sys:") {
        let role_str = rest.split(':').next().unwrap_or(rest);
        let role = parse_system_role(role_str)
            .ok_or_else(|| format!("unknown system role '{role_str}' in tenantKey '{tenant_key}'"))?;
        return Ok(ParsedTenantTarget::System(role));
    }
    if let Some(rest) = tenant_key.strip_prefix("prj:") {
        let mut parts = rest.splitn(2, ':');
        let project_id = parts.next().unwrap_or("").trim().to_string();
        if project_id.is_empty() {
            return Err(format!("missing project id in tenantKey '{tenant_key}'"));
        }
        let palette = parts
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("main")
            .to_string();
        return Ok(ParsedTenantTarget::Project {
            project_id,
            palette,
        });
    }
    Err(format!(
        "tenantKey must start with 'sys:' or 'prj:' (got '{tenant_key}')"
    ))
}

pub fn parse_system_role(raw: &str) -> Option<SystemRole> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "platform" | "cabinet" => Some(SystemRole::Platform),
        "auth" => Some(SystemRole::Auth),
        "api" => Some(SystemRole::Api),
        "idp" => Some(SystemRole::Idp),
        _ => None,
    }
}

fn verify_bearer_token(headers: &HeaderMap, expected: &str) -> bool {
    let Some(raw) = headers
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let Some(token) = raw.strip_prefix("Bearer ") else {
        return false;
    };
    constant_time_eq(token.as_bytes(), expected.as_bytes())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn append_encoded_log_event(buf: &mut Vec<u8>, ev: &ControlLogEvent, use_sse: bool) {
    let json_line = serde_json::to_string(ev).unwrap_or_else(|_| "{}".to_string());
    if use_sse {
        buf.extend_from_slice(format!("id: {}\nevent: {}\ndata: {}\n\n", ev.seq, ev.category, json_line).as_bytes());
    } else {
        buf.extend_from_slice(json_line.as_bytes());
        buf.push(b'\n');
    }
}

async fn read_json_body<T: serde::de::DeserializeOwned>(
    req: Request<Incoming>,
) -> Result<T, Box<Response<IngressBody>>> {
    read_json_body_limited(req, MAX_CONTROL_BODY_BYTES).await
}

async fn read_json_body_limited<T: serde::de::DeserializeOwned>(
    req: Request<Incoming>,
    max_bytes: usize,
) -> Result<T, Box<Response<IngressBody>>> {
    let out = read_control_body_limited(req, max_bytes).await?;
    serde_json::from_slice(&out).map_err(|e| {
        Box::new(control_json(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": format!("Invalid JSON body: {e}") }),
        ))
    })
}

async fn read_control_body_limited(
    req: Request<Incoming>,
    max_bytes: usize,
) -> Result<Vec<u8>, Box<Response<IngressBody>>> {
    let mut body = req.into_body();
    let mut out = Vec::new();
    while let Some(frame_res) = body.frame().await {
        let frame = frame_res.map_err(|_| {
            Box::new(control_json(
                StatusCode::BAD_REQUEST,
                json!({ "ok": false, "error": "Failed reading request body" }),
            ))
        })?;
        if let Ok(data) = frame.into_data() {
            if out.len().saturating_add(data.len()) > max_bytes {
                return Err(Box::new(control_json(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    json!({ "ok": false, "error": "Control payload too large" }),
                )));
            }
            out.extend_from_slice(&data);
        }
    }
    Ok(out)
}

fn control_json(status: StatusCode, payload: JsonValue) -> Response<IngressBody> {
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    let mut resp = Response::builder()
        .status(status)
        .body(IngressBody::from_bytes(bytes))
        .unwrap();
    insert_header(resp.headers_mut(), "content-type", "application/json");
    insert_header(resp.headers_mut(), "cache-control", "no-store");
    resp
}

fn insert_header(headers: &mut HeaderMap, name: &str, value: &str) {
    if let (Ok(hn), Ok(hv)) = (
        HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(value),
    ) {
        headers.insert(hn, hv);
    }
}
