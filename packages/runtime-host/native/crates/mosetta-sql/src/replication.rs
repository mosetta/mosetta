use crate::error::SqlError;
use crate::manager::SqlEngine;
use crate::wal::WalFrameBatch;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use rustls::server::WebPkiClientVerifier;
use rustls::{ClientConfig, RootCertStore, ServerConfig};
use serde::{Deserialize, Serialize};
use std::io::Cursor;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch};
use tokio_rustls::{TlsAcceptor, TlsConnector};

const MAX_REPL_FRAME_BYTES: usize = 64 * 1024 * 1024;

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
        return Err(SqlError::Replication("PEM bundle contains zero certificates".into()));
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

/// Wire messages exchanged over the mTLS WAL replication channel.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ReplicationMessage {
    /// Replica subscribes to a namespace starting after `from_lsn`.
    Hello {
        namespace: String,
        from_lsn: u64,
        from_generation: u64,
    },
    /// Primary sends a full consistent SQLite snapshot (for new or lagged replicas).
    Snapshot {
        namespace: String,
        generation: u64,
        lsn: u64,
        crc32c: u32,
        data: Vec<u8>,
    },
    /// Primary streams one committed WAL frame batch.
    WalBatch(WalFrameBatch),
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
    /// Error message from either peer.
    Error { message: String },
}

async fn write_wire_msg<W: AsyncWriteExt + Unpin>(
    w: &mut W,
    msg: &ReplicationMessage,
) -> Result<(), SqlError> {
    let payload = serde_json::to_vec(msg)
        .map_err(|e| SqlError::Replication(format!("serialize replication frame failed: {e}")))?;
    if payload.len() > MAX_REPL_FRAME_BYTES {
        return Err(SqlError::Replication("replication frame exceeds 64 MiB limit".into()));
    }
    let len_be = (payload.len() as u32).to_be_bytes();
    w.write_all(&len_be).await?;
    w.write_all(&payload).await?;
    w.flush().await?;
    Ok(())
}

