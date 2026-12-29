use crate::error::SqlError;
use crate::manager::SqlEngine;
use crate::wal::WalFrameBatch;
use parking_lot::RwLock;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use rustls::server::WebPkiClientVerifier;
use rustls::{ClientConfig, RootCertStore, ServerConfig};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::Cursor;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch};
use tokio_rustls::{TlsAcceptor, TlsConnector};

const MAX_REPL_FRAME_BYTES: usize = 64 * 1024 * 1024;
/// Binary snapshot chunk size (2 MiB; within 1–4 MiB target and well below 64 MiB frame cap).
pub const SNAPSHOT_CHUNK_BYTES: usize = 2 * 1024 * 1024;

const FRAME_TAG_JSON: u8 = 1;
const FRAME_TAG_SNAPSHOT_CHUNK: u8 = 2;
const FRAME_TAG_WAL_BATCH: u8 = 3;

static SNAP_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// PEM-encoded mTLS certificate material for primary-replica WAL replication.
#[derive(Debug, Clone)]
pub struct MtlsPemBundle {
    pub ca_cert_pem: Vec<u8>,
    pub cert_chain_pem: Vec<u8>,
    pub private_key_pem: Vec<u8>,
}

impl MtlsPemBundle {
    pub fn build_server_config(&self) -> Result<Arc<ServerConfig>, SqlError> {
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let root_store = parse_root_store(&self.ca_cert_pem)?;
        let client_verifier = WebPkiClientVerifier::builder_with_provider(
            Arc::new(root_store),
            provider.clone(),
        )
        .build()
        .map_err(|e| SqlError::Replication(format!("mTLS client verifier build failed: {e}")))?;

        let certs = parse_certs(&self.cert_chain_pem)?;
        let key = parse_private_key(&self.private_key_pem)?;

        let cfg = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| SqlError::Replication(format!("TLS protocol config failed: {e}")))?
            .with_client_cert_verifier(client_verifier)
            .with_single_cert(certs, key)
            .map_err(|e| SqlError::Replication(format!("mTLS server cert invalid: {e}")))?;
        Ok(Arc::new(cfg))
    }

    pub fn build_client_config(&self) -> Result<Arc<ClientConfig>, SqlError> {
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let root_store = parse_root_store(&self.ca_cert_pem)?;
        let certs = parse_certs(&self.cert_chain_pem)?;
        let key = parse_private_key(&self.private_key_pem)?;

        let cfg = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| SqlError::Replication(format!("TLS protocol config failed: {e}")))?
            .with_root_certificates(root_store)
            .with_client_auth_cert(certs, key)
            .map_err(|e| SqlError::Replication(format!("mTLS client cert invalid: {e}")))?;
        Ok(Arc::new(cfg))
    }
}

fn parse_certs(pem: &[u8]) -> Result<Vec<CertificateDer<'static>>, SqlError> {
    let mut cursor = Cursor::new(pem);
    let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut cursor)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| SqlError::Replication(format!("failed to parse PEM certs: {e}")))?;
    if certs.is_empty() {
        return Err(SqlError::Replication(
            "PEM bundle contains zero certificates".into(),
        ));
    }
    Ok(certs)
}

fn parse_root_store(ca_pem: &[u8]) -> Result<RootCertStore, SqlError> {
    let mut store = RootCertStore::empty();
    for cert in parse_certs(ca_pem)? {
        store
            .add(cert)
            .map_err(|e| SqlError::Replication(format!("invalid CA certificate: {e}")))?;
    }
    Ok(store)
}

fn parse_private_key(key_pem: &[u8]) -> Result<PrivateKeyDer<'static>, SqlError> {
    let mut cursor = Cursor::new(key_pem);
    rustls_pemfile::private_key(&mut cursor)
        .map_err(|e| SqlError::Replication(format!("failed to parse private key: {e}")))?
        .ok_or_else(|| SqlError::Replication("PEM bundle contains no private key".into()))
}

/// Primary journal position for one database namespace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NamespacePosition {
    pub namespace: String,
    pub generation: u64,
    pub lsn: u64,
}

/// Control messages exchanged over the mTLS WAL replication channel.
///
/// Bulk binary payloads (`SnapshotChunk`, `WalBatch`) travel in dedicated binary frames
/// (`FRAME_TAG_SNAPSHOT_CHUNK` / `FRAME_TAG_WAL_BATCH`) with zero JSON byte-array inflation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ReplicationMessage {
    /// Replica subscribes to a namespace starting after `from_lsn`.
    Hello {
        namespace: String,
        from_lsn: u64,
        from_generation: u64,
    },
    /// Primary begins streaming a full consistent SQLite snapshot as binary chunks.
    SnapshotBegin {
        namespace: String,
        generation: u64,
        lsn: u64,
        total_bytes: u64,
        total_chunks: u32,
        chunk_size: u32,
    },
    /// Primary finishes streaming binary snapshot chunks with full-file CRC32C verification.
    SnapshotEnd {
        namespace: String,
        generation: u64,
        lsn: u64,
        total_bytes: u64,
        total_chunks: u32,
        full_crc32c: u32,
    },
    /// Replica acknowledges applying up to `applied_lsn`.
    Ack {
        namespace: String,
        applied_lsn: u64,
    },
    /// Control request to freeze primary writes for managed handoff.
    FreezeRequest { namespace: String },
    /// Primary confirms writes are frozen at `(generation, final_lsn)`.
    FreezeResponse {
        namespace: String,
        generation: u64,
        final_lsn: u64,
    },
    /// Replica discovers all namespaces and their current journal positions on primary.
    ListNamespaces,
    /// Primary responds with all known namespaces (`registry`, `app_*`, `internal_*`, `pal_*`, ...).
    NamespaceList {
        namespaces: Vec<NamespacePosition>,
    },
    /// Error message from either peer.
    Error { message: String },
}

/// Decoded wire frame from the mTLS replication stream.
enum WireFrame {
    Control(ReplicationMessage),
    SnapshotChunk {
        chunk_index: u32,
        crc32c: u32,
        data: Vec<u8>,
    },
    WalBatch(WalFrameBatch),
}

async fn write_frame_raw<W: AsyncWriteExt + Unpin>(
    w: &mut W,
    tag: u8,
    payload: &[u8],
) -> Result<(), SqlError> {
    let total_len = 1usize
        .checked_add(payload.len())
        .ok_or_else(|| SqlError::Replication("replication frame length overflow".into()))?;
    if total_len > MAX_REPL_FRAME_BYTES {
        return Err(SqlError::Replication(format!(
            "replication frame ({total_len} bytes) exceeds {MAX_REPL_FRAME_BYTES} byte limit"
        )));
    }
    let len_be = (total_len as u32).to_be_bytes();
    w.write_all(&len_be).await?;
    w.write_all(&[tag]).await?;
    w.write_all(payload).await?;
    w.flush().await?;
    Ok(())
}

