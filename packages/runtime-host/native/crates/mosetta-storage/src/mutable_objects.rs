use crate::error::StorageError;
use crate::key::{etag_matches, validate_bucket, validate_key};
use crate::sigv4::sha256_hex;
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlValue};
use std::sync::Arc;

const INIT_SQL: &str = "CREATE TABLE IF NOT EXISTS vps_mutable_objects (
  bucket TEXT NOT NULL, object_key TEXT NOT NULL,
  body BLOB, etag TEXT, content_type TEXT, cache_control TEXT,
  PRIMARY KEY (bucket, object_key)
) WITHOUT ROWID";

const READ_SQL: &str = "SELECT body, etag, content_type, cache_control
  FROM vps_mutable_objects WHERE bucket = ? AND object_key = ?";

const WRITE_SQL: &str =
    "INSERT INTO vps_mutable_objects(bucket, object_key, body, etag, content_type, cache_control)
  VALUES (?,?,?,?,?,?)
  ON CONFLICT(bucket, object_key) DO UPDATE SET body=excluded.body, etag=excluded.etag,
    content_type=excluded.content_type, cache_control=excluded.cache_control";

// Never turn a conditional update into an insert if a purge removed the observed row.
const UPDATE_SQL: &str = "UPDATE vps_mutable_objects
  SET body=?3, etag=?4, content_type=?5, cache_control=?6
  WHERE bucket=?1 AND object_key=?2 AND etag IS ?7";

const CREATE_SQL: &str =
    "INSERT INTO vps_mutable_objects(bucket, object_key, body, etag, content_type, cache_control)
  VALUES (?,?,?,?,?,?) ON CONFLICT(bucket, object_key) DO NOTHING";

/// Logical mutable object stored in the primary SQL database (`vps_mutable_objects`),
/// 100% compatible with `packages/sqlite-http/src/mutableObjects.mjs` and `packages/vps/src/vpsMutableObjects.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MutableObject {
    pub body: Option<Vec<u8>>,
    pub etag: Option<String>,
    pub content_type: Option<String>,
    pub cache_control: Option<String>,
}

/// Conditional write payload for [`SqlMutableObjects::write`].
#[derive(Debug, Clone, Default)]
pub struct WriteMutableObject {
    /// `Some(bytes)` to write/update, `None` to write a tombstone (delete).
    pub body: Option<Vec<u8>>,
    pub if_match: Option<String>,
    pub if_none_match: Option<String>,
    pub content_type: Option<String>,
    pub cache_control: Option<String>,
}

/// Primary-SQL mutable object layer for 2-node `stage-vps` consistency (pointers, release bindings, manifests).
pub struct SqlMutableObjects {
    sql: Arc<SqlEngine>,
    namespace: String,
}

impl SqlMutableObjects {
    pub fn new(sql: Arc<SqlEngine>, namespace: impl Into<String>) -> Self {
        Self {
            sql,
            namespace: namespace.into(),
        }
    }

    pub async fn ensure_schema(&self) -> Result<(), StorageError> {
        self.sql
            .query_prepared(
                &self.namespace,
                PreparedSql::new(INIT_SQL, Vec::new()),
                QueryPriority::High,
            )
            .await?;
        Ok(())
    }

    pub async fn read(
        &self,
        bucket: &str,
        key: &str,
    ) -> Result<Option<MutableObject>, StorageError> {
        validate_bucket(bucket)?;
        validate_key(key)?;
        self.ensure_schema().await?;

        let qr = self
            .sql
            .query_prepared(
                &self.namespace,
                PreparedSql::new(
                    READ_SQL,
                    vec![
                        SqlValue::Text(bucket.to_string()),
                        SqlValue::Text(key.to_string()),
                    ],
                ),
                QueryPriority::High,
            )
            .await?;

        let Some(row) = qr.rows.first() else {
            return Ok(None);
        };
        Ok(Some(MutableObject {
            body: match row.first() {
                Some(SqlValue::Blob(b)) => Some(b.clone()),
                Some(SqlValue::Text(s)) => Some(s.as_bytes().to_vec()),
                _ => None,
            },
            etag: match row.get(1) {
                Some(SqlValue::Text(s)) => Some(s.clone()),
                _ => None,
            },
            content_type: match row.get(2) {
                Some(SqlValue::Text(s)) => Some(s.clone()),
                _ => None,
            },
            cache_control: match row.get(3) {
                Some(SqlValue::Text(s)) => Some(s.clone()),
                _ => None,
            },
        }))
    }

