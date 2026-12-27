use crate::config::EncryptionKey;
use crate::error::BackupError;
use bytes::Bytes;
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use futures::Stream;
use mosetta_storage::bytes_to_hex;
use parking_lot::Mutex;
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};
use sha2::{Digest, Sha256};
use std::io::{self, Read, Write};
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use tokio::io::{AsyncRead, AsyncReadExt, ReadBuf};

/// Magic header for Mosetta Encrypted Backup format v1 (chunked AES-256-GCM).
pub const MEB1_MAGIC: &[u8; 4] = b"MEB1";
pub const MEB1_FORMAT_VERSION: u16 = 1;
pub const MEB1_HEADER_LEN: usize = 24;
pub const MEB1_CHUNK_OVERHEAD: usize = 4 + 1 + 16; // u32 ciphertext_len + u8 is_final + 16B GCM tag
pub const DEFAULT_CHUNK_SIZE: usize = 64 * 1024;
pub const MAX_CHUNK_SIZE: usize = 4 * 1024 * 1024;
pub const ENCRYPTION_ALGORITHM_NAME: &str = "AES-256-GCM-MEB1";

/// Type-erased async byte stream used across streaming upload/download pipelines.
pub type BoxByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, BackupError>> + Send + 'static>>;

/// Type-erased async reader used for streaming local object files.
pub type BoxAsyncRead = Pin<Box<dyn AsyncRead + Send + Unpin + 'static>>;

/// Build AAD context binding a snapshot-scoped artifact (database or WAL segment).
pub fn build_artifact_aad(snapshot_id: &str, artifact_key: &str) -> Vec<u8> {
    format!("v{MEB1_FORMAT_VERSION}:snapshot:{snapshot_id}:key:{artifact_key}").into_bytes()
}

/// Build AAD context binding a content-addressed deduplicated blob.
pub fn build_blob_aad(plaintext_sha256: &str) -> Vec<u8> {
    format!("v{MEB1_FORMAT_VERSION}:blob:{plaintext_sha256}").into_bytes()
}

/// Exact byte length of a `MEB1` encrypted stream for a given plaintext length and chunk size.
///
/// Allows single-shot S3 `PutObject` with exact `Content-Length` while streaming in constant RAM.
pub fn encrypted_stream_len(plaintext_len: u64, chunk_size: usize) -> u64 {
    let cs = chunk_size.max(1) as u64;
    let chunks = if plaintext_len == 0 {
        1
    } else {
        plaintext_len.div_ceil(cs)
    };
    (MEB1_HEADER_LEN as u64) + plaintext_len + chunks * (MEB1_CHUNK_OVERHEAD as u64)
}

fn make_aead_key(key: &EncryptionKey) -> Result<LessSafeKey, BackupError> {
    let unbound = UnboundKey::new(&AES_256_GCM, key.as_bytes())
        .map_err(|_| BackupError::Encryption("failed to initialize AES-256-GCM key".into()))?;
    Ok(LessSafeKey::new(unbound))
}

fn generate_base_nonce() -> Result<[u8; 12], BackupError> {
    let rng = SystemRandom::new();
    let mut nonce = [0u8; 12];
    rng.fill(&mut nonce)
        .map_err(|_| BackupError::Encryption("failed to generate random nonce".into()))?;
    Ok(nonce)
}

fn derive_chunk_nonce(base_nonce: &[u8; 12], chunk_index: u64) -> [u8; 12] {
    let mut out = *base_nonce;
    let idx_bytes = chunk_index.to_be_bytes();
    for i in 0..8 {
        out[4 + i] ^= idx_bytes[i];
    }
    out
}

fn build_chunk_aad(aad_context: &[u8], chunk_index: u64, is_final: bool) -> Vec<u8> {
    let mut buf = Vec::with_capacity(5 + 2 + 4 + aad_context.len() + 8 + 1);
    buf.extend_from_slice(b"MEB1\0");
    buf.extend_from_slice(&MEB1_FORMAT_VERSION.to_be_bytes());
    buf.extend_from_slice(&(aad_context.len() as u32).to_be_bytes());
    buf.extend_from_slice(aad_context);
    buf.extend_from_slice(&chunk_index.to_be_bytes());
    buf.push(u8::from(is_final));
    buf
}

fn encode_header(chunk_size: usize, base_nonce: &[u8; 12]) -> [u8; MEB1_HEADER_LEN] {
    let mut hdr = [0u8; MEB1_HEADER_LEN];
    hdr[0..4].copy_from_slice(MEB1_MAGIC);
    hdr[4..6].copy_from_slice(&MEB1_FORMAT_VERSION.to_be_bytes());
    hdr[6..8].copy_from_slice(&0u16.to_be_bytes()); // reserved flags
    hdr[8..12].copy_from_slice(&(chunk_size as u32).to_be_bytes());
    hdr[12..24].copy_from_slice(base_nonce);
    hdr
}

