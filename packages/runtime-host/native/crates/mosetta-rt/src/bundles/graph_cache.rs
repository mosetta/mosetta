//! Rebuildable LOADER.eval graphs. Eviction only removes the warm lookup:
//! invocations own an Arc and a later miss asks the loader for the bytes again.

use hashlink::LinkedHashMap;
use mosetta_host_api::ModuleGraph;
use parking_lot::Mutex;
use std::{cmp::Reverse, collections::HashMap, sync::Arc};

const MAX_GRAPHS: usize = 512;
// Logical payload budget for retained graphs, independent of source interning.
// This does not reserve RAM or bound V8, active invocations or allocator overhead.
const MAX_BYTES: usize = 256 << 20;

#[derive(Default)]
pub(crate) struct GraphCache(Mutex<State>);

#[derive(Default)]
struct State {
    owners: HashMap<String, Owner>,
    clock: u64,
    count: usize,
    bytes: usize,
}

#[derive(Default)]
struct Owner {
    graphs: LinkedHashMap<String, Entry>,
    bytes: usize,
}

struct Entry {
    graph: Arc<ModuleGraph>,
    bytes: usize,
    touched: u64,
}

impl GraphCache {
    /// Forget only rebuildable graphs. Dropping a large buffer may be slow,
    /// so detach the old state before dropping it.
    pub(crate) fn trim(&self) -> usize {
        let retired = std::mem::take(&mut *self.0.lock());
        retired.count
    }

    pub(super) fn get(&self, owner: &str, key: &str) -> Option<Arc<ModuleGraph>> {
        let mut state = self.0.lock();
        let now = state.tick();
        let entry = state.owners.get_mut(owner)?.graphs.to_back(key)?;
        entry.touched = now;
        Some(entry.graph.clone())
    }

    pub(super) fn put(&self, owner: &str, key: String, graph: Arc<ModuleGraph>) -> Option<u64> {
        let mut bytes = graph.id.len() + graph.entry.len() + owner.len() + key.len();
        for (name, module) in &graph.modules {
            bytes += name.len() + module.source.len();
        }
        self.store(owner, key, graph, bytes)
    }

    fn store(
        &self,
        owner: &str,
        key: String,
        graph: Arc<ModuleGraph>,
        bytes: usize,
    ) -> Option<u64> {
        // Retire allocations after unlocking. No iterators, locks or borrows
        // cross the eviction boundary or escape into execution.
        let mut retired = Vec::new();
        let mut state = self.0.lock();
        // Even a non-cacheable replacement must invalidate the old version.
        let mut replaced = None;
        if let Some(old) = state
            .owners
            .get_mut(owner)
            .and_then(|o| o.graphs.remove(&key))
        {
            if old.graph.version != graph.version {
                replaced = Some(old.graph.version);
            }
            state.debit(owner, old.bytes);
            retired.push(old);
        }
        if bytes > MAX_BYTES {
            return replaced;
        }
        let touched = state.tick();
        let account = state.owners.entry(owner.to_owned()).or_default();
        account.bytes += bytes;
        account.graphs.insert(
            key,
            Entry {
                graph,
                bytes,
                touched,
            },
        );
        state.bytes += bytes;
        state.count += 1;
        while state.count > MAX_GRAPHS || state.bytes > MAX_BYTES {
            let over_bytes = state.bytes > MAX_BYTES;
            // Idle capacity can be borrowed. Under contention evict the oldest
            // graph of the largest consumer of the exhausted resource first.
            let victim = state
                .owners
                .iter()
                .max_by_key(|(_, o)| {
                    let usage = if over_bytes { o.bytes } else { o.graphs.len() };
                    (usage, Reverse(o.graphs.front().unwrap().1.touched))
                })
                .unwrap()
                .0
                .clone();
            let (_, old) = state
                .owners
                .get_mut(&victim)
                .unwrap()
                .graphs
                .pop_front()
                .unwrap();
            state.debit(&victim, old.bytes);
            retired.push(old);
        }
        replaced
    }
}

impl State {
    fn tick(&mut self) -> u64 {
        self.clock = self.clock.wrapping_add(1);
        self.clock
    }

    fn debit(&mut self, owner: &str, bytes: usize) {
        self.count -= 1;
        self.bytes -= bytes;
        let account = self.owners.get_mut(owner).unwrap();
        account.bytes -= bytes;
        if account.graphs.is_empty() {
            self.owners.remove(owner);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn graph(version: u64) -> Arc<ModuleGraph> {
        Arc::new(ModuleGraph::single_esm(
            "worker",
            version,
            "page.js",
            "export default 1",
        ))
    }

    #[test]
    fn capacity_is_borrowable_and_churn_evicts_the_largest_owner_first() {
        let cache = GraphCache::default();
        let shared = graph(1);
        cache.put("small", "page".into(), shared.clone());
        for i in 1..MAX_GRAPHS {
            cache.put("busy", i.to_string(), shared.clone());
        }
        assert!(cache.get("busy", "1").is_some());
        // Replacing a key at capacity must not evict an unrelated graph.
        assert_eq!(cache.put("busy", "3".into(), graph(2)), Some(1));
        assert_eq!(cache.put("busy", "3".into(), graph(2)), None);
        assert_eq!(cache.0.lock().count, MAX_GRAPHS);
        cache.put("busy", "new".into(), shared);
        assert!(cache.get("busy", "2").is_none());
        assert!(cache.get("busy", "1").is_some());
        assert_eq!(cache.get("busy", "3").unwrap().version, 2);
        assert!(cache.get("small", "page").is_some());
        assert!(cache.get("busy", "page").is_none());
        assert_eq!(cache.trim(), MAX_GRAPHS);
        assert_eq!(cache.trim(), 0);
    }

    #[test]
    fn logical_budget_counts_shared_bytes_and_preserves_in_flight_versions() {
        let cache = GraphCache::default();
        let live = graph(1);
        let weak = Arc::downgrade(&live);
        cache.store("small", "page".into(), graph(2), 100);
        for key in ["first", "second"] {
            cache.store("busy", key.into(), live.clone(), MAX_BYTES / 2);
        }
        assert!(cache.get("busy", "first").is_none());
        assert!(cache.get("busy", "second").is_some());
        assert_eq!(cache.0.lock().bytes, MAX_BYTES / 2 + 100);
        assert_eq!(
            cache.store("busy", "second".into(), graph(3), MAX_BYTES + 1),
            Some(1)
        );
        assert!(cache.get("busy", "second").is_none());
        assert_eq!(cache.0.lock().owners.len(), 1);
        assert_eq!(cache.trim(), 1);
        assert_eq!(live.version, 1);
        drop(live);
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn concurrent_insertions_cannot_exceed_capacity_or_lose_the_byte_total() {
        let cache = GraphCache::default();
        std::thread::scope(|s| {
            for project in 0..8 {
                let cache = &cache;
                s.spawn(move || {
                    let owner = project.to_string();
                    let entry = graph(project);
                    for i in 0..160 {
                        cache.put(&owner, i.to_string(), entry.clone());
                    }
                });
            }
        });
        let state = cache.0.lock();
        assert_eq!(state.count, MAX_GRAPHS);
        assert_eq!(state.owners.len(), 8);
        let mut total = 0;
        for o in state.owners.values() {
            assert_eq!(o.graphs.len(), MAX_GRAPHS / 8);
            total += o.graphs.values().map(|e| e.bytes).sum::<usize>();
        }
        assert_eq!(state.bytes, total);
    }
}