    /// Perform an atomic CAS write against `vps_mutable_objects`.
    ///
    /// Returns `Ok(Some(written))` if the write succeeded, or `Ok(None)` on CAS conflict (`412`).
    pub async fn write(
        &self,
        bucket: &str,
        key: &str,
        data: WriteMutableObject,
    ) -> Result<Option<MutableObject>, StorageError> {
        self.write_with_legacy_etag(bucket, key, data, None).await
    }

    pub(crate) async fn write_with_legacy_etag(
        &self,
        bucket: &str,
        key: &str,
        data: WriteMutableObject,
        legacy_etag: Option<&str>,
    ) -> Result<Option<MutableObject>, StorageError> {
        validate_bucket(bucket)?;
        validate_key(key)?;
        self.ensure_schema().await?;

        let next = match data.body {
            Some(bytes) => {
                let etag = format!("\"{}\"", sha256_hex(&bytes));
                MutableObject {
                    body: Some(bytes),
                    etag: Some(etag),
                    content_type: data.content_type,
                    cache_control: data.cache_control,
                }
            }
            None => MutableObject {
                body: None,
                etag: None,
                content_type: None,
                cache_control: None,
            },
        };

        let conditional = data.if_match.is_some() || data.if_none_match.is_some();
        // A wildcard can remain valid after a competing update. Bound retry work
        // per request even if independent SQL clients keep replacing this row.
        for _ in 0..8 {
            let mut params = vec![
                SqlValue::Text(bucket.to_string()),
                SqlValue::Text(key.to_string()),
                next.body.clone().map_or(SqlValue::Null, SqlValue::Blob),
                next.etag.clone().map_or(SqlValue::Null, SqlValue::Text),
                next.content_type
                    .clone()
                    .map_or(SqlValue::Null, SqlValue::Text),
                next.cache_control
                    .clone()
                    .map_or(SqlValue::Null, SqlValue::Text),
            ];
            let sql = if conditional {
                let current = self.read(bucket, key).await?;
                let etag = match &current {
                    Some(row) => row.etag.as_deref(),
                    None => legacy_etag,
                };
                if data
                    .if_match
                    .as_deref()
                    .is_some_and(|im| etag.is_none_or(|e| !etag_matches(e, im, false)))
                    || data
                        .if_none_match
                        .as_deref()
                        .is_some_and(|inm| etag.is_some_and(|e| etag_matches(e, inm, true)))
                {
                    return Ok(None);
                }
                if let Some(row) = current {
                    params.push(row.etag.map_or(SqlValue::Null, SqlValue::Text));
                    UPDATE_SQL
                } else {
                    CREATE_SQL
                }
            } else {
                WRITE_SQL
            };
            let qr = self
                .sql
                .query_prepared(
                    &self.namespace,
                    PreparedSql::new(sql, params),
                    QueryPriority::High,
                )
                .await?;
            if qr.changes == 1 {
                return Ok(Some(next));
            }
            if !conditional {
                return Err(StorageError::BadRequest(
                    "Mutable object write failed".into(),
                ));
            }
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::WouldBlock,
            "Concurrent mutable object updates",
        )
        .into())
    }

    /// Purge retired project pointers from `vps_mutable_objects` using a SQLite `GLOB` pattern.
    pub async fn purge_glob(&self, bucket: &str, glob_pattern: &str) -> Result<u64, StorageError> {
        validate_bucket(bucket)?;
        self.ensure_schema().await?;
        let qr = self
            .sql
            .query_prepared(
                &self.namespace,
                PreparedSql::new(
                    "DELETE FROM vps_mutable_objects WHERE bucket = ? AND object_key GLOB ?",
                    vec![
                        SqlValue::Text(bucket.to_string()),
                        SqlValue::Text(glob_pattern.to_string()),
                    ],
                ),
                QueryPriority::High,
            )
            .await?;
        Ok(qr.changes)
    }
}
