use crate::error::StorageError;
use crate::key::{
    StorageLayout, create_dir_0700, is_part_filename, resolve_object_path, sync_dir_checked,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// Metadata record persisted in `.objects.sqlite` (100% schema-compatible with `@mosetta/fs-media`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectMeta {
    pub bucket: String,
    pub key: String,
    pub size: u64,
    pub etag: String,
    pub content_type: String,
    pub cache_control: String,
    pub metadata: BTreeMap<String, String>,
    pub last_modified: SystemTime,
}

#[derive(Debug, Clone)]
struct IndexRow {
    bucket: String,
    key: String,
    size: u64,
    etag: String,
    content_type: String,
    cache_control: String,
    staged: Option<String>,
    metadata_json: Option<String>,
}

/// Exclusive owner of `<root>/.objects.sqlite` matching `packages/fs-media/src/objectIndex.ts`.
pub struct ObjectIndex {
    root: PathBuf,
    layout: StorageLayout,
    max_bytes: Option<u64>,
    conn: Connection,
    sequence: i64,
    total_bytes: u64,
}

impl ObjectIndex {
    pub fn open(
        root: impl Into<PathBuf>,
        layout: StorageLayout,
        max_bytes: Option<u64>,
        custom_origin: Option<&str>,
    ) -> Result<Self, StorageError> {
        let root = root.into();
        if root.as_os_str().is_empty() {
            return Err(StorageError::UnsafePath(
                "object storage root is required".into(),
            ));
        }
        create_dir_0700(&root)?;
        let root_meta = fs::symlink_metadata(&root)?;
        if !root_meta.file_type().is_dir() {
            return Err(StorageError::UnsafePath("unsafe storage root".into()));
        }

        let db_path = root.join(".objects.sqlite");
        if let Ok(meta) = fs::symlink_metadata(&db_path) {
            if !meta.file_type().is_file() {
                return Err(StorageError::UnsafePath(
                    "unsafe metadata database".into(),
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if meta.nlink() != 1 {
                    return Err(StorageError::UnsafePath(
                        "unsafe metadata database (hardlink)".into(),
                    ));
                }
            }
        }

        let conn = Connection::open(&db_path)?;
        let is_digest = layout == StorageLayout::Digest;
        conn.execute_batch(
            "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
        )?;

        let origin = if is_digest {
            "digest:v1".to_string()
        } else {
            custom_origin.unwrap_or("local").to_string()
        };

        // Exact schema from `packages/fs-media/src/objectIndex.ts`
        let metadata_col = if is_digest { "metadata TEXT," } else { "" };
        conn.execute_batch(&format!(
            "CREATE TABLE IF NOT EXISTS source (id INTEGER PRIMARY KEY, origin TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS objects (
               bucket TEXT NOT NULL, key TEXT NOT NULL, size INTEGER NOT NULL, etag TEXT NOT NULL,
               contentType TEXT NOT NULL, cacheControl TEXT NOT NULL, touched INTEGER NOT NULL,
               staged TEXT, {metadata_col} PRIMARY KEY (bucket, key)
             );
             CREATE INDEX IF NOT EXISTS lru ON objects (touched);"
        ))?;

        conn.execute(
            "INSERT OR IGNORE INTO source VALUES (1, ?)",
            params![&origin],
        )?;
        let existing_origin: String = conn.query_row(
            "SELECT origin FROM source WHERE id = 1",
            [],
            |row| row.get(0),
        )?;
        if existing_origin != origin {
            return Err(StorageError::UnsafePath(format!(
                "storage root origin mismatch: expected '{origin}', found '{existing_origin}'"
            )));
        }

        let (total_bytes, sequence): (i64, i64) = conn.query_row(
            "SELECT COALESCE(SUM(size), 0), COALESCE(MAX(touched), 0) FROM objects",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;

        let mut idx = Self {
            root,
            layout,
            max_bytes,
            conn,
            sequence,
            total_bytes: total_bytes.max(0) as u64,
        };
        idx.recover()?;
        idx.evict()?;
        Ok(idx)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn layout(&self) -> StorageLayout {
        self.layout
    }

    pub fn total_bytes(&self) -> u64 {
        self.total_bytes
    }

    pub fn origin(&self) -> Result<String, StorageError> {
        let origin: String = self.conn.query_row(
            "SELECT origin FROM source WHERE id = 1",
            [],
            |row| row.get(0),
        )?;
        Ok(origin)
    }

    pub fn object_path(
        &self,
        bucket: &str,
        key: &str,
        create_dirs: bool,
    ) -> Result<PathBuf, StorageError> {
        resolve_object_path(&self.root, self.layout, bucket, key, create_dirs)
    }

    fn is_digest(&self) -> bool {
        self.layout == StorageLayout::Digest
    }

    fn select_cols(&self) -> &'static str {
        if self.is_digest() {
            "bucket, key, size, etag, contentType, cacheControl, staged, metadata"
        } else {
            "bucket, key, size, etag, contentType, cacheControl, staged, NULL"
        }
    }

    fn row_from_sql(row: &rusqlite::Row<'_>) -> rusqlite::Result<IndexRow> {
        let size_i64: i64 = row.get(2)?;
        Ok(IndexRow {
            bucket: row.get(0)?,
            key: row.get(1)?,
            size: size_i64.max(0) as u64,
            etag: row.get(3)?,
            content_type: row.get(4)?,
            cache_control: row.get(5)?,
            staged: row.get(6)?,
            metadata_json: row.get(7)?,
        })
    }

    fn entry(&self, bucket: &str, key: &str) -> Result<Option<IndexRow>, StorageError> {
        let sql = format!(
            "SELECT {} FROM objects WHERE bucket = ? AND key = ?",
            self.select_cols()
        );
        Ok(self
            .conn
            .prepare_cached(&sql)?
            .query_row(params![bucket, key], Self::row_from_sql)
            .optional()?)
    }

    // If recording the intent succeeded, recovery owns the file. An inconclusive
    // SQLite result must leave it intact until the next index reconciliation.
    pub(crate) fn owns_part(&self, bucket: &str, key: &str, part: &str) -> bool {
        self.entry(bucket, key)
            .map(|row| row.and_then(|r| r.staged).as_deref() == Some(part))
            .unwrap_or(true)
    }

    #[cfg(test)]
    pub(crate) fn set_page_limit(&self, pages: u32) {
        self.conn.pragma_update(None, "max_page_count", pages).unwrap();
    }

    fn recover(&mut self) -> Result<(), StorageError> {
        let sql = format!(
            "SELECT {} FROM objects WHERE staged IS NOT NULL",
            self.select_cols()
        );
        let pending: Vec<IndexRow> = {
            let mut stmt = self.conn.prepare(&sql)?;
            let rows = stmt.query_map([], Self::row_from_sql)?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        for row in pending {
            self.finish(&row)?;
        }
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let name = entry.file_name();
            if let Some(s) = name.to_str()
                && is_part_filename(s)
            {
                let _ = fs::remove_file(entry.path());
            }
        }
        Ok(())
    }

    fn finish(&mut self, row: &IndexRow) -> Result<(), StorageError> {
        if self.is_digest() && row.staged.as_deref() == Some("delete") {
            return self.remove(&row.bucket, &row.key);
        }
        let staged = row
            .staged
            .as_deref()
            .filter(|s| is_part_filename(s))
            .ok_or_else(|| StorageError::UnsafePath("invalid staging record".into()))?;
        let pending_path = self.root.join(staged);
        let final_path = self.object_path(&row.bucket, &row.key, true)?;
        if pending_path.try_exists()? {
            #[cfg(test)]
            crate::store::pressure::before_rename()?;
            mosetta_sql::wal::replace_file_atomic(&pending_path, &final_path)?;
        } else {
            // Crash after rename, or a lost staging file. Never label an old
            // version with a new ETag merely because the destination exists.
            use sha2::{Digest, Sha256};
            let mut file = fs::File::open(&final_path)?;
            let mut hash = Sha256::new();
            let size = std::io::copy(&mut file, &mut hash)?;
            let tag = crate::normalize_etag(&crate::bytes_to_hex(&hash.finalize()))?;
            if size != row.size || tag != row.etag {
                return Err(StorageError::UnsafePath("staged object verification failed".into()));
            }
        }
        if self.is_digest() {
            if let Some(parent) = final_path.parent() {
                sync_dir_checked(parent)?;
                if let Some(grand) = parent.parent() {
                    sync_dir_checked(grand)?;
                }
            }
            sync_dir_checked(&self.root)?;
        }
        self.conn
            .prepare_cached("UPDATE objects SET staged = NULL WHERE bucket = ? AND key = ?")?
            .execute(params![&row.bucket, &row.key])?;
        Ok(())
    }

    fn evict(&mut self) -> Result<(), StorageError> {
        let Some(limit) = self.max_bytes else {
            return Ok(());
        };
        while self.total_bytes > limit {
            let victim: Option<(String, String)> = self
                .conn
                .prepare_cached("SELECT bucket, key FROM objects ORDER BY touched LIMIT 1")?
                .query_row([], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            let Some((b, k)) = victim else {
                break;
            };
            self.remove(&b, &k)?;
        }
        Ok(())
    }

    fn to_meta(&self, row: &IndexRow, path: &Path) -> Result<ObjectMeta, StorageError> {
        let last_modified = fs::symlink_metadata(path)
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        let metadata: BTreeMap<String, String> = row
            .metadata_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        Ok(ObjectMeta {
            bucket: row.bucket.clone(),
            key: row.key.clone(),
            size: row.size,
            etag: row.etag.clone(),
            content_type: row.content_type.clone(),
            cache_control: row.cache_control.clone(),
            metadata,
            last_modified,
        })
    }

    pub fn find(
        &mut self,
        bucket: &str,
        key: &str,
    ) -> Result<Option<(ObjectMeta, PathBuf)>, StorageError> {
        let Some(row) = self.entry(bucket, key)? else {
            return Ok(None);
        };
        if row.staged.is_some() {
            let was_delete = row.staged.as_deref() == Some("delete");
            self.finish(&row)?;
            if was_delete {
                return Ok(None);
            }
        }
        let path = self.object_path(bucket, key, false)?;
        if path.exists() {
            let meta = self.to_meta(&row, &path)?;
            return Ok(Some((meta, path)));
        }
        if self.is_digest() {
            return Err(StorageError::UnsafePath("missing stored object".into()));
        }
        self.remove(bucket, key)?;
        Ok(None)
    }

    pub fn touch(&mut self, bucket: &str, key: &str) -> Result<(), StorageError> {
        if self.max_bytes.is_some() {
            self.sequence += 1;
            self.conn
                .prepare_cached("UPDATE objects SET touched = ? WHERE bucket = ? AND key = ?")?
                .execute(params![self.sequence, bucket, key])?;
        }
        Ok(())
    }

    /// Record durable staging intent in `.objects.sqlite`, atomically rename `.part-*`, and clear intent.
    #[allow(clippy::too_many_arguments)]
    pub fn commit_staged(
        &mut self,
        bucket: &str,
        key: &str,
        size: u64,
        etag: &str,
        content_type: &str,
        cache_control: &str,
        metadata: &BTreeMap<String, String>,
        staged_part_name: &str,
    ) -> Result<ObjectMeta, StorageError> {
        let previous = self.entry(bucket, key)?;
        let _ = self.object_path(bucket, key, true)?;
        self.sequence += 1;

        let metadata_json = if self.is_digest() {
            sync_dir_checked(&self.root)?;
            Some(serde_json::to_string(metadata).unwrap_or_else(|_| "{}".to_string()))
        } else {
            None
        };

        if self.is_digest() {
            self.conn
                .prepare_cached(
                    "INSERT OR REPLACE INTO objects \
                     (bucket, key, size, etag, contentType, cacheControl, touched, staged, metadata) \
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )?
                .execute(params![
                    bucket,
                    key,
                    size as i64,
                    etag,
                    content_type,
                    cache_control,
                    self.sequence,
                    staged_part_name,
                    metadata_json.as_deref().unwrap_or("{}"),
                ])?;
        } else {
            self.conn
                .prepare_cached(
                    "INSERT OR REPLACE INTO objects \
                     (bucket, key, size, etag, contentType, cacheControl, touched, staged) \
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                )?
                .execute(params![
                    bucket,
                    key,
                    size as i64,
                    etag,
                    content_type,
                    cache_control,
                    self.sequence,
                    staged_part_name,
                ])?;
        }

        let prev_size = previous.map(|p| p.size).unwrap_or(0);
        self.total_bytes = self.total_bytes.saturating_sub(prev_size).saturating_add(size);

        let row = IndexRow {
            bucket: bucket.to_string(),
            key: key.to_string(),
            size,
            etag: etag.to_string(),
            content_type: content_type.to_string(),
            cache_control: cache_control.to_string(),
            staged: Some(staged_part_name.to_string()),
            metadata_json,
        };
        self.finish(&row)?;
        self.evict()?;

        let path = self.object_path(bucket, key, false)?;
        self.to_meta(&row, &path)
    }

    pub fn remove(&mut self, bucket: &str, key: &str) -> Result<(), StorageError> {
        let Some(row) = self.entry(bucket, key)? else {
            return Ok(());
        };
        let path = self.object_path(bucket, key, false)?;
        if self.is_digest() && row.staged.as_deref() != Some("delete") {
            self.conn
                .prepare_cached("UPDATE objects SET staged = 'delete' WHERE bucket = ? AND key = ?")?
                .execute(params![bucket, key])?;
        }
        if let Err(e) = fs::remove_file(&path)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(e.into());
        }
        if self.is_digest()
            && let Some(parent) = path.parent()
        {
            sync_dir_checked(parent)?;
        }
        self.conn
            .prepare_cached("DELETE FROM objects WHERE bucket = ? AND key = ?")?
            .execute(params![bucket, key])?;
        self.total_bytes = self.total_bytes.saturating_sub(row.size);
        Ok(())
    }

    /// List objects in `bucket` matching `prefix` strictly after `after`, ordered by `key`.
    pub fn list(
        &self,
        bucket: &str,
        prefix: &str,
        after: &str,
    ) -> Result<Vec<ObjectMeta>, StorageError> {
        self.list_page(bucket, prefix, after, usize::MAX)
    }

    pub(crate) fn list_page(
        &self, bucket: &str, prefix: &str, after: &str, max_rows: usize,
    ) -> Result<Vec<ObjectMeta>, StorageError> {
        let sql = format!(
            "SELECT {} FROM objects WHERE bucket = ? AND key >= ? AND key > ? ORDER BY key",
            self.select_cols()
        );
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let mut rows = stmt.query(params![bucket, prefix, after])?;
        let mut out = Vec::new();
        while let Some(r) = rows.next()? {
            let row = Self::row_from_sql(r)?;
            if !row.key.starts_with(prefix) {
                break;
            }
            if row.staged.as_deref() == Some("delete") {
                continue;
            }
            if row.staged.is_some() {
                return Err(StorageError::UnsafePath("object publication incomplete".into()));
            }
            let path = self.object_path(&row.bucket, &row.key, false)?;
            out.push(self.to_meta(&row, &path)?);
            // Stop after live entries. Staged deletes do not count towards the page.
            if out.len() == max_rows {
                break;
            }
        }
        Ok(out)
    }

    /// Return all active `(bucket, key, disk_path, metadata)` entries for operator GC.
    pub fn all_entries(&self) -> Result<Vec<(ObjectMeta, PathBuf)>, StorageError> {
        let sql = format!(
            "SELECT {} FROM objects WHERE staged IS NULL OR staged != 'delete'",
            self.select_cols()
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt
            .query_map([], Self::row_from_sql)?
            .collect::<Result<Vec<_>, _>>()?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            if row.staged.is_some() {
                return Err(StorageError::UnsafePath("object publication incomplete".into()));
            }
            let path = self.object_path(&row.bucket, &row.key, false)?;
            let meta = self.to_meta(&row, &path)?;
            out.push((meta, path));
        }
        Ok(out)
    }

    pub fn active_staged_parts(&self) -> Result<HashSet<String>, StorageError> {
        let mut stmt = self
            .conn
            .prepare("SELECT staged FROM objects WHERE staged IS NOT NULL")?;
        let mut rows = stmt.query([])?;
        let mut set = HashSet::new();
        while let Some(r) = rows.next()? {
            let s: String = r.get(0)?;
            set.insert(s);
        }
        Ok(set)
    }
}
