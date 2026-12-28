use crate::config::normalize_host;
use crate::registry::HostRegistry;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use dashmap::DashMap;
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlValue};
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use p256::pkcs8::{DecodePrivateKey, EncodePrivateKey, LineEnding};
use parking_lot::Mutex;
use rand_core::{OsRng, RngCore};
use rcgen::{BasicConstraints, Certificate, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::io::Cursor;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use thiserror::Error;
use tokio::sync::watch;

const KEY_ENVELOPE_RAW: &[u8; 5] = b"MRAW1";
const KEY_ENVELOPE_ENC: &[u8; 5] = b"MENC1";

/// Default Let's Encrypt v2 production directory URL.
pub const LETS_ENCRYPT_PRODUCTION_DIRECTORY: &str =
    "https://acme-v02.api.letsencrypt.org/directory";
/// Default Cloudflare DNS API v4 base URL.
pub const CLOUDFLARE_API_BASE: &str = "https://api.cloudflare.com/client/v4";

/// Errors produced by on-demand TLS / ACME certificate management.
#[derive(Debug, Error)]
pub enum AcmeError {
    #[error("domain not allowed by HostRegistry: {0}")]
    DomainNotAllowed(String),
    #[error("registry lookup failed (fail-closed): {0}")]
    RegistryUnavailable(String),
    #[error("ACME issuance rate-limited")]
    RateLimited,
    #[error("ACME issuance in backoff for domain {domain} ({retry_after_secs}s remaining)")]
    InBackoff { domain: String, retry_after_secs: u64 },
    #[error("ACME protocol error: {0}")]
    Protocol(String),
    #[error("DNS-01 provider error: {0}")]
    DnsProvider(String),
    #[error("certificate crypto/parse error: {0}")]
    Crypto(String),
    #[error("certificate storage error: {0}")]
    Storage(String),
}

/// Certificate issuance strategy for [`AcmeManager`].
#[derive(Debug, Clone)]
pub enum AcmeMode {
    /// RFC 8555 `http-01` challenge served on port `:80` (`/.well-known/acme-challenge/<token>`).
    Http01,
    /// RFC 8555 `dns-01` challenge via Cloudflare DNS API v4 (supports wildcard `*.<projectsDomain>`).
    CloudflareDns01 {
        api_token: String,
        api_base: String,
        /// Optional wildcard base domain (e.g. `sites.mosetta.link` or `mosetta.link`).
        /// Approved single-label subdomains under this base share one `*.<base>` wildcard cert.
        wildcard_base_domain: Option<String>,
    },
    /// Built-in self-signed Local CA (`rcgen`) for `mosetta dev` and offline integration tests.
    LocalCa,
}

/// Full configuration for [`AcmeManager`].
#[derive(Debug, Clone)]
pub struct AcmeConfig {
    pub mode: AcmeMode,
    pub directory_url: String,
    pub contact_email: Option<String>,
    pub registry_namespace: String,
    pub persist_in_sql: bool,
    pub certs_dir: Option<PathBuf>,
    /// Optional 32-byte AES-256-GCM key used to encrypt private keys stored in SQLite / on disk.
    pub encryption_key: Option<[u8; 32]>,
    /// Proactively renew certificates when remaining lifetime drops below this threshold (default 30d).
    pub renew_before: Duration,
    /// Periodic background scan interval for certificate renewals.
    pub renewal_check_interval: Duration,
    /// Initial per-domain failure backoff.
    pub initial_backoff: Duration,
    /// Maximum per-domain failure backoff.
    pub max_backoff: Duration,
    /// Sliding-window global order cap to protect ACME quotas.
    pub max_orders_per_window: usize,
    pub rate_limit_window: Duration,
    /// Wait after publishing a DNS-01 proof before asking the CA to resolve it.
    pub dns_propagation_delay: Duration,
    /// Challenge & order polling interval/timeout.
    pub challenge_poll_interval: Duration,
    pub challenge_timeout: Duration,
    /// Default validity lifetime assigned to Local CA issued certificates.
    pub local_ca_cert_ttl: Duration,
    /// Allow self-signed TLS on the ACME directory / DNS API endpoint (for local test mocks).
    pub accept_invalid_acme_certs: bool,
}

impl Default for AcmeConfig {
    fn default() -> Self {
        Self {
            mode: AcmeMode::LocalCa,
            directory_url: LETS_ENCRYPT_PRODUCTION_DIRECTORY.to_string(),
            contact_email: None,
            registry_namespace: "registry".to_string(),
            persist_in_sql: true,
            certs_dir: None,
            encryption_key: None,
            renew_before: Duration::from_secs(30 * 86_400),
            renewal_check_interval: Duration::from_secs(3600),
            initial_backoff: Duration::from_secs(5),
            max_backoff: Duration::from_secs(300),
            max_orders_per_window: 20,
            rate_limit_window: Duration::from_secs(60),
            dns_propagation_delay: Duration::from_secs(20),
            challenge_poll_interval: Duration::from_millis(250),
            challenge_timeout: Duration::from_secs(60),
            local_ca_cert_ttl: Duration::from_secs(90 * 86_400),
            accept_invalid_acme_certs: false,
        }
    }
}

/// Shared in-memory HTTP-01 challenge responder map (`token -> key_authorization`).
#[derive(Debug, Default)]
pub struct Http01ChallengeStore {
    tokens: DashMap<String, String>,
}

impl Http01ChallengeStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn insert(&self, token: impl Into<String>, key_auth: impl Into<String>) {
        self.tokens.insert(token.into(), key_auth.into());
    }

    pub fn get(&self, token: &str) -> Option<String> {
        self.tokens.get(token).map(|v| v.value().clone())
    }

    pub fn remove(&self, token: &str) {
        self.tokens.remove(token);
    }
}

struct Http01TokenGuard {
    store: Arc<Http01ChallengeStore>,
    token: String,
}

impl Drop for Http01TokenGuard {
    fn drop(&mut self) {
        self.store.remove(&self.token);
    }
}

/// Cached TLS certificate + parsed `rustls::sign::CertifiedKey`.
#[derive(Clone)]
pub struct StoredCert {
    pub domain: String,
    pub cert_chain_pem: Vec<u8>,
    pub private_key_pem: Vec<u8>,
    pub not_after_unix: u64,
    pub issued_at_unix: u64,
    pub issuer: String,
    pub certified_key: Arc<CertifiedKey>,
}

impl StoredCert {
    pub fn is_expired_at(&self, now_unix: u64) -> bool {
        now_unix >= self.not_after_unix
    }

    pub fn needs_renewal_at(&self, now_unix: u64, renew_before: Duration) -> bool {
        self.not_after_unix.saturating_sub(now_unix) <= renew_before.as_secs()
    }
}

/// Lock-free observability metrics for [`AcmeManager`] (zero secrets or PII).
#[derive(Debug, Default)]
pub struct AcmeMetrics {
    pub orders_started: AtomicU64,
    pub orders_succeeded: AtomicU64,
    pub orders_failed: AtomicU64,
    pub cache_hits: AtomicU64,
    pub singleflight_coalesced: AtomicU64,
    pub denied_unregistered: AtomicU64,
    pub renewals_succeeded: AtomicU64,
    pub rate_limited: AtomicU64,
    pub backoff_rejected: AtomicU64,
}

/// Serializable point-in-time snapshot of [`AcmeMetrics`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcmeMetricsSnapshot {
    pub orders_started: u64,
    pub orders_succeeded: u64,
    pub orders_failed: u64,
    pub cache_hits: u64,
    pub singleflight_coalesced: u64,
    pub denied_unregistered: u64,
    pub renewals_succeeded: u64,
    pub rate_limited: u64,
    pub backoff_rejected: u64,
    pub cached_certs: usize,
}

