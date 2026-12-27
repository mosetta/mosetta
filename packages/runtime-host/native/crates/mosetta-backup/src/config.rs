use crate::error::BackupError;
use base64::Engine as _;
use mosetta_storage::{S3Credentials, SIGV4_DEFAULT_REGION};
use ring::rand::{SecureRandom, SystemRandom};
use std::fmt;
use std::time::Duration;

/// 256-bit symmetric key for `AES-256-GCM` backup envelope encryption.
///
/// Key material is redacted in `Debug` output and zeroized on drop.
#[derive(Clone, PartialEq, Eq)]
pub struct EncryptionKey {
    bytes: [u8; 32],
}

impl EncryptionKey {
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self { bytes }
    }

    /// Generate a cryptographically secure random 256-bit key.
    pub fn generate_random() -> Result<Self, BackupError> {
        let rng = SystemRandom::new();
        let mut bytes = [0u8; 32];
        rng.fill(&mut bytes)
            .map_err(|_| BackupError::Encryption("failed to generate random key".into()))?;
        Ok(Self { bytes })
    }

    /// Parse a 256-bit key from 64-character hex or standard/URL-safe base64 encoding.
    ///
    /// Fails closed if the decoded length is not exactly 32 bytes.
    pub fn from_encoded(raw: &str) -> Result<Self, BackupError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(BackupError::InvalidConfig(
                "encryption key must not be empty".into(),
            ));
        }

        if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            let mut bytes = [0u8; 32];
            for (idx, chunk) in trimmed.as_bytes().as_chunks::<2>().0.iter().enumerate() {
                let hi = decode_hex_nibble(chunk[0])?;
                let lo = decode_hex_nibble(chunk[1])?;
                bytes[idx] = (hi << 4) | lo;
            }
            return Ok(Self { bytes });
        }

        let decoded = base64::engine::general_purpose::STANDARD
            .decode(trimmed)
            .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(trimmed))
            .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(trimmed))
            .map_err(|_| {
                BackupError::InvalidConfig(
                    "encryption key must be 64-char hex or base64 encoding of 32 bytes".into(),
                )
            })?;

        if decoded.len() != 32 {
            return Err(BackupError::InvalidConfig(format!(
                "encryption key must decode to 32 bytes, got {}",
                decoded.len()
            )));
        }

        let mut bytes = [0u8; 32];
        bytes.copy_from_slice(&decoded);
        Ok(Self { bytes })
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.bytes
    }
}

impl fmt::Debug for EncryptionKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("EncryptionKey([REDACTED])")
    }
}

impl Drop for EncryptionKey {
    fn drop(&mut self) {
        for slot in &mut self.bytes {
            // SAFETY: `slot` is a valid aligned mutable reference to owned memory.
            unsafe {
                std::ptr::write_volatile(slot, 0);
            }
        }
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}

fn decode_hex_nibble(b: u8) -> Result<u8, BackupError> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(BackupError::InvalidConfig("invalid hex digit in key".into())),
    }
}

/// S3 URL addressing mode (path-style for Garage/R2/MinIO/local mocks, virtual-host for AWS S3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum S3AddressingStyle {
    #[default]
    PathStyle,
    VirtualHostStyle,
}

/// Configuration for the remote S3 backup bucket.
///
/// Credentials are redacted in `Debug` output.
#[derive(Clone)]
pub struct S3BackupConfig {
    pub endpoint: String,
    pub bucket: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub prefix: String,
    pub addressing_style: S3AddressingStyle,
    pub request_timeout: Duration,
}

impl S3BackupConfig {
    pub fn new(
        endpoint: impl Into<String>,
        bucket: impl Into<String>,
        access_key_id: impl Into<String>,
        secret_access_key: impl Into<String>,
    ) -> Self {
        Self {
            endpoint: endpoint.into(),
            bucket: bucket.into(),
            region: SIGV4_DEFAULT_REGION.to_string(),
            access_key_id: access_key_id.into(),
            secret_access_key: secret_access_key.into(),
            prefix: String::new(),
            addressing_style: S3AddressingStyle::PathStyle,
            request_timeout: Duration::from_secs(300),
        }
    }

    pub fn with_region(mut self, region: impl Into<String>) -> Self {
        self.region = region.into();
        self
    }

    pub fn with_prefix(mut self, prefix: impl Into<String>) -> Self {
        self.prefix = normalize_prefix(&prefix.into());
        self
    }