async fn write_control_msg<W: AsyncWriteExt + Unpin>(
    w: &mut W,
    msg: &ReplicationMessage,
) -> Result<(), SqlError> {
    let payload = serde_json::to_vec(msg)
        .map_err(|e| SqlError::Replication(format!("serialize replication frame failed: {e}")))?;
    write_frame_raw(w, FRAME_TAG_JSON, &payload).await
}

async fn write_snapshot_chunk<W: AsyncWriteExt + Unpin>(
    w: &mut W,
    chunk_index: u32,
    chunk_crc32c: u32,
    data: &[u8],
) -> Result<(), SqlError> {
    let total_len = 1usize
        .checked_add(8)
        .and_then(|v| v.checked_add(data.len()))
        .ok_or_else(|| SqlError::Replication("snapshot chunk length overflow".into()))?;
    if total_len > MAX_REPL_FRAME_BYTES {
        return Err(SqlError::Replication(
            "snapshot chunk exceeds 64 MiB frame limit".into(),
        ));
    }
    let mut header = [0u8; 13];
    header[0..4].copy_from_slice(&(total_len as u32).to_be_bytes());
    header[4] = FRAME_TAG_SNAPSHOT_CHUNK;
    header[5..9].copy_from_slice(&chunk_index.to_be_bytes());
    header[9..13].copy_from_slice(&chunk_crc32c.to_be_bytes());
    w.write_all(&header).await?;
    w.write_all(data).await?;
    w.flush().await?;
    Ok(())
}

fn encode_wal_batch_binary(batch: &WalFrameBatch) -> Result<Vec<u8>, SqlError> {
    let ns_bytes = batch.namespace.as_bytes();
    if ns_bytes.len() > u16::MAX as usize {
        return Err(SqlError::Replication("WAL batch namespace too long".into()));
    }
    let pages_bytes: usize = batch.pages.iter().map(|(_, p)| 4 + p.len()).sum();
    let mut out = Vec::with_capacity(2 + ns_bytes.len() + 32 + pages_bytes);
    out.extend_from_slice(&(ns_bytes.len() as u16).to_be_bytes());
    out.extend_from_slice(ns_bytes);
    out.extend_from_slice(&batch.generation.to_be_bytes());
    out.extend_from_slice(&batch.lsn.to_be_bytes());
    out.extend_from_slice(&batch.page_size.to_be_bytes());
    out.extend_from_slice(&batch.db_page_count.to_be_bytes());
    out.extend_from_slice(&batch.crc32c.to_be_bytes());
    out.extend_from_slice(&(batch.pages.len() as u32).to_be_bytes());
    for (page_no, bytes) in &batch.pages {
        out.extend_from_slice(&page_no.to_be_bytes());
        out.extend_from_slice(bytes);
    }
    Ok(out)
}

fn decode_wal_batch_binary(buf: &[u8]) -> Result<WalFrameBatch, SqlError> {
    let mut pos = 0usize;
    let need = |p: usize, n: usize| -> Result<(), SqlError> {
        if p.checked_add(n).is_none_or(|end| end > buf.len()) {
            Err(SqlError::Replication("truncated binary WAL batch frame".into()))
        } else {
            Ok(())
        }
    };

    need(pos, 2)?;
    let ns_len = u16::from_be_bytes([buf[pos], buf[pos + 1]]) as usize;
    pos += 2;
    need(pos, ns_len)?;
    let namespace = std::str::from_utf8(&buf[pos..pos + ns_len])
        .map_err(|e| SqlError::Replication(format!("invalid UTF-8 namespace in WAL batch: {e}")))?
        .to_string();
    pos += ns_len;

    need(pos, 32)?;
    let generation = u64::from_be_bytes(buf[pos..pos + 8].try_into().unwrap());
    pos += 8;
    let lsn = u64::from_be_bytes(buf[pos..pos + 8].try_into().unwrap());
    pos += 8;
    let page_size = u32::from_be_bytes(buf[pos..pos + 4].try_into().unwrap());
    pos += 4;
    let db_page_count = u32::from_be_bytes(buf[pos..pos + 4].try_into().unwrap());
    pos += 4;
    let crc32c = u32::from_be_bytes(buf[pos..pos + 4].try_into().unwrap());
    pos += 4;
    let page_count = u32::from_be_bytes(buf[pos..pos + 4].try_into().unwrap()) as usize;
    pos += 4;

    if page_size < 512 || !page_size.is_power_of_two() {
        return Err(SqlError::Replication(format!(
            "invalid page_size {page_size} in binary WAL batch"
        )));
    }
    let ps = page_size as usize;
    let mut pages = Vec::with_capacity(page_count.min(4096));
    for _ in 0..page_count {
        need(pos, 4 + ps)?;
        let page_no = u32::from_be_bytes(buf[pos..pos + 4].try_into().unwrap());
        pos += 4;
        let data = buf[pos..pos + ps].to_vec();
        pos += ps;
        pages.push((page_no, data));
    }
    if pos != buf.len() {
        return Err(SqlError::Replication(
            "trailing bytes in binary WAL batch frame".into(),
        ));
    }

    Ok(WalFrameBatch {
        namespace,
        generation,
        lsn,
        page_size,
        db_page_count,
        pages,
        crc32c,
    })
}

async fn write_wal_batch<W: AsyncWriteExt + Unpin>(
    w: &mut W,
    batch: &WalFrameBatch,
) -> Result<(), SqlError> {
    let payload = encode_wal_batch_binary(batch)?;
    write_frame_raw(w, FRAME_TAG_WAL_BATCH, &payload).await
}

async fn read_wire_frame<R: AsyncReadExt + Unpin>(r: &mut R) -> Result<WireFrame, SqlError> {
    read_bounded_frame(r, MAX_REPL_FRAME_BYTES).await
}

// The primary only accepts short control messages from followers.
const MAX_FOLLOWER_CONTROL_BYTES: usize = 4096;

async fn read_bounded_frame<R: AsyncReadExt + Unpin>(
    r: &mut R,
    limit: usize,
) -> Result<WireFrame, SqlError> {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf).await?;
    let total_len = u32::from_be_bytes(len_buf) as usize;
    if total_len == 0 || total_len > limit {
        return Err(SqlError::Replication(format!(
            "incoming replication frame length {total_len} out of bounds (max {limit})"
        )));
    }
    let mut tag_buf = [0u8; 1];
    r.read_exact(&mut tag_buf).await?;
    let payload_len = total_len - 1;
    let mut buf = vec![0u8; payload_len];
    r.read_exact(&mut buf).await?;

    match tag_buf[0] {
        FRAME_TAG_JSON => {
            let msg = serde_json::from_slice::<ReplicationMessage>(&buf).map_err(|e| {
                SqlError::Replication(format!("deserialize replication frame failed: {e}"))
            })?;
            Ok(WireFrame::Control(msg))
        }
        FRAME_TAG_SNAPSHOT_CHUNK => {
            if buf.len() < 8 {
                return Err(SqlError::Replication(
                    "truncated binary snapshot chunk header".into(),
                ));
            }
            let chunk_index = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]);
            let crc32c = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
            let data = buf[8..].to_vec();
            Ok(WireFrame::SnapshotChunk {
                chunk_index,
                crc32c,
                data,
            })
        }
        FRAME_TAG_WAL_BATCH => {
            let batch = decode_wal_batch_binary(&buf)?;
            Ok(WireFrame::WalBatch(batch))
        }
        other => Err(SqlError::Replication(format!(
            "unknown replication frame tag 0x{other:02x}"
        ))),
    }
}

