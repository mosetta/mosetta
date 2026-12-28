use thiserror::Error;

/// Error type for disaster-recovery backup, verify, restore, and prune operations.
///
/// SECURITY INVARIANT: error variants must NEVER include S3 credentials, encryption keys,
/// Authorization headers, or database row contents.
#[derive(Debug, Error)]
pub enum BackupError {
    #[error("invalid backup configuration: {0}")]
    InvalidConfig(String),

    #[error("backup is encrypted but no encryption key was provided")]
    MissingEncryptionKey,

    #[error("encryption error: {0}")]
    Encryption(String),

    #[error("decryption or authentication failed: {0}")]
    Decryption(String),

    #[error("integrity verification failed: {0}")]
    Integrity(String),

    #[error("backup artifact or snapshot not found: {0}")]
    NotFound(String),

    #[error("restore target directory must be empty: {0}")]
    NonEmptyTarget(String),

    #[error("S3 {operation} failed for '{key}' with HTTP status {status}")]
    S3Http {
        status: u16,
        operation: String,
        key: String,
    },

    #[error("S3 transport error: {0}")]
    S3Transport(String),

    #[error("WAL history unavailable for namespace '{namespace}' after lsn {from_lsn}")]
    WalHistoryUnavailable { namespace: String, from_lsn: u64 },

    #[error("SQL engine error: {0}")]
    Sql(#[from] mosetta_sql::SqlError),

    #[error("storage error: {0}")]
    Storage(#[from] mosetta_storage::StorageError),

    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

impl BackupError {
    /// Coarse error category safe for structured metrics and logs.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Io(e) if matches!(e.kind(), std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded) => "storage_full",
            Self::Sqlite(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull) => "storage_full",
            Self::Storage(e) if e.is_storage_full() => "storage_full",
            Self::Sql(e) if e.sqlite_code() == Some("SQLITE_FULL") => "storage_full",
            Self::S3Http { status: 507, .. } => "storage_full",
            Self::InvalidConfig(_) => "invalid_config",
            Self::MissingEncryptionKey => "missing_encryption_key",
            Self::Encryption(_) => "encryption",
            Self::Decryption(_) => "decryption",
            Self::Integrity(_) => "integrity",
            Self::NotFound(_) => "not_found",
            Self::NonEmptyTarget(_) => "non_empty_target",
            Self::S3Http { .. } => "s3_http",
            Self::S3Transport(_) => "s3_transport",
            Self::WalHistoryUnavailable { .. } => "wal_history_unavailable",
            Self::Sql(_) => "sql",
            Self::Storage(_) => "storage",
            Self::Sqlite(_) => "sqlite",
            Self::Io(_) => "io",
            Self::Json(_) => "json",
        }
    }
}
