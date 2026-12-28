//! Per-process best-effort response cache. No V8 handles, grants or request bodies are retained.
use mosetta_host_api::{
    CacheOpUsage, EngineError, HostOpResponse, HttpResponseData, InvocationGrant,
};
use parking_lot::Mutex;
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::watch;

const MAX_VALUE: usize = 2 << 20;
const MAX_TOTAL: usize = 32 << 20;
const MAX_SCOPE: usize = 8 << 20;
const MAX_ITEMS: usize = 4096;
const MAX_PENDING: usize = 256;
type Key = (Arc<str>, String);

struct Entry {
    data: Arc<HttpResponseData>,
    size: usize,
    until: Instant,
}

#[derive(Default)]
struct Store {
    entries: HashMap<Key, Entry>,
    order: VecDeque<Key>,
    usage: HashMap<Arc<str>, usize>,
    total: usize,
    pending: HashMap<Key, (String, Instant, watch::Sender<()>)>,
}

impl Store {
    fn remove(&mut self, key: &Key) -> bool {
        let Some(old) = self.entries.remove(key) else {
            return false;
        };
        self.total -= old.size;
        if let Some(bytes) = self.usage.get_mut(&key.0) {
            *bytes -= old.size;
            if *bytes == 0 {
                self.usage.remove(&key.0);
            }
        }
        self.order.retain(|k| k != key);
        true
    }

    fn put(&mut self, key: Key, data: HttpResponseData, now: Instant) -> Option<usize> {
        let ttl = public_ttl(&data)?;
        let size = 256
            + key.0.len()
            + 2 * key.1.len()
            + data.body.len()
            + data
                .headers
                .iter()
                .map(|(k, v)| k.len() + v.len() + 48)
                .sum::<usize>();
        if size > MAX_VALUE {
            return None;
        }
        self.remove(&key);
        loop {
            let over_scope = self.usage.get(&key.0).copied().unwrap_or_default() + size > MAX_SCOPE;
            if !over_scope && self.total + size <= MAX_TOTAL && self.entries.len() < MAX_ITEMS {
                break;
            }
            let victim = self
                .order
                .iter()
                .find(|k| !over_scope || k.0 == key.0)
                .cloned()?;
            self.remove(&victim);
        }
        *self.usage.entry(key.0.clone()).or_default() += size;
        self.total += size;
        self.order.push_back(key.clone());
        self.entries.insert(
            key,
            Entry {
                data: Arc::new(data),
                size,
                until: now + ttl,
            },
        );
        Some(size)
    }
}