async fn send_chunked_snapshot<W: AsyncWriteExt + Unpin>(
    w: &mut W,
    db: &crate::NamespaceDb,
    namespace: &str,
) -> Result<u64, SqlError> {
    let seq = SNAP_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = db
        .path
        .with_extension(format!("sqlite.snap.send.{seq}.tmp"));

    let file = Arc::new(crate::db::TemporarySnapshot(tmp_path));
    let (generation, snap_lsn, total_bytes) = db
        .snapshot_to_file(file.0.clone(), Some(file.clone()))
        .await?;
    stream_snapshot_file(w, namespace, generation, snap_lsn, total_bytes, &file.0).await?;
    Ok(snap_lsn)
}

async fn stream_snapshot_file<W: AsyncWriteExt + Unpin>(
    w: &mut W,
    namespace: &str,
    generation: u64,
    snap_lsn: u64,
    total_bytes: u64,
    path: &PathBuf,
) -> Result<(), SqlError> {
    let total_chunks = if total_bytes == 0 {
        0u32
    } else {
        total_bytes
            .div_ceil(SNAPSHOT_CHUNK_BYTES as u64)
            .try_into()
            .map_err(|_| SqlError::Replication("snapshot exceeds u32 chunk count".into()))?
    };

    write_control_msg(
        w,
        &ReplicationMessage::SnapshotBegin {
            namespace: namespace.to_string(),
            generation,
            lsn: snap_lsn,
            total_bytes,
            total_chunks,
            chunk_size: SNAPSHOT_CHUNK_BYTES as u32,
        },
    )
    .await?;

    let mut file = tokio::fs::File::open(path).await?;
    let mut buf = vec![0u8; SNAPSHOT_CHUNK_BYTES];
    let mut chunk_index = 0u32;
    let mut full_crc = 0u32;
    let mut sent_bytes = 0u64;

    loop {
        let mut filled = 0usize;
        while filled < buf.len() {
            let n = file.read(&mut buf[filled..]).await?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled == 0 {
            break;
        }
        let slice = &buf[..filled];
        let chunk_crc = crc32c::crc32c(slice);
        full_crc = crc32c::crc32c_append(full_crc, slice);
        write_snapshot_chunk(w, chunk_index, chunk_crc, slice).await?;
        chunk_index = chunk_index.saturating_add(1);
        sent_bytes = sent_bytes.saturating_add(filled as u64);
    }

    if sent_bytes != total_bytes || chunk_index != total_chunks {
        return Err(SqlError::Replication(format!(
            "snapshot stream mismatch: sent {sent_bytes}/{total_bytes} bytes in {chunk_index}/{total_chunks} chunks"
        )));
    }

    write_control_msg(
        w,
        &ReplicationMessage::SnapshotEnd {
            namespace: namespace.to_string(),
            generation,
            lsn: snap_lsn,
            total_bytes,
            total_chunks,
            full_crc32c: full_crc,
        },
    )
    .await?;
    Ok(())
}

/// Primary-side mTLS WAL replication server.
pub struct ReplicationServer {
    local_addr: SocketAddr,
    shutdown_tx: Option<watch::Sender<bool>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl ReplicationServer {
    pub async fn bind(
        addr: SocketAddr,
        engine: Arc<SqlEngine>,
        mtls: &MtlsPemBundle,
    ) -> Result<Self, SqlError> {
        let server_cfg = mtls.build_server_config()?;
        let acceptor = TlsAcceptor::from(server_cfg);
        let listener = TcpListener::bind(addr).await?;
        let local_addr = listener.local_addr()?;
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        let task = tokio::spawn(async move {
            let mut peers = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => break,
                    Some(_) = peers.join_next(), if !peers.is_empty() => {}
                    accepted = listener.accept() => {
                        let Ok((tcp, _peer)) = accepted else {
                            // Descriptor exhaustion otherwise causes a tight accept loop.
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            continue;
                        };
                        let _ = tcp.set_nodelay(true);
                        let acceptor = acceptor.clone();
                        let engine = engine.clone();
                        peers.spawn(async move {
                            let tls = match tokio::time::timeout(Duration::from_secs(10), acceptor.accept(tcp)).await {
                                Ok(Ok(s)) => s,
                                Err(_) => return,
                                Ok(Err(e)) => {
                                    tracing::warn!(target: "mosetta_sql", error = %e, "mTLS replication handshake rejected");
                                    return;
                                }
                            };
                            if let Err(e) = handle_primary_peer(tls, engine).await {
                                tracing::debug!(target: "mosetta_sql", error = %e, "replication peer disconnected");
                            }
                        });
                    }
                }
            }
            peers.shutdown().await;
        });

        Ok(Self {
            local_addr,
            shutdown_tx: Some(shutdown_tx),
            task: Some(task),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

async fn handle_primary_peer(
    mut stream: tokio_rustls::server::TlsStream<TcpStream>,
    engine: Arc<SqlEngine>,
) -> Result<(), SqlError> {
    let first = match tokio::time::timeout(
        Duration::from_secs(10),
        read_bounded_frame(&mut stream, MAX_FOLLOWER_CONTROL_BYTES),
    )
    .await
    .map_err(|_| SqlError::Replication("replication hello timed out".into()))??
    {
        WireFrame::Control(msg) => msg,
        _ => {
            write_control_msg(
                &mut stream,
                &ReplicationMessage::Error {
                    message: "expected control message as initial replication frame".into(),
                },
            )
            .await?;
            return Ok(());
        }
    };

    match first {
        ReplicationMessage::ListNamespaces => {
            let namespaces = engine
                .namespace_positions()
                .into_iter()
                .map(|(namespace, generation, lsn)| NamespacePosition {
                    namespace,
                    generation,
                    lsn,
                })
                .collect();
            write_control_msg(
                &mut stream,
                &ReplicationMessage::NamespaceList { namespaces },
            )
            .await?;
            Ok(())
        }
        ReplicationMessage::FreezeRequest { namespace } => {
            let db = engine.open_async(&namespace).await?;
            let (generation, final_lsn) = db.freeze_for_handoff().await?;
            write_control_msg(
                &mut stream,
                &ReplicationMessage::FreezeResponse {
                    namespace,
                    generation,
                    final_lsn,
                },
            )
            .await?;
            Ok(())
        }
        ReplicationMessage::Hello {
            namespace,
            from_lsn,
            from_generation,
        } => {
            let db = engine.open_async(&namespace).await?;
            let (mut reader, mut writer) = tokio::io::split(stream);
            // Keep the entire read loop alive across WAL arrivals. Cancelling a partial
            // read_exact on each write would lose framing. EOF must release the WAL
            // subscription even when no new commit ever wakes the writer.
            let drain_acks = async {
                loop {
                    match read_bounded_frame(&mut reader, MAX_FOLLOWER_CONTROL_BYTES).await? {
                        WireFrame::Control(ReplicationMessage::Ack { namespace: ack, .. })
                            if ack == namespace => {}
                        _ => {
                            return Err(SqlError::Replication(
                                "unexpected WAL acknowledgement".into(),
                            ));
                        }
                    }
                }
            };
            tokio::select! {
                result = drain_acks => result,
                result = serve_wal(&mut writer, &db, &namespace, from_lsn, from_generation) => result,
            }
        }
        other => {
            write_control_msg(
                &mut stream,
                &ReplicationMessage::Error {
                    message: format!("unexpected initial replication message: {other:?}"),
                },
            )
            .await?;
            Ok(())
        }
    }
}

async fn serve_wal<W: AsyncWriteExt + Unpin>(
    stream: &mut W,
    db: &crate::NamespaceDb,
    namespace: &str,
    from_lsn: u64,
    from_generation: u64,
) -> Result<(), SqlError> {
    // Subscribe BEFORE reading snapshot/history so zero frames are missed between bootstrap and live stream!
    let mut wal_rx = db.subscribe_wal();

    let mut sent_lsn: u64;
    let same_gen = from_generation == db.current_generation() && from_generation > 0;
    if same_gen {
        if let Some((_gen, batches)) = db.buffered_batches_since(from_lsn) {
            sent_lsn = from_lsn;
            for b in batches {
                sent_lsn = b.lsn;
                write_wal_batch(stream, &b).await?;
            }
            // If replica was already caught up (zero batches needed), send an Ack so
            // reconnect bootstrap completes immediately without waiting for the next write.
            if sent_lsn == from_lsn {
                write_control_msg(
                    stream,
                    &ReplicationMessage::Ack {
                        namespace: namespace.to_string(),
                        applied_lsn: sent_lsn,
                    },
                )
                .await?;
            }
        } else {
            sent_lsn = send_chunked_snapshot(stream, db, namespace).await?;
        }
    } else {
        sent_lsn = send_chunked_snapshot(stream, db, namespace).await?;
    }

    loop {
        match wal_rx.recv().await {
            Ok(batch) => {
                if batch.lsn <= sent_lsn {
                    continue;
                }
                if batch.lsn > sent_lsn + 1 {
                    if let Some((_, missing)) = db.buffered_batches_since(sent_lsn) {
                        for mb in missing {
                            sent_lsn = mb.lsn;
                            write_wal_batch(stream, &mb).await?;
                        }
                    } else {
                        sent_lsn = send_chunked_snapshot(stream, db, namespace).await?;
                    }
                    continue;
                }
                sent_lsn = batch.lsn;
                write_wal_batch(stream, &batch).await?;
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                sent_lsn = send_chunked_snapshot(stream, db, namespace).await?;
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
        }
    }
    Ok(())
}

/// Exponential backoff settings for automatic replica reconnection.
#[derive(Debug, Clone, Copy)]
pub struct ReconnectConfig {
    pub initial_backoff: Duration,
    pub max_backoff: Duration,
}

impl Default for ReconnectConfig {
    fn default() -> Self {
        Self {
            initial_backoff: Duration::from_millis(100),
            max_backoff: Duration::from_secs(5),
        }
    }
}

#[derive(Debug, Clone)]
struct NamespaceReplState {
    primary_generation: Option<u64>,
    applied_generation: Option<u64>,
    primary_lsn: Option<u64>,
    applied_lsn: u64,
    connected: bool,
    synced: bool,
    lag_since: Option<Instant>,
    disconnected_since: Option<Instant>,
}

/// Aggregated replication health snapshot consumed by `mosetta-ingress`'s `ClusterBalancer`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplicationHealthSnapshot {
    /// True only when `registry` and all tracked namespaces are connected and synced.
    pub synced: bool,
    /// Measured maximum WAL lag in milliseconds (`u64::MAX` when unsynced/disconnected).
    pub max_wal_lag_ms: u64,
    /// Per-namespace applied LSN for every currently connected & synced database.
    pub db_lsns: BTreeMap<String, u64>,
    /// Generation of each applied position, sampled under the same tracker lock.
    pub db_generations: BTreeMap<String, u64>,
    pub tracked_namespaces: usize,
    pub connected_namespaces: usize,
}

/// Thread-safe tracker of per-namespace replica sync state and real `wal_lag_ms`.
#[derive(Default)]
pub struct ReplicationTracker {
    namespaces: RwLock<HashMap<String, NamespaceReplState>>,
}

impl ReplicationTracker {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn register_namespace(&self, ns: &str, primary_lsn: Option<u64>, applied_lsn: u64) {
        self.register_position(ns, None, primary_lsn, applied_lsn);
    }

    fn register_position(
        &self,
        ns: &str,
        generation: Option<u64>,
        primary_lsn: Option<u64>,
        applied_lsn: u64,
    ) {
        let mut map = self.namespaces.write();
        let entry = map
            .entry(ns.to_string())
            .or_insert_with(|| NamespaceReplState {
                primary_generation: None,
                applied_generation: None,
                primary_lsn,
                applied_lsn,
                connected: false,
                synced: false,
                lag_since: None,
                disconnected_since: Some(Instant::now()),
            });
        // Discovery and snapshot installation run independently. Only compare
        // watermarks from the same writer. Closed files have no generation yet.
        if generation.is_some() && entry.primary_generation != generation {
            entry.primary_generation = generation;
            entry.primary_lsn = None;
            entry.lag_since = None;
        }
        if let Some(p_lsn) = primary_lsn {
            entry.primary_lsn = Some(entry.primary_lsn.map_or(p_lsn, |cur| cur.max(p_lsn)));
            if entry.applied_lsn < p_lsn && entry.lag_since.is_none() {
                entry.lag_since = Some(Instant::now());
            } else if entry.applied_lsn >= p_lsn {
                entry.lag_since = None;
            }
        }
    }

    pub fn record_primary_position(&self, ns: &str, primary_lsn: u64) {
        self.register_namespace(ns, Some(primary_lsn), 0);
    }

    pub fn mark_synced(&self, ns: &str, applied_lsn: u64) {
        self.mark_applied(ns, None, applied_lsn);
    }

    fn mark_applied(&self, ns: &str, generation: Option<u64>, applied_lsn: u64) {
        let mut map = self.namespaces.write();
        let entry = map
            .entry(ns.to_string())
            .or_insert_with(|| NamespaceReplState {
                primary_generation: None,
                applied_generation: None,
                primary_lsn: Some(applied_lsn),
                applied_lsn,
                connected: true,
                synced: true,
                lag_since: None,
                disconnected_since: None,
            });
        if generation != entry.applied_generation {
            // A standalone follower has no discovery task. Drop the previous
            // writer's high-water mark when the new snapshot replaces it.
            if entry.primary_generation.is_none() && entry.applied_generation.is_some() {
                entry.primary_lsn = None;
                entry.lag_since = None;
            }
            entry.applied_generation = generation;
        }
        entry.applied_lsn = applied_lsn;
        entry.connected = true;
        entry.synced = true;
        entry.disconnected_since = None;
        if entry.primary_generation.is_some() && generation != entry.primary_generation {
            return;
        }
        match entry.primary_lsn {
            Some(p_lsn) if applied_lsn >= p_lsn => {
                entry.primary_lsn = Some(applied_lsn);
                entry.lag_since = None;
            }
            Some(_) => {
                if entry.lag_since.is_none() {
                    entry.lag_since = Some(Instant::now());
                }
            }
            None => {
                entry.primary_lsn = Some(applied_lsn);
                entry.lag_since = None;
            }
        }
    }

    pub fn mark_disconnected(&self, ns: &str) {
        let mut map = self.namespaces.write();
        let entry = map
            .entry(ns.to_string())
            .or_insert_with(|| NamespaceReplState {
                primary_generation: None,
                applied_generation: None,
                primary_lsn: None,
                applied_lsn: 0,
                connected: false,
                synced: false,
                lag_since: None,
                disconnected_since: Some(Instant::now()),
            });
        entry.connected = false;
        if entry.disconnected_since.is_none() {
            entry.disconnected_since = Some(Instant::now());
        }
    }

    pub fn health_snapshot(&self) -> ReplicationHealthSnapshot {
        let map = self.namespaces.read();
        if map.is_empty() {
            return ReplicationHealthSnapshot {
                synced: false,
                max_wal_lag_ms: u64::MAX,
                db_lsns: BTreeMap::new(),
                db_generations: BTreeMap::new(),
                tracked_namespaces: 0,
                connected_namespaces: 0,
            };
        }

        let mut all_synced = map.get("registry").is_some_and(|r| r.synced && r.connected);
        let mut max_lag_ms = 0u64;
        let mut db_lsns = BTreeMap::new();
        let mut db_generations = BTreeMap::new();
        let mut connected_namespaces = 0usize;

        for (ns, st) in map.iter() {
            if st.connected {
                connected_namespaces += 1;
            }
            let same_writer =
                st.primary_generation.is_none() || st.primary_generation == st.applied_generation;
            if st.synced && st.connected && same_writer {
                db_lsns.insert(ns.clone(), st.applied_lsn);
                if let Some(generation) = st.applied_generation {
                    db_generations.insert(ns.clone(), generation);
                }
                if let Some(since) = st.lag_since {
                    let lag = since.elapsed().as_millis() as u64;
                    max_lag_ms = max_lag_ms.max(lag.max(1));
                }
            } else {
                all_synced = false;
                if let Some(since) = st.disconnected_since {
                    let disc_ms = since.elapsed().as_millis() as u64;
                    max_lag_ms = max_lag_ms.max(disc_ms.max(1));
                } else {
                    max_lag_ms = u64::MAX;
                }
            }
        }

        if !all_synced && max_lag_ms == 0 {
            max_lag_ms = u64::MAX;
        }

        ReplicationHealthSnapshot {
            synced: all_synced,
            max_wal_lag_ms: max_lag_ms,
            db_lsns,
            db_generations,
            tracked_namespaces: map.len(),
            connected_namespaces,
        }
    }
}

struct ActiveSnapshotRecv {
    generation: u64,
    lsn: u64,
    total_bytes: u64,
    total_chunks: u32,
    next_chunk: u32,
    received_bytes: u64,
    rolling_crc: u32,
    path: PathBuf,
    file: tokio::fs::File,
}

impl ActiveSnapshotRecv {
    fn cleanup_file(&self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Running replica-side mTLS WAL follower for one namespace with automatic exponential-backoff reconnect.
pub struct ReplicaFollower {
    namespace: String,
    primary_addr: SocketAddr,
    server_name: String,
    mtls: MtlsPemBundle,
    replica_engine: Arc<SqlEngine>,
    stop_tx: Option<watch::Sender<bool>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl ReplicaFollower {
    /// Start following `namespace` from `primary_addr` over mTLS and wait until the initial
    /// bootstrap (snapshot or catch-up) has succeeded. Automatically reconnects with exponential
    /// backoff if the connection drops afterward.
    pub async fn start(
        primary_addr: SocketAddr,
        server_name: impl Into<String>,
        namespace: impl Into<String>,
        replica_engine: Arc<SqlEngine>,
        mtls: MtlsPemBundle,
    ) -> Result<Self, SqlError> {
        Self::start_with_options(
            primary_addr,
            server_name,
            namespace,
            replica_engine,
            mtls,
            ReconnectConfig::default(),
            None,
        )
        .await
    }

    pub async fn start_with_options(
        primary_addr: SocketAddr,
        server_name: impl Into<String>,
        namespace: impl Into<String>,
        replica_engine: Arc<SqlEngine>,
        mtls: MtlsPemBundle,
        reconnect: ReconnectConfig,
        tracker: Option<Arc<ReplicationTracker>>,
    ) -> Result<Self, SqlError> {
        let server_name = server_name.into();
        let namespace = namespace.into();
        let client_cfg = mtls.build_client_config()?;
        let connector = TlsConnector::from(client_cfg);
        let sni = ServerName::try_from(server_name.clone())
            .map_err(|e| SqlError::Replication(format!("invalid TLS server name: {e}")))?;

        let db = replica_engine.get_or_open(&namespace)?;
        if let Some(ref tr) = tracker {
            tr.register_namespace(&namespace, None, db.current_lsn());
        }

        // Perform initial mTLS handshake eagerly so caller immediately sees auth/TLS errors.
        let initial_tls =
            connect_and_hello(primary_addr, &connector, sni.clone(), &namespace, &db).await?;

        let (stop_tx, stop_rx) = watch::channel(false);
        let (ready_tx, ready_rx) = oneshot::channel::<Result<(), SqlError>>();

        let ns_clone = namespace.clone();
        let tracker_clone = tracker.clone();
        let task = tokio::spawn(async move {
            follower_loop(
                primary_addr,
                connector,
                sni,
                ns_clone,
                db,
                Some(initial_tls),
                Some(ready_tx),
                stop_rx,
                reconnect,
                tracker_clone,
            )
            .await;
        });

        ready_rx
            .await
            .map_err(|_| SqlError::Replication("replica bootstrap channel closed".into()))??;

        Ok(Self {
            namespace,
            primary_addr,
            server_name,
            mtls,
            replica_engine,
            stop_tx: Some(stop_tx),
            task: Some(task),
        })
    }

    /// Spawn a background follower that retries even the initial connection with exponential backoff.
    pub fn spawn_reconnecting(
        primary_addr: SocketAddr,
        server_name: impl Into<String>,
        namespace: impl Into<String>,
        replica_engine: Arc<SqlEngine>,
        mtls: MtlsPemBundle,
        reconnect: ReconnectConfig,
        tracker: Option<Arc<ReplicationTracker>>,
    ) -> Result<Self, SqlError> {
        let server_name = server_name.into();
        let namespace = namespace.into();
        let client_cfg = mtls.build_client_config()?;
        let connector = TlsConnector::from(client_cfg);
        let sni = ServerName::try_from(server_name.clone())
            .map_err(|e| SqlError::Replication(format!("invalid TLS server name: {e}")))?;
        let db = replica_engine.get_or_open(&namespace)?;
        if let Some(ref tr) = tracker {
            tr.register_namespace(&namespace, None, db.current_lsn());
        }

        let (stop_tx, stop_rx) = watch::channel(false);
        let ns_clone = namespace.clone();
        let task = tokio::spawn(async move {
            follower_loop(
                primary_addr,
                connector,
                sni,
                ns_clone,
                db,
                None,
                None,
                stop_rx,
                reconnect,
                tracker,
            )
            .await;
        });

        Ok(Self {
            namespace,
            primary_addr,
            server_name,
            mtls,
            replica_engine,
            stop_tx: Some(stop_tx),
            task: Some(task),
        })
    }

    /// Perform a managed zero-data-loss handoff:
    /// 1. Send `FreezeRequest` over mTLS to the old primary -> obtains `(old_gen, final_lsn)`.
    /// 2. Wait on the replica until `applied_lsn >= final_lsn`.
    /// 3. Stop following the old primary.
    /// 4. Promote the replica database to a live read-write primary (`generation = old_gen + 1`).
    pub async fn handoff_to_primary(
        mut self,
        catchup_timeout: Duration,
    ) -> Result<(u64, u64), SqlError> {
        let client_cfg = self.mtls.build_client_config()?;
        let connector = TlsConnector::from(client_cfg);
        let sni = ServerName::try_from(self.server_name.clone())
            .map_err(|e| SqlError::Replication(format!("invalid TLS server name: {e}")))?;
        let tcp = TcpStream::connect(self.primary_addr).await?;
        let _ = tcp.set_nodelay(true);
        let mut ctrl = connector
            .connect(sni, tcp)
            .await
            .map_err(|e| SqlError::Replication(format!("mTLS handoff connect failed: {e}")))?;

        write_control_msg(
            &mut ctrl,
            &ReplicationMessage::FreezeRequest {
                namespace: self.namespace.clone(),
            },
        )
        .await?;

        let (generation, final_lsn) = match read_wire_frame(&mut ctrl).await? {
            WireFrame::Control(ReplicationMessage::FreezeResponse {
                namespace,
                generation,
                final_lsn,
            }) if namespace == self.namespace => (generation, final_lsn),
            WireFrame::Control(ReplicationMessage::Error { message }) => {
                return Err(SqlError::Replication(message));
            }
            _ => {
                return Err(SqlError::Replication(
                    "unexpected handoff freeze response".into(),
                ));
            }
        };

        let db = self.replica_engine.get_or_open(&self.namespace)?;
        db.wait_for_lsn(final_lsn, catchup_timeout).await?;

        self.stop().await;
        if db.current_generation() != generation || db.current_lsn() != final_lsn {
            return Err(SqlError::Replication(
                "handoff position differs from frozen writer".into(),
            ));
        }
        db.promote_to_primary()
    }

    pub async fn stop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

async fn connect_and_hello(
    primary_addr: SocketAddr,
    connector: &TlsConnector,
    sni: ServerName<'static>,
    namespace: &str,
    db: &crate::NamespaceDb,
) -> Result<tokio_rustls::client::TlsStream<TcpStream>, SqlError> {
    let tcp = TcpStream::connect(primary_addr).await?;
    let _ = tcp.set_nodelay(true);
    let mut tls = connector
        .connect(sni, tcp)
        .await
        .map_err(|e| SqlError::Replication(format!("mTLS connect failed: {e}")))?;

    write_control_msg(
        &mut tls,
        &ReplicationMessage::Hello {
            namespace: namespace.to_string(),
            from_lsn: db.current_lsn(),
            from_generation: db.current_generation(),
        },
    )
    .await?;
    Ok(tls)
}

#[allow(clippy::too_many_arguments)]
async fn follower_loop(
    primary_addr: SocketAddr,
    connector: TlsConnector,
    sni: ServerName<'static>,
    namespace: String,
    db: Arc<crate::NamespaceDb>,
    mut initial_tls: Option<tokio_rustls::client::TlsStream<TcpStream>>,
    mut ready_tx: Option<oneshot::Sender<Result<(), SqlError>>>,
    mut stop_rx: watch::Receiver<bool>,
    reconnect: ReconnectConfig,
    tracker: Option<Arc<ReplicationTracker>>,
) {
    let min_backoff = reconnect.initial_backoff.max(Duration::from_millis(10));
    let max_backoff = reconnect.max_backoff.max(min_backoff);
    let mut backoff = min_backoff;

    loop {
        if *stop_rx.borrow() {
            break;
        }

        let mut tls = match initial_tls.take() {
            Some(stream) => stream,
            None => {
                match connect_and_hello(primary_addr, &connector, sni.clone(), &namespace, &db)
                    .await
                {
                    Ok(stream) => stream,
                    Err(err) => {
                        if let Some(ref tr) = tracker {
                            tr.mark_disconnected(&namespace);
                        }
                        tracing::warn!(
                            target: "mosetta_sql",
                            namespace = %namespace,
                            error = %err,
                            backoff_ms = backoff.as_millis() as u64,
                            "replica reconnect failed; retrying with exponential backoff"
                        );
                        tokio::select! {
                            _ = stop_rx.changed() => {
                                if *stop_rx.borrow() {
                                    break;
                                }
                            }
                            _ = tokio::time::sleep(backoff) => {}
                        }
                        backoff = backoff.saturating_mul(2).min(max_backoff);
                        continue;
                    }
                }
            }
        };

        let mut active_snap: Option<ActiveSnapshotRecv> = None;
        let mut session_synced = false;
        let session_err: Option<SqlError>;

        loop {
            tokio::select! {
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        if let Some(snap) = active_snap.take() {
                            drop(snap.file);
                            let _ = std::fs::remove_file(&snap.path);
                        }
                        return;
                    }
                }
                frame = read_wire_frame(&mut tls) => {
                    match frame {
                        Ok(WireFrame::Control(ReplicationMessage::SnapshotBegin {
                            generation,
                            lsn,
                            total_bytes,
                            total_chunks,
                            ..
                        })) => {
                            if let Some(prev) = active_snap.take() {
                                drop(prev.file);
                                let _ = std::fs::remove_file(&prev.path);
                            }
                            let seq = SNAP_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                            let path = db.path.with_extension(format!("sqlite.snap.recv.{seq}.tmp"));
                            match tokio::fs::File::create(&path).await {
                                Ok(file) => {
                                    active_snap = Some(ActiveSnapshotRecv {
                                        generation,
                                        lsn,
                                        total_bytes,
                                        total_chunks,
                                        next_chunk: 0,
                                        received_bytes: 0,
                                        rolling_crc: 0,
                                        path,
                                        file,
                                    });
                                }
                                Err(e) => {
                                    session_err = Some(SqlError::Io(e));
                                    break;
                                }
                            }
                        }
                        Ok(WireFrame::SnapshotChunk { chunk_index, crc32c, data }) => {
                            let Some(snap) = active_snap.as_mut() else {
                                session_err = Some(SqlError::Replication(
                                    "received snapshot chunk without SnapshotBegin".into(),
                                ));
                                break;
                            };
                            if chunk_index != snap.next_chunk {
                                session_err = Some(SqlError::Replication(format!(
                                    "out-of-order snapshot chunk {chunk_index} (expected {})",
                                    snap.next_chunk
                                )));
                                break;
                            }
                            let actual_crc = crc32c::crc32c(&data);
                            if actual_crc != crc32c {
                                session_err = Some(SqlError::Replication(format!(
                                    "snapshot chunk {chunk_index} CRC32C mismatch"
                                )));
                                break;
                            }
                            if let Err(e) = snap.file.write_all(&data).await {
                                session_err = Some(SqlError::Io(e));
                                break;
                            }
                            snap.rolling_crc = crc32c::crc32c_append(snap.rolling_crc, &data);
                            snap.received_bytes = snap.received_bytes.saturating_add(data.len() as u64);
                            snap.next_chunk = snap.next_chunk.saturating_add(1);
                        }
                        Ok(WireFrame::Control(ReplicationMessage::SnapshotEnd {
                            generation,
                            lsn,
                            total_bytes,
                            total_chunks,
                            full_crc32c,
                            ..
                        })) => {
                            let Some(mut snap) = active_snap.take() else {
                                session_err = Some(SqlError::Replication(
                                    "received SnapshotEnd without SnapshotBegin".into(),
                                ));
                                break;
                            };
                            let valid = snap.generation == generation
                                && snap.lsn == lsn
                                && snap.next_chunk == total_chunks
                                && snap.total_chunks == total_chunks
                                && snap.received_bytes == total_bytes
                                && snap.total_bytes == total_bytes
                                && snap.rolling_crc == full_crc32c;
                            if !valid {
                                drop(snap.file);
                                let _ = std::fs::remove_file(&snap.path);
                                session_err = Some(SqlError::Replication(
                                    "snapshot integrity check failed (size/chunk/CRC32C mismatch)".into(),
                                ));
                                break;
                            }
                            // Tokio can defer a write error to the next flush.
                            let synced = async {
                                snap.file.flush().await?;
                                snap.file.sync_data().await
                            }.await;
                            if let Err(e) = synced {
                                drop(snap.file);
                                let _ = std::fs::remove_file(&snap.path);
                                session_err = Some(SqlError::Io(e));
                                break;
                            }
                            drop(snap.file);
                            match db.apply_replica_snapshot_file(generation, lsn, &snap.path) {
                                Ok(()) => {
                                    session_synced = true;
                                    backoff = min_backoff;
                                    if let Some(ref tr) = tracker {
                                        tr.mark_applied(&namespace, Some(generation), lsn);
                                    }
                                    let _ = write_control_msg(
                                        &mut tls,
                                        &ReplicationMessage::Ack {
                                            namespace: namespace.clone(),
                                            applied_lsn: lsn,
                                        },
                                    )
                                    .await;
                                    if let Some(tx) = ready_tx.take() {
                                        let _ = tx.send(Ok(()));
                                    }
                                }
                                Err(e) => {
                                    let _ = std::fs::remove_file(&snap.path);
                                    session_err = Some(e);
                                    break;
                                }
                            }
                        }
                        Ok(WireFrame::WalBatch(batch)) => {
                            match db.apply_replica_wal_batch(&batch) {
                                Ok(applied) => {
                                    session_synced = true;
                                    backoff = min_backoff;
                                    if let Some(ref tr) = tracker {
                                        tr.mark_applied(&namespace, Some(batch.generation), applied);
                                    }
                                    let _ = write_control_msg(
                                        &mut tls,
                                        &ReplicationMessage::Ack {
                                            namespace: namespace.clone(),
                                            applied_lsn: applied,
                                        },
                                    )
                                    .await;
                                    if let Some(tx) = ready_tx.take() {
                                        let _ = tx.send(Ok(()));
                                    }
                                }
                                Err(e) => {
                                    tracing::warn!(
                                        target: "mosetta_sql",
                                        namespace = %namespace,
                                        error = %e,
                                        "replica WAL apply error; reconnecting to re-sync"
                                    );
                                    session_err = Some(e);
                                    break;
                                }
                            }
                        }
                        Ok(WireFrame::Control(ReplicationMessage::Ack { namespace: ack_ns, applied_lsn })) => {
                            if ack_ns != namespace || applied_lsn != db.current_lsn() || db.current_generation() == 0 {
                                session_err = Some(SqlError::Replication("ack does not match local position".into()));
                                break;
                            }
                            session_synced = true;
                            backoff = min_backoff;
                            if let Some(ref tr) = tracker {
                                tr.mark_applied(&namespace, Some(db.current_generation()), applied_lsn);
                            }
                            if let Some(tx) = ready_tx.take() {
                                let _ = tx.send(Ok(()));
                            }
                        }
                        Ok(WireFrame::Control(ReplicationMessage::Error { message })) => {
                            session_err = Some(SqlError::Replication(message));
                            break;
                        }
                        Ok(WireFrame::Control(_)) => {}
                        Err(e) => {
                            session_err = Some(e);
                            break;
                        }
                    }
                }
            }
        }

        if let Some(snap) = active_snap.take() {
            snap.cleanup_file();
        }
        if let Some(ref tr) = tracker {
            tr.mark_disconnected(&namespace);
        }

        // If initial bootstrap (via `ReplicaFollower::start`) has NOT succeeded yet, propagate error and stop.
        if let Some(tx) = ready_tx.take() {
            let err = session_err
                .unwrap_or_else(|| SqlError::Replication("replication stream closed before ready".into()));
            let _ = tx.send(Err(err));
            return;
        }

        if session_synced {
            backoff = min_backoff;
        }
        tracing::warn!(
            target: "mosetta_sql",
            namespace = %namespace,
            error = ?session_err,
            backoff_ms = backoff.as_millis() as u64,
            "replica stream interrupted; scheduling reconnect"
        );
        tokio::select! {
            _ = stop_rx.changed() => {
                if *stop_rx.borrow() {
                    break;
                }
            }
            _ = tokio::time::sleep(backoff) => {}
        }
        backoff = backoff.saturating_mul(2).min(max_backoff);
    }
}

/// Query primary over mTLS for all known database namespaces and their current `(generation, lsn)`.
pub async fn fetch_primary_namespaces(
    primary_addr: SocketAddr,
    server_name: &str,
    mtls: &MtlsPemBundle,
) -> Result<Vec<NamespacePosition>, SqlError> {
    let client_cfg = mtls.build_client_config()?;
    let connector = TlsConnector::from(client_cfg);
    let sni = ServerName::try_from(server_name.to_string())
        .map_err(|e| SqlError::Replication(format!("invalid TLS server name: {e}")))?;
    let tcp = TcpStream::connect(primary_addr).await?;
    let _ = tcp.set_nodelay(true);
    let mut tls = connector
        .connect(sni, tcp)
        .await
        .map_err(|e| SqlError::Replication(format!("mTLS list namespaces failed: {e}")))?;
    write_control_msg(&mut tls, &ReplicationMessage::ListNamespaces).await?;
    match read_wire_frame(&mut tls).await? {
        WireFrame::Control(ReplicationMessage::NamespaceList { namespaces }) => Ok(namespaces),
        WireFrame::Control(ReplicationMessage::Error { message }) => {
            Err(SqlError::Replication(message))
        }
        _ => Err(SqlError::Replication(
            "unexpected response to ListNamespaces".into(),
        )),
    }
}

/// Multi-database replica coordinator for `mosetta-rt serve --role replica`:
/// - Replicates `registry` plus every application/internal/palette DB (`app_*`, `internal_*`, `pal_*`).
/// - Periodically discovers newly created databases on primary and spawns reconnecting followers.
/// - Exposes live [`ReplicationTracker`] health & per-DB LSNs to `ClusterBalancer`.
pub struct ReplicaManager {
    tracker: Arc<ReplicationTracker>,
    stop_tx: Option<watch::Sender<bool>>,
    discovery_task: Option<tokio::task::JoinHandle<()>>,
    followers: Arc<parking_lot::Mutex<HashMap<String, ReplicaFollower>>>,
}

impl ReplicaManager {
    pub async fn start(
        primary_addr: SocketAddr,
        server_name: impl Into<String>,
        replica_engine: Arc<SqlEngine>,
        mtls: MtlsPemBundle,
        discovery_interval: Duration,
        reconnect: ReconnectConfig,
    ) -> Result<Self, SqlError> {
        let server_name = server_name.into();
        let tracker = ReplicationTracker::new();
        let followers: Arc<parking_lot::Mutex<HashMap<String, ReplicaFollower>>> =
            Arc::new(parking_lot::Mutex::new(HashMap::new()));

        // 1. Bootstrap `registry` immediately so routing & auth tables are live before serving.
        let reg_follower = ReplicaFollower::start_with_options(
            primary_addr,
            server_name.clone(),
            "registry",
            replica_engine.clone(),
            mtls.clone(),
            reconnect,
            Some(tracker.clone()),
        )
        .await?;
        followers
            .lock()
            .insert("registry".to_string(), reg_follower);

        // 2. Discover and subscribe all existing application/internal/palette DBs immediately.
        if let Ok(positions) = fetch_primary_namespaces(primary_addr, &server_name, &mtls).await {
            sync_discovered_namespaces(
                &positions,
                primary_addr,
                &server_name,
                &replica_engine,
                &mtls,
                reconnect,
                &tracker,
                &followers,
            );
        }

        // 3. Background discovery loop: detects newly created DBs dynamically and refreshes primary LSNs.
        let (stop_tx, mut stop_rx) = watch::channel(false);
        let poll_interval = discovery_interval.max(Duration::from_millis(50));
        let tracker_bg = tracker.clone();
        let followers_bg = followers.clone();
        let engine_bg = replica_engine.clone();
        let mtls_bg = mtls.clone();
        let sni_bg = server_name.clone();

        let discovery_task = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(poll_interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    _ = ticker.tick() => {
                        if let Ok(positions) = fetch_primary_namespaces(primary_addr, &sni_bg, &mtls_bg).await {
                            sync_discovered_namespaces(
                                &positions,
                                primary_addr,
                                &sni_bg,
                                &engine_bg,
                                &mtls_bg,
                                reconnect,
                                &tracker_bg,
                                &followers_bg,
                            );
                        }
                    }
                }
            }
        });

        Ok(Self {
            tracker,
            stop_tx: Some(stop_tx),
            discovery_task: Some(discovery_task),
            followers,
        })
    }

    pub fn tracker(&self) -> Arc<ReplicationTracker> {
        self.tracker.clone()
    }

    pub fn followed_namespaces(&self) -> Vec<String> {
        let mut list: Vec<String> = self.followers.lock().keys().cloned().collect();
        list.sort();
        list
    }

    pub async fn shutdown(mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(task) = self.discovery_task.take() {
            let _ = task.await;
        }
        let all: Vec<ReplicaFollower> = {
            let mut map = self.followers.lock();
            map.drain().map(|(_, f)| f).collect()
        };
        for mut f in all {
            f.stop().await;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn sync_discovered_namespaces(
    positions: &[NamespacePosition],
    primary_addr: SocketAddr,
    server_name: &str,
    replica_engine: &Arc<SqlEngine>,
    mtls: &MtlsPemBundle,
    reconnect: ReconnectConfig,
    tracker: &Arc<ReplicationTracker>,
    followers: &Arc<parking_lot::Mutex<HashMap<String, ReplicaFollower>>>,
) {
    for pos in positions {
        tracker.register_position(
            &pos.namespace,
            (pos.generation != 0).then_some(pos.generation),
            Some(pos.lsn),
            0,
        );
        let already = followers.lock().contains_key(&pos.namespace);
        if already {
            continue;
        }
        match ReplicaFollower::spawn_reconnecting(
            primary_addr,
            server_name.to_string(),
            pos.namespace.clone(),
            replica_engine.clone(),
            mtls.clone(),
            reconnect,
            Some(tracker.clone()),
        ) {
            Ok(follower) => {
                tracing::info!(
                    target: "mosetta_sql",
                    namespace = %pos.namespace,
                    primary_lsn = pos.lsn,
                    "subscribed replica follower to discovered database"
                );
                followers.lock().insert(pos.namespace.clone(), follower);
            }
            Err(err) => {
                tracing::warn!(
                    target: "mosetta_sql",
                    namespace = %pos.namespace,
                    error = %err,
                    "failed spawning replica follower for namespace"
                );
            }
        }
    }
}

#[cfg(test)]
mod generation_tests {
    use super::ReplicationTracker;

    #[test]
    fn a_new_writer_resets_lag_only_after_a_matching_snapshot() {
        for discovery_first in [true, false] {
            let tr = ReplicationTracker::new();
            tr.register_position("registry", Some(88), Some(91), 0);
            tr.mark_applied("registry", Some(88), 90);
            assert!(tr.health_snapshot().max_wal_lag_ms > 0);
            if discovery_first {
                tr.register_position("registry", Some(42), Some(0), 0);
            } else {
                tr.mark_applied("registry", Some(42), 0);
            }
            let gap = tr.health_snapshot();
            assert!(!gap.synced);
            assert!(!gap.db_lsns.contains_key("registry"));
            if discovery_first {
                tr.mark_applied("registry", Some(42), 0);
            } else {
                tr.register_position("registry", Some(42), Some(0), 0);
            }
            let ready = tr.health_snapshot();
            assert!(ready.synced);
            assert_eq!(ready.max_wal_lag_ms, 0);
            assert_eq!(ready.db_lsns.get("registry"), Some(&0));
            assert_eq!(ready.db_generations.get("registry"), Some(&42));
        }
    }

    #[test]
    fn a_standalone_follower_does_not_keep_the_old_writer_watermark() {
        let tr = ReplicationTracker::new();
        tr.mark_applied("registry", Some(9), 100);
        tr.mark_disconnected("registry");
        tr.mark_applied("registry", Some(5), 1);
        assert_eq!(tr.health_snapshot().max_wal_lag_ms, 0);
    }
}
