use crate::EngineError;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

/// Serializable descriptor of the capabilities granted to a single invocation.
///
/// Designed to cross a process boundary (IPC) without raw pointers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrantSpec {
    pub invocation_id: String,
    pub project_id: String,
    pub db_namespace: String,
    pub default_bucket: String,
    pub max_subrequests: u32,
    pub allow_outbound_fetch: bool,
    pub allowed_bindings: Vec<String>,
}

impl Default for GrantSpec {
    fn default() -> Self {
        Self {
            invocation_id: "inv-default".to_string(),
            project_id: "default".to_string(),
            db_namespace: "app_default".to_string(),
            default_bucket: "code".to_string(),
            max_subrequests: 50,
            allow_outbound_fetch: true,
            allowed_bindings: vec![
                "DATABASE".to_string(),
                "STORE".to_string(),
                "SECRETS".to_string(),
                "INVOKE".to_string(),
            ],
        }
    }
}

/// Live per-invocation capability handle with atomic revocation and subrequest accounting.
///
/// Held for the duration of the request, streaming response body, and `ctx.waitUntil` tasks,
/// then atomically revoked on completion, client cancellation, or error.
#[derive(Debug)]
pub struct InvocationGrant {
    spec: GrantSpec,
    active: AtomicBool,
    subrequests_used: AtomicU32,
    revoked_reason: RwLock<Option<String>>,
}

impl InvocationGrant {
    pub fn new(spec: GrantSpec) -> Arc<Self> {
        Arc::new(Self {
            spec,
            active: AtomicBool::new(true),
            subrequests_used: AtomicU32::new(0),
            revoked_reason: RwLock::new(None),
        })
    }

    pub fn for_project(project_id: impl Into<String>, max_subrequests: u32) -> Arc<Self> {
        let project_id = project_id.into();
        let db_namespace = format!("app_{project_id}");
        Self::new(GrantSpec {
            invocation_id: format!("inv-{project_id}"),
            project_id,
            db_namespace,
            max_subrequests,
            ..GrantSpec::default()
        })
    }

    pub fn spec(&self) -> &GrantSpec {
        &self.spec
    }

    #[inline]
    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    /// Atomically revoke all capabilities for this invocation.
    pub fn revoke(&self, reason: impl Into<String>) {
        if self
            .active
            .compare_exchange(true, false, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            *self.revoked_reason.write() = Some(reason.into());
        }
    }

    pub fn revoked_reason(&self) -> Option<String> {
        self.revoked_reason.read().clone()
    }

    /// Ensure the grant has not been revoked before servicing a host op.
    pub fn check_active(&self) -> Result<(), EngineError> {
        if self.is_active() {
            Ok(())
        } else {
            let reason = self
                .revoked_reason
                .read()
                .clone()
                .unwrap_or_else(|| "invocation ended".to_string());
            Err(EngineError::CapabilityRevoked { reason })
        }
    }

    /// Ensure a named binding is permitted for this invocation.
    pub fn check_binding(&self, binding: &str) -> Result<(), EngineError> {
        self.check_active()?;
        if self.spec.allowed_bindings.iter().any(|b| b == binding) {
            Ok(())
        } else {
            Err(EngineError::CapabilityRevoked {
                reason: format!("binding '{binding}' not granted"),
            })
        }
    }

    /// Atomically charge one outbound subrequest against the grant's budget.
    pub fn consume_subrequest(&self) -> Result<u32, EngineError> {
        self.check_active()?;
        if !self.spec.allow_outbound_fetch {
            return Err(EngineError::CapabilityRevoked {
                reason: "outbound fetch not permitted".to_string(),
            });
        }
        let next = self.subrequests_used.fetch_add(1, Ordering::AcqRel) + 1;
        if next > self.spec.max_subrequests {
            Err(EngineError::SubrequestLimitExceeded {
                limit: self.spec.max_subrequests,
            })
        } else {
            Ok(next)
        }
    }

    pub fn subrequests_used(&self) -> u32 {
        self.subrequests_used.load(Ordering::Acquire)
    }
}
