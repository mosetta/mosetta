use thiserror::Error;

/// Errors produced by `mosetta-sql`.
#[derive(Debug, Error)]
pub enum SqlError {
    #[error("SQL operation cancelled or deadline exceeded")]
    Cancelled,

    #[error("SQL operation exceeded {0} limit")]
    Limit(&'static str),

    #[error("SQL capacity exhausted")]
    Capacity,

    #[error("SQL operation not permitted")]
    Denied,

    #[error("invalid database namespace '{0}'")]
    InvalidNamespace(String),

    #[error("invalid SQLite identifier '{0}'")]
    InvalidIdentifier(String),

    #[error("invalid SQL parameter: {0}")]
    InvalidParameter(String),

    #[error("migration error{}: {message}", migration_name.as_deref().map(|n| format!(" ({n})")).unwrap_or_default())]
    Migration {
        migration_name: Option<String>,
        message: String,
    },

    #[error("statement {index} failed: {message}")]
    Statement {
        index: usize,
        code: Option<String>,
        message: String,
    },

    #[error("database is frozen for handoff or read-only replica")]
    ReadOnlyOrFrozen,

    #[error("replication error: {0}")]
    Replication(String),

    #[error("wait for LSN {target_lsn} timed out (applied={applied_lsn})")]
    LsnTimeout { target_lsn: u64, applied_lsn: u64 },

    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("database engine shut down")]
    Closed,
}

impl SqlError {
    pub fn sqlite_code(&self) -> Option<&str> {
        match self {
            Self::Statement { code, .. } => code.as_deref(),
            Self::Sqlite(rusqlite::Error::SqliteFailure(err, _)) => match err.code {
                rusqlite::ErrorCode::ConstraintViolation => Some("SQLITE_CONSTRAINT"),
                rusqlite::ErrorCode::DatabaseBusy => Some("SQLITE_BUSY"),
                rusqlite::ErrorCode::DatabaseLocked => Some("SQLITE_LOCKED"),
                rusqlite::ErrorCode::ReadOnly => Some("SQLITE_READONLY"),
                rusqlite::ErrorCode::DiskFull => Some("SQLITE_FULL"),
                rusqlite::ErrorCode::DatabaseCorrupt => Some("SQLITE_CORRUPT"),
                _ => Some("SQLITE_ERROR"),
            },
            Self::ReadOnlyOrFrozen => Some("SQLITE_READONLY"),
            _ => None,
        }
    }

    pub fn is_busy_or_locked(&self) -> bool {
        matches!(self.sqlite_code(), Some("SQLITE_BUSY" | "SQLITE_LOCKED"))
    }
}

pub fn sqlite_error_code_string(err: &rusqlite::Error) -> Option<String> {
    if let rusqlite::Error::SqliteFailure(ffi_err, _) = err {
        let s = match ffi_err.code {
            rusqlite::ErrorCode::ConstraintViolation => "SQLITE_CONSTRAINT",
            rusqlite::ErrorCode::AuthorizationForStatementDenied => "SQLITE_AUTH",
            rusqlite::ErrorCode::DatabaseBusy => "SQLITE_BUSY",
            rusqlite::ErrorCode::DatabaseLocked => "SQLITE_LOCKED",
            rusqlite::ErrorCode::ReadOnly => "SQLITE_READONLY",
            rusqlite::ErrorCode::DiskFull => "SQLITE_FULL",
            rusqlite::ErrorCode::DatabaseCorrupt => "SQLITE_CORRUPT",
            rusqlite::ErrorCode::NotFound => "SQLITE_NOTFOUND",
            rusqlite::ErrorCode::TypeMismatch => "SQLITE_MISMATCH",
            _ => "SQLITE_ERROR",
        };
        return Some(s.to_string());
    }
    None
}
