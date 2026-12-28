//! Node-local interning of already verified JS. No hash-only retrieval or graph caching.
//! Always require the caller's full bytes, including any source-map comments.

use super::{ModuleFormat, ModuleGraph};
use parking_lot::Mutex;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::{
    collections::VecDeque,
    hash::{BuildHasher, RandomState},
    ops::Deref,
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed},
    },
};

// The only variable-size allocation lives in a Vec, so a stale Weak holds
// fixed-size bookkeeping only. Per-shard FIFO makes eviction independent of
// hits and bounds both index size and the total bytes it can point at.
const SHARDS: usize = 16;
const MAX_ENTRIES: usize = 256;
const MAX_BYTES: usize = 16 << 20;
const MIN_BYTES: usize = 4096;

struct Buffer {
    bytes: Vec<u8>,
    live_bytes: Option<Arc<AtomicUsize>>,
}

impl Drop for Buffer {
    fn drop(&mut self) {
        if let Some(live) = &self.live_bytes {
            live.fetch_sub(self.bytes.len(), Relaxed);
        }
    }
}

/// Immutable module bytes. Cloning never copies the underlying allocation.
/// The serialized representation is the original byte sequence.
#[derive(Clone)]
pub struct ModuleSource(Arc<Buffer>);

impl From<Vec<u8>> for ModuleSource {
    fn from(bytes: Vec<u8>) -> Self {
        Self(Arc::new(Buffer {
            bytes,
            live_bytes: None,
        }))
    }
}

impl AsRef<[u8]> for ModuleSource {
    fn as_ref(&self) -> &[u8] {
        &self.0.bytes
    }
}

impl Deref for ModuleSource {
    type Target = [u8];
    fn deref(&self) -> &Self::Target {
        self.as_ref()
    }
}

impl PartialEq for ModuleSource {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0) || self.as_ref() == other.as_ref()
    }
}
impl Eq for ModuleSource {}

impl std::fmt::Debug for ModuleSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ModuleSource")
            .field("len", &self.len())
            .finish()
    }
}

impl Serialize for ModuleSource {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.as_ref().serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for ModuleSource {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Vec::<u8>::deserialize(deserializer).map(Into::into)
    }
}

#[derive(Default)]
struct Index {
    entries: VecDeque<Slot>,
    bytes: usize,
}

struct Slot {
    hash: u64,
    format: ModuleFormat,
    len: usize,
    buffer: Weak<Buffer>,
}

impl Index {
    fn lookup_or_insert(
        &mut self,
        hash: u64,
        format: ModuleFormat,
        source: &ModuleSource,
    ) -> Option<Arc<Buffer>> {
        let len = source.len();
        if let Some(pos) = self
            .entries
            .iter()
            .position(|slot| slot.hash == hash && slot.format == format && slot.len == len)
        {
            if let Some(existing) = self.entries[pos].buffer.upgrade() {
                return Some(existing);
            }
            self.bytes -= self.entries.remove(pos).unwrap().len;
        }
        while self.entries.len() >= MAX_ENTRIES || self.bytes + len > MAX_BYTES {
            self.bytes -= self.entries.pop_front().unwrap().len;
        }
        self.entries.push_back(Slot {
            hash,
            format,
            len,
            buffer: Arc::downgrade(&source.0),
        });
        self.bytes += len;
        None
    }
}

#[derive(Default)]
struct Pool {
    hasher: RandomState,
    shards: [Mutex<Index>; SHARDS],
    hits: AtomicU64,
    misses: AtomicU64,
    live_bytes: Arc<AtomicUsize>,
}

/// Operator-only aggregate diagnostics. No keys, per-project breakdown or source metadata.
#[derive(Default, Serialize)]
pub struct SharedJsSourceStats {
    pub enabled: bool,
    pub hits: u64,
    pub misses: u64,
    /// Physical payload of live eligible buffers, including any evicted from the index.
    pub live_bytes: usize,
    /// Weak index slots, including expired references not yet reused.
    pub index_entries: usize,
    pub indexed_bytes: usize,
}