    pub fn with_addressing_style(mut self, style: S3AddressingStyle) -> Self {
        self.addressing_style = style;
        self
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    pub fn credentials(&self) -> S3Credentials {
        S3Credentials {
            access_key_id: self.access_key_id.clone(),
            secret_access_key: self.secret_access_key.clone(),
        }
    }

    /// Load S3 backup settings from `BACKUP_S3_*` environment variables.
    pub fn from_env() -> Result<Self, BackupError> {
        let endpoint = required_env("BACKUP_S3_ENDPOINT")?;
        let bucket = required_env("BACKUP_S3_BUCKET")?;
        let access_key_id = required_env("BACKUP_S3_ACCESS_KEY_ID")?;
        let secret_access_key = required_env("BACKUP_S3_SECRET_ACCESS_KEY")?;
        let region = std::env::var("BACKUP_S3_REGION")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| SIGV4_DEFAULT_REGION.to_string());
        let prefix = std::env::var("BACKUP_S3_PREFIX")
            .map(|p| normalize_prefix(&p))
            .unwrap_or_default();
        let addressing_style = match std::env::var("BACKUP_S3_FORCE_PATH_STYLE")
            .ok()
            .map(|v| v.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("false" | "0" | "no" | "virtual-host" | "vhost") => {
                S3AddressingStyle::VirtualHostStyle
            }
            _ => S3AddressingStyle::PathStyle,
        };
        let timeout_secs = std::env::var("BACKUP_S3_TIMEOUT_SECS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&n| n > 0)
            .unwrap_or(300);

        Ok(Self {
            endpoint,
            bucket,
            region,
            access_key_id,
            secret_access_key,
            prefix,
            addressing_style,
            request_timeout: Duration::from_secs(timeout_secs),
        })
    }
}

impl fmt::Debug for S3BackupConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3BackupConfig")
            .field("endpoint", &self.endpoint)
            .field("bucket", &self.bucket)
            .field("region", &self.region)
            .field("access_key_id", &"[REDACTED]")
            .field("secret_access_key", &"[REDACTED]")
            .field("prefix", &self.prefix)
            .field("addressing_style", &self.addressing_style)
            .field("request_timeout", &self.request_timeout)
            .finish()
    }
}

/// Top-level configuration for [`crate::BackupService`].
#[derive(Debug, Clone)]
pub struct BackupConfig {
    pub node_id: String,
    pub prefix: String,
    pub encryption_key: Option<EncryptionKey>,
    /// Number of SQLite pages copied per online backup step (keeps writers unblocked).
    pub pages_per_backup_step: i32,
    /// Brief pause between SQLite backup steps to yield to concurrent writers.
    pub backup_step_pause: Duration,
}

impl Default for BackupConfig {
    fn default() -> Self {
        Self {
            node_id: "node-1".to_string(),
            prefix: String::new(),
            encryption_key: None,
            pages_per_backup_step: 256,
            backup_step_pause: Duration::from_millis(2),
        }
    }
}

impl BackupConfig {
    pub fn new(node_id: impl Into<String>) -> Self {
        Self {
            node_id: node_id.into(),
            ..Self::default()
        }
    }

    pub fn with_prefix(mut self, prefix: impl Into<String>) -> Self {
        self.prefix = normalize_prefix(&prefix.into());
        self
    }

    pub fn with_encryption_key(mut self, key: EncryptionKey) -> Self {
        self.encryption_key = Some(key);
        self
    }

    pub fn with_optional_encryption_key(mut self, key: Option<EncryptionKey>) -> Self {
        self.encryption_key = key;
        self
    }

    /// Load node, prefix, and optional `BACKUP_ENCRYPTION_KEY` from environment variables.
    pub fn from_env() -> Result<Self, BackupError> {
        let node_id = std::env::var("BACKUP_NODE_ID")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "node-1".to_string());
        let prefix = std::env::var("BACKUP_S3_PREFIX")
            .map(|p| normalize_prefix(&p))
            .unwrap_or_default();
        let encryption_key = match std::env::var("BACKUP_ENCRYPTION_KEY") {
            Ok(raw) if !raw.trim().is_empty() => Some(EncryptionKey::from_encoded(&raw)?),
            _ => None,
        };
        Ok(Self {
            node_id,
            prefix,
            encryption_key,
            ..Self::default()
        })
    }
}

/// Normalize an S3 key prefix into either `""` or `"<segment>/.../"` (no leading slash).
pub fn normalize_prefix(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}/")
    }
}

fn required_env(name: &str) -> Result<String, BackupError> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .ok_or_else(|| BackupError::InvalidConfig(format!("missing required env var {name}")))
}
