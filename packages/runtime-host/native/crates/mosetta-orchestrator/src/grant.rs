use crate::admission::AdmissionPermit;
use crate::lru::ModuleLease;
use crate::metrics::OrchestratorMetrics;
use mosetta_host_api::{GrantSpec, InvocationGrant};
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
        mut spec: GrantSpec,
        permit: AdmissionPermit,
        lease: ModuleLease,
    ) -> (Arc<InvocationGrant>, ActiveInvocationGuard) {
        let seq = self.next_id.fetch_add(1, Ordering::Relaxed);
        if spec.invocation_id.is_empty() || spec.invocation_id == "inv-default" {
            spec.invocation_id = format!("inv-{}-{seq}", spec.project_id);
        }
        let grant = InvocationGrant::new(spec);
        self.metrics.active_grants.fetch_add(1, Ordering::AcqRel);
        self.metrics.grants_issued.fetch_add(1, Ordering::Relaxed);

        let guard = ActiveInvocationGuard {
            grant: grant.clone(),
            permit: parking_lot::Mutex::new(Some(permit)),
            _lease: lease,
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
    _lease: ModuleLease,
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
        let _ = self.permit.lock().take();
    }

    pub fn revoke_now(&self, reason: impl Into<String>) {
        let _ = self.permit.lock().take();
        if self
            .revoked
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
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