fn public_ttl(data: &HttpResponseData) -> Option<Duration> {
    if data.status != 200 || data.headers.len() > 128 {
        return None;
    }
    let mut public = false;
    let mut ttl = None;
    for (k, v) in &data.headers {
        match k.to_ascii_lowercase().as_str() {
            "set-cookie" | "set-cookie2" | "authorization" | "vary" | "www-authenticate" => {
                return None;
            }
            "cache-control" => {
                for directive in v.split(',') {
                    let (name, value) = directive
                        .trim()
                        .split_once('=')
                        .unwrap_or((directive.trim(), ""));
                    match name.trim().to_ascii_lowercase().as_str() {
                        "public" => public = true,
                        "private" | "no-store" | "no-cache" => return None,
                        "max-age" | "s-maxage" => {
                            let secs = value.trim().trim_matches('"').parse::<u64>().ok()?;
                            ttl = Some(ttl.unwrap_or(86400u64).min(secs));
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    ttl.filter(|n| public && *n > 0).map(Duration::from_secs)
}

#[derive(Default)]
pub(crate) struct ResponseCache(Mutex<Store>);

impl ResponseCache {
    pub(crate) async fn op(
        &self,
        grant: &InvocationGrant,
        operation: &str,
        url: String,
        data: Option<HttpResponseData>,
    ) -> Result<HostOpResponse, EngineError> {
        grant.check_binding("CACHE")?;
        if url.is_empty() || url.len() > 4096 {
            return Err(EngineError::HostOpError("invalid cache key".into()));
        }
        let scope =
            grant
                .scope()
                .cache_scope
                .clone()
                .ok_or_else(|| EngineError::CapabilityRevoked {
                    reason: "cache scope missing".into(),
                })?;
        let key = (scope, url);
        let id = &grant.spec().invocation_id;
        loop {
            grant.check_active()?;
            let (mut rx, until) = {
                let mut s = self.0.lock();
                let now = Instant::now();
                s.pending.retain(|_, (_, until, _)| *until > now);
                if s.entries.get(&key).is_some_and(|e| e.until <= now) {
                    s.remove(&key);
                }
                match operation {
                    "put" | "fill" => {
                        if operation == "fill"
                            && !s.pending.get(&key).is_some_and(|(owner, _, _)| owner == id)
                        {
                            return Ok(HostOpResponse::Json(json!(false)));
                        }
                        let data = data.ok_or_else(|| {
                            EngineError::HostOpError("missing cache response".into())
                        })?;
                        let stored_bytes = s.put(key.clone(), data, now);
                        s.pending.remove(&key);
                        if let Some(bytes) = stored_bytes {
                            grant.record_cache_op(CacheOpUsage {
                                hit: false,
                                miss: false,
                                write_bytes: bytes as u64,
                            });
                        }
                        return Ok(HostOpResponse::Json(json!(stored_bytes.is_some())));
                    }
                    "delete" => {
                        s.pending.remove(&key);
                        return Ok(HostOpResponse::Json(json!(s.remove(&key))));
                    }
                    "release" => {
                        if s.pending.get(&key).is_some_and(|(owner, _, _)| owner == id) {
                            s.pending.remove(&key);
                        }
                        return Ok(HostOpResponse::Ok);
                    }
                    "match" | "acquire" => {}
                    _ => return Err(EngineError::HostOpError("unknown cache operation".into())),
                }
                if let Some(entry) = s.entries.get(&key) {
                    let data = entry.data.clone();
                    drop(s);
                    grant.record_cache_op(CacheOpUsage {
                        hit: true,
                        miss: false,
                        write_bytes: 0,
                    });
                    return Ok(HostOpResponse::Http((*data).clone()));
                }
                if operation == "match" {
                    grant.record_cache_op(CacheOpUsage {
                        hit: false,
                        miss: true,
                        write_bytes: 0,
                    });
                    return Ok(HostOpResponse::Ok);
                }
                if let Some((owner, until, done)) = s.pending.get(&key) {
                    if owner == id {
                        return Err(EngineError::HostOpError("recursive cache fill".into()));
                    }
                    (done.subscribe(), *until)
                } else {
                    if s.pending.len() < MAX_PENDING {
                        let (tx, _) = watch::channel(());
                        s.pending
                            .insert(key, (id.clone(), now + Duration::from_secs(2), tx));
                    }
                    grant.record_cache_op(CacheOpUsage {
                        hit: false,
                        miss: true,
                        write_bytes: 0,
                    });
                    return Ok(HostOpResponse::Ok);
                }
            };
            let stop = grant.cancel_token();
            tokio::select! {
                _ = stop.cancelled()=>return Err(EngineError::Cancelled),
                _ = rx.changed()=>{},
                _ = tokio::time::sleep_until(grant.deadline().map_or(until,|d|d.min(until)).into())=>{},
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mosetta_host_api::{CallScope, GrantSpec};

    fn grant(name: &str, scope: &str) -> Arc<InvocationGrant> {
        InvocationGrant::scoped(
            GrantSpec {
                invocation_id: name.into(),
                allowed_bindings: vec!["CACHE".into()],
                ..Default::default()
            },
            CallScope {
                cache_scope: Some(scope.into()),
                ..Default::default()
            },
        )
    }
    fn public() -> HttpResponseData {
        HttpResponseData {
            status: 200,
            headers: vec![("cache-control".into(), "public, max-age=120".into())],
            body: vec![1],
        }
    }
    #[test]
    fn cache_policy_and_capacity() {
        let mut store = Store::default();
        let now = Instant::now();
        for (key, val) in [
            ("Set-Cookie", "session=value"),
            ("Vary", "Origin"),
            ("Cache-Control", "no-store"),
            ("Cache-Control", "private"),
            ("cache-control", "max-age=0"),
            ("cache-control", "no-cache"),
        ] {
            let mut data = public();
            data.headers.push((key.into(), val.into()));
            assert!(public_ttl(&data).is_none());
        }
        let mut data = public();
        data.body = vec![0; MAX_VALUE];
        assert!(store.put(("scope".into(), "x".into()), data, now).is_none());
        for j in 0..6 {
            for i in 0..10 {
                let mut data = public();
                data.body = vec![0; 1024 * 1024];
                assert!(store.put((j.to_string().into(), i.to_string()), data, now).is_some());
                assert!(store.total <= MAX_TOTAL && store.usage.values().all(|v| *v <= MAX_SCOPE));
            }
        }
        assert_eq!(store.entries.len(), store.order.len());
    }

    #[tokio::test]
    async fn cache_expiry_owner_failure_waiter_cancellation_revocation_and_isolation() {
        let cache = ResponseCache::default();
        let owner = grant("1", "a");
        let waiter = grant("2", "a");
        let other = grant("3", "b");
        let key = || "json:index".to_string();
        cache.op(&owner, "acquire", key(), None).await.unwrap();
        let wait = cache.op(&waiter, "acquire", key(), None);
        tokio::pin!(wait);
        assert!(
            tokio::time::timeout(Duration::from_millis(5), &mut wait)
                .await
                .is_err()
        );
        waiter.revoke("disconnect");
        assert!(wait.await.is_err());
        cache.op(&owner, "release", key(), None).await.unwrap();
        let next = grant("4", "a");
        cache.op(&next, "acquire", key(), None).await.unwrap();
        cache
            .op(&next, "fill", key(), Some(public()))
            .await
            .unwrap();
        assert!(matches!(
            cache.op(&owner, "acquire", key(), None).await,
            Ok(HostOpResponse::Http(_))
        ));
        assert!(matches!(
            cache.op(&other, "match", key(), None).await,
            Ok(HostOpResponse::Ok)
        ));
        owner.revoke("finished");
        assert!(cache.op(&owner, "match", key(), None).await.is_err());
        assert!(
            cache
                .op(&owner, "put", key(), Some(public()))
                .await
                .is_err()
        );
        cache.0.lock().entries.values_mut().next().unwrap().until = Instant::now();
        assert!(matches!(
            cache.op(&next, "match", key(), None).await,
            Ok(HostOpResponse::Ok)
        ));
    }

    #[tokio::test]
    async fn concurrent_miss_fills_once_and_superseded_writer_cannot_overwrite() {
        let cache = Arc::new(ResponseCache::default());
        let key = || "json:categories".to_owned();
        let first = grant("first", "scope");
        assert!(matches!(
            cache.op(&first, "acquire", key(), None).await,
            Ok(HostOpResponse::Ok)
        ));
        let mut jobs = tokio::task::JoinSet::new();
        for i in 0..8 {
            let c = cache.clone();
            let waiter = grant(&i.to_string(), "scope");
            jobs.spawn(async move {
                assert!(matches!(c.op(&waiter,"acquire",key(),None).await,
                        Ok(HostOpResponse::Http(data)) if data.body==[2]));
            });
        }
        tokio::task::yield_now().await;
        assert!(jobs.try_join_next().is_none());
        let writer = grant("replacement", "scope");
        let mut fresh = public();
        fresh.body = vec![2];
        cache.op(&writer, "put", key(), Some(fresh)).await.unwrap();
        assert!(
            matches!(cache.op(&first,"fill",key(),Some(public())).await,Ok(HostOpResponse::Json(v)) if v==false)
        );
        tokio::time::timeout(Duration::from_secs(1), jobs.join_all())
            .await
            .unwrap();
        assert!(
            matches!(cache.op(&first,"delete",key(),None).await,Ok(HostOpResponse::Json(v)) if v==true)
        );
        assert!(matches!(
            cache.op(&writer, "match", key(), None).await,
            Ok(HostOpResponse::Ok)
        ));
    }
}