struct LocalCaAuthority {
    ca_cert: Certificate,
    ca_key: KeyPair,
    ca_cert_pem: Vec<u8>,
}

impl LocalCaAuthority {
    fn generate() -> Result<Self, AcmeError> {
        let mut params = CertificateParams::default();
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params
            .distinguished_name
            .push(DnType::CommonName, "Mosetta Local Development CA");
        let ca_key = KeyPair::generate().map_err(|e| AcmeError::Crypto(e.to_string()))?;
        let ca_cert = params
            .self_signed(&ca_key)
            .map_err(|e| AcmeError::Crypto(e.to_string()))?;
        let ca_cert_pem = ca_cert.pem().into_bytes();
        Ok(Self {
            ca_cert,
            ca_key,
            ca_cert_pem,
        })
    }

    fn issue_leaf(&self, domain: &str) -> Result<(Vec<u8>, Vec<u8>), AcmeError> {
        let mut params =
            CertificateParams::new(vec![domain.to_string()]).map_err(|e| AcmeError::Crypto(e.to_string()))?;
        params
            .distinguished_name
            .push(DnType::CommonName, domain);
        params
            .extended_key_usages
            .push(ExtendedKeyUsagePurpose::ServerAuth);
        let leaf_key = KeyPair::generate().map_err(|e| AcmeError::Crypto(e.to_string()))?;
        let leaf_cert = params
            .signed_by(&leaf_key, &self.ca_cert, &self.ca_key)
            .map_err(|e| AcmeError::Crypto(e.to_string()))?;

        let mut chain = leaf_cert.pem().into_bytes();
        if !chain.ends_with(b"\n") {
            chain.push(b'\n');
        }
        chain.extend_from_slice(&self.ca_cert_pem);
        Ok((chain, leaf_key.serialize_pem().into_bytes()))
    }
}

struct BackoffEntry {
    failures: u32,
    until: Instant,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcmeDirectory {
    new_nonce: String,
    new_account: String,
    new_order: String,
}

struct AcmeAccountState {
    signing_key: SigningKey,
    account_url: Option<String>,
    directory: Option<AcmeDirectory>,
    nonce: Option<String>,
}

type SingleflightOutcome = Option<Result<Arc<StoredCert>, String>>;
type SingleflightTx = watch::Sender<SingleflightOutcome>;
type SingleflightRx = watch::Receiver<SingleflightOutcome>;

/// Production on-demand ACME + Local CA certificate manager with:
/// - Fail-closed domain validation against [`HostRegistry`] BEFORE any ACME request
/// - 3 modes: `HTTP-01`, `Cloudflare DNS-01` (wildcard `*.<projectsDomain>`), and `Local CA`
/// - Per-domain singleflight (50+ simultaneous handshakes -> 1 ACME order)
/// - In-memory `CertifiedKey` cache + persistent encrypted SQLite (`registry.sqlite`) & disk storage
/// - Proactive auto-renewal + per-domain exponential backoff + global sliding-window rate limit
pub struct AcmeManager {
    config: AcmeConfig,
    sql: Option<Arc<SqlEngine>>,
    http01_store: Arc<Http01ChallengeStore>,
    certs: DashMap<String, Arc<StoredCert>>,
    in_flight: DashMap<String, SingleflightRx>,
    backoffs: Mutex<std::collections::HashMap<String, BackoffEntry>>,
    order_timestamps: Mutex<VecDeque<Instant>>,
    account: tokio::sync::Mutex<AcmeAccountState>,
    local_ca: Option<LocalCaAuthority>,
    http_client: reqwest::Client,
    metrics: Arc<AcmeMetrics>,
}

impl AcmeManager {
    pub fn new(config: AcmeConfig, sql: Option<Arc<SqlEngine>>) -> Result<Arc<Self>, AcmeError> {
        let local_ca = match config.mode {
            AcmeMode::LocalCa => Some(LocalCaAuthority::generate()?),
            _ => None,
        };

        let signing_key = load_or_generate_account_key(config.certs_dir.as_ref())?;
        let http_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .danger_accept_invalid_certs(config.accept_invalid_acme_certs)
            .build()
            .map_err(|e| AcmeError::Protocol(format!("failed building ACME HTTP client: {e}")))?;

        let manager = Arc::new(Self {
            config,
            sql,
            http01_store: Http01ChallengeStore::new(),
            certs: DashMap::new(),
            in_flight: DashMap::new(),
            backoffs: Mutex::new(std::collections::HashMap::new()),
            order_timestamps: Mutex::new(VecDeque::new()),
            account: tokio::sync::Mutex::new(AcmeAccountState {
                signing_key,
                account_url: None,
                directory: None,
                nonce: None,
            }),
            local_ca,
            http_client,
            metrics: Arc::new(AcmeMetrics::default()),
        });

        Ok(manager)
    }

    pub fn config(&self) -> &AcmeConfig {
        &self.config
    }

    pub fn http01_store(&self) -> Arc<Http01ChallengeStore> {
        self.http01_store.clone()
    }

    pub fn local_ca_cert_pem(&self) -> Option<&[u8]> {
        self.local_ca.as_ref().map(|ca| ca.ca_cert_pem.as_slice())
    }

    pub fn metrics(&self) -> AcmeMetricsSnapshot {
        AcmeMetricsSnapshot {
            orders_started: self.metrics.orders_started.load(Ordering::Relaxed),
            orders_succeeded: self.metrics.orders_succeeded.load(Ordering::Relaxed),
            orders_failed: self.metrics.orders_failed.load(Ordering::Relaxed),
            cache_hits: self.metrics.cache_hits.load(Ordering::Relaxed),
            singleflight_coalesced: self.metrics.singleflight_coalesced.load(Ordering::Relaxed),
            denied_unregistered: self.metrics.denied_unregistered.load(Ordering::Relaxed),
            renewals_succeeded: self.metrics.renewals_succeeded.load(Ordering::Relaxed),
            rate_limited: self.metrics.rate_limited.load(Ordering::Relaxed),
            backoff_rejected: self.metrics.backoff_rejected.load(Ordering::Relaxed),
            cached_certs: self.certs.len(),
        }
    }

    /// Initialize persistent certificate table in `registry.sqlite` and warm memory cache.
    pub async fn init_storage(&self) -> Result<(), AcmeError> {
        if let Some(ref dir) = self.config.certs_dir {
            std::fs::create_dir_all(dir)
                .map_err(|e| AcmeError::Storage(format!("create certs_dir failed: {e}")))?;
        }
        if self.config.persist_in_sql
            && let Some(ref sql) = self.sql
        {
            sql.query_prepared(
                &self.config.registry_namespace,
                PreparedSql::new(
                    "CREATE TABLE IF NOT EXISTS vps_tls_certificates (
                        domain TEXT PRIMARY KEY,
                        cert_pem BLOB NOT NULL,
                        key_pem_enc BLOB NOT NULL,
                        not_after_unix INTEGER NOT NULL,
                        issued_at_unix INTEGER NOT NULL,
                        issuer TEXT NOT NULL
                    )",
                    vec![],
                ),
                QueryPriority::High,
            )
            .await
            .map_err(|e| AcmeError::Storage(format!("init vps_tls_certificates failed: {e}")))?;

            let rows = sql
                .query_prepared(
                    &self.config.registry_namespace,
                    PreparedSql::new(
                        "SELECT domain, cert_pem, key_pem_enc, not_after_unix, issued_at_unix, issuer FROM vps_tls_certificates",
                        vec![],
                    ),
                    QueryPriority::High,
                )
                .await
                .map_err(|e| AcmeError::Storage(format!("load certs from SQL failed: {e}")))?;

            for row in rows.rows {
                if let Ok(cert) = self.decode_sql_row(&row) {
                    self.certs.insert(cert.domain.clone(), Arc::new(cert));
                }
            }
        }
        Ok(())
    }

