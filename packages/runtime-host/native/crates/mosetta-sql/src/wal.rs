use crate::error::SqlError;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

#[cfg(test)]
pub(crate) mod pressure;

const WAL_HEADER_SIZE: usize = 32;
const WAL_FRAME_HEADER_SIZE: usize = 24;
const WAL_MAGIC_LE: u32 = 0x377f_0682;
const WAL_MAGIC_BE: u32 = 0x377f_0683;

/// Parsed 32-byte SQLite WAL file header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WalHeader {
    pub magic: u32,
    pub format_version: u32,
    pub page_size: u32,
    pub checkpoint_seq: u32,
    pub salt1: u32,
    pub salt2: u32,
}

impl WalHeader {
    pub fn parse(buf: &[u8; WAL_HEADER_SIZE]) -> Result<Self, SqlError> {
        let magic = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]);
        if magic != WAL_MAGIC_LE && magic != WAL_MAGIC_BE {
            return Err(SqlError::Replication(format!(
                "invalid SQLite WAL magic: 0x{magic:08x}"
            )));
        }
        let format_version = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
        let page_size = u32::from_be_bytes([buf[8], buf[9], buf[10], buf[11]]);
        let checkpoint_seq = u32::from_be_bytes([buf[12], buf[13], buf[14], buf[15]]);
        let salt1 = u32::from_be_bytes([buf[16], buf[17], buf[18], buf[19]]);
        let salt2 = u32::from_be_bytes([buf[20], buf[21], buf[22], buf[23]]);
        if page_size < 512 || !page_size.is_power_of_two() {
            return Err(SqlError::Replication(format!(
                "invalid SQLite WAL page size: {page_size}"
            )));
        }
        Ok(Self {
            magic,
            format_version,
            page_size,
            checkpoint_seq,
            salt1,
            salt2,
        })
    }
}

/// Atomic commit batch of raw SQLite pages streamed from primary to replica.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalFrameBatch {
    pub namespace: String,
    pub generation: u64,
    pub lsn: u64,
    pub page_size: u32,
    pub db_page_count: u32,
    /// Pairs of `(1-based page_number, page_bytes)` deduplicated to the latest image per page.
    pub pages: Vec<(u32, Vec<u8>)>,
    /// CRC32C checksum covering header fields and all page payloads.
    pub crc32c: u32,
}

impl WalFrameBatch {
    /// Approximate heap memory footprint of this batch in bytes (used for global WAL history budget).
    pub fn estimated_bytes(&self) -> usize {
        self.namespace.len()
            + 64
            + self
                .pages
                .iter()
                .map(|(_, bytes)| 24 + bytes.len())
                .sum::<usize>()
    }

    pub fn compute_crc(
        generation: u64,
        lsn: u64,
        page_size: u32,
        db_page_count: u32,
        pages: &[(u32, Vec<u8>)],
    ) -> u32 {
        let mut crc = 0u32;
        crc = crc32c::crc32c_append(crc, &generation.to_be_bytes());
        crc = crc32c::crc32c_append(crc, &lsn.to_be_bytes());
        crc = crc32c::crc32c_append(crc, &page_size.to_be_bytes());
        crc = crc32c::crc32c_append(crc, &db_page_count.to_be_bytes());
        for (page_no, bytes) in pages {
            crc = crc32c::crc32c_append(crc, &page_no.to_be_bytes());
            crc = crc32c::crc32c_append(crc, bytes);
        }
        crc
    }

    pub fn verify_crc(&self) -> Result<(), SqlError> {
        let expected = Self::compute_crc(
            self.generation,
            self.lsn,
            self.page_size,
            self.db_page_count,
            &self.pages,
        );
        if expected != self.crc32c {
            return Err(SqlError::Replication(format!(
                "WAL batch CRC32C mismatch at lsn={} (expected=0x{:08x}, got=0x{:08x})",
                self.lsn, expected, self.crc32c
            )));
        }
        for (page_no, bytes) in &self.pages {
            if *page_no == 0 {
                return Err(SqlError::Replication("invalid page_no 0 in WAL batch".into()));
            }
            if bytes.len() != self.page_size as usize {
                return Err(SqlError::Replication(format!(
                    "page {} length {} != page_size {}",
                    page_no,
                    bytes.len(),
                    self.page_size
                )));
            }
        }
        Ok(())
    }
}

/// Raw committed page group parsed from `-wal`.
#[derive(Debug, Clone)]
pub struct CommittedWalGroup {
    pub page_size: u32,
    pub db_page_count: u32,
    pub pages: Vec<(u32, Vec<u8>)>,
}

/// Incremental reader that captures committed SQLite WAL frames from `<db>.sqlite-wal`.
#[derive(Debug)]
pub struct WalTailReader {
    wal_path: PathBuf,
    last_epoch: Option<(u32, u32, u32)>,
    next_frame_idx: u64,
}