impl Pool {
    fn share(&self, graph: &mut ModuleGraph) {
        for entry in graph.modules.values_mut() {
            if matches!(entry.format, ModuleFormat::Esm | ModuleFormat::Classic)
                && (MIN_BYTES..=MAX_BYTES).contains(&entry.source.len())
            {
                // A randomized process-local hash selects a candidate, never a proof of identity.
                let hash = self
                    .hasher
                    .hash_one((entry.format as u8, entry.source.as_ref()));
                self.intern(hash, entry.format, &mut entry.source);
            }
        }
    }

    fn intern(&self, hash: u64, format: ModuleFormat, source: &mut ModuleSource) {
        // A cloned or previously indexed source already shares its allocation.
        let Some(buf) = Arc::get_mut(&mut source.0) else {
            return;
        };
        if buf.live_bytes.is_some() {
            return;
        }
        buf.live_bytes = Some(self.live_bytes.clone());
        self.live_bytes.fetch_add(buf.bytes.len(), Relaxed);
        let candidate = self.shards[hash as usize % SHARDS]
            .lock()
            .lookup_or_insert(hash, format, source);
        // Never hold the shard lock during comparisons or large deallocations.
        if let Some(existing) = candidate
            && existing.bytes == source.as_ref()
        {
            source.0 = existing;
            self.hits.fetch_add(1, Relaxed);
        } else {
            self.misses.fetch_add(1, Relaxed);
        }
    }

    fn stats(&self) -> SharedJsSourceStats {
        let mut stats = SharedJsSourceStats {
            enabled: true,
            hits: self.hits.load(Relaxed),
            misses: self.misses.load(Relaxed),
            live_bytes: self.live_bytes.load(Relaxed),
            ..Default::default()
        };
        for shard in &self.shards {
            let index = shard.lock();
            stats.index_entries += index.entries.len();
            stats.indexed_bytes += index.bytes;
        }
        stats
    }
}

fn pool() -> Option<&'static Pool> {
    static POOL: OnceLock<Option<Pool>> = OnceLock::new();
    POOL.get_or_init(|| {
        // Cold-path timing can reveal duplicate content. Operators opt in per process.
        (std::env::var("MOSETTA_RT_SHARE_JS_SOURCES").as_deref() == Ok("1")).then(Pool::default)
    })
    .as_ref()
}

impl ModuleGraph {
    /// Call once after the loader has authorized and validated these bytes.
    /// Graph identity, execution policy, grants and per-owner charges remain independent.
    pub fn share_js_sources(&mut self) {
        if let Some(pool) = pool() {
            pool.share(self);
        }
    }
}