    /// Map a validated SNI hostname to the certificate domain (wildcard `*.<base>` when configured
    /// in Cloudflare DNS-01 mode for single-label subdomains, otherwise exact hostname).
    pub fn certificate_target_for_host(&self, normalized_host: &str) -> String {
        if let AcmeMode::CloudflareDns01 {
            wildcard_base_domain: Some(ref base),
            ..
        } = self.config.mode
        {
            let norm_base = normalize_host(base);
            if !norm_base.is_empty() {
                let suffix = format!(".{norm_base}");
                if let Some(sub) = normalized_host.strip_suffix(&suffix)
                    && !sub.is_empty()
                    && !sub.contains('.')
                {
                    return format!("*.{norm_base}");
                }
            }
        }
        normalized_host.to_string()
    }

    /// Resolve a certificate synchronously from memory cache (exact or wildcard match) if valid.
    pub fn get_cached_certified_key(&self, raw_host: &str) -> Option<Arc<CertifiedKey>> {
        let host = normalize_host(raw_host);
        if host.is_empty() {
            return None;
        }
        let now = unix_now();
        if let Some(entry) = self.certs.get(&host)
            && !entry.is_expired_at(now)
        {
            self.metrics.cache_hits.fetch_add(1, Ordering::Relaxed);
            return Some(entry.certified_key.clone());
        }
        if let Some((_, rest)) = host.split_once('.') {
            let wildcard = format!("*.{rest}");
            if let Some(entry) = self.certs.get(&wildcard)
                && !entry.is_expired_at(now)
            {
                self.metrics.cache_hits.fetch_add(1, Ordering::Relaxed);
                return Some(entry.certified_key.clone());
            }
        }
        None
    }

    /// Full fail-closed on-demand TLS resolution:
    /// 1. Check [`HostRegistry::check_tls_ask`] BEFORE any ACME call (unknown/suspended -> immediate reject).
    /// 2. Serve from in-memory cache or persistent SQL/disk cache if still valid (triggering async renewal if near expiry).
    /// 3. Otherwise coalesce concurrent handshakes via per-domain singleflight -> 1 ACME order.
    pub async fn resolve_for_sni(
        self: &Arc<Self>,
        raw_sni: &str,
        registry: &HostRegistry,
    ) -> Result<Arc<StoredCert>, AcmeError> {
        let host = normalize_host(raw_sni);
        if host.is_empty() {
            self.metrics
                .denied_unregistered
                .fetch_add(1, Ordering::Relaxed);
            return Err(AcmeError::DomainNotAllowed("<empty>".to_string()));
        }

        // 1. STRICT FAIL-CLOSED check against HostRegistry BEFORE any ACME / CA interaction!
        match registry.check_tls_ask(&host).await {
            Ok(true) => {}
            Ok(false) => {
                self.metrics
                    .denied_unregistered
                    .fetch_add(1, Ordering::Relaxed);
                return Err(AcmeError::DomainNotAllowed(host));
            }
            Err(e) => {
                self.metrics
                    .denied_unregistered
                    .fetch_add(1, Ordering::Relaxed);
                return Err(AcmeError::RegistryUnavailable(e.to_string()));
            }
        }

        let target = self.certificate_target_for_host(&host);
        let now = unix_now();

        // 2. Fast in-memory cache lookup
        if let Some(cached) = self.certs.get(&target).map(|e| e.value().clone())
            && !cached.is_expired_at(now)
        {
            self.metrics.cache_hits.fetch_add(1, Ordering::Relaxed);
            if cached.needs_renewal_at(now, self.config.renew_before) {
                let mgr = self.clone();
                let dom = target.clone();
                tokio::spawn(async move {
                    let _ = mgr.issue_singleflight(&dom, true).await;
                });
            }
            return Ok(cached);
        }

        // 3. Persistent SQL / disk lookup before issuing a new order
        if let Some(persisted) = self.load_persisted(&target).await
            && !persisted.is_expired_at(now)
        {
            let arc = Arc::new(persisted);
            self.certs.insert(target.clone(), arc.clone());
            self.metrics.cache_hits.fetch_add(1, Ordering::Relaxed);
            if arc.needs_renewal_at(now, self.config.renew_before) {
                let mgr = self.clone();
                let dom = target.clone();
                tokio::spawn(async move {
                    let _ = mgr.issue_singleflight(&dom, true).await;
                });
            }
            return Ok(arc);
        }

        // 4. Singleflight issuance (50 concurrent handshakes -> 1 ACME order)
        self.issue_singleflight(&target, false).await
    }

    /// Scan all cached certificates and renew any that are within `renew_before` of expiration.
    /// Returns the number of certificates renewed in this sweep.
    pub async fn renew_expiring_now(self: &Arc<Self>, registry: Option<&HostRegistry>) -> usize {
        let now = unix_now();
        let candidates: Vec<String> = self
            .certs
            .iter()
            .filter(|e| e.value().needs_renewal_at(now, self.config.renew_before))
            .map(|e| e.key().clone())
            .collect();

        let mut renewed = 0usize;
        for domain in candidates {
            if let Some(reg) = registry
                && !domain.starts_with("*.")
            {
                match reg.check_tls_ask(&domain).await {
                    Ok(true) => {}
                    _ => continue,
                }
            }
            if self.issue_singleflight(&domain, true).await.is_ok() {
                renewed += 1;
            }
        }
        renewed
    }

