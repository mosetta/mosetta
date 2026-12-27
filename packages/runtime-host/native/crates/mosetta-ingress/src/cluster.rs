use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type HmacSha256 = Hmac<Sha256>;

pub const CLUSTER_EVENTS_PATH: &str = "/__mosetta_vps_cluster__/events";
pub const HEADER_CLUSTER_NODE: &str = "x-mosetta-cluster-node";
pub const HEADER_CLUSTER_TS: &str = "x-mosetta-cluster-ts";
pub const HEADER_CLUSTER_NONCE: &str = "x-mosetta-cluster-nonce";
pub const HEADER_CLUSTER_SIG: &str = "x-mosetta-cluster-signature";

/// Configuration for [`ClusterEventBus`].
#[derive(Debug, Clone)]
pub struct ClusterBusConfig {
    pub node_id: String,
    /// Shared HMAC-SHA256 secret between cluster nodes (`None` disables incoming events — fail closed).
    pub shared_secret: Option<String>,
    /// Peer internal base URLs (e.g. `http://10.0.0.2:9001`).
    pub peers: Vec<String>,
    /// Maximum allowed clock skew for incoming signed events (replay window).
    pub max_clock_skew: Duration,
    /// Maximum remembered nonces within the replay window.
    pub max_seen_nonces: usize,
}

impl Default for ClusterBusConfig {
    fn default() -> Self {
        Self {
            node_id: "node-local".to_string(),
            shared_secret: None,
            peers: Vec::new(),
            max_clock_skew: Duration::from_secs(60),
            max_seen_nonces: 4_096,
        }
    }
}