pub fn shared_js_source_stats() -> SharedJsSourceStats {
    pool().map(Pool::stats).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ModuleEntry;

    #[test]
    fn source_pool_collision_is_not_authority_and_cannot_alias_formats() {
        let pool = Pool::default();
        let mut original = ModuleEntry::esm("x".repeat(MIN_BYTES));
        let mut different = ModuleEntry::esm("x".repeat(MIN_BYTES - 1) + "y");
        let mut same = original.clone();
        // Deserializing a graph on another host must still require the full source.
        let json = serde_json::to_value(&same).unwrap();
        assert_eq!(json["source"], serde_json::json!(vec![b'x'; MIN_BYTES]));
        assert!(serde_json::from_str::<ModuleEntry>(r#"{"format":"esm","hash":"known"}"#).is_err());
        same = serde_json::from_value(json).unwrap();
        let mut classic = ModuleEntry::classic("x".repeat(MIN_BYTES));
        for entry in [&mut original, &mut different, &mut same, &mut classic] {
            pool.intern(0, entry.format, &mut entry.source);
        }
        assert_eq!(different.source[MIN_BYTES - 1], b'y');
        assert_eq!(original.source[MIN_BYTES - 1], b'x');
        assert!(Arc::ptr_eq(&original.source.0, &same.source.0));
        assert!(!Arc::ptr_eq(&original.source.0, &classic.source.0));
        assert_eq!(pool.stats().hits, 1);
        assert_eq!(pool.stats().live_bytes, MIN_BYTES * 3);
    }

    #[test]
    fn source_pool_shares_across_concurrent_public_and_private_graphs_only() {
        let pool = Pool::default();
        let barrier = std::sync::Barrier::new(12);
        let mut graphs = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..12)
                .map(|i| {
                    let (barrier, pool) = (&barrier, &pool);
                    scope.spawn(move || {
                        let path = if i % 2 == 0 {
                            "private/report.js"
                        } else {
                            "public/page.js"
                        };
                        let mut g = ModuleGraph::single_esm(
                            format!("account-{i}"),
                            i,
                            path,
                            " ".repeat(MIN_BYTES) + "//# sourceMappingURL=app.map",
                        );
                        g.bindings = vec![format!("permission-{i}")];
                        let wire = serde_json::to_vec(&g).unwrap();
                        barrier.wait();
                        pool.share(&mut g);
                        assert_eq!(serde_json::to_vec(&g).unwrap(), wire);
                        g
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect::<Vec<_>>()
        });
        let first = &graphs[0].modules[&graphs[0].entry].source;
        let logical = graphs
            .iter()
            .map(|g| g.modules[&g.entry].source.len())
            .sum::<usize>();
        for (i, g) in graphs.iter().enumerate() {
            assert_eq!(g.id, format!("account-{i}"));
            assert_eq!(g.version, i as u64);
            assert_eq!(g.bindings, [format!("permission-{i}")]);
            assert!(Arc::ptr_eq(&first.0, &g.modules[&g.entry].source.0));
        }
        assert_eq!(logical, first.len() * 12);
        assert_eq!(pool.stats().hits, 11);
        assert_eq!(pool.stats().live_bytes, first.len());
        let weak = Arc::downgrade(&first.0);
        let active = graphs.pop().unwrap();
        drop(graphs);
        assert!(weak.upgrade().is_some());
        drop(active);
        assert!(weak.upgrade().is_none());
        assert_eq!(pool.stats().live_bytes, 0);
    }

    #[test]
    fn source_pool_rotation_is_bounded_and_does_not_pin_or_rewrite_graphs() {
        let pool = Pool::default();
        let mut held: ModuleSource = vec![b'a'; MIN_BYTES].into();
        pool.intern(0, ModuleFormat::Esm, &mut held);
        for i in 1..=MAX_ENTRIES * 2 {
            let mut src: ModuleSource = vec![i as u8; MIN_BYTES].into();
            pool.intern((i * SHARDS) as u64, ModuleFormat::Esm, &mut src);
        }
        assert_eq!(pool.stats().index_entries, MAX_ENTRIES);
        assert_eq!(pool.stats().live_bytes, MIN_BYTES);
        assert_eq!(held[0], b'a');
        let mut large: ModuleSource = vec![b'b'; MAX_BYTES].into();
        pool.intern(0, ModuleFormat::Esm, &mut large);
        assert_eq!(pool.stats().index_entries, 1);
        assert_eq!(pool.stats().indexed_bytes, MAX_BYTES);
        drop(large);
        drop(held);
        assert_eq!(pool.stats().live_bytes, 0);
        let mut g = ModuleGraph::single_esm("account", 1, "index.js", " ".repeat(MIN_BYTES - 1));
        g.modules
            .insert("m.wasm".into(), ModuleEntry::wasm(vec![1; MIN_BYTES]));
        g.modules
            .insert("m.json".into(), ModuleEntry::json(" ".repeat(MIN_BYTES)));
        pool.share(&mut g);
        assert_eq!(pool.stats().live_bytes, 0);
    }
}