fn decode_header(hdr: &[u8; MEB1_HEADER_LEN]) -> Result<(usize, [u8; 12]), BackupError> {
    if &hdr[0..4] != MEB1_MAGIC {
        return Err(BackupError::Decryption(
            "invalid encrypted artifact header magic".into(),
        ));
    }
    let version = u16::from_be_bytes([hdr[4], hdr[5]]);
    if version != MEB1_FORMAT_VERSION {
        return Err(BackupError::Decryption(format!(
            "unsupported encrypted artifact version {version}"
        )));
    }
    let flags = u16::from_be_bytes([hdr[6], hdr[7]]);
    if flags != 0 {
        return Err(BackupError::Decryption(format!(
            "unsupported encrypted artifact flags {flags}"
        )));
    }
    let chunk_size = u32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]) as usize;
    if chunk_size == 0 || chunk_size > MAX_CHUNK_SIZE {
        return Err(BackupError::Decryption(format!(
            "invalid encrypted chunk size {chunk_size}"
        )));
    }
    let mut base_nonce = [0u8; 12];
    base_nonce.copy_from_slice(&hdr[12..24]);
    Ok((chunk_size, base_nonce))
}

fn seal_chunk_frame(
    aead_key: &LessSafeKey,
    base_nonce: &[u8; 12],
    aad_context: &[u8],
    chunk_index: u64,
    is_final: bool,
    plaintext: &[u8],
) -> Result<Vec<u8>, BackupError> {
    let mut in_out = plaintext.to_vec();
    let nonce = Nonce::assume_unique_for_key(derive_chunk_nonce(base_nonce, chunk_index));
    let aad_bytes = build_chunk_aad(aad_context, chunk_index, is_final);
    aead_key
        .seal_in_place_append_tag(nonce, Aad::from(&aad_bytes), &mut in_out)
        .map_err(|_| BackupError::Encryption("AES-256-GCM seal failed".into()))?;

    let mut frame = Vec::with_capacity(5 + in_out.len());
    frame.extend_from_slice(&(in_out.len() as u32).to_be_bytes());
    frame.push(u8::from(is_final));
    frame.extend_from_slice(&in_out);
    Ok(frame)
}

fn open_chunk_frame(
    aead_key: &LessSafeKey,
    base_nonce: &[u8; 12],
    aad_context: &[u8],
    chunk_index: u64,
    is_final: bool,
    mut ciphertext_and_tag: Vec<u8>,
) -> Result<Vec<u8>, BackupError> {
    let nonce = Nonce::assume_unique_for_key(derive_chunk_nonce(base_nonce, chunk_index));
    let aad_bytes = build_chunk_aad(aad_context, chunk_index, is_final);
    let plaintext = aead_key
        .open_in_place(nonce, Aad::from(&aad_bytes), &mut ciphertext_and_tag)
        .map_err(|_| {
            BackupError::Decryption(
                "AES-256-GCM authentication failed (wrong key or tampered data)".into(),
            )
        })?;
    let pt_len = plaintext.len();
    ciphertext_and_tag.truncate(pt_len);
    Ok(ciphertext_and_tag)
}

/// Summary of digests and byte sizes produced while encoding an artifact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedArtifactStats {
    pub raw_sha256: String,
    pub raw_size: u64,
    pub stored_sha256: String,
    pub stored_size: u64,
}

/// Summary of digests and byte sizes observed while streaming a blob.
#[derive(Debug, Clone, Default)]
pub struct StreamDigestSummary {
    pub plaintext_sha256: Option<String>,
    pub plaintext_size: u64,
    pub stored_sha256: Option<String>,
    pub stored_size: u64,
}

/// Synchronous streaming writer that hashes every written byte with SHA-256.
struct HashingWriter<W: Write> {
    inner: W,
    hasher: Sha256,
    written: u64,
}

impl<W: Write> HashingWriter<W> {
    fn new(inner: W) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
            written: 0,
        }
    }

    fn finish(mut self) -> io::Result<(W, String, u64)> {
        self.inner.flush()?;
        let digest = bytes_to_hex(&self.hasher.finalize());
        Ok((self.inner, digest, self.written))
    }
}

impl<W: Write> Write for HashingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.hasher.update(&buf[..n]);
        self.written += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// Synchronous streaming chunked AES-256-GCM (`MEB1`) writer.