async fn read_wire_msg<R: AsyncReadExt + Unpin>(r: &mut R) -> Result<ReplicationMessage, SqlError> {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf).await?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len > MAX_REPL_FRAME_BYTES {
        return Err(SqlError::Replication("incoming replication frame exceeds 64 MiB limit".into()));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).await?;
    serde_json::from_slice(&buf)
        .map_err(|e| SqlError::Replication(format!("deserialize replication frame failed: {e}")))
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
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((tcp, _peer)) = accepted else {
                            continue;
                        };
                        let acceptor = acceptor.clone();
                        let engine = engine.clone();
                        let mut conn_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            let tls = match acceptor.accept(tcp).await {
                                Ok(s) => s,
                                Err(e) => {
                                    tracing::warn!(target: "mosetta_sql", error = %e, "mTLS replication handshake rejected");
                                    return;
                                }
                            };
                            if let Err(e) = handle_primary_peer(tls, engine, &mut conn_shutdown).await {
                                tracing::debug!(target: "mosetta_sql", error = %e, "replication peer disconnected");
                            }
                        });
                    }
                }
            }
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
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<(), SqlError> {
    let first = read_wire_msg(&mut stream).await?;
    match first {
        ReplicationMessage::FreezeRequest { namespace } => {
            let db = engine.get_or_open(&namespace)?;
            let (generation, final_lsn) = db.freeze_for_handoff().await?;
            write_wire_msg(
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
            let db = engine.get_or_open(&namespace)?;
            // Subscribe BEFORE reading snapshot/history so zero frames are missed between bootstrap and live stream!
            let mut wal_rx = db.subscribe_wal();

            let mut sent_lsn: u64;
            let same_gen = from_generation == db.current_generation() && from_generation > 0;
            if same_gen {
                if let Some((_gen, batches)) = db.buffered_batches_since(from_lsn) {
                    sent_lsn = from_lsn;
                    for b in batches {
                        sent_lsn = b.lsn;
                        write_wire_msg(&mut stream, &ReplicationMessage::WalBatch(b)).await?;
                    }
                } else {
                    let (generation, snap_lsn, data) = db.take_snapshot().await?;
                    let crc = crc32c::crc32c(&data);
                    write_wire_msg(
                        &mut stream,
                        &ReplicationMessage::Snapshot {
                            namespace: namespace.clone(),
                            generation,
                            lsn: snap_lsn,
                            crc32c: crc,
                            data,
                        },
                    )
                    .await?;
                    sent_lsn = snap_lsn;
                }
            } else {
                let (generation, snap_lsn, data) = db.take_snapshot().await?;
                let crc = crc32c::crc32c(&data);
                write_wire_msg(
                    &mut stream,
                    &ReplicationMessage::Snapshot {
                        namespace: namespace.clone(),
                        generation,
                        lsn: snap_lsn,
                        crc32c: crc,
                        data,
                    },
                )
                .await?;
                sent_lsn = snap_lsn;
            }

            // Stream live WAL batches
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    recv = wal_rx.recv() => {
                        match recv {
                            Ok(batch) => {
                                if batch.lsn <= sent_lsn {
                                    continue;
                                }
                                if batch.lsn > sent_lsn + 1 {
                                    // Catch up via history or re-snapshot
                                    if let Some((_, missing)) = db.buffered_batches_since(sent_lsn) {
                                        for mb in missing {
                                            sent_lsn = mb.lsn;
                                            write_wire_msg(&mut stream, &ReplicationMessage::WalBatch(mb)).await?;
                                        }
                                    } else {
                                        let (generation, snap_lsn, data) = db.take_snapshot().await?;
                                        let crc = crc32c::crc32c(&data);
                                        write_wire_msg(
                                            &mut stream,
                                            &ReplicationMessage::Snapshot {
                                                namespace: namespace.clone(),
                                                generation,
                                                lsn: snap_lsn,
                                                crc32c: crc,
                                                data,
                                            },
                                        )
                                        .await?;
                                        sent_lsn = snap_lsn;
                                    }
                                    continue;
                                }
                                sent_lsn = batch.lsn;
                                write_wire_msg(&mut stream, &ReplicationMessage::WalBatch(batch)).await?;
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                let (generation, snap_lsn, data) = db.take_snapshot().await?;
                                let crc = crc32c::crc32c(&data);
                                write_wire_msg(
                                    &mut stream,
                                    &ReplicationMessage::Snapshot {
                                        namespace: namespace.clone(),
                                        generation,
                                        lsn: snap_lsn,
                                        crc32c: crc,
                                        data,
                                    },
                                )
                                .await?;
                                sent_lsn = snap_lsn;
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
            Ok(())
        }
        other => {
            write_wire_msg(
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

/// Running replica-side mTLS WAL follower for one namespace.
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
    /// bootstrap (snapshot or catch-up) has succeeded.
    pub async fn start(
        primary_addr: SocketAddr,
        server_name: impl Into<String>,
        namespace: impl Into<String>,
        replica_engine: Arc<SqlEngine>,
        mtls: MtlsPemBundle,
    ) -> Result<Self, SqlError> {
        let server_name = server_name.into();
        let namespace = namespace.into();
        let client_cfg = mtls.build_client_config()?;
        let connector = TlsConnector::from(client_cfg);
        let sni = ServerName::try_from(server_name.clone())
            .map_err(|e| SqlError::Replication(format!("invalid TLS server name: {e}")))?;

        let db = replica_engine.get_or_open(&namespace)?;
        let tcp = TcpStream::connect(primary_addr).await?;
        let mut tls = connector
            .connect(sni, tcp)
            .await
            .map_err(|e| SqlError::Replication(format!("mTLS connect failed: {e}")))?;

        write_wire_msg(
            &mut tls,
            &ReplicationMessage::Hello {
                namespace: namespace.clone(),
                from_lsn: db.current_lsn(),
                from_generation: db.current_generation(),
            },
        )
        .await?;

        let (stop_tx, mut stop_rx) = watch::channel(false);
        let (ready_tx, ready_rx) = oneshot::channel::<Result<(), SqlError>>();
        let ns_clone = namespace.clone();

        let task = tokio::spawn(async move {
            let mut ready_tx = Some(ready_tx);
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    msg = read_wire_msg(&mut tls) => {
                        match msg {
                            Ok(ReplicationMessage::Snapshot { generation, lsn, crc32c, data, .. }) => {
                                let actual = crc32c::crc32c(&data);
                                if actual != crc32c {
                                    if let Some(tx) = ready_tx.take() {
                                        let _ = tx.send(Err(SqlError::Replication("snapshot CRC32C mismatch".into())));
                                    }
                                    break;
                                }
                                match db.apply_replica_snapshot(generation, lsn, &data) {
                                    Ok(()) => {
                                        let _ = write_wire_msg(&mut tls, &ReplicationMessage::Ack {
                                            namespace: ns_clone.clone(),
                                            applied_lsn: lsn,
                                        }).await;
                                        if let Some(tx) = ready_tx.take() {
                                            let _ = tx.send(Ok(()));
                                        }
                                    }
                                    Err(e) => {
                                        if let Some(tx) = ready_tx.take() {
                                            let _ = tx.send(Err(e));
                                        }
                                        break;
                                    }
                                }
                            }
                            Ok(ReplicationMessage::WalBatch(batch)) => {
                                match db.apply_replica_wal_batch(&batch) {
                                    Ok(applied) => {
                                        let _ = write_wire_msg(&mut tls, &ReplicationMessage::Ack {
                                            namespace: ns_clone.clone(),
                                            applied_lsn: applied,
                                        }).await;
                                        if let Some(tx) = ready_tx.take() {
                                            let _ = tx.send(Ok(()));
                                        }
                                    }
                                    Err(e) => {
                                        tracing::warn!(target: "mosetta_sql", error = %e, "replica WAL apply error");
                                        if let Some(tx) = ready_tx.take() {
                                            let _ = tx.send(Err(e));
                                        }
                                        break;
                                    }
                                }
                            }
                            Ok(ReplicationMessage::Error { message }) => {
                                if let Some(tx) = ready_tx.take() {
                                    let _ = tx.send(Err(SqlError::Replication(message)));
                                }
                                break;
                            }
                            Ok(_) => {}
                            Err(e) => {
                                if let Some(tx) = ready_tx.take() {
                                    let _ = tx.send(Err(e));
                                }
                                break;
                            }
                        }
                    }
                }
            }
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

    /// Perform a managed zero-data-loss handoff:
    /// 1. Send `FreezeRequest` over mTLS to the old primary -> obtains `(old_gen, final_lsn)`.
    /// 2. Wait on the replica until `applied_lsn >= final_lsn`.
    /// 3. Stop following the old primary.
    /// 4. Promote the replica database to a live read-write primary (`generation = old_gen + 1`).
    pub async fn handoff_to_primary(mut self, catchup_timeout: Duration) -> Result<(u64, u64), SqlError> {
        // 1. Freeze primary over a dedicated mTLS control connection
        let client_cfg = self.mtls.build_client_config()?;
        let connector = TlsConnector::from(client_cfg);
        let sni = ServerName::try_from(self.server_name.clone())
            .map_err(|e| SqlError::Replication(format!("invalid TLS server name: {e}")))?;
        let tcp = TcpStream::connect(self.primary_addr).await?;
        let mut ctrl = connector
            .connect(sni, tcp)
            .await
            .map_err(|e| SqlError::Replication(format!("mTLS handoff connect failed: {e}")))?;

        write_wire_msg(
            &mut ctrl,
            &ReplicationMessage::FreezeRequest {
                namespace: self.namespace.clone(),
            },
        )
        .await?;

        let final_lsn = match read_wire_msg(&mut ctrl).await? {
            ReplicationMessage::FreezeResponse { final_lsn, .. } => final_lsn,
            ReplicationMessage::Error { message } => return Err(SqlError::Replication(message)),
            other => {
                return Err(SqlError::Replication(format!(
                    "unexpected handoff freeze response: {other:?}"
                )));
            }
        };

        // 2. Wait for replica to apply up to final_lsn
        let db = self.replica_engine.get_or_open(&self.namespace)?;
        db.wait_for_lsn(final_lsn, catchup_timeout).await?;

        // 3. Stop follower loop
        self.stop().await;

        // 4. Promote replica to read-write Primary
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
