use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use v8::script_compiler::{self, CompileOptions, NoCacheReason, Source};

const MAX_ENTRIES: usize = 128;
const MAX_BYTES: usize = 8 << 20;

#[derive(Default)]
struct Entries {
    bytes: usize,
    entries: VecDeque<([u8; 32], Rc<[u8]>)>,
}

#[derive(Default)]
pub(crate) struct CacheMetrics {
    pub bytes: AtomicUsize,
    pub hits: AtomicU64,
    pub misses: AtomicU64,
}

/// Only this isolate can produce or consume these bytes. V8's own check alone is insufficient
/// for different sources with the same length. The key covers the exact source and its origin.
pub(crate) struct CodeCache {
    inner: RefCell<Entries>,
    metrics: Arc<CacheMetrics>,
}

impl Drop for CodeCache {
    fn drop(&mut self) {
        self.metrics
            .bytes
            .fetch_sub(self.inner.get_mut().bytes, Ordering::Relaxed);
    }
}

impl CodeCache {
    pub fn new(metrics: Arc<CacheMetrics>) -> Self {
        Self {
            inner: RefCell::default(),
            metrics,
        }
    }

    fn lookup(&self, key: &[u8; 32]) -> Option<Rc<[u8]>> {
        let mut inner = self.inner.borrow_mut();
        let pos = inner.entries.iter().position(|(k, _)| k == key)?;
        let entry = inner.entries.remove(pos)?;
        let data = entry.1.clone();
        inner.entries.push_back(entry);
        Some(data)
    }

    fn replace(&self, key: [u8; 32], data: &[u8]) {
        if data.len() > MAX_BYTES {
            return;
        }
        let mut inner = self.inner.borrow_mut();
        let previous = inner.bytes;
        if let Some(pos) = inner.entries.iter().position(|(k, _)| k == &key) {
            inner.bytes -= inner.entries.remove(pos).unwrap().1.len();
        }
        while inner.bytes + data.len() > MAX_BYTES || inner.entries.len() >= MAX_ENTRIES {
            inner.bytes -= inner.entries.pop_front().unwrap().1.len();
        }
        inner.bytes += data.len();
        inner.entries.push_back((key, Rc::from(data)));
        if inner.bytes >= previous {
            self.metrics
                .bytes
                .fetch_add(inner.bytes - previous, Ordering::Relaxed);
        } else {
            self.metrics
                .bytes
                .fetch_sub(previous - inner.bytes, Ordering::Relaxed);
        }
    }

    pub(crate) fn compile<'s>(
        &self,
        scope: &mut v8::PinScope<'s, '_>,
        origin: &v8::ScriptOrigin,
        text: v8::Local<'s, v8::String>,
        specifier: &str,
        code: &str,
    ) -> Option<v8::Local<'s, v8::Module>> {
        let key: [u8; 32] = Sha256::new()
            .chain_update(specifier.len().to_be_bytes())
            .chain_update(specifier)
            .chain_update(code)
            .finalize()
            .into();
        let data = self.lookup(&key);
        if let Some(ref data) = data {
            let mut source =
                Source::new_with_cached_data(text, Some(origin), v8::CachedData::new(data));
            let module = script_compiler::compile_module2(
                scope,
                &mut source,
                CompileOptions::ConsumeCodeCache,
                NoCacheReason::NoReason,
            )?;
            if source.get_cached_data().is_some_and(|d| d.rejected()) {
                self.metrics.misses.fetch_add(1, Ordering::Relaxed);
                // V8 falls back to normal compilation on rejection.
                if let Some(new) = module.get_unbound_module_script(scope).create_code_cache() {
                    self.replace(key, &new);
                }
            } else {
                self.metrics.hits.fetch_add(1, Ordering::Relaxed);
            }
            return Some(module);
        }
        self.metrics.misses.fetch_add(1, Ordering::Relaxed);
        let mut source = Source::new(text, Some(origin));
        let module = script_compiler::compile_module(scope, &mut source)?;
        if let Some(new) = module.get_unbound_module_script(scope).create_code_cache() {
            self.replace(key, &new);
        }
        Some(module)
    }
}