struct Meb1SyncWriter<W: Write> {
    inner: W,
    aead_key: LessSafeKey,
    base_nonce: [u8; 12],
    aad_context: Vec<u8>,
    chunk_size: usize,
    chunk_index: u64,
    pending: Vec<u8>,
    header_written: bool,
    finished: bool,
}

impl<W: Write> Meb1SyncWriter<W> {
    fn new(
        inner: W,
        key: &EncryptionKey,
        aad_context: Vec<u8>,
        chunk_size: usize,
    ) -> Result<Self, BackupError> {
        let aead_key = make_aead_key(key)?;
        let base_nonce = generate_base_nonce()?;
        Ok(Self {
            inner,
            aead_key,
            base_nonce,
            aad_context,
            chunk_size: chunk_size.clamp(1024, MAX_CHUNK_SIZE),
            chunk_index: 0,
            pending: Vec::with_capacity(chunk_size.min(DEFAULT_CHUNK_SIZE)),
            header_written: false,
            finished: false,
        })
    }

    fn ensure_header(&mut self) -> io::Result<()> {
        if !self.header_written {
            let hdr = encode_header(self.chunk_size, &self.base_nonce);
            self.inner.write_all(&hdr)?;
            self.header_written = true;
        }
        Ok(())
    }

    fn flush_chunk(&mut self, is_final: bool) -> io::Result<()> {
        self.ensure_header()?;
        let frame = seal_chunk_frame(
            &self.aead_key,
            &self.base_nonce,
            &self.aad_context,
            self.chunk_index,
            is_final,
            &self.pending,
        )
        .map_err(|e| io::Error::other(e.to_string()))?;
        self.inner.write_all(&frame)?;
        self.pending.clear();
        self.chunk_index = self
            .chunk_index
            .checked_add(1)
            .ok_or_else(|| io::Error::other("chunk counter overflow"))?;
        Ok(())
    }

    fn finish(mut self) -> Result<W, BackupError> {
        if !self.finished {
            self.flush_chunk(true)?;
            self.inner.flush()?;
            self.finished = true;
        }
        Ok(self.inner)
    }
}

impl<W: Write> Write for Meb1SyncWriter<W> {
    fn write(&mut self, mut buf: &[u8]) -> io::Result<usize> {
        let total = buf.len();
        while !buf.is_empty() {
            // Keep at least 1 byte buffered until finish() when possible so we know whether a chunk is final.
            if self.pending.len() >= self.chunk_size {
                self.flush_chunk(false)?;
            }
            let space = self.chunk_size - self.pending.len();
            let take = buf.len().min(space);
            self.pending.extend_from_slice(&buf[..take]);
            buf = &buf[take..];
        }
        Ok(total)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// Synchronous streaming chunked AES-256-GCM (`MEB1`) reader.
pub struct Meb1SyncReader<R: Read> {
    inner: R,
    aead_key: LessSafeKey,
    base_nonce: [u8; 12],
    aad_context: Vec<u8>,
    chunk_size: usize,
    chunk_index: u64,
    buf: Vec<u8>,
    pos: usize,
    saw_final: bool,
}

impl<R: Read> Meb1SyncReader<R> {
    pub fn new(
        mut inner: R,
        key: &EncryptionKey,
        aad_context: Vec<u8>,
    ) -> Result<Self, BackupError> {
        let mut hdr = [0u8; MEB1_HEADER_LEN];
        inner.read_exact(&mut hdr).map_err(|_| {
            BackupError::Decryption("truncated encrypted artifact header".into())
        })?;
        let (chunk_size, base_nonce) = decode_header(&hdr)?;
        let aead_key = make_aead_key(key)?;
        Ok(Self {
            inner,
            aead_key,
            base_nonce,
            aad_context,
            chunk_size,
            chunk_index: 0,
            buf: Vec::new(),
            pos: 0,
            saw_final: false,
        })
    }

    fn read_next_chunk(&mut self) -> Result<bool, BackupError> {
        if self.saw_final {
            return Ok(false);
        }
        let mut frame_hdr = [0u8; 5];
        self.inner.read_exact(&mut frame_hdr).map_err(|_| {
            BackupError::Decryption("truncated encrypted chunk stream (missing final chunk)".into())
        })?;
        let ct_len =
            u32::from_be_bytes([frame_hdr[0], frame_hdr[1], frame_hdr[2], frame_hdr[3]]) as usize;
        let final_flag = frame_hdr[4];
        if final_flag > 1 {
            return Err(BackupError::Decryption("invalid chunk final flag".into()));
        }
        let is_final = final_flag == 1;
        let max_ct = self.chunk_size + 16;
        if ct_len < 16 || ct_len > max_ct {
            return Err(BackupError::Decryption(format!(
                "invalid encrypted chunk length {ct_len}"
            )));
        }

        let mut ct = vec![0u8; ct_len];
        self.inner.read_exact(&mut ct).map_err(|_| {
            BackupError::Decryption("truncated encrypted chunk payload".into())
        })?;

        let pt = open_chunk_frame(
            &self.aead_key,
            &self.base_nonce,
            &self.aad_context,
            self.chunk_index,
            is_final,
            ct,
        )?;
        self.chunk_index = self
            .chunk_index
            .checked_add(1)
            .ok_or_else(|| BackupError::Decryption("chunk counter overflow".into()))?;
        self.buf = pt;
        self.pos = 0;

        if is_final {
            self.saw_final = true;
            // Fail closed on any trailing bytes after the final authenticated chunk!
            let mut extra = [0u8; 1];
            match self.inner.read(&mut extra) {
                Ok(0) => {}
                Ok(_) => {
                    return Err(BackupError::Decryption(
                        "unexpected trailing bytes after final encrypted chunk".into(),
                    ));
                }
                Err(e) => return Err(BackupError::Io(e)),
            }
        }
        Ok(true)
    }

    /// Consume into a `Read` adapter that returns `io::Error` wrapping `BackupError`.
    pub fn read_all_to_writer<W: Write>(&mut self, dst: &mut W) -> Result<u64, BackupError> {
        let mut total = 0u64;
        loop {
            if self.pos < self.buf.len() {
                dst.write_all(&self.buf[self.pos..])?;
                total += (self.buf.len() - self.pos) as u64;
                self.pos = self.buf.len();
            }
            if !self.read_next_chunk()? {
                break;
            }
        }
        Ok(total)
    }
}

impl<R: Read> Read for Meb1SyncReader<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        loop {
            if self.pos < self.buf.len() {
                let n = (self.buf.len() - self.pos).min(out.len());
                out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
                self.pos += n;
                return Ok(n);
            }
            match self.read_next_chunk() {
                Ok(true) => continue,
                Ok(false) => return Ok(0),
                Err(e) => return Err(io::Error::new(io::ErrorKind::InvalidData, e)),
            }
        }
    }
}