/// Invalidations replicated across `stage-vps` nodes over `/__mosetta_vps_cluster__/events`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClusterEvent {
    InvalidateProject {
        project_id: String,
    },
    InvalidateHost {
        host: String,
    },
    InvalidatePath {
        host: String,
        path: String,
    },
    InvalidateRegistry,
    EvictModule {
        module_id: String,
        version: Option<u64>,
    },
    ClearAll,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClusterAuthError {
    NotConfigured,
    MissingHeader(&'static str),
    InvalidTimestamp,
    TimestampOutOfWindow,
    ReplayDetected,
    InvalidSignature,
    InvalidPayload(String),
}

struct NonceReplayGuard {
    seen: HashMap<String, u64>,
    order: VecDeque<String>,
    max_entries: usize,
}

impl NonceReplayGuard {
    fn new(max_entries: usize) -> Self {
        Self {
            seen: HashMap::new(),
            order: VecDeque::new(),
            max_entries: max_entries.max(16),
        }
    }

    fn check_and_insert(&mut self, nonce: &str, now_secs: u64, window_secs: u64) -> bool {
        // Evict expired nonces from front
        while let Some(front_key) = self.order.front() {
            let expired = self
                .seen
                .get(front_key)
                .map(|&ts| now_secs.saturating_sub(ts) > window_secs)
                .unwrap_or(true);
            if expired {
                if let Some(k) = self.order.pop_front() {
                    self.seen.remove(&k);
                }
            } else {
                break;
            }
        }

        if self.seen.contains_key(nonce) {
            return false;
        }

        while self.seen.len() >= self.max_entries {
            if let Some(old) = self.order.pop_front() {
                self.seen.remove(&old);
            } else {
                break;
            }
        }
        self.seen.insert(nonce.to_string(), now_secs);
        self.order.push_back(nonce.to_string());
        true
    }
}

/// Authenticated HMAC-SHA256 + timestamp/nonce replay-protected inter-node cluster bus.
pub struct ClusterEventBus {
    config: ClusterBusConfig,
    replay_guard: Mutex<NonceReplayGuard>,
    client: reqwest::Client,
}

impl ClusterEventBus {
    pub fn new(config: ClusterBusConfig) -> Self {
        let max_nonces = config.max_seen_nonces;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .connect_timeout(Duration::from_secs(1))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            config,
            replay_guard: Mutex::new(NonceReplayGuard::new(max_nonces)),
            client,
        }
    }

    pub fn node_id(&self) -> &str {
        &self.config.node_id
    }

    pub fn peers(&self) -> &[String] {
        &self.config.peers
    }

    pub fn is_configured(&self) -> bool {
        self.config
            .shared_secret
            .as_deref()
            .map(|s| !s.is_empty())
            .unwrap_or(false)
    }

    /// Compute lowercase hex HMAC-SHA256 over `"{node_id}\n{timestamp}\n{nonce}\n" || body`.
    pub fn sign_payload(
        secret: &str,
        node_id: &str,
        timestamp_secs: u64,
        nonce: &str,
        body: &[u8],
    ) -> String {
        let mut mac =
            HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
        mac.update(node_id.as_bytes());
        mac.update(b"\n");
        mac.update(timestamp_secs.to_string().as_bytes());
        mac.update(b"\n");
        mac.update(nonce.as_bytes());
        mac.update(b"\n");
        mac.update(body);
        hex_encode(&mac.finalize().into_bytes())
    }

    /// Verify incoming signed cluster event (constant-time HMAC + timestamp window + nonce replay guard).
    pub fn verify_incoming(
        &self,
        headers: &http::HeaderMap,
        body: &[u8],
        now: SystemTime,
    ) -> Result<ClusterEvent, ClusterAuthError> {
        let Some(secret) = self
            .config
            .shared_secret
            .as_deref()
            .filter(|s| !s.is_empty())
        else {
            return Err(ClusterAuthError::NotConfigured);
        };

        let node_id = headers
            .get(HEADER_CLUSTER_NODE)
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
            .ok_or(ClusterAuthError::MissingHeader(HEADER_CLUSTER_NODE))?;
        let ts_raw = headers
            .get(HEADER_CLUSTER_TS)
            .and_then(|v| v.to_str().ok())
            .ok_or(ClusterAuthError::MissingHeader(HEADER_CLUSTER_TS))?;
        let nonce = headers
            .get(HEADER_CLUSTER_NONCE)
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or(ClusterAuthError::MissingHeader(HEADER_CLUSTER_NONCE))?;
        let sig_hex = headers
            .get(HEADER_CLUSTER_SIG)
            .and_then(|v| v.to_str().ok())
            .ok_or(ClusterAuthError::MissingHeader(HEADER_CLUSTER_SIG))?;

        let ts: u64 = ts_raw
            .parse()
            .map_err(|_| ClusterAuthError::InvalidTimestamp)?;
        let now_secs = now
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let max_skew = self.config.max_clock_skew.as_secs();
        if now_secs.abs_diff(ts) > max_skew {
            return Err(ClusterAuthError::TimestampOutOfWindow);
        }

        let sig_bytes = hex_decode(sig_hex).ok_or(ClusterAuthError::InvalidSignature)?;
        let mut mac =
            HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
        mac.update(node_id.as_bytes());
        mac.update(b"\n");
        mac.update(ts_raw.as_bytes());
        mac.update(b"\n");
        mac.update(nonce.as_bytes());
        mac.update(b"\n");
        mac.update(body);
        mac.verify_slice(&sig_bytes)
            .map_err(|_| ClusterAuthError::InvalidSignature)?;

        // Check replay ONLY after cryptographic authentication succeeds so unauthenticated
        // callers cannot pollute the nonce table.
        let nonce_key = format!("{node_id}:{nonce}");
        if !self
            .replay_guard
            .lock()
            .check_and_insert(&nonce_key, now_secs, max_skew.saturating_mul(2).max(60))
        {
            return Err(ClusterAuthError::ReplayDetected);
        }

        serde_json::from_slice::<ClusterEvent>(body)
            .map_err(|e| ClusterAuthError::InvalidPayload(e.to_string()))
    }

    /// Broadcast an invalidation event to all configured peer internal listeners.
    /// Returns the number of peers that accepted (`2xx`) the event.
    pub async fn broadcast(&self, event: &ClusterEvent) -> Result<usize, String> {
        let Some(secret) = self
            .config
            .shared_secret
            .as_deref()
            .filter(|s| !s.is_empty())
        else {
            return Err("cluster shared_secret is not configured".to_string());
        };
        let body = serde_json::to_vec(event).map_err(|e| e.to_string())?;
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();

        let mut delivered = 0usize;
        for peer in &self.config.peers {
            let nonce = uuid::Uuid::new_v4().to_string();
            let sig = Self::sign_payload(secret, &self.config.node_id, now_secs, &nonce, &body);
            let url = format!("{}{}", peer.trim_end_matches('/'), CLUSTER_EVENTS_PATH);
            let resp = self
                .client
                .post(&url)
                .header(HEADER_CLUSTER_NODE, &self.config.node_id)
                .header(HEADER_CLUSTER_TS, now_secs.to_string())
                .header(HEADER_CLUSTER_NONCE, &nonce)
                .header(HEADER_CLUSTER_SIG, &sig)
                .header("content-type", "application/json")
                .body(body.clone())
                .send()
                .await;
            if let Ok(r) = resp
                && r.status().is_success()
            {
                delivered += 1;
            }
        }
        Ok(delivered)
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if !s.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let (chunks, _) = s.as_bytes().as_chunks::<2>();
    for chunk in chunks {
        let hi = from_hex_digit(chunk[0])?;
        let lo = from_hex_digit(chunk[1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn from_hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