impl WalTailReader {
    pub fn new(db_path: &Path) -> Self {
        let mut wal_os = db_path.as_os_str().to_os_string();
        wal_os.push("-wal");
        Self {
            wal_path: PathBuf::from(wal_os),
            last_epoch: None,
            next_frame_idx: 0,
        }
    }

    /// Current size of the backing `-wal` file in bytes (`0` when absent).
    pub fn wal_file_len(&self) -> u64 {
        std::fs::metadata(&self.wal_path)
            .map(|m| m.len())
            .unwrap_or(0)
    }

    /// Synchronize cursor to the end of the current WAL file (e.g. after startup or checkpoint).
    pub fn seek_to_end(&mut self) -> Result<(), SqlError> {
        let _ = self.read_committed_groups()?;
        Ok(())
    }

    /// Read all newly committed frame groups appended to `-wal` since the last call.
    pub fn read_committed_groups(&mut self) -> Result<Vec<CommittedWalGroup>, SqlError> {
        let mut file = match File::open(&self.wal_path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                self.last_epoch = None;
                self.next_frame_idx = 0;
                return Ok(Vec::new());
            }
            Err(e) => return Err(SqlError::Io(e)),
        };

        let file_len = file.metadata()?.len();
        if file_len < WAL_HEADER_SIZE as u64 {
            self.last_epoch = None;
            self.next_frame_idx = 0;
            return Ok(Vec::new());
        }

        let mut hdr_buf = [0u8; WAL_HEADER_SIZE];
        file.read_exact(&mut hdr_buf)?;
        let header = WalHeader::parse(&hdr_buf)?;

        let salt = (header.salt1, header.salt2);
        let epoch = (header.checkpoint_seq, header.salt1, header.salt2);
        if self.last_epoch != Some(epoch) {
            self.last_epoch = Some(epoch);
            self.next_frame_idx = 0;
        }

        let frame_stride = WAL_FRAME_HEADER_SIZE as u64 + header.page_size as u64;
        let total_frames = (file_len - WAL_HEADER_SIZE as u64) / frame_stride;
        if total_frames <= self.next_frame_idx {
            return Ok(Vec::new());
        }

        let mut committed = Vec::new();
        let mut pending_pages: BTreeMap<u32, Vec<u8>> = BTreeMap::new();
        let mut frame_hdr = [0u8; WAL_FRAME_HEADER_SIZE];

        let mut idx = self.next_frame_idx;
        let mut committed_upto = self.next_frame_idx;

        while idx < total_frames {
            let offset = WAL_HEADER_SIZE as u64 + idx * frame_stride;
            file.seek(SeekFrom::Start(offset))?;
            file.read_exact(&mut frame_hdr)?;

            let frame_salt1 =
                u32::from_be_bytes([frame_hdr[8], frame_hdr[9], frame_hdr[10], frame_hdr[11]]);
            let frame_salt2 =
                u32::from_be_bytes([frame_hdr[12], frame_hdr[13], frame_hdr[14], frame_hdr[15]]);
            if (frame_salt1, frame_salt2) != salt {
                // Reached recycled frames from a prior WAL epoch
                break;
            }

            let page_no =
                u32::from_be_bytes([frame_hdr[0], frame_hdr[1], frame_hdr[2], frame_hdr[3]]);
            let db_size =
                u32::from_be_bytes([frame_hdr[4], frame_hdr[5], frame_hdr[6], frame_hdr[7]]);

            let mut page_data = vec![0u8; header.page_size as usize];
            file.read_exact(&mut page_data)?;
            pending_pages.insert(page_no, page_data);

            idx += 1;
            if db_size > 0 {
                let pages: Vec<(u32, Vec<u8>)> = std::mem::take(&mut pending_pages)
                    .into_iter()
                    .collect();
                committed.push(CommittedWalGroup {
                    page_size: header.page_size,
                    db_page_count: db_size,
                    pages,
                });
                committed_upto = idx;
            }
        }

        self.next_frame_idx = committed_upto;
        Ok(committed)
    }
}

/// Apply a full SQLite database snapshot atomically to `db_path`, normalizing the header
/// to rollback-journal mode (`1, 1`) so live `READ_ONLY` replica connections read directly
/// from the main file without needing a `-wal` / `-shm` pair.
pub fn apply_snapshot_to_replica_file(db_path: &Path, snapshot_bytes: &[u8]) -> Result<(), SqlError> {
    install_snapshot_to_replica_file(db_path, snapshot_bytes)
        .map_err(crate::replica_undo::ApplyError::into_error)
}

