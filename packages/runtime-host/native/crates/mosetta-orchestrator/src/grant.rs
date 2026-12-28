use crate::accounting::{FailureKind, InvocationAccountingGuard};
use crate::admission::AdmissionPermit;
use crate::lru::ModuleLease;
use crate::metrics::OrchestratorMetrics;
use mosetta_host_api::{CallScope, EngineError, GrantSpec, InvocationGrant, InvocationStats};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// Deterministic per-invocation capability issuer with atomic revocation accounting.
pub struct GrantIssuer {
    next_id: AtomicU64,
    metrics: Arc<OrchestratorMetrics>,
}

impl GrantIssuer {
    pub fn new(metrics: Arc<OrchestratorMetrics>) -> Self {
        Self {
            next_id: AtomicU64::new(1),
            metrics,
        }
    }

    /// Issue a fresh deterministic [`InvocationGrant`] bound to the given [`GrantSpec`].
    pub fn issue(
        &self,
        spec: GrantSpec,
        permit: Option<AdmissionPermit>,
        nested: Option<tokio::sync::OwnedSemaphorePermit>,
        scope: CallScope,
        lease: ModuleLease,
    ) -> (Arc<InvocationGrant>, ActiveInvocationGuard) {
        self.issue_with_accounting(spec, permit, nested, scope, lease, None)
    }

    pub(crate) fn issue_with_accounting(
        &self,
        mut spec: GrantSpec,
        permit: Option<AdmissionPermit>,
        nested: Option<tokio::sync::OwnedSemaphorePermit>,
        scope: CallScope,
        lease: ModuleLease,
        accounting: Option<InvocationAccountingGuard>,
    ) -> (Arc<InvocationGrant>, ActiveInvocationGuard) {
        let seq = self.next_id.fetch_add(1, Ordering::Relaxed);
        if spec.invocation_id.is_empty() || spec.invocation_id == "inv-default" {
            spec.invocation_id = format!("inv-{}-{seq}", spec.project_id);
        }
        let grant = InvocationGrant::scoped(spec, scope);
        self.metrics.active_grants.fetch_add(1, Ordering::AcqRel);
        self.metrics.grants_issued.fetch_add(1, Ordering::Relaxed);

        let guard = ActiveInvocationGuard {
            grant: grant.clone(),
            permit: parking_lot::Mutex::new(permit),
            nested: parking_lot::Mutex::new(nested),
            _lease: lease,
            accounting,
            metrics: self.metrics.clone(),
            revoked: AtomicBool::new(false),
        };
        (grant, guard)
    }
}

/// RAII guard holding the live [`InvocationGrant`], [`AdmissionPermit`], and [`ModuleLease`]
/// for the duration of the request, streaming body, and `waitUntil` tasks.
///
/// The foreground [`AdmissionPermit`] may be released as soon as the HTTP response body is sent
/// (`release_admission_permit`) so background `waitUntil` work never starves incoming HTTP slots,
/// while the [`InvocationGrant`] and [`ModuleLease`] remain active until `waitUntil` completes.
pub struct ActiveInvocationGuard {
    grant: Arc<InvocationGrant>,
    permit: parking_lot::Mutex<Option<AdmissionPermit>>,
    nested: parking_lot::Mutex<Option<tokio::sync::OwnedSemaphorePermit>>,
    _lease: ModuleLease,
    accounting: Option<InvocationAccountingGuard>,
    metrics: Arc<OrchestratorMetrics>,
    revoked: AtomicBool,
}

impl ActiveInvocationGuard {
    pub fn grant(&self) -> &Arc<InvocationGrant> {
        &self.grant
    }

    /// Release the foreground admission slot early (after HTTP response body completion) while
    /// keeping the capability grant and module lease alive for background `waitUntil` tasks.
    pub fn release_admission_permit(&self) {
        self.grant
            .scope()
            .foreground
            .store(false, Ordering::Release);
        self.permit.lock().take();
        self.nested.lock().take();
    }

    pub(crate) fn record_response_bytes(&self, bytes: u64) {
        if let Some(acc) = &self.accounting {
            acc.record_response_bytes(bytes);
        }
    }

    pub(crate) fn record_completion(&self, res: &Result<InvocationStats, EngineError>) {
        if let Some(acc) = &self.accounting {
            acc.record_completion(&self.grant, res);
        }
    }

    pub(crate) fn record_failure(&self, kind: FailureKind) {
        if let Some(acc) = &self.accounting {
            acc.record_failure(kind);
        }
    }

    pub fn revoke_now(&self, reason: impl Into<String>) {
        self.release_admission_permit();
        if self
            .revoked
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            let reason = reason.into();
            if let Some(acc) = &self.accounting {
                acc.release_active(&reason);
            }
            self.grant.revoke(reason);
            self.metrics.active_grants.fetch_sub(1, Ordering::AcqRel);
            self.metrics.grants_revoked.fetch_add(1, Ordering::Relaxed);
        }
    }
}

impl Drop for ActiveInvocationGuard {
    fn drop(&mut self) {
        self.revoke_now("invocation finished");
    }
}
