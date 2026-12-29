//! Per-invocation backpressure across JS, the local command queue, HostOps and completions.
//! Counting only already spawned futures misses a synchronous burst before the first await.
use mosetta_host_api::{EngineError, ExecutionLimits, HostOpResponse, InvocationGrant};
use serde::Serialize;
use std::{cell::Cell, io, rc::Rc};

const PENDING_LIMIT: usize = 128;

pub(crate) struct HostBudget {
    count: Cell<usize>,
    bytes: Cell<usize>,
    queue_limit: usize,
    response_limit: usize,
}

impl HostBudget {
    pub(crate) fn new(limits: &ExecutionLimits, grant: &InvocationGrant) -> Rc<Self> {
        let queue_limit = limits.max_array_buffer_mb.saturating_mul(1 << 20);
        Rc::new(Self {
            count: Cell::new(0),
            bytes: Cell::new(0),
            queue_limit,
            response_limit: queue_limit
                .min(limits.max_response_bytes)
                .min(grant.scope().max_response_bytes),
        })
    }

    pub(crate) fn reserve(self: &Rc<Self>, bytes: usize) -> Option<Reservation> {
        let total = self.bytes.get().checked_add(bytes)?;
        if total > self.queue_limit || self.count.get() >= PENDING_LIMIT {
            return None;
        }
        self.count.set(self.count.get() + 1);
        self.bytes.set(total);
        Some(Reservation {
            budget: self.clone(),
            bytes,
        })
    }
}

/// The same slot travels with the operation until JS receives its result. It is also
/// released if the invocation is dropped or cancelled during any intermediate stage.
pub(crate) struct Reservation {
    budget: Rc<HostBudget>,
    bytes: usize,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.budget.count.set(self.budget.count.get() - 1);
        self.budget.bytes.set(self.budget.bytes.get() - self.bytes);
    }
}

pub(crate) struct PreparedReply {
    pub json: String,
    pub body: Vec<u8>,
}

fn check_size(actual_bytes: usize, limit_bytes: usize) -> Result<(), EngineError> {
    if actual_bytes > limit_bytes {
        Err(EngineError::ResponseSizeLimitExceeded {
            actual_bytes,
            limit_bytes,
        })
    } else {
        Ok(())
    }
}

impl Reservation {
    pub(crate) fn prepare(
        &mut self,
        response: HostOpResponse,
    ) -> Result<PreparedReply, EngineError> {
        // The host has consumed the request by now. Reserve bytes for its completion
        // instead. The orchestrator separately charges the chain on nested body reads.
        let others = self.budget.bytes.get() - self.bytes;
        let available = self.budget.queue_limit - others;
        let limit = available.min(self.budget.response_limit);
        let (json, body) = match response {
            HostOpResponse::Json(value) => (encode_json(&value, limit)?, Vec::new()),
            HostOpResponse::Bytes(bytes) => {
                let bytes = bytes.unwrap_or_default();
                check_size(bytes.len(), limit)?;
                (String::new(), bytes)
            }
            reply @ (HostOpResponse::Http(_) | HostOpResponse::Loaded { .. }) => {
                let (response, events) = match reply {
                    HostOpResponse::Http(r) => (r, None),
                    HostOpResponse::Loaded { response, events } => (response, Some(events)),
                    _ => unreachable!(),
                };
                check_size(response.body.len(), limit)?;
                #[derive(Serialize)]
                struct Metadata<'a> {
                    status: u16,
                    headers: &'a [(String, String)],
                    #[serde(skip_serializing_if = "Option::is_none")]
                    events: Option<&'a str>,
                }
                let meta = Metadata {
                    status: response.status,
                    headers: &response.headers,
                    events: events.as_deref(),
                };
                let remaining = available - response.body.len();
                // The optional envelope shares the completion budget. Lose
                // diagnostics before failing an otherwise deliverable response.
                let encoded = match encode_json(&meta, remaining) {
                    Err(_) if meta.events.is_some() => encode_json(
                        &Metadata {
                            events: None,
                            ..meta
                        },
                        remaining,
                    )?,
                    result => result?,
                };
                (encoded, response.body)
            }
            HostOpResponse::Ok => (String::new(), Vec::new()),
        };
        self.bytes = json.len() + body.len();
        self.budget.bytes.set(others + self.bytes);
        Ok(PreparedReply { json, body })
    }
}

/// A size check on value.to_string() would already have allocated an unbounded copy.
fn encode_json<T: Serialize>(value: &T, limit: usize) -> Result<String, EngineError> {
    struct BoundedWriter {
        data: Vec<u8>,
        limit: usize,
        actual: usize,
    }
    impl io::Write for BoundedWriter {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.actual = self.actual.saturating_add(bytes.len());
            if self.actual > self.limit {
                return Err(io::Error::other("HostOp result exceeds buffer budget"));
            }
            self.data.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut writer = BoundedWriter {
        data: Vec::new(),
        limit,
        actual: 0,
    };
    if serde_json::to_writer(&mut writer, value).is_err() {
        check_size(writer.actual, limit)?;
        return Err(EngineError::Internal("cannot encode HostOp result".into()));
    }
    String::from_utf8(writer.data).map_err(|_| EngineError::Internal("invalid HostOp JSON".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn optional_guest_reports_never_displace_the_actual_reply() {
        let limits = ExecutionLimits {
            max_array_buffer_mb: 1,
            ..Default::default()
        };
        let budget = HostBudget::new(&limits, &InvocationGrant::for_project("site", 1));
        for available in [64usize, 512] {
            let hold = budget.reserve((1 << 20) - available).unwrap();
            let mut current = budget.reserve(1).unwrap();
            let out = current
                .prepare(HostOpResponse::Loaded {
                    response: mosetta_host_api::HttpResponseData {
                        status: 200,
                        body: b"result".to_vec(),
                        headers: vec![],
                    },
                    events: "x".repeat(100),
                })
                .unwrap();
            assert_eq!(out.body, b"result");
            assert_eq!(out.json.contains("events"), available > 64);
            assert!(out.json.len() + out.body.len() <= available);
            drop(hold);
        }
        assert_eq!(budget.bytes.get(), 0);
    }

    #[test]
    fn request_and_result_reservations_release_on_every_drop_path() {
        let limits = ExecutionLimits {
            max_array_buffer_mb: 1,
            ..Default::default()
        };
        let budget = HostBudget::new(&limits, &InvocationGrant::for_project("tenant", 1));
        let mut first = budget.reserve(1).unwrap();
        let second = budget.reserve((1 << 20) - 1).unwrap();
        assert!(budget.reserve(1).is_none());
        assert!(matches!(
            first.prepare(HostOpResponse::Bytes(Some(vec![1, 2]))),
            Err(EngineError::ResponseSizeLimitExceeded { .. })
        ));
        drop(second);
        first
            .prepare(HostOpResponse::Bytes(Some(vec![1; 1 << 20])))
            .unwrap();
        assert!(budget.reserve(1).is_none());
        drop(first);
        let pending: Vec<_> = (0..PENDING_LIMIT)
            .map(|_| budget.reserve(1).unwrap())
            .collect();
        assert!(budget.reserve(0).is_none());
        drop(pending);
        assert!(budget.reserve(1 << 20).is_some());
        assert_eq!(budget.bytes.get(), 0);
        assert_eq!(budget.count.get(), 0);
    }
}
