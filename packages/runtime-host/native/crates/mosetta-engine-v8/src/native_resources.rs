//! Tie native allocations to JS owners without keeping a V8 context alive.
//! A lane owns its registries. No callbacks on another thread or JS finalizers.
use crate::bindings::ContextState;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

const CONTEXT_COUNT: usize = 8192;
pub(crate) const CONTEXT_BYTES: usize = 8 << 20;
const ISOLATE_COUNT: usize = 4 * CONTEXT_COUNT;
const ISOLATE_BYTES: usize = 4 * CONTEXT_BYTES;
pub(crate) const QUOTA: &str = "QuotaExceededError:Native handle budget exceeded";

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
pub(crate) enum Resource {
    Decoder(u64),
    Codec(u64),
    Key(u64),
}

#[derive(Default, Clone, Copy, Debug)]
pub(crate) struct Usage {
    pub decoders: usize,
    pub codecs: usize,
    pub keys: usize,
    pub bytes: usize,
}
impl Usage {
    fn count(self) -> usize {
        self.decoders + self.codecs + self.keys
    }
    fn entries(&mut self, kind: Resource) -> &mut usize {
        match kind {
            Resource::Decoder(_) => &mut self.decoders,
            Resource::Codec(_) => &mut self.codecs,
            Resource::Key(_) => &mut self.keys,
        }
    }
}

#[derive(Default)]
pub(crate) struct LaneBudget(Cell<Usage>);
impl LaneBudget {
    pub(crate) fn current(scope: &mut v8::PinScope<'_, '_>) -> Rc<Self> {
        if let Some(b) = scope.get_slot::<Rc<Self>>() {
            return b.clone();
        }
        let b = Rc::new(Self::default());
        scope.set_slot(b.clone());
        b
    }
    #[cfg(feature = "heap-diagnostics")]
    pub(crate) fn read(isolate: &v8::Isolate) -> Usage {
        isolate
            .get_slot::<Rc<Self>>()
            .map(|v| v.0.get())
            .unwrap_or_default()
    }
}

struct Lease {
    owner: v8::Weak<v8::Object>,
    kind: Resource,
    bytes: usize,
    lane: Rc<LaneBudget>,
}
impl Drop for Lease {
    fn drop(&mut self) {
        let mut u = self.lane.0.get();
        *u.entries(self.kind) -= 1;
        u.bytes -= self.bytes;
        self.lane.0.set(u);
    }
}

#[derive(Default)]
pub(crate) struct Resources {
    leases: RefCell<HashMap<Resource, Lease>>,
    bytes: Cell<usize>,
}

impl ContextState {
    pub(crate) fn track(
        self: &Rc<Self>,
        scope: &mut v8::PinScope<'_, '_>,
        kind: Resource,
        owner: v8::Local<v8::Value>,
        bytes: usize,
    ) -> Result<(), &'static str> {
        let Ok(owner) = v8::Local::<v8::Object>::try_from(owner) else {
            self.discard(kind);
            return Err("TypeError:Missing native handle owner");
        };
        let lane = LaneBudget::current(scope);
        // Estimate retained allocations, including handle bookkeeping. This is not an RSS measurement.
        let bytes = bytes.saturating_add(192);
        let fits = || {
            let u = lane.0.get();
            u.count() < ISOLATE_COUNT
                && bytes <= ISOLATE_BYTES.saturating_sub(u.bytes)
                && self.resources.leases.borrow().len() < CONTEXT_COUNT
                && bytes <= CONTEXT_BYTES.saturating_sub(self.resources.bytes.get())
        };
        if !fits() {
            self.discard(kind);
            return Err(QUOTA);
        }
        let state = Rc::downgrade(self);
        let owner = v8::Weak::with_finalizer(
            scope,
            owner,
            Box::new(move |_| {
                if let Some(state) = state.upgrade() {
                    state.discard(kind);
                }
            }),
        );
        let mut u = lane.0.get();
        *u.entries(kind) += 1;
        u.bytes += bytes;
        lane.0.set(u);
        self.resources.bytes.set(self.resources.bytes.get() + bytes);
        self.resources.leases.borrow_mut().insert(
            kind,
            Lease {
                owner,
                kind,
                bytes,
                lane,
            },
        );
        Ok(())
    }
    pub(crate) fn owns(
        &self,
        scope: &v8::PinScope<'_, '_>,
        kind: Resource,
        value: v8::Local<v8::Value>,
    ) -> bool {
        self.resources
            .leases
            .borrow()
            .get(&kind)
            .and_then(|l| l.owner.to_local(scope))
            .is_some_and(|owner| owner.strict_equals(value))
    }
    pub(crate) fn discard(&self, kind: Resource) {
        let lease = self.resources.leases.borrow_mut().remove(&kind);
        if let Some(lease) = lease {
            self.resources
                .bytes
                .set(self.resources.bytes.get() - lease.bytes);
        }
        match kind {
            Resource::Decoder(id) => self.handles.release_decoder(id),
            Resource::Codec(id) => self.handles.release_codec(id),
            Resource::Key(id) => self.crypto.release(id),
        }
    }
}
