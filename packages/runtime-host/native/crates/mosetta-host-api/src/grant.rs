use crate::EngineError;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::Instant;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

/// Exact capability descriptors issued by the trusted loader, independent of the JS heap.
pub type Delegations = Arc<[serde_json::Value]>;

/// Host-only metadata. No caller-selected string or serialized JS payload carries trust.
#[derive(Clone, Debug)]
pub struct CallScope {
    pub delegations: Delegations,
    pub cache_scope: Option<Arc<str>>,
    pub system: bool,
    pub builder: bool,
    pub quota: Option<String>,
    pub depth: u8,
    /// A project lane is already held by an ancestor of this call.
    pub has_project_ancestor: bool,
    pub deadline: Option<Instant>,
    pub cancel: CancellationToken,
    pub children: Arc<Semaphore>,
    pub foreground: Arc<AtomicBool>,
    pub buffer_budget: Arc<std::sync::atomic::AtomicUsize>,
    pub max_response_bytes: usize,
}

impl Default for CallScope {
    fn default() -> Self {
        let max_response_bytes = crate::ExecutionLimits::default().max_response_bytes;
        Self {
            delegations: Arc::default(),
            cache_scope: None,
            system: false,
            builder: false,
            quota: None,
            depth: 0,
            has_project_ancestor: false,
            deadline: None,
            cancel: CancellationToken::new(),
            children: Arc::new(Semaphore::new(16)),
            foreground: Arc::new(AtomicBool::new(true)),
            buffer_budget: Arc::new(std::sync::atomic::AtomicUsize::new(max_response_bytes)),
            max_response_bytes,
        }
    }
}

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
    scope: CallScope,
    stop: CancellationToken,
    active: AtomicBool,
    subrequests_used: AtomicU32,
    revoked_reason: RwLock<Option<String>>,
}

impl InvocationGrant {
    pub fn new(spec: GrantSpec) -> Arc<Self> {
        Self::scoped(spec, CallScope::default())
    }

    pub fn new_system(spec: GrantSpec) -> Arc<Self> {
        Self::scoped(
            spec,
            CallScope {
                system: true,
                ..Default::default()
            },
        )
    }

    pub fn scope(&self) -> &CallScope {
        &self.scope
    }
    pub fn is_system(&self) -> bool {
        self.scope.system
    }
    pub fn is_nested(&self) -> bool {
        self.scope.depth != 0
    }
    pub fn cancel_token(&self) -> CancellationToken {
        self.stop.clone()
    }
    pub fn deadline(&self) -> Option<Instant> {
        self.scope.deadline
    }

    pub fn scoped(spec: GrantSpec, scope: CallScope) -> Arc<Self> {
        Arc::new(Self {
            spec,
            stop: scope.cancel.child_token(),
            scope,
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
            && !self.stop.is_cancelled()
            && self
                .deadline()
                .is_none_or(|deadline| Instant::now() < deadline)
    }

    /// Atomically revoke all capabilities for this invocation.
    pub fn revoke(&self, reason: impl Into<String>) {
        if self
            .active
            .compare_exchange(true, false, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            *self.revoked_reason.write() = Some(reason.into());
            self.stop.cancel();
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