    /// Spawn the periodic background auto-renewal loop until `shutdown` is cancelled.
    pub fn spawn_renewal_loop(
        self: &Arc<Self>,
        registry: Arc<HostRegistry>,
        shutdown: tokio_util::sync::CancellationToken,
    ) -> tokio::task::JoinHandle<()> {
        let mgr = self.clone();
        let interval = self
            .config
            .renewal_check_interval
            .max(Duration::from_millis(50));
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = ticker.tick() => {
                        let _ = mgr.renew_expiring_now(Some(&registry)).await;
                    }
                }
            }
        })
    }

    /// Insert a pre-constructed certificate (useful for testing renewal or pre-seeding certs).
    pub async fn insert_cert_for_testing(&self, cert: StoredCert) -> Result<(), AcmeError> {
        self.persist_cert(&cert).await?;
        self.certs.insert(cert.domain.clone(), Arc::new(cert));
        Ok(())
    }

    async fn issue_singleflight(
        self: &Arc<Self>,
        domain: &str,
        is_renewal: bool,
    ) -> Result<Arc<StoredCert>, AcmeError> {
        let mut follower_rx: Option<SingleflightRx> = None;
        let mut leader_tx: Option<SingleflightTx> = None;

        {
            use dashmap::mapref::entry::Entry;
            match self.in_flight.entry(domain.to_string()) {
                Entry::Occupied(occ) => {
                    follower_rx = Some(occ.get().clone());
                }
                Entry::Vacant(vac) => {
                    let (tx, rx) = watch::channel(None);
                    vac.insert(rx);
                    leader_tx = Some(tx);
                }
            }
        }

        // Follower path: wait for the single leader's result
        if let Some(mut rx) = follower_rx {
            self.metrics
                .singleflight_coalesced
                .fetch_add(1, Ordering::Relaxed);
            let _ = rx.wait_for(|v| v.is_some()).await;
            return match rx.borrow().as_ref() {
                Some(Ok(cert)) => Ok(cert.clone()),
                Some(Err(msg)) => Err(AcmeError::Protocol(msg.clone())),
                None => Err(AcmeError::Protocol("singleflight leader dropped".into())),
            };
        }

        // Leader path: check backoff & rate limit, then issue once
        let tx = leader_tx.expect("leader tx");
        let result = self.execute_issuance(domain, is_renewal).await;
        self.in_flight.remove(domain);

        match result {
            Ok(cert) => {
                let arc = Arc::new(cert);
                self.certs.insert(domain.to_string(), arc.clone());
                self.clear_backoff(domain);
                let _ = tx.send(Some(Ok(arc.clone())));
                Ok(arc)
            }
            Err(err) => {
                if !matches!(err, AcmeError::RateLimited | AcmeError::InBackoff { .. }) {
                    self.record_failure_backoff(domain);
                }
                let _ = tx.send(Some(Err(err.to_string())));
                Err(err)
            }
        }
    }

    async fn execute_issuance(
        &self,
        domain: &str,
        is_renewal: bool,
    ) -> Result<StoredCert, AcmeError> {
        self.check_backoff(domain)?;
        self.check_rate_limit()?;

        self.metrics.orders_started.fetch_add(1, Ordering::Relaxed);
        let issued = match &self.config.mode {
            AcmeMode::LocalCa => self.issue_via_local_ca(domain),
            AcmeMode::Http01 => self.issue_via_acme(domain, None).await,
            AcmeMode::CloudflareDns01 {
                api_token,
                api_base,
                ..
            } => {
                self.issue_via_acme(domain, Some((api_token.as_str(), api_base.as_str())))
                    .await
            }
        };

        match issued {
            Ok(cert) => {
                self.persist_cert(&cert).await?;
                self.metrics.orders_succeeded.fetch_add(1, Ordering::Relaxed);
                if is_renewal {
                    self.metrics
                        .renewals_succeeded
                        .fetch_add(1, Ordering::Relaxed);
                }
                Ok(cert)
            }
            Err(e) => {
                self.metrics.orders_failed.fetch_add(1, Ordering::Relaxed);
                Err(e)
            }
        }
    }

    fn issue_via_local_ca(&self, domain: &str) -> Result<StoredCert, AcmeError> {
        let ca = self
            .local_ca
            .as_ref()
            .ok_or_else(|| AcmeError::Crypto("Local CA not initialized".into()))?;
        let (cert_chain_pem, private_key_pem) = ca.issue_leaf(domain)?;
        let certified_key = parse_certified_key(&cert_chain_pem, &private_key_pem)?;
        let now = unix_now();
        let not_after_unix = now.saturating_add(self.config.local_ca_cert_ttl.as_secs().max(1));
        Ok(StoredCert {
            domain: domain.to_string(),
            cert_chain_pem,
            private_key_pem,
            not_after_unix,
            issued_at_unix: now,
            issuer: "local-ca".to_string(),
            certified_key,
        })
    }

    /// Execute a full RFC 8555 ACME order (`http-01` or `dns-01` via Cloudflare API v4).
    async fn issue_via_acme(
        &self,
        domain: &str,
        cloudflare_dns: Option<(&str, &str)>,
    ) -> Result<StoredCert, AcmeError> {
        let (dir, account_url, jwk_thumbprint) = self.ensure_acme_account().await?;

        // 1. Create ACME order
        let order_payload = serde_json::json!({
            "identifiers": [{ "type": "dns", "value": domain }],
        });
        let order_resp = self
            .signed_acme_post(&dir.new_order, Some(&order_payload), Some(&account_url))
            .await?;
        let order_url = order_resp
            .location
            .clone()
            .ok_or_else(|| AcmeError::Protocol("ACME newOrder missing Location header".into()))?;
        let order_json: serde_json::Value = serde_json::from_slice(&order_resp.body)
            .map_err(|e| AcmeError::Protocol(format!("invalid newOrder JSON: {e}")))?;

        let finalize_url = order_json["finalize"]
            .as_str()
            .ok_or_else(|| AcmeError::Protocol("ACME order missing finalize URL".into()))?
            .to_string();
        let authz_urls: Vec<String> = order_json["authorizations"]
            .as_array()
            .ok_or_else(|| AcmeError::Protocol("ACME order missing authorizations".into()))?
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();

        // 2. Fulfill every authorization challenge
        let challenge_type = if cloudflare_dns.is_some() {
            "dns-01"
        } else {
            "http-01"
        };

        for authz_url in &authz_urls {
            let authz_resp = self
                .signed_acme_post(authz_url, None, Some(&account_url))
                .await?;
            let authz_json: serde_json::Value = serde_json::from_slice(&authz_resp.body)
                .map_err(|e| AcmeError::Protocol(format!("invalid authz JSON: {e}")))?;

            if authz_json["status"].as_str() == Some("valid") {
                continue;
            }

            let ident_value = authz_json["identifier"]["value"]
                .as_str()
                .unwrap_or(domain)
                .trim_start_matches("*.")
                .to_string();

            let challenge = authz_json["challenges"]
                .as_array()
                .and_then(|arr| {
                    arr.iter()
                        .find(|c| c["type"].as_str() == Some(challenge_type))
                })
                .ok_or_else(|| {
                    AcmeError::Protocol(format!(
                        "ACME authorization missing required challenge type '{challenge_type}'"
                    ))
                })?;

            let challenge_url = challenge["url"]
                .as_str()
                .ok_or_else(|| AcmeError::Protocol("ACME challenge missing url".into()))?
                .to_string();
            let token = challenge["token"]
                .as_str()
                .ok_or_else(|| AcmeError::Protocol("ACME challenge missing token".into()))?
                .to_string();
            let key_auth = format!("{token}.{jwk_thumbprint}");

            // Provision challenge proof (HTTP-01 store or Cloudflare DNS-01 TXT record)
            let _http_guard = if cloudflare_dns.is_none() {
                self.http01_store.insert(token.clone(), key_auth.clone());
                Some(Http01TokenGuard {
                    store: self.http01_store.clone(),
                    token: token.clone(),
                })
            } else {
                None
            };

            let mut cf_cleanup: Option<(String, String, String, String)> = None;
            if let Some((cf_token, cf_base)) = cloudflare_dns {
                let digest = Sha256::digest(key_auth.as_bytes());
                let txt_value = URL_SAFE_NO_PAD.encode(digest);
                let txt_name = format!("_acme-challenge.{ident_value}");
                let (zone_id, record_id) = self
                    .cloudflare_create_txt(cf_base, cf_token, &ident_value, &txt_name, &txt_value)
                    .await?;
                cf_cleanup = Some((
                    cf_base.to_string(),
                    cf_token.to_string(),
                    zone_id,
                    record_id,
                ));
                // The API acknowledges the write before the TXT record is visible to
                // the CA. An early validation can invalidate the entire authorization.
                tokio::time::sleep(self.config.dns_propagation_delay).await;
            }

            // Trigger challenge validation on ACME server
            let trigger_res = self
                .signed_acme_post(&challenge_url, Some(&serde_json::json!({})), Some(&account_url))
                .await;

            // Poll authorization until valid/invalid (always cleaning up DNS record afterwards)
            let poll_res = match trigger_res {
                Ok(_) => self.poll_acme_status(authz_url, &account_url, "valid").await,
                Err(e) => Err(e),
            };

            if let Some((cf_base, cf_token, zone_id, record_id)) = cf_cleanup {
                let _ = self
                    .cloudflare_delete_txt(&cf_base, &cf_token, &zone_id, &record_id)
                    .await;
            }
            poll_res?;
        }

        // 3. Generate leaf keypair + DER CSR and finalize the ACME order
        let leaf_key = KeyPair::generate().map_err(|e| AcmeError::Crypto(e.to_string()))?;
        let mut csr_params = CertificateParams::new(vec![domain.to_string()])
            .map_err(|e| AcmeError::Crypto(e.to_string()))?;
        csr_params
            .distinguished_name
            .push(DnType::CommonName, domain);
        let csr = csr_params
            .serialize_request(&leaf_key)
            .map_err(|e| AcmeError::Crypto(e.to_string()))?;
        let csr_b64 = URL_SAFE_NO_PAD.encode(csr.der());

        let _ = self
            .signed_acme_post(
                &finalize_url,
                Some(&serde_json::json!({ "csr": csr_b64 })),
                Some(&account_url),
            )
            .await?;

        // 4. Poll order until `valid` and retrieve certificate URL
        let final_order = self
            .poll_acme_status(&order_url, &account_url, "valid")
            .await?;
        let cert_url = final_order["certificate"]
            .as_str()
            .ok_or_else(|| AcmeError::Protocol("valid ACME order missing certificate URL".into()))?;

        // 5. Download PEM certificate chain
        let cert_resp = self
            .signed_acme_post(cert_url, None, Some(&account_url))
            .await?;
        let cert_chain_pem = cert_resp.body;
        let private_key_pem = leaf_key.serialize_pem().into_bytes();

        let certified_key = parse_certified_key(&cert_chain_pem, &private_key_pem)?;
        let now = unix_now();
        let not_after_unix = extract_leaf_not_after_unix(&cert_chain_pem)
            .unwrap_or_else(|| now.saturating_add(90 * 86_400));

        let issuer = if cloudflare_dns.is_some() {
            "acme-dns-01-cloudflare"
        } else {
            "acme-http-01"
        };

        Ok(StoredCert {
            domain: domain.to_string(),
            cert_chain_pem,
            private_key_pem,
            not_after_unix,
            issued_at_unix: now,
            issuer: issuer.to_string(),
            certified_key,
        })
    }

    async fn poll_acme_status(
        &self,
        url: &str,
        account_url: &str,
        desired: &str,
    ) -> Result<serde_json::Value, AcmeError> {
        let deadline = Instant::now() + self.config.challenge_timeout;
        loop {
            let resp = self
                .signed_acme_post(url, None, Some(account_url))
                .await?;
            let json: serde_json::Value = serde_json::from_slice(&resp.body)
                .map_err(|e| AcmeError::Protocol(format!("invalid poll JSON: {e}")))?;
            match json["status"].as_str() {
                Some(s) if s == desired => return Ok(json),
                Some("invalid") => {
                    return Err(AcmeError::Protocol(format!(
                        "ACME resource became invalid: {json}"
                    )));
                }
                _ => {
                    if Instant::now() >= deadline {
                        return Err(AcmeError::Protocol(format!(
                            "timed out waiting for ACME status '{desired}' at {url}"
                        )));
                    }
                    tokio::time::sleep(self.config.challenge_poll_interval).await;
                }
            }
        }
    }

    async fn ensure_acme_account(&self) -> Result<(AcmeDirectory, String, String), AcmeError> {
        let (dir, existing_url, thumbprint) = {
            let mut acct = self.account.lock().await;
            if acct.directory.is_none() {
                let resp = self
                    .http_client
                    .get(&self.config.directory_url)
                    .send()
                    .await
                    .map_err(|e| AcmeError::Protocol(format!("fetch directory failed: {e}")))?;
                if !resp.status().is_success() {
                    return Err(AcmeError::Protocol(format!(
                        "ACME directory returned HTTP {}",
                        resp.status()
                    )));
                }
                let body = resp
                    .bytes()
                    .await
                    .map_err(|e| AcmeError::Protocol(format!("read directory body failed: {e}")))?;
                let dir: AcmeDirectory = serde_json::from_slice(&body)
                    .map_err(|e| AcmeError::Protocol(format!("parse directory failed: {e}")))?;
                acct.directory = Some(dir);
            }
            let thumbprint = compute_jwk_thumbprint(&acct.signing_key);
            (
                acct.directory.clone().unwrap(),
                acct.account_url.clone(),
                thumbprint,
            )
        };

        if let Some(url) = existing_url {
            return Ok((dir, url, thumbprint));
        }

        let mut payload = serde_json::json!({ "termsOfServiceAgreed": true });
        if let Some(ref email) = self.config.contact_email {
            let contact = if email.starts_with("mailto:") {
                email.clone()
            } else {
                format!("mailto:{email}")
            };
            payload["contact"] = serde_json::json!([contact]);
        }

        let resp = self
            .signed_acme_post(&dir.new_account, Some(&payload), None)
            .await?;
        let account_url = resp
            .location
            .ok_or_else(|| AcmeError::Protocol("ACME newAccount missing Location header".into()))?;
        self.account.lock().await.account_url = Some(account_url.clone());
        Ok((dir, account_url, thumbprint))
    }

    async fn signed_acme_post(
        &self,
        url: &str,
        payload: Option<&serde_json::Value>,
        kid: Option<&str>,
    ) -> Result<AcmeHttpResponse, AcmeError> {
        for attempt in 0..2 {
            let (nonce, signing_key_bytes) = {
                let mut acct = self.account.lock().await;
                let nonce = match acct.nonce.take() {
                    Some(n) => n,
                    None => {
                        let new_nonce_url = acct
                            .directory
                            .as_ref()
                            .ok_or_else(|| AcmeError::Protocol("ACME directory not loaded".into()))?
                            .new_nonce
                            .clone();
                        self.fetch_fresh_nonce(&new_nonce_url).await?
                    }
                };
                (nonce, acct.signing_key.to_bytes())
            };

            let signing_key = SigningKey::from_bytes(&signing_key_bytes)
                .map_err(|e| AcmeError::Crypto(e.to_string()))?;
            let jws_body = build_jws_flattened(&signing_key, url, &nonce, kid, payload)?;

            let resp = self
                .http_client
                .post(url)
                .header("content-type", "application/jose+json")
                .body(jws_body)
                .send()
                .await
                .map_err(|e| AcmeError::Protocol(format!("ACME POST {url} failed: {e}")))?;

            if let Some(next_nonce) = resp
                .headers()
                .get("replay-nonce")
                .and_then(|v| v.to_str().ok())
            {
                self.account.lock().await.nonce = Some(next_nonce.to_string());
            }

            let status = resp.status();
            let location = resp
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let body = resp
                .bytes()
                .await
                .map_err(|e| AcmeError::Protocol(format!("read ACME body failed: {e}")))?
                .to_vec();

            if status.is_success() {
                return Ok(AcmeHttpResponse { location, body });
            }

            // Retry once on `badNonce` per RFC 8555 §6.5
            let body_text = String::from_utf8_lossy(&body);
            if attempt == 0 && body_text.contains("badNonce") {
                continue;
            }
            return Err(AcmeError::Protocol(format!(
                "ACME POST {url} returned HTTP {status}: {body_text}"
            )));
        }
        Err(AcmeError::Protocol("ACME POST retry exhausted".into()))
    }

    async fn fetch_fresh_nonce(&self, new_nonce_url: &str) -> Result<String, AcmeError> {
        let resp = self
            .http_client
            .head(new_nonce_url)
            .send()
            .await
            .map_err(|e| AcmeError::Protocol(format!("ACME newNonce failed: {e}")))?;
        resp.headers()
            .get("replay-nonce")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
            .ok_or_else(|| AcmeError::Protocol("ACME newNonce missing Replay-Nonce header".into()))
    }

    async fn cloudflare_create_txt(
        &self,
        api_base: &str,
        api_token: &str,
        domain: &str,
        record_name: &str,
        txt_content: &str,
    ) -> Result<(String, String), AcmeError> {
        let base = api_base.trim_end_matches('/');
        let zone_id = self.cloudflare_find_zone_id(base, api_token, domain).await?;
        let url = format!("{base}/zones/{zone_id}/dns_records");
        let body = serde_json::json!({
            "type": "TXT",
            "name": record_name,
            "content": txt_content,
            "ttl": 60,
        });
        let resp = self
            .http_client
            .post(&url)
            .bearer_auth(api_token)
            .header("content-type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .map_err(|e| AcmeError::DnsProvider(format!("Cloudflare create TXT failed: {e}")))?;
        let status = resp.status();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| AcmeError::DnsProvider(format!("Cloudflare read response failed: {e}")))?;
        let val: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|e| AcmeError::DnsProvider(format!("Cloudflare parse response failed: {e}")))?;
        if !status.is_success() || val["success"].as_bool() != Some(true) {
            return Err(AcmeError::DnsProvider(format!(
                "Cloudflare create TXT rejected (HTTP {status}): {val}"
            )));
        }
        let record_id = val["result"]["id"]
            .as_str()
            .ok_or_else(|| AcmeError::DnsProvider("Cloudflare response missing result.id".into()))?
            .to_string();
        Ok((zone_id, record_id))
    }

    async fn cloudflare_find_zone_id(
        &self,
        api_base: &str,
        api_token: &str,
        domain: &str,
    ) -> Result<String, AcmeError> {
        let labels: Vec<&str> = domain.split('.').filter(|s| !s.is_empty()).collect();
        for start in 0..labels.len().saturating_sub(1) {
            let candidate = labels[start..].join(".");
            let url = format!("{api_base}/zones?name={candidate}");
            let resp = self
                .http_client
                .get(&url)
                .bearer_auth(api_token)
                .send()
                .await
                .map_err(|e| AcmeError::DnsProvider(format!("Cloudflare zones lookup failed: {e}")))?;
            if !resp.status().is_success() {
                continue;
            }
            let bytes = resp
                .bytes()
                .await
                .map_err(|e| AcmeError::DnsProvider(format!("Cloudflare zones body failed: {e}")))?;
            let val: serde_json::Value = serde_json::from_slice(&bytes)
                .map_err(|e| AcmeError::DnsProvider(format!("Cloudflare zones JSON failed: {e}")))?;
            if val["success"].as_bool() == Some(true)
                && let Some(id) = val["result"]
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(|z| z["id"].as_str())
            {
                return Ok(id.to_string());
            }
        }
        Err(AcmeError::DnsProvider(format!(
            "Cloudflare zone not found for domain '{domain}'"
        )))
    }

    async fn cloudflare_delete_txt(
        &self,
        api_base: &str,
        api_token: &str,
        zone_id: &str,
        record_id: &str,
    ) -> Result<(), AcmeError> {
        let url = format!(
            "{}/zones/{zone_id}/dns_records/{record_id}",
            api_base.trim_end_matches('/')
        );
        let _ = self
            .http_client
            .delete(&url)
            .bearer_auth(api_token)
            .send()
            .await;
        Ok(())
    }

    fn check_backoff(&self, domain: &str) -> Result<(), AcmeError> {
        let map = self.backoffs.lock();
        if let Some(entry) = map.get(domain) {
            let now = Instant::now();
            if now < entry.until {
                self.metrics
                    .backoff_rejected
                    .fetch_add(1, Ordering::Relaxed);
                return Err(AcmeError::InBackoff {
                    domain: domain.to_string(),
                    retry_after_secs: entry.until.saturating_duration_since(now).as_secs().max(1),
                });
            }
        }
        Ok(())
    }

    fn record_failure_backoff(&self, domain: &str) {
        let mut map = self.backoffs.lock();
        let failures = map.get(domain).map(|e| e.failures.saturating_add(1)).unwrap_or(1);
        let mult = 1u32.checked_shl((failures - 1).min(10)).unwrap_or(1024);
        let delay = self
            .config
            .initial_backoff
            .saturating_mul(mult)
            .min(self.config.max_backoff);
        map.insert(
            domain.to_string(),
            BackoffEntry {
                failures,
                until: Instant::now() + delay,
            },
        );
    }

    fn clear_backoff(&self, domain: &str) {
        self.backoffs.lock().remove(domain);
    }

    fn check_rate_limit(&self) -> Result<(), AcmeError> {
        let mut q = self.order_timestamps.lock();
        let now = Instant::now();
        while let Some(&front) = q.front() {
            if now.saturating_duration_since(front) >= self.config.rate_limit_window {
                q.pop_front();
            } else {
                break;
            }
        }
        if q.len() >= self.config.max_orders_per_window.max(1) {
            self.metrics.rate_limited.fetch_add(1, Ordering::Relaxed);
            return Err(AcmeError::RateLimited);
        }
        q.push_back(now);
        Ok(())
    }

    async fn persist_cert(&self, cert: &StoredCert) -> Result<(), AcmeError> {
        let sealed_key = seal_private_key(
            &cert.domain,
            &cert.private_key_pem,
            self.config.encryption_key.as_ref(),
        )?;

        if self.config.persist_in_sql
            && let Some(ref sql) = self.sql
        {
            sql.query_prepared(
                &self.config.registry_namespace,
                PreparedSql::new(
                    "CREATE TABLE IF NOT EXISTS vps_tls_certificates (
                        domain TEXT PRIMARY KEY,
                        cert_pem BLOB NOT NULL,
                        key_pem_enc BLOB NOT NULL,
                        not_after_unix INTEGER NOT NULL,
                        issued_at_unix INTEGER NOT NULL,
                        issuer TEXT NOT NULL
                    )",
                    vec![],
                ),
                QueryPriority::High,
            )
            .await
            .map_err(|e| AcmeError::Storage(e.to_string()))?;

            sql.query_prepared(
                &self.config.registry_namespace,
                PreparedSql::new(
                    "INSERT INTO vps_tls_certificates (domain, cert_pem, key_pem_enc, not_after_unix, issued_at_unix, issuer)
                     VALUES (?, ?, ?, ?, ?, ?)
                     ON CONFLICT(domain) DO UPDATE SET
                        cert_pem = excluded.cert_pem,
                        key_pem_enc = excluded.key_pem_enc,
                        not_after_unix = excluded.not_after_unix,
                        issued_at_unix = excluded.issued_at_unix,
                        issuer = excluded.issuer",
                    vec![
                        SqlValue::Text(cert.domain.clone()),
                        SqlValue::Blob(cert.cert_chain_pem.clone()),
                        SqlValue::Blob(sealed_key.clone()),
                        SqlValue::Integer(cert.not_after_unix as i64),
                        SqlValue::Integer(cert.issued_at_unix as i64),
                        SqlValue::Text(cert.issuer.clone()),
                    ],
                ),
                QueryPriority::High,
            )
            .await
            .map_err(|e| AcmeError::Storage(e.to_string()))?;
        }

        if let Some(ref dir) = self.config.certs_dir {
            std::fs::create_dir_all(dir)
                .map_err(|e| AcmeError::Storage(format!("create certs_dir failed: {e}")))?;
            let safe = sanitize_cert_filename(&cert.domain);
            let cert_path = dir.join(format!("{safe}.cert.pem"));
            let key_path = dir.join(format!("{safe}.key.bin"));
            let meta_path = dir.join(format!("{safe}.meta.json"));
            std::fs::write(&cert_path, &cert.cert_chain_pem)
                .map_err(|e| AcmeError::Storage(e.to_string()))?;
            std::fs::write(&key_path, &sealed_key)
                .map_err(|e| AcmeError::Storage(e.to_string()))?;
            let meta = serde_json::json!({
                "domain": cert.domain,
                "notAfterUnix": cert.not_after_unix,
                "issuedAtUnix": cert.issued_at_unix,
                "issuer": cert.issuer,
            });
            std::fs::write(&meta_path, meta.to_string())
                .map_err(|e| AcmeError::Storage(e.to_string()))?;
        }
        Ok(())
    }

    async fn load_persisted(&self, domain: &str) -> Option<StoredCert> {
        if self.config.persist_in_sql
            && let Some(ref sql) = self.sql
            && let Ok(res) = sql
                .query_prepared(
                    &self.config.registry_namespace,
                    PreparedSql::new(
                        "SELECT domain, cert_pem, key_pem_enc, not_after_unix, issued_at_unix, issuer FROM vps_tls_certificates WHERE domain = ? LIMIT 1",
                        vec![SqlValue::Text(domain.to_string())],
                    ),
                    QueryPriority::High,
                )
                .await
            && let Some(row) = res.rows.first()
            && let Ok(cert) = self.decode_sql_row(row)
        {
            return Some(cert);
        }

        if let Some(ref dir) = self.config.certs_dir {
            let safe = sanitize_cert_filename(domain);
            let cert_pem = std::fs::read(dir.join(format!("{safe}.cert.pem"))).ok()?;
            let sealed_key = std::fs::read(dir.join(format!("{safe}.key.bin"))).ok()?;
            let meta_bytes = std::fs::read(dir.join(format!("{safe}.meta.json"))).ok()?;
            let meta: serde_json::Value = serde_json::from_slice(&meta_bytes).ok()?;
            let key_pem = unseal_private_key(
                domain,
                &sealed_key,
                self.config.encryption_key.as_ref(),
            )
            .ok()?;
            let certified_key = parse_certified_key(&cert_pem, &key_pem).ok()?;
            return Some(StoredCert {
                domain: domain.to_string(),
                cert_chain_pem: cert_pem,
                private_key_pem: key_pem,
                not_after_unix: meta["notAfterUnix"].as_u64().unwrap_or(0),
                issued_at_unix: meta["issuedAtUnix"].as_u64().unwrap_or(0),
                issuer: meta["issuer"].as_str().unwrap_or("disk").to_string(),
                certified_key,
            });
        }

        None
    }

    fn decode_sql_row(&self, row: &[SqlValue]) -> Result<StoredCert, AcmeError> {
        let domain = match row.first() {
            Some(SqlValue::Text(s)) => s.clone(),
            _ => return Err(AcmeError::Storage("missing domain column".into())),
        };
        let cert_chain_pem = match row.get(1) {
            Some(SqlValue::Blob(b)) => b.clone(),
            _ => return Err(AcmeError::Storage("missing cert_pem column".into())),
        };
        let sealed_key = match row.get(2) {
            Some(SqlValue::Blob(b)) => b.clone(),
            _ => return Err(AcmeError::Storage("missing key_pem_enc column".into())),
        };
        let not_after_unix = match row.get(3) {
            Some(SqlValue::Integer(n)) => (*n).max(0) as u64,
            _ => 0,
        };
        let issued_at_unix = match row.get(4) {
            Some(SqlValue::Integer(n)) => (*n).max(0) as u64,
            _ => 0,
        };
        let issuer = match row.get(5) {
            Some(SqlValue::Text(s)) => s.clone(),
            _ => "sql".to_string(),
        };
        let private_key_pem =
            unseal_private_key(&domain, &sealed_key, self.config.encryption_key.as_ref())?;
        let certified_key = parse_certified_key(&cert_chain_pem, &private_key_pem)?;
        Ok(StoredCert {
            domain,
            cert_chain_pem,
            private_key_pem,
            not_after_unix,
            issued_at_unix,
            issuer,
            certified_key,
        })
    }
}

