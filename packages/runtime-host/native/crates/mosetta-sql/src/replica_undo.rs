//! Replica files use read-only SQLite connections. A raw page update bypasses SQLite's
//! transaction machinery. Save only the pages we can overwrite or truncate, and publish
//! their undo file durably before the first write. Recovery is idempotent.
use crate::{SqlError, wal::WalFrameBatch};
use std::{
    fs::{self, File, OpenOptions},
    io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

const MAGIC: &[u8; 8] = b"MOSUNDO1";

pub(crate) enum ApplyError {
    /// Failed before the publication point; rollback succeeded or the live file was untouched.
    Rollbackable(SqlError),
    /// Failed at or after the publication point (undo already removed or snapshot already renamed).
    /// Disk may contain unconfirmed pages and requires a full snapshot before reads or promotion.
    Unconfirmed(SqlError),
}

impl ApplyError {
    pub(crate) fn into_error(self) -> SqlError {
        match self {
            Self::Rollbackable(err) | Self::Unconfirmed(err) => err,
        }
    }
}

fn invalid() -> SqlError {
    SqlError::Replication("invalid replica undo file; recovery required".into())
}

fn recovery_marker_path(db: &Path) -> PathBuf {
    db.with_added_extension("recovery-required")
}

pub(crate) fn has_recovery_marker(db: &Path) -> Result<bool, SqlError> {
    Ok(recovery_marker_path(db).try_exists()?)
}

/// Create an empty pre-publication marker (`0o600`, 0 data blocks).
/// Durably persisted by the pre-publication `sync_directory` before live DB mutation so a
/// post-publication `sync_directory` failure never needs to allocate a file on a failing disk.
fn create_recovery_marker(marker: &Path) -> Result<(), SqlError> {
    #[cfg(test)]
    crate::wal::pressure::on_create_recovery_marker()?;
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(marker)?;
    Ok(())
}

fn clear_marker_on_abort(marker: &Path) -> bool {
    match fs::remove_file(marker) {
        Ok(()) => true,
        Err(err) => err.kind() == std::io::ErrorKind::NotFound,
    }
}

/// Remove the pre-created marker only after data and publication metadata have been durably
/// synced. Skipping an extra trailing dir sync keeps the WAL hot path at 4 sync barriers: if
/// power is lost before this unlink reaches disk, the marker may reappear and conservatively
/// require a fresh snapshot without ever exposing unconfirmed data.
fn remove_marker_after_confirm(marker: &Path) -> Result<(), ApplyError> {
    if let Err(err) = fs::remove_file(marker)
        && err.kind() != std::io::ErrorKind::NotFound
    {
        return Err(ApplyError::Unconfirmed(SqlError::Io(err)));
    }
    Ok(())
}

pub(crate) fn sync_directory(db: &Path) -> Result<(), SqlError> {
    #[cfg(unix)]
    if let Some(parent) = db.parent() {
        File::open(if parent.as_os_str().is_empty() {
            Path::new(".")
        } else {
            parent
        })?
        .sync_all()?;
    }
    #[cfg(not(unix))]
    let _ = db;
    Ok(())
}

fn sync_directory_after_publish(db: &Path) -> Result<(), SqlError> {
    #[cfg(test)]
    crate::wal::pressure::after_publish_dir_sync()?;
    sync_directory(db)
}

/// Atomically replace `db` with a synced snapshot file while keeping a durable recovery marker
/// on disk across the rename and its trailing directory sync.
pub(crate) fn protected_snapshot_replace(
    db: &Path,
    replace: impl FnOnce() -> std::io::Result<()>,
) -> Result<(), ApplyError> {
    let marker = recovery_marker_path(db);
    let already_marked = marker
        .try_exists()
        .map_err(|e| ApplyError::Rollbackable(SqlError::Io(e)))?;
    if !already_marked {
        create_recovery_marker(&marker).map_err(ApplyError::Rollbackable)?;
        if let Err(err) = sync_directory(db) {
            return if clear_marker_on_abort(&marker) {
                Err(ApplyError::Rollbackable(err))
            } else {
                Err(ApplyError::Unconfirmed(err))
            };
        }
    }
    if let Err(err) = replace() {
        let err = SqlError::Io(err);
        return if already_marked || clear_marker_on_abort(&marker) {
            Err(ApplyError::Rollbackable(err))
        } else {
            Err(ApplyError::Unconfirmed(err))
        };
    }
    if let Err(err) = sync_directory_after_publish(db) {
        return Err(ApplyError::Unconfirmed(err));
    }
    remove_marker_after_confirm(&marker)
}

fn unlink_undo_and_sync(db: &Path, ready: &Path, marker: &Path) -> Result<(), ApplyError> {
    if let Err(err) = fs::remove_file(ready) {
        return if matches!(ready.try_exists(), Ok(true)) {
            Err(ApplyError::Rollbackable(SqlError::Io(err)))
        } else {
            Err(ApplyError::Unconfirmed(SqlError::Io(err)))
        };
    }
    if let Err(err) = sync_directory_after_publish(db) {
        return Err(ApplyError::Unconfirmed(err));
    }
    remove_marker_after_confirm(marker)
}

fn valid_page_size(size: u32) -> bool {
    size.is_power_of_two() && (512..=65536).contains(&size)
}

fn stage(db: &Path, batch: &WalFrameBatch, part: &Path) -> Result<(), SqlError> {
    let mut source = File::open(db)?;
    let old_len = source.metadata()?.len();
    let size = u64::from(batch.page_size);
    if !valid_page_size(batch.page_size)
        || old_len < size
        || !old_len.is_multiple_of(size)
        || batch.db_page_count == 0
    {
        return Err(invalid());
    }
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = BufWriter::new(options.open(part)?);
    let mut crc = 0;
    let mut put = |bytes: &[u8]| -> std::io::Result<()> {
        out.write_all(bytes)?;
        crc = crc32c::crc32c_append(crc, bytes);
        Ok(())
    };
    put(MAGIC)?;
    put(&old_len.to_be_bytes())?;
    put(&batch.page_size.to_be_bytes())?;
    let old_pages = old_len / size;
    let new_pages = u64::from(batch.db_page_count);
    // Page 1's change counter is always modified. Save the truncated tail once.
    let pages = std::iter::once(1)
        .chain(
            batch
                .pages
                .iter()
                .map(|p| u64::from(p.0))
                .filter(|&n| n > 1 && n <= old_pages.min(new_pages)),
        )
        .chain((new_pages + 1)..=old_pages);
    let mut page = vec![0u8; size as usize];
    for n in pages {
        source.seek(SeekFrom::Start((n - 1) * size))?;
        source.read_exact(&mut page)?;
        put(&n.to_be_bytes())?;
        put(&page)?;
    }
    out.write_all(&crc.to_be_bytes())?;
    out.flush()?;
    out.get_ref().sync_all()?;
    Ok(())
}

fn restore_undo(db: &Path, ready: &Path) -> Result<(), SqlError> {
    let mut input = BufReader::new(File::open(ready)?);
    let len = input.get_ref().metadata()?.len();
    if len < 24 {
        return Err(invalid());
    }
    let mut header = [0u8; 20];
    input.read_exact(&mut header)?;
    let old_len = u64::from_be_bytes(header[8..16].try_into().unwrap());
    let size = u32::from_be_bytes(header[16..20].try_into().unwrap());
    let record_len = u64::from(size) + 8;
    if &header[..8] != MAGIC
        || !valid_page_size(size)
        || old_len == 0
        || !old_len.is_multiple_of(u64::from(size))
        || len <= 24
        || !(len - 24).is_multiple_of(record_len)
    {
        return Err(invalid());
    }
    let mut record = vec![0u8; record_len as usize];
    let mut crc = crc32c::crc32c(&header);
    let count = (len - 24) / record_len;
    // Validate all offsets and the complete checksum before touching the database.
    for _ in 0..count {
        input.read_exact(&mut record)?;
        crc = crc32c::crc32c_append(crc, &record);
        let n = u64::from_be_bytes(record[..8].try_into().unwrap());
        if n == 0 || n > old_len / u64::from(size) {
            return Err(invalid());
        }
    }
    let mut expected = [0; 4];
    input.read_exact(&mut expected)?;
    if crc != u32::from_be_bytes(expected) {
        return Err(invalid());
    }
    input.seek(SeekFrom::Start(20))?;
    let mut file = OpenOptions::new().write(true).open(db)?;
    // Free any newly allocated tail first, so restoration can also run under pressure.
    file.set_len(old_len)?;
    for _ in 0..count {
        input.read_exact(&mut record)?;
        let n = u64::from_be_bytes(record[..8].try_into().unwrap());
        file.seek(SeekFrom::Start((n - 1) * u64::from(size)))?;
        file.write_all(&record[8..])?;
    }
    file.sync_all()?;
    Ok(())
}

pub(crate) fn recover(db: &Path) -> Result<(), SqlError> {
    recover_checked(db).map_err(ApplyError::into_error)
}

pub(crate) fn recover_checked(db: &Path) -> Result<(), ApplyError> {
    let ready = (|| -> Result<Option<PathBuf>, SqlError> {
        // A crash during staging cannot have changed the live DB. Reclaim this
        // scratch space even if a new WAL stream does not arrive after restart.
        let partial = db.with_added_extension("apply-undo.part");
        if partial.try_exists()? {
            fs::remove_file(partial)?;
        }
        let ready = db.with_added_extension("apply-undo");
        if !ready.try_exists()? {
            return Ok(None);
        }
        restore_undo(db, &ready)?;
        Ok(Some(ready))
    })()
    .map_err(ApplyError::Rollbackable)?;
    if let Some(ready) = ready {
        let marker = recovery_marker_path(db);
        unlink_undo_and_sync(db, &ready, &marker)?;
    }
    Ok(())
}

pub(crate) fn protected_apply(
    db: &Path,
    batch: &WalFrameBatch,
    apply: impl FnOnce() -> Result<(), SqlError>,
) -> Result<(), ApplyError> {
    let marker = recovery_marker_path(db);
    if marker
        .try_exists()
        .map_err(|e| ApplyError::Unconfirmed(SqlError::Io(e)))?
    {
        return Err(ApplyError::Unconfirmed(SqlError::Replication(
            "replica recovery required".into(),
        )));
    }
    let ready = db.with_added_extension("apply-undo");
    let part = db.with_added_extension("apply-undo.part");

    // Pre-create `.recovery-required` before touching `db` and sync it with `.apply-undo`
    // in the single pre-apply `sync_directory`, so a post-publish failure never depends on
    // allocating a new file on a full or failing disk.
    create_recovery_marker(&marker).map_err(ApplyError::Rollbackable)?;
    if let Err(e) = stage(db, batch, &part).and_then(|()| Ok(fs::rename(&part, &ready)?)) {
        let _ = fs::remove_file(part);
        return if clear_marker_on_abort(&marker) {
            Err(ApplyError::Rollbackable(e))
        } else {
            Err(ApplyError::Unconfirmed(e))
        };
    }
    sync_directory(db).map_err(ApplyError::Rollbackable)?;
    apply().map_err(ApplyError::Rollbackable)?;
    unlink_undo_and_sync(db, &ready, &marker)
}