/// Stream-compress (`gzip`) and optionally encrypt (`AES-256-GCM-MEB1`) `src_path` into `dst_path`
/// in constant memory, returning both raw and stored SHA-256 digests and sizes.
pub fn gzip_and_encrypt_file(
    src_path: &Path,
    dst_path: &Path,
    encryption_key: Option<&EncryptionKey>,
    aad_context: &[u8],
) -> Result<EncodedArtifactStats, BackupError> {
    let mut src = std::fs::File::open(src_path)?;
    let dst = std::fs::File::create(dst_path)?;
    let stored_hasher = HashingWriter::new(dst);

    let mut raw_hasher = Sha256::new();
    let mut raw_size = 0u64;
    let mut buf = vec![0u8; DEFAULT_CHUNK_SIZE];

    let (stored_sha256, stored_size) = if let Some(key) = encryption_key {
        let enc_writer = Meb1SyncWriter::new(
            stored_hasher,
            key,
            aad_context.to_vec(),
            DEFAULT_CHUNK_SIZE,
        )?;
        let mut gz = GzEncoder::new(enc_writer, Compression::default());
        loop {
            let n = src.read(&mut buf)?;
            if n == 0 {
                break;
            }
            raw_hasher.update(&buf[..n]);
            raw_size += n as u64;
            gz.write_all(&buf[..n])?;
        }
        let enc_writer = gz.finish()?;
        let stored_hasher = enc_writer.finish()?;
        let (dst_file, digest, size) = stored_hasher.finish()?;
        dst_file.sync_data()?;
        (digest, size)
    } else {
        let mut gz = GzEncoder::new(stored_hasher, Compression::default());
        loop {
            let n = src.read(&mut buf)?;
            if n == 0 {
                break;
            }
            raw_hasher.update(&buf[..n]);
            raw_size += n as u64;
            gz.write_all(&buf[..n])?;
        }
        let stored_hasher = gz.finish()?;
        let (dst_file, digest, size) = stored_hasher.finish()?;
        dst_file.sync_data()?;
        (digest, size)
    };

    Ok(EncodedArtifactStats {
        raw_sha256: bytes_to_hex(&raw_hasher.finalize()),
        raw_size,
        stored_sha256,
        stored_size,
    })
}

