//! One cache per engine. Only immutable V8 compilation results cross isolates.
//! Neither a JS wrapper, an instance, an import binding nor a grant belongs here.

use mosetta_host_api::{EngineStats, InvocationGrant, ModuleGraph};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

// V8 exposes the length of the input, not the size of tiered native code. Cap
// both module count and retained wire bytes. Larger modules still work uncached.
const MAX_ENTRIES: usize = 64;
const MAX_BYTES: usize = 16 << 20;
const OWNER_ENTRIES: usize = 8;
const OWNER_BYTES: usize = 4 << 20;

pub(crate) type Fingerprint = [u8; 32];

pub(crate) fn owner_fingerprint(system: bool, owner: &str) -> Fingerprint {
    Sha256::new()
        .chain_update([system as u8])
        .chain_update(owner)
        .finalize()
        .into()
}

pub(crate) fn grant_owner_fingerprint(grant: &InvocationGrant) -> Fingerprint {
    // Match host admission. A system realm can serve several guest quotas.
    let owner = if grant.is_system() {
        &grant.spec().project_id
    } else {
        grant
            .scope()
            .quota
            .as_ref()
            .unwrap_or(&grant.spec().project_id)
    };
    owner_fingerprint(grant.is_system(), owner)
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Key {
    owner: Fingerprint,
    graph: Fingerprint,
    version: u64,
    path: Fingerprint,
}

struct Entry {
    key: Key,
    bytes: usize,
    module: Arc<v8::CompiledWasmModule>,
}

#[derive(Default)]
struct State {
    entries: VecDeque<Entry>,
    bytes: usize,
    evictions: u64,
    epoch: u64,
    closed: bool,
}

impl State {
    fn remove(&mut self, pos: usize) -> Entry {
        let old = self.entries.remove(pos).expect("existing cache entry");
        self.bytes -= old.bytes;
        self.evictions += 1;
        old
    }

    fn insert(&mut self, entry: Entry) -> Vec<Entry> {
        let mut retired = Vec::new();
        let owner = entry.key.owner;
        // A new publication replaces this owner's previous version of the same
        // path. Concurrent invocations keep their own handles until they finish.
        if let Some(pos) = self.entries.iter().position(|e| {
            e.key.owner == owner && e.key.graph == entry.key.graph && e.key.path == entry.key.path
        }) {
            retired.push(self.remove(pos));
        }
        let mut count = 0;
        let mut bytes = entry.bytes;
        for e in self.entries.iter().filter(|e| e.key.owner == owner) {
            count += 1;
            bytes += e.bytes;
        }
        while count >= OWNER_ENTRIES || bytes > OWNER_BYTES {
            let pos = self
                .entries
                .iter()
                .position(|e| e.key.owner == owner)
                .unwrap();
            let old = self.remove(pos);
            count -= 1;
            bytes -= old.bytes;
            retired.push(old);
        }
        while self.entries.len() >= MAX_ENTRIES || self.bytes + entry.bytes > MAX_BYTES {
            retired.push(self.remove(0));
        }
        self.bytes += entry.bytes;
        self.entries.push_back(entry);
        retired
    }
}

#[derive(Default)]
pub(crate) struct WasmCache {
    state: Mutex<State>,
    hits: AtomicU64,
    misses: AtomicU64,
}

impl WasmCache {
    pub(crate) fn evict(&self, id: &str, version: Option<u64>, owner: Option<Fingerprint>) {
        let graph: Fingerprint = Sha256::digest(id).into();
        let mut retired = Vec::new();
        let mut state = self.state.lock();
        // Do not republish a concurrent miss across an explicit invalidation.
        state.epoch = state.epoch.wrapping_add(1);
        for i in (0..state.entries.len()).rev() {
            let key = state.entries[i].key;
            if graph == key.graph
                && version.is_none_or(|v| key.version == v)
                && owner.is_none_or(|o| key.owner == o)
            {
                retired.push(state.remove(i));
            }
        }
        drop(state);
        drop(retired);
    }

    pub(crate) fn shutdown(&self) {
        let mut state = self.state.lock();
        state.closed = true;
        state.bytes = 0;
        let retired = std::mem::take(&mut state.entries);
        drop(state);
        drop(retired);
    }

    pub(crate) fn snapshot(&self, stats: &mut EngineStats) {
        let state = self.state.lock();
        stats.wasm_cache_hits = self.hits.load(Ordering::Relaxed);
        stats.wasm_cache_misses = self.misses.load(Ordering::Relaxed);
        stats.wasm_cache_evictions = state.evictions;
        stats.wasm_cache_entries = state.entries.len();
        stats.wasm_cache_wire_bytes = state.bytes;
    }

    fn load<'s>(
        &self,
        scope: &v8::PinScope<'s, '_>,
        key: Key,
        source: &[u8],
    ) -> Option<v8::Local<'s, v8::WasmModuleObject>> {
        if source.len() > OWNER_BYTES {
            self.misses.fetch_add(1, Ordering::Relaxed);
            return v8::WasmModuleObject::compile(scope, source);
        }

        // No V8 operations, large byte comparisons or native module destruction
        // under the shared lock. Races may compile twice but never alias JS state.
        let (epoch, candidate) = {
            let mut state = self.state.lock();
            let pos = state
                .entries
                .iter()
                .position(|e| e.key == key && e.bytes == source.len());
            let candidate = pos.map(|i| {
                let entry = state.entries.remove(i).unwrap();
                let module = entry.module.clone();
                state.entries.push_back(entry);
                module
            });
            (state.epoch, candidate)
        };
        // Even the same version and length need not imply the same bytes.
        // All static imports use the same V8 build and default compile options.
        if let Some(module) = candidate
            && module.get_wire_bytes_ref() == source
        {
            let wrapper = v8::WasmModuleObject::from_compiled_module(scope, &module)?;
            self.hits.fetch_add(1, Ordering::Relaxed);
            return Some(wrapper);
        }
        self.misses.fetch_add(1, Ordering::Relaxed);
        let wrapper = v8::WasmModuleObject::compile(scope, source)?;
        let entry = Entry {
            key,
            bytes: source.len(),
            module: Arc::new(wrapper.get_compiled_module()),
        };
        let mut state = self.state.lock();
        if !state.closed && state.epoch == epoch {
            let retired = state.insert(entry);
            drop(state);
            drop(retired);
        }
        Some(wrapper)
    }
}

pub(crate) struct WasmScope {
    cache: Arc<WasmCache>,
    owner: Fingerprint,
}

impl WasmScope {
    pub(crate) fn new(cache: Arc<WasmCache>, grant: &InvocationGrant) -> Self {
        Self {
            cache,
            owner: grant_owner_fingerprint(grant),
        }
    }

    pub(crate) fn load<'s>(
        &self,
        scope: &v8::PinScope<'s, '_>,
        graph: &ModuleGraph,
        path: &str,
        source: &[u8],
    ) -> Option<v8::Local<'s, v8::WasmModuleObject>> {
        let key = Key {
            owner: self.owner,
            graph: Sha256::digest(&graph.id).into(),
            version: graph.version,
            path: Sha256::digest(path).into(),
        };
        self.cache.load(scope, key, source)
    }
}