pub(crate) fn install_snapshot_to_replica_file(
    db_path: &Path,
    snapshot_bytes: &[u8],
) -> Result<(), crate::replica_undo::ApplyError> {
    let tmp_path = db_path.with_extension("sqlite.snap.tmp");
    let _cleanup = crate::db::TemporarySnapshot(tmp_path.clone());
    (|| -> Result<(), SqlError> {
        if snapshot_bytes.len() < 100 || &snapshot_bytes[0..16] != b"SQLite format 3\0" {
            return Err(SqlError::Replication(
                "snapshot payload is not a valid SQLite 3 database".into(),
            ));
        }

        let mut normalized = snapshot_bytes.to_vec();
        normalize_replica_page1_header(&mut normalized, None);

        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&tmp_path)?;
        f.write_all(&normalized)?;
        f.sync_data()?;
        Ok(())
    })()
    .map_err(crate::replica_undo::ApplyError::Rollbackable)?;

    crate::replica_undo::protected_snapshot_replace(db_path, || {
        // Remove any stale sidecar files before replacing the main DB file
        remove_sidecar_files(db_path);
        replace_file_atomic(&tmp_path, db_path)
    })
}

/// Atomically install a streamed snapshot file on disk into `db_path` (O(1) RAM regardless of DB size).
///
/// Validates the SQLite 3 header, normalizes Page 1 in-place to rollback-journal mode (`1, 1`),
/// fsyncs, removes stale sidecars, and atomically replaces `db_path`.
pub fn apply_snapshot_file_to_replica(db_path: &Path, staged_path: &Path) -> Result<(), SqlError> {
    install_snapshot_file_to_replica(db_path, staged_path)
        .map_err(crate::replica_undo::ApplyError::into_error)
}

pub(crate) fn install_snapshot_file_to_replica(
    db_path: &Path,
    staged_path: &Path,
) -> Result<(), crate::replica_undo::ApplyError> {
    (|| -> Result<(), SqlError> {
        let mut file = OpenOptions::new().read(true).write(true).open(staged_path)?;
        let len = file.metadata()?.len();
        if len < 100 {
            return Err(SqlError::Replication(
                "snapshot file is smaller than 100-byte SQLite header".into(),
            ));
        }
        let mut hdr = [0u8; 100];
        file.seek(SeekFrom::Start(0))?;
        file.read_exact(&mut hdr)?;
        if &hdr[0..16] != b"SQLite format 3\0" {
            return Err(SqlError::Replication(
                "snapshot file is not a valid SQLite 3 database".into(),
            ));
        }
        normalize_replica_page1_header(&mut hdr, None);
        file.seek(SeekFrom::Start(0))?;
        file.write_all(&hdr)?;
        file.sync_data()?;
        Ok(())
    })()
    .map_err(crate::replica_undo::ApplyError::Rollbackable)?;

    crate::replica_undo::protected_snapshot_replace(db_path, || {
        remove_sidecar_files(db_path);
        replace_file_atomic(staged_path, db_path)
    })
}

/// Apply a verified [`WalFrameBatch`] onto a replica database file.
///
/// Caller must hold the replica's exclusive apply lock so no `READ_ONLY` SQLite connection
/// is mid-read while pages are updated. After applying all pages and syncing to disk, Page 1's
/// file change counter (bytes `24..28`) and `version-valid-for` (bytes `92..96`) are bumped so
/// pooled SQLite readers automatically invalidate their page cache on the very next query.
pub fn apply_wal_batch_to_replica_file(
    db_path: &Path,
    batch: &WalFrameBatch,
) -> Result<(), SqlError> {
    batch.verify_crc()?;

    let mut file = OpenOptions::new().read(true).write(true).open(db_path)?;

    // Read current Page 1 header (specifically the previous file change counter) before writing
    let mut old_hdr = [0u8; 100];
    file.seek(SeekFrom::Start(0))?;
    file.read_exact(&mut old_hdr)?;
    let prev_change_counter =
        u32::from_be_bytes([old_hdr[24], old_hdr[25], old_hdr[26], old_hdr[27]]);

    // Write every modified page from the batch
    let page_size = batch.page_size as u64;
    for (page_no, bytes) in &batch.pages {
        let offset = (*page_no as u64 - 1) * page_size;
        file.seek(SeekFrom::Start(offset))?;
        file.write_all(bytes)?;
        #[cfg(test)]
        pressure::after_page()?;
    }

    // Truncate or extend file to exact committed page count
    let new_len = (batch.db_page_count as u64) * page_size;
    file.set_len(new_len)?;

    // Re-read Page 1 header (in case Page 1 was overwritten by the batch), normalize format
    // to rollback-journal (bytes 18..20 = 1, 1), update db_page_count & bump change counter.
    let mut hdr = [0u8; 100];
    file.seek(SeekFrom::Start(0))?;
    file.read_exact(&mut hdr)?;
    let batch_counter = u32::from_be_bytes([hdr[24], hdr[25], hdr[26], hdr[27]]);
    let next_counter = prev_change_counter
        .max(batch_counter)
        .wrapping_add(1)
        .max(1);
    normalize_replica_page1_header(&mut hdr, Some((batch.db_page_count, next_counter)));

    file.seek(SeekFrom::Start(0))?;
    file.write_all(&hdr)?;
    file.sync_data()?;
    Ok(())
}