/// Verify stored SHA-256, optionally decrypt (`MEB1`), gunzip, verify raw SHA-256 & raw size,
/// and optionally write the verified plaintext output to `dst_path` (all in constant memory).
pub fn verify_and_decode_gzip_file(
    stored_path: &Path,
    dst_path: Option<&Path>,
    encryption_key: Option<&EncryptionKey>,
    aad_context: &[u8],
    expected_stored_sha256: &str,
    expected_raw_sha256: &str,
    expected_raw_size: u64,
) -> Result<Vec<u8>, BackupError> {
    // 1. Verify stored artifact SHA-256 first (streaming 64 KiB chunks)
    let actual_stored_sha = sha256_file_hex(stored_path)?;
    if !actual_stored_sha.eq_ignore_ascii_case(expected_stored_sha256) {
        return Err(BackupError::Integrity(format!(
            "stored artifact SHA-256 mismatch (expected {expected_stored_sha256}, got {actual_stored_sha})"
        )));
    }

    // 2. Decrypt (if encrypted) -> gunzip -> compute raw SHA-256 and write to optional dst_path
    let src_file = std::fs::File::open(stored_path)?;
    let mut dst_file = match dst_path {
        Some(p) => Some(std::fs::File::create(p)?),
        None => None,
    };

    let mut raw_hasher = Sha256::new();
    let mut raw_size = 0u64;
    let mut header_preview = Vec::with_capacity(32);
    let mut buf = vec![0u8; DEFAULT_CHUNK_SIZE];

    let mut pump = |reader: &mut dyn Read| -> Result<(), BackupError> {
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let slice = &buf[..n];
                    if header_preview.len() < 32 {
                        let take = (32 - header_preview.len()).min(slice.len());
                        header_preview.extend_from_slice(&slice[..take]);
                    }
                    raw_hasher.update(slice);
                    raw_size += n as u64;
                    if let Some(ref mut f) = dst_file {
                        f.write_all(slice)?;
                    }
                }
                Err(e) => {
                    // Preserve Decryption errors propagated through Meb1SyncReader
                    if e.kind() == io::ErrorKind::InvalidData {
                        return Err(BackupError::Decryption(e.to_string()));
                    }
                    return Err(BackupError::Io(e));
                }
            }
        }
        Ok(())
    };

    if let Some(key) = encryption_key {
        let dec = Meb1SyncReader::new(src_file, key, aad_context.to_vec())?;
        let mut gz = GzDecoder::new(dec);
        pump(&mut gz)?;
        // Drain any remaining encrypted framing bytes (including EOF / final-chunk check)
        let mut dec_inner = gz.into_inner();
        let mut tail = [0u8; 16];
        loop {
            match dec_inner.read(&mut tail) {
                Ok(0) => break,
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                    return Err(BackupError::Decryption(e.to_string()));
                }
                Err(e) => return Err(BackupError::Io(e)),
            }
        }
    } else {
        let mut gz = GzDecoder::new(src_file);
        pump(&mut gz)?;
    }

    if let Some(ref mut f) = dst_file {
        f.sync_data()?;
    }

    if raw_size != expected_raw_size {
        return Err(BackupError::Integrity(format!(
            "decoded size mismatch (expected {expected_raw_size}, got {raw_size})"
        )));
    }
    let actual_raw_sha = bytes_to_hex(&raw_hasher.finalize());
    if !actual_raw_sha.eq_ignore_ascii_case(expected_raw_sha256) {
        return Err(BackupError::Integrity(format!(
            "decoded SHA-256 mismatch (expected {expected_raw_sha256}, got {actual_raw_sha})"
        )));
    }

    Ok(header_preview)
}

/// Compute SHA-256 hex digest of a file using constant 64 KiB streaming reads.
pub fn sha256_file_hex(path: &Path) -> Result<String, BackupError> {
    let mut f = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; DEFAULT_CHUNK_SIZE];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(bytes_to_hex(&hasher.finalize()))
}

/// Create a constant-memory async byte stream from a local `tokio::fs::File`.
pub fn file_to_byte_stream(file: tokio::fs::File) -> BoxByteStream {
    Box::pin(futures::stream::try_unfold(
        (file, vec![0u8; DEFAULT_CHUNK_SIZE]),
        |(mut file, mut buf)| async move {
            let n = file.read(&mut buf).await.map_err(BackupError::Io)?;
            if n == 0 {
                Ok(None)
            } else {
                let chunk = Bytes::copy_from_slice(&buf[..n]);
                Ok(Some((chunk, (file, buf))))
            }
        },
    ))
}