struct AcmeHttpResponse {
    location: Option<String>,
    body: Vec<u8>,
}

/// `rustls::server::ResolvesServerCert` adapter backed by [`AcmeManager`] + [`HostRegistry`].
///
/// Serves cached exact/wildcard certificates immediately on the fast path, and falls back to
/// fail-closed on-demand issuance when called inside a multi-threaded Tokio runtime.
/// For fully non-blocking async TLS acceptance on `:443`, see `tls::bind_tls_ingress` which uses
/// `tokio_rustls::LazyConfigAcceptor` before invoking `AcmeManager::resolve_for_sni`.
#[derive(Clone)]
pub struct AcmeCertResolver {
    manager: Arc<AcmeManager>,
    registry: Arc<HostRegistry>,
}

impl AcmeCertResolver {
    pub fn new(manager: Arc<AcmeManager>, registry: Arc<HostRegistry>) -> Self {
        Self { manager, registry }
    }

    pub fn manager(&self) -> &Arc<AcmeManager> {
        &self.manager
    }
}

impl std::fmt::Debug for AcmeCertResolver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AcmeCertResolver").finish_non_exhaustive()
    }
}

impl ResolvesServerCert for AcmeCertResolver {
    fn resolve(&self, client_hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let sni = client_hello.server_name()?;
        if let Some(cached) = self.manager.get_cached_certified_key(sni) {
            return Some(cached);
        }
        // Fallback for callers using `ResolvesServerCert` directly instead of `LazyConfigAcceptor`
        let handle = tokio::runtime::Handle::try_current().ok()?;
        let mgr = self.manager.clone();
        let reg = self.registry.clone();
        let sni_owned = sni.to_string();
        tokio::task::block_in_place(move || {
            handle
                .block_on(async move { mgr.resolve_for_sni(&sni_owned, &reg).await })
                .ok()
                .map(|c| c.certified_key.clone())
        })
    }
}

