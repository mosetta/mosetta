//! Bounds for SQL issued by invocations. Data is charged before conversion and
//! remains charged even if the awaiting Tokio task is dropped during blocking I/O.
use crate::SqlError;
use parking_lot::Mutex;
use rusqlite::types::ValueRef;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

const MIB: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy)]
pub struct SqlRequestLimits {
    pub statements: usize,
    pub input_bytes: usize,
    pub result_bytes: usize,
    pub rows: usize,
}

impl Default for SqlRequestLimits {
    fn default() -> Self {
        Self {
            statements: 512,
            input_bytes: 4 * MIB,
            result_bytes: 8 * MIB,
            rows: 25_000,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SqlCapacityLimits {
    pub requests: usize,
    pub bytes: usize,
    pub requests_per_namespace: usize,
    pub bytes_per_namespace: usize,
}

impl Default for SqlCapacityLimits {
    fn default() -> Self {
        Self {
            requests: 512,
            bytes: 256 * MIB,
            requests_per_namespace: 64,
            bytes_per_namespace: 32 * MIB,
        }
    }
}

/// Issued only by the host. SQL never infers privileges from caller-controlled names.
#[derive(Clone)]
pub struct SqlRequest {
    pub(crate) system: bool,
    pub(crate) read_only: bool,
    pub(crate) deadline: Option<Instant>,
    cancelled: Arc<dyn Fn() -> bool + Send + Sync>,
    pub(crate) limits: SqlRequestLimits,
}

impl SqlRequest {
    pub fn guest(
        deadline: Option<Instant>,
        cancelled: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Self {
        Self {
            system: false,
            read_only: false,
            deadline,
            cancelled: Arc::new(cancelled),
            limits: SqlRequestLimits::default(),
        }
    }

    pub fn system(
        deadline: Option<Instant>,
        cancelled: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Self {
        Self {
            system: true,
            limits: SqlRequestLimits {
                statements: 4096,
                input_bytes: 32 * MIB,
                result_bytes: 32 * MIB,
                rows: 100_000,
            },
            ..Self::guest(deadline, cancelled)
        }
    }

    pub fn read_only(mut self) -> Self {
        self.read_only = true;
        self
    }

    pub fn with_limits(mut self, limits: SqlRequestLimits) -> Self {
        self.limits = limits;
        self
    }

    pub(crate) fn check(&self) -> Result<(), SqlError> {
        if (self.cancelled)() || self.deadline.is_some_and(|d| Instant::now() >= d) {
            Err(SqlError::Cancelled)
        } else {
            Ok(())
        }
    }

    pub(crate) fn check_count(&self, count: usize) -> Result<(), SqlError> {
        if count > self.limits.statements {
            Err(SqlError::Limit("statement count"))
        } else {
            Ok(())
        }
    }

    /// Keep internal paths, query text, bound values and SQLite diagnostics off the wire.
    pub(crate) fn sanitize(&self, e: SqlError) -> SqlError {
        if e.sqlite_code() == Some("SQLITE_AUTH") {
            return SqlError::Denied;
        }
        match e {
            SqlError::Cancelled
            | SqlError::Limit(_)
            | SqlError::Denied
            | SqlError::Capacity
            | SqlError::ReadOnlyOrFrozen
            | SqlError::Closed => e,
            other if self.system => other,
            other => SqlError::Statement {
                index: if let SqlError::Statement { index, .. } = &other {
                    *index
                } else {
                    0
                },
                code: other.sqlite_code().map(str::to_owned),
                message: "database operation failed".into(),
            },
        }
    }
}

// Only active namespaces are retained. Separate pools keep a reserve for trusted work.
#[derive(Default)]
pub(crate) struct Capacity {
    usage: Mutex<HashMap<String, Usage>>,
    pub queue_wait_us: AtomicU64,
    pub statements_us: AtomicU64,
    pub rejections: AtomicU64,
    pub cancellations: AtomicU64,
    pub requests: AtomicU64,
}
#[derive(Default)]
struct Usage {
    requests: usize,
    bytes: usize,
}

pub(crate) struct Scope {
    pub req: SqlRequest,
    capacity: Arc<Capacity>,
    namespace: String,
    limits: SqlCapacityLimits,
    charged: Mutex<usize>,
    abandoned: AtomicBool,
}

impl Capacity {
    pub fn active(&self) -> (usize, usize) {
        self.usage
            .lock()
            .get("")
            .map_or((0, 0), |u| (u.requests, u.bytes))
    }

    pub async fn observe<T>(
        &self,
        work: impl Future<Output = Result<T, SqlError>>,
    ) -> Result<T, SqlError> {
        struct InFlight<'a> {
            capacity: &'a Capacity,
            finished: bool,
        }
        impl Drop for InFlight<'_> {
            fn drop(&mut self) {
                if !self.finished {
                    self.capacity.cancellations.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
        self.requests.fetch_add(1, Ordering::Relaxed);
        let mut record = InFlight {
            capacity: self,
            finished: false,
        };
        let result = work.await;
        record.finished = !matches!(result, Err(SqlError::Cancelled));
        if matches!(
            result,
            Err(SqlError::Capacity | SqlError::Limit(_) | SqlError::Denied)
        ) {
            self.rejections.fetch_add(1, Ordering::Relaxed);
        }
        result
    }

    pub(crate) fn admit(
        self: &Arc<Self>,
        req: SqlRequest,
        namespace: String,
        limits: SqlCapacityLimits,
        statements: usize,
        input_bytes: usize,
    ) -> Result<Arc<Scope>, SqlError> {
        req.check()?;
        req.check_count(statements)?;
        if input_bytes > req.limits.input_bytes {
            return Err(SqlError::Limit("input bytes"));
        }
        // The empty key is the aggregate. Valid normalised database names are non-empty.
        let mut usage = self.usage.lock();
        let total = usage.entry(String::new()).or_default();
        let cap = |limit: usize| if req.system { limit } else { limit - limit / 8 };
        if total.requests >= cap(limits.requests)
            || total.bytes.saturating_add(input_bytes) > cap(limits.bytes)
        {
            return Err(SqlError::Capacity);
        }
        let local = usage.entry(namespace.clone()).or_default();
        if !req.system
            && (local.requests >= limits.requests_per_namespace
                || local.bytes.saturating_add(input_bytes) > limits.bytes_per_namespace)
        {
            if local.requests == 0 {
                usage.remove(&namespace);
            }
            return Err(SqlError::Capacity);
        }
        local.requests += 1;
        local.bytes += input_bytes;
        let total = usage.get_mut("").unwrap();
        total.requests += 1;
        total.bytes += input_bytes;
        Ok(Arc::new(Scope {
            req,
            capacity: self.clone(),
            namespace,
            limits,
            charged: Mutex::new(input_bytes),
            abandoned: AtomicBool::new(false),
        }))
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        let mut usage = self.capacity.usage.lock();
        for key in [&self.namespace[..], ""] {
            let u = usage.get_mut(key).unwrap();
            u.requests -= 1;
            u.bytes -= *self.charged.get_mut();
            if u.requests == 0 {
                usage.remove(key);
            }
        }
    }
}

pub(crate) struct Execution {
    scope: Arc<Scope>,
    started: Instant,
}
impl Drop for Execution {
    fn drop(&mut self) {
        self.scope
            .capacity
            .statements_us
            .fetch_add(self.started.elapsed().as_micros() as u64, Ordering::Relaxed);
    }
}

impl Scope {
    pub fn start(self: &Arc<Self>, enqueued: Instant) -> Execution {
        let started = Instant::now();
        self.capacity.queue_wait_us.fetch_add(
            started.saturating_duration_since(enqueued).as_micros() as u64,
            Ordering::Relaxed,
        );
        Execution {
            scope: self.clone(),
            started,
        }
    }
    pub(crate) fn check(&self) -> Result<(), SqlError> {
        if self.abandoned.load(Ordering::Acquire) {
            Err(SqlError::Cancelled)
        } else {
            self.req.check()
        }
    }

    pub(crate) async fn run<T>(
        &self,
        work: impl Future<Output = Result<T, SqlError>>,
    ) -> Result<T, SqlError> {
        struct Abandon<'a>(&'a Scope);
        impl Drop for Abandon<'_> {
            fn drop(&mut self) {
                self.0.abandoned.store(true, Ordering::Release);
            }
        }
        let _guard = Abandon(self);
        let cancelled = async {
            loop {
                self.check()?;
                let wait = Duration::from_millis(10);
                tokio::time::sleep(self.req.deadline.map_or(wait, |d| {
                    d.saturating_duration_since(Instant::now()).min(wait)
                }))
                .await;
            }
        };
        tokio::select! {
            result=work => result.map_err(|e| self.req.sanitize(e)),
            result=cancelled => result,
        }
    }

    fn charge_result(&self, bytes: usize) -> Result<(), SqlError> {
        let mut usage = self.capacity.usage.lock();
        let max = self.limits.bytes;
        let max = if self.req.system { max } else { max - max / 8 };
        if usage[""].bytes.saturating_add(bytes) > max
            || (!self.req.system
                && usage[&self.namespace].bytes.saturating_add(bytes)
                    > self.limits.bytes_per_namespace)
        {
            return Err(SqlError::Capacity);
        }
        usage.get_mut("").unwrap().bytes += bytes;
        usage.get_mut(&self.namespace).unwrap().bytes += bytes;
        *self.charged.lock() += bytes;
        Ok(())
    }
}

pub(crate) fn input_cost(sql: &str, params: &[Value]) -> Result<usize, SqlError> {
    let mut cost = sql.len().saturating_add(std::mem::size_of_val(params));
    for p in params {
        let extra = match p {
            Value::String(s) => s.len(),
            Value::Array(a) => std::mem::size_of_val(a.as_slice()),
            Value::Object(o) => o
                .get("$blobBase64")
                .and_then(Value::as_str)
                .filter(|_| o.len() == 1)
                .ok_or(SqlError::InvalidParameter("expected blob".into()))?
                .len(),
            _ => 0,
        };
        cost = cost.saturating_add(extra);
    }
    Ok(cost)
}

/// One meter per query or entire atomic batch. Bound both encoded payload
/// and intermediate allocation (notably one JSON value per byte for blobs).
#[derive(Default)]
pub(crate) struct Meter<'a> {
    scope: Option<&'a Scope>,
    consumed: usize,
    allocated: usize,
    reserved: usize,
    rows: usize,
}

impl<'a> Meter<'a> {
    pub(crate) fn new(scope: Option<&'a Scope>) -> Self {
        Self {
            scope,
            ..Self::default()
        }
    }
    pub(crate) fn row(&mut self, cols: usize) -> Result<(), SqlError> {
        let Some(scope) = self.scope else {
            return Ok(());
        };
        self.rows += 1;
        if self.rows > scope.req.limits.rows {
            return Err(SqlError::Limit("result rows"));
        }
        self.account(0, 24 + cols * 64)
    }

    pub(crate) fn value(&mut self, v: ValueRef<'_>) -> Result<(), SqlError> {
        if self.scope.is_none() {
            return Ok(());
        }
        let (payload, allocation) = match v {
            ValueRef::Null => (4, 0),
            ValueRef::Integer(_) | ValueRef::Real(_) => (24, 0),
            ValueRef::Text(t) => (t.len(), t.len().saturating_mul(3)),
            ValueRef::Blob(b) => (
                b.len().saturating_mul(4),
                b.len().saturating_mul(1 + std::mem::size_of::<Value>()),
            ),
        };
        self.account(payload, allocation)
    }

    pub(crate) fn account(&mut self, payload: usize, allocation: usize) -> Result<(), SqlError> {
        let Some(scope) = self.scope else {
            return Ok(());
        };
        self.consumed = self.consumed.saturating_add(payload);
        if self.consumed > scope.req.limits.result_bytes {
            return Err(SqlError::Limit("result bytes"));
        }
        self.allocated = self.allocated.saturating_add(allocation);
        if self.allocated > self.reserved {
            let extra = self.allocated - self.reserved;
            let reserve = extra.max(4096);
            if scope.charge_result(reserve).is_ok() {
                self.reserved += reserve;
            } else {
                scope.charge_result(extra)?;
                self.reserved += extra;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aggregate_byte_and_count_limits_preserve_system_reserve_and_release_charges() {
        let cap = Arc::new(Capacity::default());
        let limits = SqlCapacityLimits {
            requests: 8,
            bytes: 80,
            bytes_per_namespace: 40,
            requests_per_namespace: 4,
        };
        let guest =
            |name: &str, n| cap.admit(SqlRequest::guest(None, || false), name.into(), limits, 1, n);
        let a = guest("app_a", 35).unwrap();
        let b = guest("app_b", 30).unwrap();
        a.charge_result(5).unwrap();
        assert!(matches!(a.charge_result(1), Err(SqlError::Capacity)));
        assert!(matches!(guest("app_c", 1), Err(SqlError::Capacity)));
        let sys = cap
            .admit(
                SqlRequest::system(None, || false),
                "registry".into(),
                limits,
                1,
                10,
            )
            .unwrap();
        assert!(matches!(sys.charge_result(1), Err(SqlError::Capacity)));
        drop((a, b, sys));
        let many: Vec<_> = (0..7)
            .map(|i| guest(&format!("app_{i}"), 1).unwrap())
            .collect();
        assert!(matches!(guest("app_c", 1), Err(SqlError::Capacity)));
        let sys = cap
            .admit(
                SqlRequest::system(None, || false),
                "registry".into(),
                limits,
                1,
                10,
            )
            .unwrap();
        drop((many, sys));
        assert!(cap.usage.lock().is_empty());
    }
}
