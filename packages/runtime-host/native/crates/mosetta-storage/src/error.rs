use thiserror::Error;

/// Errors returned by `mosetta-storage`.
#[derive(Debug, Error)]
pub enum StorageError {
    #[error("invalid bucket name '{0}'")]
    InvalidBucket(String),

    #[error("invalid object key '{0}'")]
    InvalidKey(String),

    #[error("unsafe storage path: {0}")]
    UnsafePath(String),

    #[error("invalid storage metadata: {0}")]
    InvalidMetadata(String),

    #[error("object not found")]
    NotFound,

    #[error("precondition failed")]
    PreconditionFailed,

    #[error("not modified")]
    NotModified { etag: String },

    #[error("range not satisfiable (size={size})")]
    RangeNotSatisfiable { size: u64 },

    #[error("bad request: {0}")]
    BadRequest(String),

    #[error("unauthorized or invalid SigV4 signature: {0}")]
    Forbidden(String),

    #[error("method not allowed")]
    MethodNotAllowed,

    #[error("SQLite index error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("primary SQL error: {0}")]
    Sql(#[from] mosetta_sql::SqlError),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl StorageError {
    pub fn is_storage_full(&self) -> bool {
        match self {
            Self::Io(e) => matches!(e.kind(), std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded),
            Self::Sqlite(e) => e.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull),
            Self::Sql(e) => e.sqlite_code() == Some("SQLITE_FULL"),
            _ => false,
        }
    }

    pub fn http_status(&self) -> u16 {
        if self.is_storage_full() {
            return 507;
        }
        match self {
            Self::InvalidBucket(_)
            | Self::InvalidKey(_)
            | Self::InvalidMetadata(_)
            | Self::BadRequest(_) => 400,
            Self::Forbidden(_) => 403,
            Self::NotFound => 404,
            Self::MethodNotAllowed => 405,
            Self::PreconditionFailed => 412,
            Self::NotModified { .. } => 304,
            Self::RangeNotSatisfiable { .. } => 416,
            Self::UnsafePath(_) | Self::Sqlite(_) | Self::Sql(_) | Self::Io(_) => 500,
        }
    }
}