// ---------------------------------------------------------------------------
// Crypto, JWS, PEM, and ASN.1 helpers
// ---------------------------------------------------------------------------

pub fn parse_certified_key(
    cert_chain_pem: &[u8],
    private_key_pem: &[u8],
) -> Result<Arc<CertifiedKey>, AcmeError> {
    let mut cert_cursor = Cursor::new(cert_chain_pem);
    let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut cert_cursor)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AcmeError::Crypto(format!("parse cert chain PEM failed: {e}")))?;
    if certs.is_empty() {
        return Err(AcmeError::Crypto("certificate PEM chain is empty".into()));
    }

    let mut key_cursor = Cursor::new(private_key_pem);
    let key_der: PrivateKeyDer<'static> = rustls_pemfile::private_key(&mut key_cursor)
        .map_err(|e| AcmeError::Crypto(format!("parse private key PEM failed: {e}")))?
        .ok_or_else(|| AcmeError::Crypto("private key PEM missing key".into()))?;

    let signing_key = rustls::crypto::ring::sign::any_supported_type(&key_der)
        .map_err(|e| AcmeError::Crypto(format!("unsupported private key type: {e}")))?;
    Ok(Arc::new(CertifiedKey::new(certs, signing_key)))
}

fn load_or_generate_account_key(certs_dir: Option<&PathBuf>) -> Result<SigningKey, AcmeError> {
    if let Some(dir) = certs_dir {
        let key_path = dir.join("acme-account.p256.pem");
        if let Ok(pem) = std::fs::read_to_string(&key_path)
            && let Ok(sk) = SigningKey::from_pkcs8_pem(&pem)
        {
            return Ok(sk);
        }
        let sk = SigningKey::random(&mut OsRng);
        let _ = std::fs::create_dir_all(dir);
        if let Ok(pem) = sk.to_pkcs8_pem(LineEnding::LF) {
            let _ = std::fs::write(&key_path, pem.as_bytes());
        }
        return Ok(sk);
    }
    Ok(SigningKey::random(&mut OsRng))
}