/// Wrap an async plaintext reader into a streaming upload `BoxByteStream` (either plain or
/// `MEB1` AES-256-GCM encrypted) with constant ~128 KiB RAM usage.
///
/// Updates `summary` with exact plaintext and stored SHA-256 digests and sizes once the stream
/// completes.
pub fn build_blob_upload_stream(
    reader: BoxAsyncRead,
    encryption_key: Option<EncryptionKey>,
    aad_context: Vec<u8>,
    chunk_size: usize,
) -> Result<(BoxByteStream, Arc<Mutex<StreamDigestSummary>>), BackupError> {
    let summary = Arc::new(Mutex::new(StreamDigestSummary::default()));
    let summary_clone = summary.clone();
    let cs = chunk_size.clamp(1024, MAX_CHUNK_SIZE);

    if let Some(key) = encryption_key {
        let aead_key = make_aead_key(&key)?;
        let base_nonce = generate_base_nonce()?;

        struct EncState {
            reader: BoxAsyncRead,
            aead_key: LessSafeKey,
            base_nonce: [u8; 12],
            aad_context: Vec<u8>,
            chunk_size: usize,
            chunk_index: u64,
            header_sent: bool,
            done: bool,
            lookahead: Vec<u8>,
            pt_hasher: Sha256,
            pt_size: u64,
            st_hasher: Sha256,
            st_size: u64,
            summary: Arc<Mutex<StreamDigestSummary>>,
        }

        let state = EncState {
            reader,
            aead_key,
            base_nonce,
            aad_context,
            chunk_size: cs,
            chunk_index: 0,
            header_sent: false,
            done: false,
            lookahead: Vec::with_capacity(cs + 1),
            pt_hasher: Sha256::new(),
            pt_size: 0,
            st_hasher: Sha256::new(),
            st_size: 0,
            summary: summary_clone,
        };

        let stream = futures::stream::try_unfold(state, |mut st| async move {
            if st.done {
                return Ok(None);
            }
            if !st.header_sent {
                let hdr = encode_header(st.chunk_size, &st.base_nonce);
                st.st_hasher.update(hdr);
                st.st_size += hdr.len() as u64;
                st.header_sent = true;
                return Ok(Some((Bytes::copy_from_slice(&hdr), st)));
            }

            // Fill up to `chunk_size + 1` bytes so we always know if EOF has been reached
            let target = st.chunk_size + 1;
            let mut tmp = vec![0u8; st.chunk_size.min(DEFAULT_CHUNK_SIZE)];
            let mut hit_eof = false;
            while st.lookahead.len() < target {
                let want = (target - st.lookahead.len()).min(tmp.len());
                let n = st
                    .reader
                    .read(&mut tmp[..want])
                    .await
                    .map_err(BackupError::Io)?;
                if n == 0 {
                    hit_eof = true;
                    break;
                }
                st.lookahead.extend_from_slice(&tmp[..n]);
            }

            let (chunk_pt, is_final) = if st.lookahead.len() > st.chunk_size {
                let rest = st.lookahead.split_off(st.chunk_size);
                let pt = std::mem::replace(&mut st.lookahead, rest);
                (pt, false)
            } else {
                // Either hit_eof or buffer <= chunk_size after EOF
                debug_assert!(hit_eof || st.lookahead.len() <= st.chunk_size);
                let pt = std::mem::take(&mut st.lookahead);
                (pt, true)
            };

            st.pt_hasher.update(&chunk_pt);
            st.pt_size += chunk_pt.len() as u64;

            let frame = seal_chunk_frame(
                &st.aead_key,
                &st.base_nonce,
                &st.aad_context,
                st.chunk_index,
                is_final,
                &chunk_pt,
            )?;
            st.chunk_index = st
                .chunk_index
                .checked_add(1)
                .ok_or_else(|| BackupError::Encryption("chunk counter overflow".into()))?;
            st.st_hasher.update(&frame);
            st.st_size += frame.len() as u64;

            if is_final {
                st.done = true;
                let pt_hex = bytes_to_hex(&st.pt_hasher.finalize_reset());
                let st_hex = bytes_to_hex(&st.st_hasher.finalize_reset());
                let mut guard = st.summary.lock();
                guard.plaintext_sha256 = Some(pt_hex);
                guard.plaintext_size = st.pt_size;
                guard.stored_sha256 = Some(st_hex);
                guard.stored_size = st.st_size;
            }

            Ok(Some((Bytes::from(frame), st)))
        });

        Ok((Box::pin(stream), summary))
    } else {
        struct PlainState {
            reader: BoxAsyncRead,
            buf: Vec<u8>,
            done: bool,
            hasher: Sha256,
            size: u64,
            summary: Arc<Mutex<StreamDigestSummary>>,
        }

        let state = PlainState {
            reader,
            buf: vec![0u8; cs],
            done: false,
            hasher: Sha256::new(),
            size: 0,
            summary: summary_clone,
        };

        let stream = futures::stream::try_unfold(state, |mut st| async move {
            if st.done {
                return Ok(None);
            }
            let n = st.reader.read(&mut st.buf).await.map_err(BackupError::Io)?;
            if n == 0 {
                st.done = true;
                let hex = bytes_to_hex(&st.hasher.finalize_reset());
                let mut guard = st.summary.lock();
                guard.plaintext_sha256 = Some(hex.clone());
                guard.plaintext_size = st.size;
                guard.stored_sha256 = Some(hex);
                guard.stored_size = st.size;
                return Ok(None);
            }
            let slice = &st.buf[..n];
            st.hasher.update(slice);
            st.size += n as u64;
            Ok(Some((Bytes::copy_from_slice(slice), st)))
        });

        Ok((Box::pin(stream), summary))
    }
}

