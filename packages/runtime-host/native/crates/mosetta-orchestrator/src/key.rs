use serde::{Deserialize, Serialize};
use std::fmt;

/// Scheduling class separating trusted platform system bundles from tenant projects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PoolClass {
    /// Trusted platform roles (`sys:*`: platform, auth, api, idp, docs).
    System,
    /// User/tenant project bundles (`prj:*`).
    Project,
}

impl PoolClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::System => "sys",
            Self::Project => "prj",
        }
    }
}

/// Canonical routing & LRU key for a module invocation (`sys:*` or `prj:<id>:<palette>@<ver>`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct TenantKey {
    pub pool: PoolClass,
    pub project_id: String,
    pub palette: String,
    pub version: u64,
}

impl TenantKey {
    pub fn system(role: impl Into<String>, version: u64) -> Self {
        let role = role.into();
        Self {
            pool: PoolClass::System,
            project_id: format!("sys:{role}"),
            palette: role,
            version,
        }
    }

    pub fn project(
        project_id: impl Into<String>,
        palette: impl Into<String>,
        version: u64,
    ) -> Self {
        Self {
            pool: PoolClass::Project,
            project_id: project_id.into(),
            palette: palette.into(),
            version,
        }
    }

    /// Stable module identifier passed to `JsEngine::evict_module` and affinity hashing.
    pub fn module_id(&self) -> String {
        match self.pool {
            PoolClass::System => format!("sys:{}", self.palette),
            PoolClass::Project => format!("prj:{}:{}", self.project_id, self.palette),
        }
    }

    /// Canonical display key (`sys:<role>@<ver>` or `prj:<id>:<palette>@<ver>`).
    pub fn canonical_key(&self) -> String {
        format!("{}@{}", self.module_id(), self.version)
    }

    /// Quota partition key for fair per-project admission.
    pub fn quota_key(&self) -> &str {
        &self.project_id
    }
}

impl fmt::Display for TenantKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.canonical_key())
    }
}