fn p256_jwk_value(signing_key: &SigningKey) -> serde_json::Value {
    let vk = signing_key.verifying_key();
    let pt = vk.to_encoded_point(false);
    let x = URL_SAFE_NO_PAD.encode(pt.x().expect("uncompressed x"));
    let y = URL_SAFE_NO_PAD.encode(pt.y().expect("uncompressed y"));
    serde_json::json!({
        "crv": "P-256",
        "kty": "EC",
        "x": x,
        "y": y,
    })
}

/// RFC 7638 canonical JWK thumbprint (SHA-256 base64url).
pub fn compute_jwk_thumbprint(signing_key: &SigningKey) -> String {
    let vk = signing_key.verifying_key();
    let pt = vk.to_encoded_point(false);
    let x = URL_SAFE_NO_PAD.encode(pt.x().expect("uncompressed x"));
    let y = URL_SAFE_NO_PAD.encode(pt.y().expect("uncompressed y"));
    // Keys strictly in lexicographical order with no whitespace per RFC 7638 §3.2
    let canonical = format!(r#"{{"crv":"P-256","kty":"EC","x":"{x}","y":"{y}"}}"#);
    URL_SAFE_NO_PAD.encode(Sha256::digest(canonical.as_bytes()))
}

fn build_jws_flattened(
    signing_key: &SigningKey,
    url: &str,
    nonce: &str,
    kid: Option<&str>,
    payload: Option<&serde_json::Value>,
) -> Result<String, AcmeError> {
    let protected_val = match kid {
        Some(k) => serde_json::json!({
            "alg": "ES256",
            "kid": k,
            "nonce": nonce,
            "url": url,
        }),
        None => serde_json::json!({
            "alg": "ES256",
            "jwk": p256_jwk_value(signing_key),
            "nonce": nonce,
            "url": url,
        }),
    };
    let protected_b64 = URL_SAFE_NO_PAD.encode(protected_val.to_string().as_bytes());
    let payload_b64 = match payload {
        Some(v) => URL_SAFE_NO_PAD.encode(v.to_string().as_bytes()),
        None => String::new(), // POST-as-GET per RFC 8555 §6.3
    };
    let signing_input = format!("{protected_b64}.{payload_b64}");
    let sig: Signature = signing_key.sign(signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(sig.to_bytes());
    Ok(serde_json::json!({
        "protected": protected_b64,
        "payload": payload_b64,
        "signature": sig_b64,
    })
    .to_string())
}

fn seal_private_key(
    domain: &str,
    key_pem: &[u8],
    enc_key: Option<&[u8; 32]>,
) -> Result<Vec<u8>, AcmeError> {
    let Some(key_bytes) = enc_key else {
        let mut out = Vec::with_capacity(KEY_ENVELOPE_RAW.len() + key_pem.len());
        out.extend_from_slice(KEY_ENVELOPE_RAW);
        out.extend_from_slice(key_pem);
        return Ok(out);
    };
    let cipher = Aes256Gcm::new_from_slice(key_bytes)
        .map_err(|e| AcmeError::Crypto(format!("AES-256-GCM init failed: {e}")))?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ct = cipher
        .encrypt(
            nonce,
            aes_gcm::aead::Payload {
                msg: key_pem,
                aad: domain.as_bytes(),
            },
        )
        .map_err(|e| AcmeError::Crypto(format!("encrypt private key failed: {e}")))?;
    let mut out = Vec::with_capacity(KEY_ENVELOPE_ENC.len() + 12 + ct.len());
    out.extend_from_slice(KEY_ENVELOPE_ENC);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ct);
    Ok(out)
}

fn unseal_private_key(
    domain: &str,
    sealed: &[u8],
    enc_key: Option<&[u8; 32]>,
) -> Result<Vec<u8>, AcmeError> {
    if let Some(raw) = sealed.strip_prefix(KEY_ENVELOPE_RAW) {
        return Ok(raw.to_vec());
    }
    if let Some(rest) = sealed.strip_prefix(KEY_ENVELOPE_ENC) {
        let key_bytes = enc_key.ok_or_else(|| {
            AcmeError::Crypto("encrypted TLS key stored but no encryption_key configured".into())
        })?;
        if rest.len() < 12 {
            return Err(AcmeError::Crypto("truncated encrypted TLS key".into()));
        }
        let cipher = Aes256Gcm::new_from_slice(key_bytes)
            .map_err(|e| AcmeError::Crypto(format!("AES-256-GCM init failed: {e}")))?;
        let nonce = Nonce::from_slice(&rest[..12]);
        return cipher
            .decrypt(
                nonce,
                aes_gcm::aead::Payload {
                    msg: &rest[12..],
                    aad: domain.as_bytes(),
                },
            )
            .map_err(|e| AcmeError::Crypto(format!("decrypt private key failed: {e}")));
    }
    // Legacy unprefixed PEM fallback
    Ok(sealed.to_vec())
}

fn sanitize_cert_filename(domain: &str) -> String {
    domain
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Minimal pure-Rust ASN.1 DER parser extracting `notAfter` Unix timestamp from the leaf X.509 cert.
fn extract_leaf_not_after_unix(cert_chain_pem: &[u8]) -> Option<u64> {
    let mut cursor = Cursor::new(cert_chain_pem);
    let first = rustls_pemfile::certs(&mut cursor).next()?.ok()?;
    parse_x509_not_after_der(first.as_ref())
}

fn parse_x509_not_after_der(der: &[u8]) -> Option<u64> {
    // Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm, signatureValue }
    let (tag, cert_body, _) = read_tlv(der)?;
    if tag != 0x30 {
        return None;
    }
    // tbsCertificate ::= SEQUENCE { [0] version OPTIONAL, serialNumber, signature, issuer, validity, ... }
    let (tbs_tag, mut tbs, _) = read_tlv(cert_body)?;
    if tbs_tag != 0x30 {
        return None;
    }
    // Optional explicit [0] version
    let (t0, _, rest0) = read_tlv(tbs)?;
    if t0 == 0xA0 {
        tbs = rest0;
    }
    // serialNumber
    let (_, _, r1) = read_tlv(tbs)?;
    // signature AlgorithmIdentifier
    let (_, _, r2) = read_tlv(r1)?;
    // issuer Name
    let (_, _, r3) = read_tlv(r2)?;
    // validity SEQUENCE { notBefore, notAfter }
    let (val_tag, val_body, _) = read_tlv(r3)?;
    if val_tag != 0x30 {
        return None;
    }
    // notBefore
    let (_, _, after_nb) = read_tlv(val_body)?;
    // notAfter (UTCTime 0x17 or GeneralizedTime 0x18)
    let (na_tag, na_bytes, _) = read_tlv(after_nb)?;
    let s = std::str::from_utf8(na_bytes).ok()?;
    parse_asn1_time_to_unix(na_tag, s)
}

fn read_tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let &tag = input.first()?;
    let &len_byte = input.get(1)?;
    let (len, hdr_len) = if len_byte & 0x80 == 0 {
        (len_byte as usize, 2usize)
    } else {
        let num_bytes = (len_byte & 0x7F) as usize;
        if num_bytes == 0 || num_bytes > 4 || input.len() < 2 + num_bytes {
            return None;
        }
        let mut len = 0usize;
        for &b in &input[2..2 + num_bytes] {
            len = (len << 8) | (b as usize);
        }
        (len, 2 + num_bytes)
    };
    let end = hdr_len.checked_add(len)?;
    if end > input.len() {
        return None;
    }
    Some((tag, &input[hdr_len..end], &input[end..]))
}

fn parse_asn1_time_to_unix(tag: u8, s: &str) -> Option<u64> {
    let s = s.strip_suffix('Z')?;
    let (year, rest) = match tag {
        0x17 if s.len() >= 12 => {
            let yy: i64 = s[0..2].parse().ok()?;
            let year = if yy >= 50 { 1900 + yy } else { 2000 + yy };
            (year, &s[2..])
        }
        0x18 if s.len() >= 14 => {
            let year: i64 = s[0..4].parse().ok()?;
            (year, &s[4..])
        }
        _ => return None,
    };
    let month: u32 = rest[0..2].parse().ok()?;
    let day: u32 = rest[2..4].parse().ok()?;
    let hour: u32 = rest[4..6].parse().ok()?;
    let min: u32 = rest[6..8].parse().ok()?;
    let sec: u32 = rest[8..10].parse().ok()?;
    let days = days_from_civil(year, month, day);
    if days < 0 {
        return None;
    }
    Some((days as u64) * 86_400 + (hour as u64) * 3600 + (min as u64) * 60 + (sec as u64))
}

/// Howard Hinnant days-from-civil algorithm (days since 1970-01-01).
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = y - i64::from(m <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m_adj = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * m_adj + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}
