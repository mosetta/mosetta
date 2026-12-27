use parking_lot::Mutex;
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

/// Per-route rate limit policy.
#[derive(Debug, Clone)]
pub struct RouteRateLimit {
    pub max_requests: usize,
    pub window: Duration,
}

/// Configuration for [`IngressRateLimiter`].
#[derive(Debug, Clone)]
pub struct RateLimitConfig {
    /// Whether rate limiting is enforced on the public ingress.
    pub enabled: bool,
    /// Default policy for routes without an explicit override.
    pub default_limit: RouteRateLimit,
    /// Optional per-route bucket overrides (`"auth"`, `"api"`, `"s3"`, `"static"`, `"site"`).
    pub route_limits: HashMap<String, RouteRateLimit>,
    /// Upper bound on tracked `(bucket, client_ip)` keys before LRU eviction (OOM guard under IP floods).
    pub max_keys: usize,
    /// Number of shard locks to avoid global contention on multi-core hosts.
    pub shards: usize,
}

impl Default for RateLimitConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            default_limit: RouteRateLimit {
                max_requests: 600,
                window: Duration::from_secs(60),
            },
            route_limits: HashMap::new(),
            max_keys: 10_000,
            shards: 16,
        }
    }
}

/// Decision returned by [`IngressRateLimiter::check`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RateLimitDecision {
    Allowed { remaining: usize },
    Limited { retry_after_secs: u64 },
}

struct ShardState {
    entries: HashMap<String, VecDeque<Instant>>,
    lru_order: VecDeque<String>,
}

/// Memory-bounded, sharded sliding-window rate limiter protecting the ingress against IP floods.
pub struct IngressRateLimiter {
    config: RateLimitConfig,
    shards: Vec<Mutex<ShardState>>,
    max_keys_per_shard: usize,
}

impl IngressRateLimiter {
    pub fn new(config: RateLimitConfig) -> Self {
        let num_shards = config.shards.clamp(1, 64);
        let max_keys_per_shard = config.max_keys.max(1).div_ceil(num_shards);
        let mut shards = Vec::with_capacity(num_shards);
        for _ in 0..num_shards {
            shards.push(Mutex::new(ShardState {
                entries: HashMap::new(),
                lru_order: VecDeque::new(),
            }));
        }
        Self {
            config,
            shards,
            max_keys_per_shard,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.config.enabled
    }

    pub fn tracked_keys(&self) -> usize {
        self.shards.iter().map(|s| s.lock().entries.len()).sum()
    }

    pub fn check(&self, route_bucket: &str, client_ip: &str) -> RateLimitDecision {
        self.check_at(route_bucket, client_ip, Instant::now())
    }

    pub fn check_at(
        &self,
        route_bucket: &str,
        client_ip: &str,
        now: Instant,
    ) -> RateLimitDecision {
        if !self.config.enabled {
            return RateLimitDecision::Allowed {
                remaining: usize::MAX,
            };
        }

        let policy = self
            .config
            .route_limits
            .get(route_bucket)
            .unwrap_or(&self.config.default_limit);
        let max_req = policy.max_requests.max(1);
        let window = policy.window.max(Duration::from_millis(1));
        let key = format!("{route_bucket}:{client_ip}");

        let shard_idx = fnv1a_hash(key.as_bytes()) % self.shards.len();
        let mut shard = self.shards[shard_idx].lock();

        // Check existing sliding window
        if let Some(timestamps) = shard.entries.get_mut(&key) {
            while let Some(&front) = timestamps.front() {
                if now.saturating_duration_since(front) >= window {
                    timestamps.pop_front();
                } else {
                    break;
                }
            }
            if timestamps.len() >= max_req {
                let oldest = *timestamps.front().unwrap_or(&now);
                let elapsed = now.saturating_duration_since(oldest);
                let wait = window.saturating_sub(elapsed);
                let retry_after_secs = wait.as_secs().max(1);
                touch_lru(&mut shard.lru_order, &key);
                return RateLimitDecision::Limited { retry_after_secs };
            }
            timestamps.push_back(now);
            let remaining = max_req.saturating_sub(timestamps.len());
            touch_lru(&mut shard.lru_order, &key);
            return RateLimitDecision::Allowed { remaining };
        }

        // Enforce strict per-shard key cap via LRU eviction (prevents OOM under IP flood)
        while shard.entries.len() >= self.max_keys_per_shard {
            if let Some(oldest_key) = shard.lru_order.pop_front() {
                shard.entries.remove(&oldest_key);
            } else {
                break;
            }
        }

        let mut timestamps = VecDeque::with_capacity(max_req.min(16));
        timestamps.push_back(now);
        shard.entries.insert(key.clone(), timestamps);
        shard.lru_order.push_back(key);

        RateLimitDecision::Allowed {
            remaining: max_req.saturating_sub(1),
        }
    }
}

fn touch_lru(order: &mut VecDeque<String>, key: &str) {
    if let Some(pos) = order.iter().position(|k| k == key) {
        order.remove(pos);
    }
    order.push_back(key.to_string());
}

fn fnv1a_hash(bytes: &[u8]) -> usize {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash as usize
}
