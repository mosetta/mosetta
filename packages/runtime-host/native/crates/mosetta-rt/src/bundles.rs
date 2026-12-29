//! Startup platform bundle auto-loading, environment secret seeding, and dynamic
//! `FactoryGate` (`IWorkerLoader`) isolate execution for standalone `mosetta-rt serve`.
//!
//! Strictly zero direct `v8` imports (operates exclusively through `Orchestrator` and `HostOps`).

use anyhow::{Context, Result, anyhow};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
pub(crate) use graph_cache::GraphCache;
use mosetta_host_api::{
    DynamicModuleInput, EngineError, GrantSpec, HostOpResponse, HttpResponseData, ModuleEntry,
    ModuleGraph,
};
use mosetta_host_ops::{EvalDynamicCall, RealHostOps};
use mosetta_ingress::{
    DeployLimitsInput, DeployModuleEntryInput, DeployModuleRequest, DynamicModuleResolver,
};
use mosetta_orchestrator::{OrchestratedInvocation, Orchestrator, TenantKey};
use mosetta_storage::{ObjectStore, ReadOptions, bytes_to_hex};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

mod graph_cache;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundleFileIntegrity {
    sha256: String,
    #[serde(default)]
    bytes: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundleManifest {
    #[serde(default)]
    files: BTreeMap<String, BundleFileIntegrity>,
    workers: Vec<BundleManifestEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundleManifestEntry {
    #[serde(default)]
    context_policy: mosetta_host_api::ContextPolicy,
    tenant_key: String,
    entry: String,
    modules: BTreeMap<String, String>,
    #[serde(default)]
    bindings: Option<Vec<String>>,
    #[serde(default)]
    db_namespace: Option<String>,
    #[serde(default)]
    default_bucket: Option<String>,
    #[serde(default)]
    sha256: Option<BTreeMap<String, String>>,
}

/// Configurable limits applied exclusively to trusted `sys:api` (e.g. `build-broker` calls).
#[derive(Debug, Clone, Copy)]
pub struct ApiBundleLimits {
    pub wall_timeout_ms: u64,
    pub max_response_bytes: usize,
}

impl Default for ApiBundleLimits {
    fn default() -> Self {
        Self {
            wall_timeout_ms: 600_000,
            max_response_bytes: 64 * 1024 * 1024,
        }
    }
}

fn verify_file_integrity(
    rel_path: &str,
    content: &[u8],
    manifest_files: &BTreeMap<String, BundleFileIntegrity>,
    entry_sha256: Option<&BTreeMap<String, String>>,
    spec: &str,
) -> Result<()> {
    let expected = manifest_files
        .get(rel_path)
        .map(|f| (f.sha256.as_str(), f.bytes))
        .or_else(|| {
            entry_sha256
                .and_then(|m| m.get(spec).or_else(|| m.get(rel_path)))
                .map(|s| (s.as_str(), None))
        });

    if let Some((expected_hex, expected_bytes)) = expected {
        if let Some(exp_len) = expected_bytes
            && content.len() as u64 != exp_len
        {
            return Err(anyhow!(
                "bundle size mismatch for '{rel_path}': expected {exp_len} bytes, got {}",
                content.len()
            ));
        }
        let actual_hex = bytes_to_hex(&Sha256::digest(content));
        if !actual_hex.eq_ignore_ascii_case(expected_hex) {
            return Err(anyhow!(
                "bundle SHA-256 mismatch for '{rel_path}': expected {expected_hex}, got {actual_hex}"
            ));
        }
    }
    Ok(())
}

fn limits_for_tenant(tenant_key: &str, api_limits: ApiBundleLimits) -> Option<DeployLimitsInput> {
    if tenant_key == "sys:api" {
        Some(DeployLimitsInput {
            cpu_time_ms: None,
            wall_time_ms: Some(api_limits.wall_timeout_ms),
            memory_mb: None,
            max_subrequests: None,
            max_response_bytes: Some(api_limits.max_response_bytes),
        })
    } else {
        None
    }
}

fn default_bindings_for_tenant(tenant_key: &str) -> Vec<String> {
    if tenant_key == "sys:platform" || tenant_key == "sys:api" || tenant_key == "prj:*:main" {
        vec![
            "DATABASE".into(),
            "STORE".into(),
            "SECRETS".into(),
            "INVOKE".into(),
            "LOADER".into(),
        ]
    } else {
        vec![
            "DATABASE".into(),
            "STORE".into(),
            "SECRETS".into(),
            "INVOKE".into(),
        ]
    }
}

/// Load platform bundles from `bundles_dir` (`bundles-manifest.json`, `manifest.json`, or
/// convention files `{platform,api,auth,idp,site}.mjs`) and optionally from the `code` bucket into
/// `DynamicModuleResolver` before listeners start accepting traffic.
///
/// When `require_core_bundles` is `true` (stage/prod profile), startup fails fast unless all three
/// core platform roles (`sys:platform`, `sys:api`, `sys:auth`) are loaded and verified.
#[allow(clippy::too_many_arguments)]
pub async fn load_startup_bundles(
    bundles_dir: Option<&Path>,
    resolver: &DynamicModuleResolver,
    storage: &ObjectStore,
    code_bucket: &str,
    load_from_code: bool,
    dev_idp_enabled: bool,
    require_core_bundles: bool,
    api_limits: ApiBundleLimits,
) -> Result<usize> {
    let mut batch = resolver.begin_deploy_batch();
    let mut loaded = 0usize;

    if let Some(dir) = bundles_dir
        && dir.is_dir()
    {
        let primary_manifest = dir.join("bundles-manifest.json");
        let fallback_manifest = dir.join("manifest.json");
        let manifest_path = if primary_manifest.is_file() {
            Some(primary_manifest)
        } else if fallback_manifest.is_file() {
            Some(fallback_manifest)
        } else {
            None
        };

        if let Some(manifest_path) = manifest_path {
            let raw = std::fs::read_to_string(&manifest_path)
                .with_context(|| format!("read bundle manifest {}", manifest_path.display()))?;
            let manifest: BundleManifest = serde_json::from_str(&raw)
                .with_context(|| format!("parse bundle manifest {}", manifest_path.display()))?;
            for entry in manifest.workers {
                if entry.tenant_key == "sys:idp" && !dev_idp_enabled {
                    continue;
                }
                let mut modules = BTreeMap::new();
                for (spec, rel_path) in entry.modules {
                    let full_path = dir.join(&rel_path);
                    let src = std::fs::read_to_string(&full_path).with_context(|| {
                        format!(
                            "read bundle module '{}' ({}) for {}",
                            spec,
                            full_path.display(),
                            entry.tenant_key
                        )
                    })?;
                    verify_file_integrity(
                        &rel_path,
                        src.as_bytes(),
                        &manifest.files,
                        entry.sha256.as_ref(),
                        &spec,
                    )?;
                    modules.insert(spec, DeployModuleEntryInput::Source(src));
                }
                let bindings = entry
                    .bindings
                    .or_else(|| Some(default_bindings_for_tenant(&entry.tenant_key)));
                let limits = limits_for_tenant(&entry.tenant_key, api_limits);
                batch
                    .deploy(DeployModuleRequest {
                        context_policy: entry.context_policy,
                        tenant_key: entry.tenant_key.clone(),
                        entry: entry.entry,
                        version: Some(1),
                        modules,
                        bindings,
                        db_namespace: entry.db_namespace,
                        default_bucket: entry.default_bucket,
                        limits,
                    })
                    .map_err(|e| anyhow!("failed deploying startup bundle {}: {e}", entry.tenant_key))?;
                loaded += 1;
            }
        } else {
            let conventions: &[(&str, &str, &str)] = &[
                ("platform.mjs", "sys:platform", "platform.mjs"),
                ("api.mjs", "sys:api", "api.mjs"),
                ("auth.mjs", "sys:auth", "auth.mjs"),
                ("idp.mjs", "sys:idp", "idp.mjs"),
                ("site.mjs", "prj:*:main", "site.mjs"),
            ];
            for (file_name, tenant_key, entry_spec) in conventions {
                if *tenant_key == "sys:idp" && !dev_idp_enabled {
                    continue;
                }
                let full_path = dir.join(file_name);
                if !full_path.is_file() {
                    continue;
                }
                let src = std::fs::read_to_string(&full_path)
                    .with_context(|| format!("read startup bundle {}", full_path.display()))?;
                let mut modules = BTreeMap::new();
                modules.insert((*entry_spec).to_string(), DeployModuleEntryInput::Source(src));
                batch
                    .deploy(DeployModuleRequest {
                        context_policy: Default::default(),
                        tenant_key: (*tenant_key).to_string(),
                        entry: (*entry_spec).to_string(),
                        version: Some(1),
                        modules,
                        bindings: Some(default_bindings_for_tenant(tenant_key)),
                        db_namespace: None,
                        default_bucket: None,
                        limits: limits_for_tenant(tenant_key, api_limits),
                    })
                    .map_err(|e| anyhow!("failed deploying startup bundle {tenant_key}: {e}"))?;
                loaded += 1;
            }
        }
    }

    if load_from_code {
        let code_roles: &[(&str, &str, &str)] = &[
            ("projects/platform/rt-bundles/platform.mjs", "sys:platform", "platform.mjs"),
            ("projects/platform/rt-bundles/api.mjs", "sys:api", "api.mjs"),
            ("projects/platform/rt-bundles/auth.mjs", "sys:auth", "auth.mjs"),
            ("projects/platform/rt-bundles/site.mjs", "prj:*:main", "site.mjs"),
        ];
        for (key, tenant_key, entry_spec) in code_roles {
            if batch.has_worker(tenant_key) {
                continue;
            }
            if let Ok(stream) = storage
                .get_stream(code_bucket, key, ReadOptions::default())
                .await
                && let Ok(bytes) = stream.collect_bytes().await
                && let Ok(src) = String::from_utf8(bytes)
            {
                let mut modules = BTreeMap::new();
                modules.insert((*entry_spec).to_string(), DeployModuleEntryInput::Source(src));
                batch
                    .deploy(DeployModuleRequest {
                        context_policy: Default::default(),
                        tenant_key: (*tenant_key).to_string(),
                        entry: (*entry_spec).to_string(),
                        version: Some(1),
                        modules,
                        bindings: Some(default_bindings_for_tenant(tenant_key)),
                        db_namespace: None,
                        default_bucket: None,
                        limits: limits_for_tenant(tenant_key, api_limits),
                    })
                    .map_err(|e| anyhow!("failed deploying code-bucket bundle {tenant_key}: {e}"))?;
                loaded += 1;
            }
        }
    }

    if require_core_bundles {
        let missing: Vec<&str> = ["sys:platform", "sys:api", "sys:auth"]
            .into_iter()
            .filter(|role| !batch.has_worker(role))
            .collect();
        if !missing.is_empty() {
            return Err(anyhow!(
                "missing required startup bundles for stage/prod profile: {} (set --bundles-dir with verified bundles-manifest.json or use --profile dev)",
                missing.join(", ")
            ));
        }
    }

    batch
        .commit()
        .map_err(|e| anyhow!("failed committing startup bundles: {e}"))?;

    Ok(loaded)
}

fn env_var(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Seed system role secrets (`sys:platform`, `sys:auth`, `sys:api`, `sys:idp`) from process
/// environment variables so standalone `mosetta-rt serve` runs real production bundles with
/// zero external bootstrap process. Never logs secret values.
#[allow(clippy::too_many_arguments)]
pub fn seed_system_secrets_from_env(
    host_ops: &RealHostOps,
    platform_domain: &str,
    projects_domain: &str,
    code_bucket: &str,
    code_private_bucket: &str,
    cdn_bucket: &str,
    projects_bucket: &str,
) {
    let scheme = env_var("PUBLIC_SCHEME")
        .filter(|s| s == "http" || s == "https")
        .unwrap_or_else(|| "https".to_string());
    let auth_origin = env_var("IDENTITY_ISSUER")
        .or_else(|| env_var("AUTH_ORIGIN"))
        .unwrap_or_else(|| format!("{scheme}://auth.{platform_domain}"));
    let api_origin = env_var("API_ORIGIN")
        .unwrap_or_else(|| format!("{scheme}://api.{platform_domain}"));
    let cabinet_origin = env_var("CABINET_ORIGIN")
        .or_else(|| env_var("PLATFORM_ORIGIN"))
        .unwrap_or_else(|| format!("{scheme}://platform.{platform_domain}"));
    let code_origin = env_var("CODE_PUBLIC_ORIGIN")
        .or_else(|| env_var("CODE_ORIGIN"))
        .unwrap_or_else(|| format!("{scheme}://code.{platform_domain}"));
    let cdn_origin = env_var("CDN_PUBLIC_ORIGIN")
        .unwrap_or_else(|| format!("{scheme}://cdn.{platform_domain}"));
    let s3_origin = env_var("S3_PUBLIC_ENDPOINT")
        .or_else(|| env_var("S3_PUBLIC_ORIGIN"))
        .unwrap_or_else(|| format!("{scheme}://s3.{platform_domain}"));
    let internal_secret = env_var("IDENTITY_INTERNAL_SECRET")
        .or_else(|| env_var("PLATFORM_INTERNAL_SECRET"));
    let secrets_key = env_var("SECRETS_KEY").or_else(|| env_var("SECRETS_KEK"));

    let roles = ["sys:platform", "sys:auth", "sys:api", "sys:idp"];
    let set_all = |name: &str, value: &str| {
        for role in roles {
            host_ops.set_secret(role, name, value);
        }
    };

    set_all("PUBLIC_SCHEME", &scheme);
    set_all("PLATFORM_DOMAIN", platform_domain);
    set_all("PROJECTS_DOMAIN", projects_domain);
    set_all("IDENTITY_ISSUER", &auth_origin);
    set_all("AUTH_ORIGIN", &auth_origin);
    set_all("API_ORIGIN", &api_origin);
    set_all("PLATFORM_ORIGIN", &cabinet_origin);
    set_all("CABINET_ORIGIN", &cabinet_origin);
    set_all("CODE_ORIGIN", &code_origin);
    set_all("CODE_PUBLIC_ORIGIN", &code_origin);
    set_all("CDN_PUBLIC_ORIGIN", &cdn_origin);
    set_all("S3_PUBLIC_ORIGIN", &s3_origin);
    set_all("S3_PUBLIC_ENDPOINT", &s3_origin);
    set_all("S3_BUCKET_CODE", code_bucket);
    set_all("S3_BUCKET_CODE_PRIVATE", code_private_bucket);
    set_all("S3_BUCKET_CDN", cdn_bucket);
    set_all("S3_BUCKET_PROJECTS", projects_bucket);

    if let Some(ref v) = internal_secret {
        set_all("IDENTITY_INTERNAL_SECRET", v);
        set_all("PLATFORM_INTERNAL_SECRET", v);
    }
    if let Some(ref v) = secrets_key {
        set_all("SECRETS_KEY", v);
        set_all("SECRETS_KEK", v);
    }

    // Only the platform host produces site traces and verifies beacon tokens.
    // The other system roles have no need for the collector credential.
    for key in ["TELEMETRY_INGEST_URL", "TELEMETRY_INGEST_SECRET"] {
        if let Some(value) = env_var(key) {
            host_ops.set_secret("sys:platform", key, &value);
        }
    }

    let passthrough_vars = [
        "IDENTITY_AUDIENCE",
        "IDENTITY_SIGNING_KEYS",
        "IDENTITY_ACTIVE_KID",
        "AUTHORIZATION_TTL_MS",
        "INVITATION_TTL_SECONDS",
        "OIDC_ISSUER",
        "OIDC_CLIENT_ID",
        "OIDC_CLIENT_SECRET",
        "OIDC_CLIENT_AUTH",
        "OIDC_IDENTITY_ADAPTER",
        "OIDC_SIGN_IN_ALLOWLIST",
        "WORKOS_API_KEY",
        "LONG_SESSION_SUBJECTS",
        "E2E_SIGN_IN_SECRET",
        "E2E_SIGN_IN_ALLOWLIST",
        "DEV_IDP_ENABLED",
        "DEV_IDP_ORIGIN",
        "DEV_IDP_PRIVATE_JWK",
        "ALLOW_INSECURE_ENDPOINTS",
        "ALLOWED_IPS",
        "CABINET_PROJECT",
        "CABINET_SITE",
        "LANDING_SITE",
        "EDIT_PAGES",
        "PREVIEW_SIGNING_KEY",
        "COOKIE_SIGNING_KEY",
        "NEWCOMER_PROJECT_LIMIT",
        "ROOT_SOURCE_MODE",
        "ROOT_PROJECT_TEMPLATE",
        "DEFAULT_SERVICES",
        "PLATFORM_PROVIDERS",
        "API_PROVIDERS",
        "PUBLISH_TARGETS",
        "S3_INTERNAL_ENDPOINT",
        "S3_ACCESS_KEY_ID",
        "S3_SECRET_ACCESS_KEY",
        "S3_REGION",
        "MOSETTA_OPERATOR_TOKEN",
        "OPERATOR_PERMISSION",
        "BUILDER_URL",
        "MOSETTA_BUILDER_TOKEN",
        "BUILDER_VERSION",
        "NPM_REGISTRY",
        "PALETTE_FRAMEWORK_VERSION",
        "SOURCE_MAP_TOKEN",
        "TELEMETRY_TOKEN_SECRET",
        "GITHUB_APP_ID",
        "GITHUB_APP_PRIVATE_KEY",
        "SCREENSHOT_SERVICE_URL",
        "SCREENSHOT_SERVICE_TOKEN",
        "MOSETTA_NODE_ID",
        "VPS_NODE_ID",
    ];
    for var_name in passthrough_vars {
        if let Some(val) = env_var(var_name) {
            set_all(var_name, &val);
        }
    }
}

/// Wire the native dynamic sub-isolate executor (`FactoryGate` `IWorkerLoader`) into `RealHostOps`,
/// backed by a bounded content-addressed `ModuleGraph` cache and the shared `Orchestrator`.
pub fn wire_eval_dynamic_handler(
    host_ops: &RealHostOps,
    orchestrator: Arc<Orchestrator>,
    resolver: Arc<DynamicModuleResolver>,
) -> Arc<GraphCache> {
    let cache_handle = Arc::new(GraphCache::default());
    let graph_cache = cache_handle.clone();
    host_ops.set_eval_dynamic_handler(Arc::new(move |call: EvalDynamicCall| {
        let resolver = resolver.clone();
        let orch = orchestrator.clone();
        let cache = graph_cache.clone();
        Box::pin(async move {
            let worker_name = call.worker_name.trim().to_string();
            if worker_name.is_empty() {
                return Err(EngineError::HostOpError(
                    "EvalDynamic requires non-empty workerName".into(),
                ));
            }

            let project_id = call
                .project_id
                .filter(|s| !s.trim().is_empty())
                .or_else(|| call.parent.quota.clone())
                .unwrap_or_else(|| derive_project_id_from_worker_name(&worker_name));
            let issued_owner = call.owner_project_id.as_deref();
            let owner = issued_owner.unwrap_or(&project_id).to_owned();
            // A palette DB and the project that owns it have distinct identifiers.
            let limits = resolver.project_limits(&owner, call.context_policy);
            if let Some(ns) = &call.db_namespace
                && (ns.is_empty() || ns != &format!("app_{project_id}"))
            {
                return Err(EngineError::CapabilityRevoked {
                    reason: "invalid database scope".into(),
                });
            }
            // A warm hit must be for the loader's current site, database and static environment.
            let mut key = Sha256::new();
            for part in [
                &*owner,
                &project_id,
                &worker_name,
                &call.entry,
                call.static_env_json.as_deref().unwrap_or_default(),
            ] {
                key.update(part.len().to_le_bytes());
                key.update(part.as_bytes());
            }
            let graph_key = bytes_to_hex(&key.finalize());
            let graph = if let Some(raw_modules) = call.modules {
                let mut modules = BTreeMap::new();
                for (spec, input) in raw_modules {
                    let entry = match input {
                        DynamicModuleInput::Esm { source } => ModuleEntry::esm(source),
                        DynamicModuleInput::Wasm { bytes_base64 } => {
                            let bytes = BASE64_STD.decode(bytes_base64.as_bytes()).map_err(|e| {
                                EngineError::HostOpError(format!(
                                    "invalid base64 wasm module '{spec}': {e}"
                                ))
                            })?;
                            ModuleEntry::wasm(bytes)
                        }
                    };
                    modules.insert(spec, entry);
                }
                if modules.is_empty() {
                    return Err(EngineError::HostOpError(
                        "EvalDynamic modules map must not be empty".into(),
                    ));
                }
                // A replacement under the same loader name must retire the previous
                // cache scope. Hash only on the cold path, including the entry point.
                let mut hash = Sha256::new();
                hash.update(graph_key.as_bytes());
                for (name, module) in &modules {
                    hash.update([module.format as u8]);
                    hash.update(name.len().to_le_bytes());
                    hash.update(name.as_bytes());
                    hash.update(module.source.len().to_le_bytes());
                    hash.update(&module.source);
                }
                let version = u64::from_le_bytes(hash.finalize()[..8].try_into().unwrap());
                let mut g = ModuleGraph::multi_esm(worker_name.clone(), version, call.entry, modules);
                g.share_js_sources();
                let arc = Arc::new(g);
                if let Some(previous) = cache.put(&owner, graph_key, arc.clone()) {
                    orch.retire_loader_version(&owner, &worker_name, previous);
                }
                arc
            } else if let Some(cached) = cache.get(&owner, &graph_key) {
                cached
            } else {
                return Ok(HostOpResponse::Json(json!({ "cacheMiss": true })));
            };

            // Capabilities are issued anew for every load, including graph-cache hits.
            let mut allowed_bindings = vec!["INVOKE".to_owned()];
            allowed_bindings.extend(
                call.invoke_targets
                    .into_iter()
                    .map(|target| format!("INVOKE:{target}")),
            );
            if call.db_namespace.is_some() {
                allowed_bindings.push(
                    if call.db_read_only {
                        "DATABASE_READ"
                    } else {
                        "DATABASE"
                    }
                    .into(),
                );
            }
            if call.db_namespace.is_some() || call.parent.quota.is_some() {
                allowed_bindings.push("CACHE".into());
            }
            let db_namespace = call
                .db_namespace
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("app_{project_id}"));

            // A palette's database ID is not its site's admission account.
            let tenant = TenantKey::project(owner, worker_name.clone(), graph.version);

            let grant_spec = GrantSpec {
                invocation_id: String::new(),
                project_id,
                db_namespace,
                default_bucket: "code".to_string(),
                max_subrequests: limits.max_subrequests,
                allow_outbound_fetch: call.allow_outbound_fetch,
                allowed_bindings,
            };

            let delegations = call
                .props_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
                .and_then(|props| {
                    props.get("bindings")?.as_object().map(|bindings| {
                        bindings
                            .iter()
                            .filter_map(|(key, value)| {
                                value.get("__mosettaCap")?;
                                // Only the host's registered action fetcher can bind a
                                // collector. A quota fallback is not proof of ownership.
                                if value["service"] == "CallerOutbound"
                                    && value["props"]["binding"]["palette"] == "@mosetta/telemetry"
                                    && (call.issuer != "sys:platform"
                                        || key != "CALLER_OUTBOUND"
                                        || issued_owner.is_none()
                                        || value["props"]["binding"]["projectId"].as_str() != issued_owner)
                                {
                                    return None;
                                }
                                Some(value.clone())
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .unwrap_or_default();
            let mut inv = OrchestratedInvocation::new(tenant, graph, call.request)
                .with_grant_spec(grant_spec)
                .with_limits(limits)
                .with_parent(call.parent)
                .with_static_env_json(call.static_env_json)
                .with_props_json(call.props_json);
            inv.delegations = delegations.into();

            let out = orch
                .invoke(inv)
                .await
                .map_err(|e| EngineError::HostOpError(e.to_string()))?;
            let grant = out.grant.clone();
            let (head, body) = out.into_buffered_response().await?;
            let response = HttpResponseData {
                status: head.status,
                headers: head.headers,
                body,
            };
            Ok(match grant.returned_events() {
                Some(events) => HostOpResponse::Loaded { response, events: events.to_owned() },
                None => HostOpResponse::Http(response),
            })
        })
    }));
    cache_handle
}

fn derive_project_id_from_worker_name(worker_name: &str) -> String {
    if let Some(rest) = worker_name.strip_prefix("prj:")
        && let Some(pid) = rest.split(':').next()
        && !pid.is_empty()
    {
        return pid.to_string();
    }
    "dynamic".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use mosetta_ingress::ModuleResolver;
    use mosetta_storage::{ObjectStore, ObjectStoreConfig, PutOptions};
    use std::time::Instant;
    use tempfile::TempDir;

    fn write_synthetic_manifest(dir: &Path, count: usize) -> Vec<(String, String)> {
        let workers_dir = dir.join("workers");
        std::fs::create_dir_all(&workers_dir).unwrap();
        let mut files = serde_json::Map::new();
        let mut workers = Vec::with_capacity(count);
        let mut pairs = Vec::with_capacity(count);

        for i in 0..count {
            let tenant_key = match i {
                0 => "sys:platform".to_string(),
                1 => "sys:api".to_string(),
                2 => "sys:auth".to_string(),
                _ => format!("prj:p{i:05}:main"),
            };
            let rel_path = format!("workers/w{i:05}.mjs");
            let code = format!(
                "export default {{ fetch() {{ return new Response(\"ok-{i}\"); }} }};\n"
            );
            std::fs::write(dir.join(&rel_path), code.as_bytes()).unwrap();
            let sha = bytes_to_hex(&Sha256::digest(code.as_bytes()));
            files.insert(
                rel_path.clone(),
                json!({ "sha256": sha, "bytes": code.len() }),
            );
            workers.push(json!({
                "tenantKey": tenant_key,
                "entry": "index.mjs",
                "modules": { "index.mjs": rel_path },
            }));
            pairs.push((tenant_key, code));
        }

        let manifest = json!({
            "files": files,
            "workers": workers,
        });
        std::fs::write(
            dir.join("bundles-manifest.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        pairs
    }

    fn deploy_pairs_sequentially(
        resolver: &DynamicModuleResolver,
        pairs: &[(String, String)],
        api_limits: ApiBundleLimits,
    ) {
        for (tenant_key, code) in pairs {
            let mut modules = BTreeMap::new();
            modules.insert(
                "index.mjs".to_string(),
                DeployModuleEntryInput::Source(code.clone()),
            );
            resolver
                .deploy(DeployModuleRequest {
                    context_policy: Default::default(),
                    tenant_key: tenant_key.clone(),
                    entry: "index.mjs".to_string(),
                    version: Some(1),
                    modules,
                    bindings: Some(default_bindings_for_tenant(tenant_key)),
                    db_namespace: None,
                    default_bucket: None,
                    limits: limits_for_tenant(tenant_key, api_limits),
                })
                .unwrap();
        }
    }

    #[tokio::test]
    async fn startup_bundles_matches_sequential_revision_10_1000_and_loads_10000() {
        let api_limits = ApiBundleLimits::default();
        for count in [10usize, 1000] {
            let temp = TempDir::new().unwrap();
            let bundles_dir = temp.path().join("bundles");
            std::fs::create_dir_all(&bundles_dir).unwrap();
            let pairs = write_synthetic_manifest(&bundles_dir, count);
            let storage =
                ObjectStore::open(ObjectStoreConfig::new(temp.path().join("storage"))).unwrap();

            let resolver = DynamicModuleResolver::new();
            let start = Instant::now();
            let loaded = load_startup_bundles(
                Some(&bundles_dir),
                &resolver,
                &storage,
                "code",
                false,
                false,
                true,
                api_limits,
            )
            .await
            .unwrap();
            let elapsed = start.elapsed();

            let seq = DynamicModuleResolver::new();
            deploy_pairs_sequentially(&seq, &pairs, api_limits);

            assert_eq!(loaded, count);
            assert_eq!(resolver.list().len(), count);
            let rev = resolver.routing_revision().unwrap();
            assert_eq!(rev, seq.routing_revision().unwrap());
            eprintln!(
                "[BUNDLES] count={count} after_ms={:.3} revision={rev}",
                elapsed.as_secs_f64() * 1000.0
            );
        }

        // 10_000 synthetic local bundles (post-fix only)
        let count = 10_000usize;
        let temp = TempDir::new().unwrap();
        let bundles_dir = temp.path().join("bundles");
        std::fs::create_dir_all(&bundles_dir).unwrap();
        let _ = write_synthetic_manifest(&bundles_dir, count);
        let storage =
            ObjectStore::open(ObjectStoreConfig::new(temp.path().join("storage"))).unwrap();
        let resolver = DynamicModuleResolver::new();

        let start = Instant::now();
        let loaded = load_startup_bundles(
            Some(&bundles_dir),
            &resolver,
            &storage,
            "code",
            false,
            false,
            true,
            api_limits,
        )
        .await
        .unwrap();
        let elapsed = start.elapsed();

        assert_eq!(loaded, count);
        assert_eq!(resolver.list().len(), count);
        let rev = resolver.routing_revision().unwrap();
        assert_eq!(rev.len(), 64);
        assert!(resolver.resolve_by_worker_name("sys:platform").is_some());
        assert!(resolver.resolve_by_worker_name("prj:p09999:main").is_some());
        eprintln!(
            "[BUNDLES] count={count} after_ms={:.3} revision={rev}",
            elapsed.as_secs_f64() * 1000.0
        );
    }

    #[tokio::test]
    async fn startup_bundles_fails_closed_on_integrity_missing_file_bad_entry_and_missing_core() {
        let api_limits = ApiBundleLimits::default();

        // 1. SHA-256 mismatch mid-manifest leaves resolver empty.
        {
            let temp = TempDir::new().unwrap();
            let bundles_dir = temp.path().join("bundles");
            std::fs::create_dir_all(&bundles_dir).unwrap();
            write_synthetic_manifest(&bundles_dir, 10);
            std::fs::write(bundles_dir.join("workers/w00005.mjs"), "tampered").unwrap();
            let storage =
                ObjectStore::open(ObjectStoreConfig::new(temp.path().join("storage"))).unwrap();
            let resolver = DynamicModuleResolver::new();

            let err = load_startup_bundles(
                Some(&bundles_dir),
                &resolver,
                &storage,
                "code",
                false,
                false,
                true,
                api_limits,
            )
            .await
            .unwrap_err();
            assert!(err.to_string().contains("mismatch"));
            assert_eq!(resolver.routing_revision(), None);
            assert!(resolver.list().is_empty());
        }

        // 2. Missing file mid-manifest leaves resolver empty.
        {
            let temp = TempDir::new().unwrap();
            let bundles_dir = temp.path().join("bundles");
            std::fs::create_dir_all(&bundles_dir).unwrap();
            write_synthetic_manifest(&bundles_dir, 10);
            std::fs::remove_file(bundles_dir.join("workers/w00006.mjs")).unwrap();
            let storage =
                ObjectStore::open(ObjectStoreConfig::new(temp.path().join("storage"))).unwrap();
            let resolver = DynamicModuleResolver::new();

            assert!(
                load_startup_bundles(
                    Some(&bundles_dir),
                    &resolver,
                    &storage,
                    "code",
                    false,
                    false,
                    true,
                    api_limits,
                )
                .await
                .is_err()
            );
            assert_eq!(resolver.routing_revision(), None);
            assert!(resolver.list().is_empty());
        }

        // 3. Invalid worker entry mid-manifest leaves resolver empty.
        {
            let temp = TempDir::new().unwrap();
            let bundles_dir = temp.path().join("bundles");
            std::fs::create_dir_all(&bundles_dir).unwrap();
            std::fs::write(bundles_dir.join("ok.mjs"), "export default 1;").unwrap();
            let manifest = json!({
                "workers": [
                    { "tenantKey": "sys:platform", "entry": "index.mjs", "modules": { "index.mjs": "ok.mjs" } },
                    { "tenantKey": "prj:bad:main", "entry": "missing.mjs", "modules": { "index.mjs": "ok.mjs" } }
                ]
            });
            std::fs::write(
                bundles_dir.join("bundles-manifest.json"),
                serde_json::to_vec(&manifest).unwrap(),
            )
            .unwrap();
            let storage =
                ObjectStore::open(ObjectStoreConfig::new(temp.path().join("storage"))).unwrap();
            let resolver = DynamicModuleResolver::new();

            assert!(
                load_startup_bundles(
                    Some(&bundles_dir),
                    &resolver,
                    &storage,
                    "code",
                    false,
                    false,
                    false,
                    api_limits,
                )
                .await
                .is_err()
            );
            assert_eq!(resolver.routing_revision(), None);
            assert!(resolver.list().is_empty());
        }

        // 4. Missing required core bundle leaves resolver empty (no partial commit).
        {
            let temp = TempDir::new().unwrap();
            let bundles_dir = temp.path().join("bundles");
            std::fs::create_dir_all(&bundles_dir).unwrap();
            std::fs::write(bundles_dir.join("platform.mjs"), "export default 'p';").unwrap();
            std::fs::write(bundles_dir.join("api.mjs"), "export default 'a';").unwrap();
            let storage =
                ObjectStore::open(ObjectStoreConfig::new(temp.path().join("storage"))).unwrap();
            let resolver = DynamicModuleResolver::new();

            let err = load_startup_bundles(
                Some(&bundles_dir),
                &resolver,
                &storage,
                "code",
                false,
                false,
                true,
                api_limits,
            )
            .await
            .unwrap_err();
            assert!(err.to_string().contains("sys:auth"));
            assert_eq!(resolver.routing_revision(), None);
            assert!(resolver.list().is_empty());
        }
    }

    #[tokio::test]
    async fn startup_bundles_code_bucket_fallback_is_send_and_matches_sequential_revision() {
        let temp = TempDir::new().unwrap();
        let bundles_dir = temp.path().join("bundles");
        std::fs::create_dir_all(&bundles_dir).unwrap();
        std::fs::write(bundles_dir.join("platform.mjs"), "export default 'disk-platform';")
            .unwrap();
        std::fs::write(bundles_dir.join("api.mjs"), "export default 'disk-api';").unwrap();

        let storage = Arc::new(
            ObjectStore::open(ObjectStoreConfig::new(temp.path().join("storage"))).unwrap(),
        );
        // Put a different platform.mjs (must NOT overwrite disk platform) and missing auth.mjs.
        storage
            .put_bytes(
                "code",
                "projects/platform/rt-bundles/platform.mjs",
                b"export default 'bucket-platform-should-skip';",
                PutOptions::default(),
            )
            .await
            .unwrap();
        storage
            .put_bytes(
                "code",
                "projects/platform/rt-bundles/auth.mjs",
                b"export default 'bucket-auth';",
                PutOptions::default(),
            )
            .await
            .unwrap();

        let resolver = DynamicModuleResolver::new();
        let api_limits = ApiBundleLimits::default();

        // Spawn onto tokio to statically verify Send across .await (no non-Send lock held).
        let dir_owned = bundles_dir.clone();
        let res_clone = resolver.clone();
        let store_clone = storage.clone();
        let loaded = tokio::spawn(async move {
            load_startup_bundles(
                Some(&dir_owned),
                &res_clone,
                &store_clone,
                "code",
                true,
                false,
                true,
                api_limits,
            )
            .await
        })
        .await
        .unwrap()
        .unwrap();

        assert_eq!(loaded, 3);
        let platform_mod = resolver.resolve_by_worker_name("sys:platform").unwrap();
        assert_eq!(
            platform_mod.module.modules["platform.mjs"]
                .source_utf8()
                .unwrap(),
            "export default 'disk-platform';"
        );

        let seq = DynamicModuleResolver::new();
        for (tk, entry, code) in [
            ("sys:platform", "platform.mjs", "export default 'disk-platform';"),
            ("sys:api", "api.mjs", "export default 'disk-api';"),
            ("sys:auth", "auth.mjs", "export default 'bucket-auth';"),
        ] {
            let mut modules = BTreeMap::new();
            modules.insert(
                entry.to_string(),
                DeployModuleEntryInput::Source(code.to_string()),
            );
            seq.deploy(DeployModuleRequest {
                context_policy: Default::default(),
                tenant_key: tk.to_string(),
                entry: entry.to_string(),
                version: Some(1),
                modules,
                bindings: Some(default_bindings_for_tenant(tk)),
                db_namespace: None,
                default_bucket: None,
                limits: limits_for_tenant(tk, api_limits),
            })
            .unwrap();
        }
        assert_eq!(resolver.routing_revision(), seq.routing_revision());
    }
}