/// Normalize SQLite Page 1 header for direct replica reads:
/// - Bytes `18..20`: write/read format version = `1, 1` (legacy rollback journal, no WAL required)
/// - Bytes `24..28`: monotonically increasing file change counter
/// - Bytes `28..32`: database size in pages
/// - Bytes `92..96`: `version-valid-for` matching file change counter
fn normalize_replica_page1_header(
    buf: &mut [u8],
    override_size_and_counter: Option<(u32, u32)>,
) {
    if buf.len() < 100 {
        return;
    }
    buf[18] = 1;
    buf[19] = 1;
    if let Some((db_pages, counter)) = override_size_and_counter {
        buf[24..28].copy_from_slice(&counter.to_be_bytes());
        buf[28..32].copy_from_slice(&db_pages.to_be_bytes());
        buf[92..96].copy_from_slice(&counter.to_be_bytes());
    } else {
        let cur = u32::from_be_bytes([buf[24], buf[25], buf[26], buf[27]]);
        let next = cur.wrapping_add(1).max(1);
        buf[24..28].copy_from_slice(&next.to_be_bytes());
        buf[92..96].copy_from_slice(&next.to_be_bytes());
    }
}

pub fn remove_sidecar_files(db_path: &Path) {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut p = db_path.as_os_str().to_os_string();
        p.push(suffix);
        let _ = std::fs::remove_file(PathBuf::from(p));
    }
}

/// Atomically move `src` into `dst`, replacing `dst` if it already exists.
///
/// On Unix this delegates directly to `rename(2)`. On Windows NTFS it handles transient
/// sharing violations (`ERROR_ACCESS_DENIED` / `ERROR_SHARING_VIOLATION`) and existing-target
/// replacement (`AlreadyExists`) cleanly with bounded retries.
pub fn replace_file_atomic(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::fs::rename(src, dst)
    }
    #[cfg(windows)]
    {
        const MAX_ATTEMPTS: u32 = 8;
        for attempt in 0..MAX_ATTEMPTS {
            match std::fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(err) => {
                    let kind = err.kind();
                    let raw = err.raw_os_error();
                    let retryable = matches!(
                        kind,
                        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::AlreadyExists
                    ) || matches!(raw, Some(5 | 32 | 183));
                    if !retryable || attempt + 1 == MAX_ATTEMPTS {
                        return Err(err);
                    }
                    if kind == std::io::ErrorKind::AlreadyExists || raw == Some(183) {
                        let _ = std::fs::remove_file(dst);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(5u64 << attempt.min(5)));
                }
            }
        }
        Err(std::io::Error::other("atomic file replace failed"))
    }
    #[cfg(not(any(unix, windows)))]
    {
        std::fs::rename(src, dst)
    }
}

/// Create a consistent binary snapshot of a live SQLite connection on disk via SQLite's Online Backup API.
/// Returns the snapshot file size in bytes.
pub fn snapshot_connection_to_file(
    src: &rusqlite::Connection,
    dst_path: &Path,
) -> Result<u64, SqlError> {
    let _ = std::fs::remove_file(dst_path);
    remove_sidecar_files(dst_path);
    let result = (|| {
        let mut dst = rusqlite::Connection::open(dst_path)?;
        let backup = rusqlite::backup::Backup::new(src, &mut dst)?;
        if !matches!(backup.step(-1)?, rusqlite::backup::StepResult::Done) {
            return Err(SqlError::Replication("incomplete SQLite snapshot".into()));
        }
        Ok(std::fs::metadata(dst_path)?.len())
    })();
    remove_sidecar_files(dst_path);
    if result.is_err() {
        let _ = std::fs::remove_file(dst_path);
    }
    result
}

/// Create a consistent binary snapshot of a live SQLite connection via SQLite's Online Backup API.
pub fn snapshot_connection_bytes(
    src: &rusqlite::Connection,
    scratch_path: &Path,
) -> Result<Vec<u8>, SqlError> {
    let _ = snapshot_connection_to_file(src, scratch_path)?;
    let _cleanup = crate::db::TemporarySnapshot(scratch_path.to_path_buf());
    Ok(std::fs::read(scratch_path)?)
}