/// Stream-decrypt (optional `MEB1`) and verify both stored and plaintext SHA-256 digests from
/// a remote `BoxByteStream`, delivering verified plaintext chunks to an `AsyncRead` handle
/// via a bounded 256 KiB duplex pipe (constant RAM even for 32+ MiB blobs!).
pub struct VerifiedBlobDownload {
    pub reader: tokio::io::DuplexStream,
    task: tokio::task::JoinHandle<Result<StreamDigestSummary, BackupError>>,
}

impl VerifiedBlobDownload {
    /// Wait for the background verify/decrypt task to complete after reading `self.reader` to EOF.
    pub async fn finish(self) -> Result<StreamDigestSummary, BackupError> {
        drop(self.reader);
        self.task
            .await
            .map_err(|e| BackupError::Integrity(format!("blob stream join error: {e}")))?
    }
}

/// Spawn a bounded-memory streaming verifier/decryptor for a remote blob stream.
pub fn spawn_blob_download_verifier(
    stream: BoxByteStream,
    encryption_key: Option<EncryptionKey>,
    aad_context: Vec<u8>,
    expected_stored_sha256: String,
    expected_plaintext_sha256: String,
    expected_plaintext_size: u64,
    emit_plaintext: bool,
) -> VerifiedBlobDownload {
    let (mut tx, rx) = tokio::io::duplex(256 * 1024);
    let task = tokio::spawn(async move {
        use futures::StreamExt;
        use tokio::io::AsyncWriteExt;

        let mut stored_hasher = Sha256::new();
        let mut stored_size = 0u64;
        let mut pt_hasher = Sha256::new();
        let mut pt_size = 0u64;

        if let Some(key) = encryption_key {
            let aead_key = make_aead_key(&key)?;
            let mut stream = stream;
            let mut pending = Vec::<u8>::new();
            let mut eof = false;

            // Helper closure-style macro to pull at least `need` bytes from the stream
            async fn fill_at_least(
                stream: &mut BoxByteStream,
                pending: &mut Vec<u8>,
                eof: &mut bool,
                stored_hasher: &mut Sha256,
                stored_size: &mut u64,
                need: usize,
            ) -> Result<(), BackupError> {
                while pending.len() < need && !*eof {
                    match stream.next().await {
                        Some(Ok(chunk)) => {
                            if !chunk.is_empty() {
                                stored_hasher.update(&chunk);
                                *stored_size += chunk.len() as u64;
                                pending.extend_from_slice(&chunk);
                            }
                        }
                        Some(Err(e)) => return Err(e),
                        None => {
                            *eof = true;
                        }
                    }
                }
                Ok(())
            }

            fill_at_least(
                &mut stream,
                &mut pending,
                &mut eof,
                &mut stored_hasher,
                &mut stored_size,
                MEB1_HEADER_LEN,
            )
            .await?;
            if pending.len() < MEB1_HEADER_LEN {
                return Err(BackupError::Decryption(
                    "truncated encrypted blob header".into(),
                ));
            }
            let mut hdr = [0u8; MEB1_HEADER_LEN];
            hdr.copy_from_slice(&pending[..MEB1_HEADER_LEN]);
            pending.drain(..MEB1_HEADER_LEN);
            let (chunk_size, base_nonce) = decode_header(&hdr)?;

            let mut chunk_index = 0u64;
            loop {
                fill_at_least(
                    &mut stream,
                    &mut pending,
                    &mut eof,
                    &mut stored_hasher,
                    &mut stored_size,
                    5,
                )
                .await?;
                if pending.len() < 5 {
                    return Err(BackupError::Decryption(
                        "truncated encrypted blob stream (missing final chunk)".into(),
                    ));
                }
                let ct_len = u32::from_be_bytes([pending[0], pending[1], pending[2], pending[3]])
                    as usize;
                let final_flag = pending[4];
                pending.drain(..5);
                if final_flag > 1 {
                    return Err(BackupError::Decryption("invalid chunk final flag".into()));
                }
                let is_final = final_flag == 1;
                if ct_len < 16 || ct_len > chunk_size + 16 {
                    return Err(BackupError::Decryption(format!(
                        "invalid encrypted chunk length {ct_len}"
                    )));
                }

                fill_at_least(
                    &mut stream,
                    &mut pending,
                    &mut eof,
                    &mut stored_hasher,
                    &mut stored_size,
                    ct_len,
                )
                .await?;
                if pending.len() < ct_len {
                    return Err(BackupError::Decryption(
                        "truncated encrypted chunk payload".into(),
                    ));
                }
                let ct: Vec<u8> = pending.drain(..ct_len).collect();
                let pt = open_chunk_frame(
                    &aead_key,
                    &base_nonce,
                    &aad_context,
                    chunk_index,
                    is_final,
                    ct,
                )?;
                chunk_index = chunk_index
                    .checked_add(1)
                    .ok_or_else(|| BackupError::Decryption("chunk counter overflow".into()))?;

                pt_hasher.update(&pt);
                pt_size += pt.len() as u64;
                if emit_plaintext && !pt.is_empty() {
                    tx.write_all(&pt).await?;
                }

                if is_final {
                    // Fail closed if any trailing byte exists after final authenticated chunk
                    fill_at_least(
                        &mut stream,
                        &mut pending,
                        &mut eof,
                        &mut stored_hasher,
                        &mut stored_size,
                        1,
                    )
                    .await?;
                    if !pending.is_empty() {
                        return Err(BackupError::Decryption(
                            "unexpected trailing bytes after final encrypted blob chunk".into(),
                        ));
                    }
                    break;
                }
            }
        } else {
            let mut stream = stream;
            while let Some(chunk_res) = stream.next().await {
                let chunk = chunk_res?;
                if !chunk.is_empty() {
                    stored_hasher.update(&chunk);
                    stored_size += chunk.len() as u64;
                    pt_hasher.update(&chunk);
                    pt_size += chunk.len() as u64;
                    if emit_plaintext {
                        tx.write_all(&chunk).await?;
                    }
                }
            }
        }

        let _ = tx.shutdown().await;

        let actual_stored_sha = bytes_to_hex(&stored_hasher.finalize());
        if !actual_stored_sha.eq_ignore_ascii_case(&expected_stored_sha256) {
            return Err(BackupError::Integrity(format!(
                "blob stored SHA-256 mismatch (expected {expected_stored_sha256}, got {actual_stored_sha})"
            )));
        }
        if pt_size != expected_plaintext_size {
            return Err(BackupError::Integrity(format!(
                "blob plaintext size mismatch (expected {expected_plaintext_size}, got {pt_size})"
            )));
        }
        let actual_pt_sha = bytes_to_hex(&pt_hasher.finalize());
        if !actual_pt_sha.eq_ignore_ascii_case(&expected_plaintext_sha256) {
            return Err(BackupError::Integrity(format!(
                "blob plaintext SHA-256 mismatch (expected {expected_plaintext_sha256}, got {actual_pt_sha})"
            )));
        }

        Ok(StreamDigestSummary {
            plaintext_sha256: Some(actual_pt_sha),
            plaintext_size: pt_size,
            stored_sha256: Some(actual_stored_sha),
            stored_size,
        })
    });

    VerifiedBlobDownload { reader: rx, task }
}

/// Simple `AsyncRead` adapter wrapping a `BoxByteStream` (used when streaming remote downloads).
pub struct ByteStreamAsyncReader {
    stream: BoxByteStream,
    current: Bytes,
}

impl ByteStreamAsyncReader {
    pub fn new(stream: BoxByteStream) -> Self {
        Self {
            stream,
            current: Bytes::new(),
        }
    }
}

impl AsyncRead for ByteStreamAsyncReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        loop {
            if !self.current.is_empty() {
                let n = self.current.len().min(buf.remaining());
                buf.put_slice(&self.current.split_to(n));
                return Poll::Ready(Ok(()));
            }
            match self.stream.as_mut().poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(None) => return Poll::Ready(Ok(())),
                Poll::Ready(Some(Ok(chunk))) => {
                    if !chunk.is_empty() {
                        self.current = chunk;
                    }
                }
                Poll::Ready(Some(Err(e))) => {
                    return Poll::Ready(Err(io::Error::other(e.to_string())));
                }
            }
        }
    }
}
