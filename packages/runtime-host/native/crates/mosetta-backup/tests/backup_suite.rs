use bytes::Bytes;
use futures::StreamExt;
use mosetta_backup::{
    BackupConfig, BackupError, BackupScheduler, BackupSchedulerConfig, BackupService, BackupSource,
    BackupStore, BoxByteStream, BoxFuture, CronSchedule, EncryptionKey, FsBackupStore,
    S3AddressingStyle, S3BackupConfig, S3BackupStore, ScheduledRunOutcome,
    verify_sqlite_integrity_ok,
};
use mosetta_sql::{PreparedSql, QueryPriority, SqlEngine, SqlEngineConfig, SqlValue, SyncMode};
use mosetta_storage::{
    ObjectStore, ObjectStoreConfig, PutOptions, ReadOptions, S3Credentials, S3Gateway,
    S3GatewayConfig, S3RequestHead, S3ResponseBody, SqlMutableObjects, StorageLayout,
    WriteMutableObject, bytes_to_hex,
};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, watch};

/// Deterministic constant-RAM streaming pattern generator for testing > 16 MiB objects.
struct PatternStream {
    remaining: usize,
    offset: usize,
    seed: usize,
}

impl PatternStream {
    fn new(total_bytes: usize, seed: usize) -> Self {
        Self {
            remaining: total_bytes,
            offset: 0,
            seed,
        }
    }

    fn expected_sha256(total_bytes: usize, seed: usize) -> String {
        let mut hasher = Sha256::new();
        let mut chunk = vec![0u8; 64 * 1024];
        let mut offset = 0usize;
        while offset < total_bytes {
            let n = (total_bytes - offset).min(chunk.len());
            for (i, b) in chunk[..n].iter_mut().enumerate() {
                *b = (((offset + i) * 31 + seed * 13 + 7) & 0xff) as u8;
            }
            hasher.update(&chunk[..n]);
            offset += n;
        }
        bytes_to_hex(&hasher.finalize())
    }
}

impl AsyncRead for PatternStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        if self.remaining == 0 {
            return Poll::Ready(Ok(()));
        }
        let n = self.remaining.min(buf.remaining()).min(64 * 1024);
        let dst = buf.initialize_unfilled_to(n);
        for (i, byte) in dst.iter_mut().enumerate() {
            *byte = (((self.offset + i) * 31 + self.seed * 13 + 7) & 0xff) as u8;
        }
        self.offset += n;
        self.remaining -= n;
        buf.advance(n);
        Poll::Ready(Ok(()))
    }
}

/// Real local HTTP/1.1 S3 server backed by `mosetta-storage::S3Gateway` (enforcing real AWS SigV4!).
struct LocalSigV4S3Server {
    addr: SocketAddr,
    backing_store: Arc<ObjectStore>,
    blob_put_count: Arc<AtomicU64>,
    total_requests: Arc<AtomicU64>,
    shutdown_tx: Option<watch::Sender<bool>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl LocalSigV4S3Server {
    async fn start(
        root: &std::path::Path,
        creds: S3Credentials,
        region: &str,
    ) -> Self {
        let backing_store = ObjectStore::open(
            ObjectStoreConfig::new(root).with_layout(StorageLayout::Path),
        )
        .unwrap();
        let mut gw_cfg = S3GatewayConfig::new(creds);
        gw_cfg.region = region.to_string();
        let gateway = Arc::new(S3Gateway::new(backing_store.clone(), gw_cfg));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let blob_put_count = Arc::new(AtomicU64::new(0));
        let total_requests = Arc::new(AtomicU64::new(0));
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        let bpc = blob_put_count.clone();
        let trc = total_requests.clone();
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { continue };
                        let gw = gateway.clone();
                        let bpc = bpc.clone();
                        let trc = trc.clone();
                        tokio::spawn(async move {
                            let _ = handle_http_conn(stream, addr, gw, bpc, trc).await;
                        });
                    }
                }
            }
        });

        Self {
            addr,
            backing_store,
            blob_put_count,
            total_requests,
            shutdown_tx: Some(shutdown_tx),
            task: Some(task),
        }
    }

    fn endpoint(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn blob_puts(&self) -> u64 {
        self.blob_put_count.load(Ordering::SeqCst)
    }

    fn total_requests(&self) -> u64 {
        self.total_requests.load(Ordering::SeqCst)
    }

    async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

async fn handle_http_conn(
    stream: TcpStream,
    addr: SocketAddr,
    gateway: Arc<S3Gateway>,
    blob_put_count: Arc<AtomicU64>,
    total_requests: Arc<AtomicU64>,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    loop {
        let mut req_line = String::new();
        let n = reader.read_line(&mut req_line).await?;
        if n == 0 {
            break;
        }
        let line = req_line.trim_end_matches(&['\r', '\n'][..]);
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 2 {
            break;
        }
        let method = parts[0].to_string();
        let target = parts[1].to_string();

        let mut headers: Vec<(String, String)> = Vec::new();
        let mut content_length: u64 = 0;
        let mut host = addr.to_string();
        loop {
            let mut hline = String::new();
            let hn = reader.read_line(&mut hline).await?;
            if hn == 0 {
                return Ok(());
            }
            let trimmed = hline.trim_end_matches(&['\r', '\n'][..]);
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let k_trim = k.trim().to_string();
                let v_trim = v.trim().to_string();
                if k_trim.eq_ignore_ascii_case("content-length") {
                    content_length = v_trim.parse().unwrap_or(0);
                }
                if k_trim.eq_ignore_ascii_case("host") {
                    host = v_trim.clone();
                }
                headers.push((k_trim, v_trim));
            }
        }

        total_requests.fetch_add(1, Ordering::SeqCst);
        if method.eq_ignore_ascii_case("PUT") && target.contains("/blobs/") {
            blob_put_count.fetch_add(1, Ordering::SeqCst);
        }

        let full_url = format!("http://{host}{target}");
        let req_head = S3RequestHead {
            method: method.clone(),
            url: full_url,
            headers,
            external_presigned_only: false,
        };

        // Stream request body directly into S3Gateway without buffering large payloads in RAM!
        let mut limited_body = (&mut reader).take(content_length);
        let resp = gateway
            .handle(req_head, &mut limited_body, SystemTime::now())
            .await;
        // Drain any unread request body bytes (e.g. if SigV4 rejected early with 403)
        if limited_body.limit() > 0 {
            let mut sink = tokio::io::sink();
            let _ = tokio::io::copy(&mut limited_body, &mut sink).await;
        }

        let stream_ref = reader.get_mut();
        let reason = match resp.status {
            200 => "OK",
            204 => "No Content",
            206 => "Partial Content",
            304 => "Not Modified",
            400 => "Bad Request",
            403 => "Forbidden",
            404 => "Not Found",
            412 => "Precondition Failed",
            _ => "Error",
        };

        let mut header_block = format!("HTTP/1.1 {} {reason}\r\n", resp.status);
        let mut has_cl = false;
        for (k, v) in &resp.headers {
            if k.eq_ignore_ascii_case("content-length") {
                has_cl = true;
            }
            header_block.push_str(&format!("{k}: {v}\r\n"));
        }
        match resp.body {
            S3ResponseBody::Empty => {
                if !has_cl && resp.status != 204 && !method.eq_ignore_ascii_case("HEAD") {
                    header_block.push_str("content-length: 0\r\n");
                }
                header_block.push_str("connection: keep-alive\r\n\r\n");
                stream_ref.write_all(header_block.as_bytes()).await?;
            }
            S3ResponseBody::Bytes(b) => {
                if !has_cl {
                    header_block.push_str(&format!("content-length: {}\r\n", b.len()));
                }
                header_block.push_str("connection: keep-alive\r\n\r\n");
                stream_ref.write_all(header_block.as_bytes()).await?;
                stream_ref.write_all(&b).await?;
            }
            S3ResponseBody::Stream(obj) => {
                if !has_cl {
                    header_block.push_str(&format!("content-length: {}\r\n", obj.content_length));
                }
                header_block.push_str("connection: keep-alive\r\n\r\n");
                stream_ref.write_all(header_block.as_bytes()).await?;
                if let Some(mut body_rdr) = obj.into_reader() {
                    tokio::io::copy(&mut body_rdr, stream_ref).await?;
                }
            }
        }
        stream_ref.flush().await?;
    }
    Ok(())
}

#[tokio::test]
async fn full_e2e_backup_verify_restore_wal_delta_tamper_and_prune_over_sigv4_s3() {
    let tmp = TempDir::new().unwrap();
    let s3_dir = tmp.path().join("mock-s3");
    let src_sql_dir = tmp.path().join("src-sql");
    let src_storage_dir = tmp.path().join("src-storage");

    let creds = S3Credentials {
        access_key_id: "AKIA_MOSETTA_TEST".into(),
        secret_access_key: "super-secret-backup-key-do-not-log".into(),
    };
    let s3_server = LocalSigV4S3Server::start(&s3_dir, creds.clone(), "auto").await;

    // 1. Verify SigV4 enforcement on the wire: wrong credentials must fail with HTTP 403!
    let bad_s3 = S3BackupStore::new(
        S3BackupConfig::new(
            s3_server.endpoint(),
            "dr-backups",
            "AKIA_MOSETTA_TEST",
            "wrong-secret-key",
        )
        .with_prefix("vps-node-1"),
    )
    .unwrap();
    let auth_err = bad_s3.list_prefix("vps-node-1/").await.unwrap_err();
    match auth_err {
        BackupError::S3Http { status, .. } => assert_eq!(status, 403),
        other => panic!("expected 403 SigV4 rejection, got: {other:?}"),
    }

    // 2. Populate live `mosetta-sql` (`registry`, `app_shop`, `pal_blog99` + `vps_mutable_objects`)
    let sql = SqlEngine::open_primary(
        SqlEngineConfig::new(&src_sql_dir)
            .with_sync_mode(SyncMode::Full)
            .with_wal_capture(true),
    )
    .unwrap();
    sql.set_incremental_backup_enabled(true);

    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "CREATE TABLE tenants (id TEXT PRIMARY KEY, plan TEXT NOT NULL);
             INSERT INTO tenants VALUES ('t1', 'pro'), ('t2', 'enterprise');",
            vec![],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();

    let mutable = SqlMutableObjects::new(sql.clone(), "registry");
    mutable
        .write(
            "code",
            "release/current.json",
            WriteMutableObject {
                body: Some(br#"{"release":"r1","active":true}"#.to_vec()),
                content_type: Some("application/json".into()),
                if_none_match: Some("*".into()),
                ..WriteMutableObject::default()
            },
        )
        .await
        .unwrap()
        .expect("initial mutable object write must succeed");

    sql.query_prepared(
        "app_shop",
        PreparedSql::new(
            "CREATE TABLE orders (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, amount INTEGER NOT NULL);
             INSERT INTO orders VALUES (1, 'widget-a', 100), (2, 'widget-b', 250);",
            vec![],
        ),
        QueryPriority::Normal,
    )
    .await
    .unwrap();

    sql.query_prepared(
        "pal_blog99",
        PreparedSql::new(
            "CREATE TABLE posts (id INTEGER PRIMARY KEY, slug TEXT NOT NULL);
             INSERT INTO posts VALUES (1, 'hello-mosetta'), (2, 'native-dr-backup');",
            vec![],
        ),
        QueryPriority::Normal,
    )
    .await
    .unwrap();

    // 3. Populate live `mosetta-storage` (`digest:v1` + streaming > 16 MiB file + metadata)
    let storage = ObjectStore::open(
        ObjectStoreConfig::new(&src_storage_dir).with_layout(StorageLayout::Digest),
    )
    .unwrap();

    let large_size = 18 * 1024 * 1024usize; // > 16 MiB streamed!
    let large_expected_sha = PatternStream::expected_sha256(large_size, 42);
    let mut large_meta = BTreeMap::new();
    large_meta.insert("x-amz-meta-owner".into(), "project-shop".into());
    storage
        .put_stream(
            "media",
            "assets/large-video-18mb.bin",
            PatternStream::new(large_size, 42),
            PutOptions {
                content_type: Some("application/octet-stream".into()),
                cache_control: Some("public, max-age=31536000, immutable".into()),
                content_length: Some(large_size as u64),
                metadata: large_meta.clone(),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();

    storage
        .put_bytes(
            "code",
            "bundles/app-v1.mjs",
            b"export default { fetch() { return new Response('ok'); } };",
            PutOptions {
                content_type: Some("text/javascript".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();

    storage
        .put_bytes(
            "media",
            "temp/only-in-snap1.bin",
            b"ephemeral payload that will be pruned after snap2",
            PutOptions {
                content_type: Some("application/octet-stream".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();

    // 4. Configure BackupService over real SigV4 S3 with AES-256-GCM encryption
    let enc_key = EncryptionKey::generate_random().unwrap();
    let s3_store: Arc<dyn BackupStore> = Arc::new(
        S3BackupStore::new(
            S3BackupConfig::new(
                s3_server.endpoint(),
                "dr-backups",
                &creds.access_key_id,
                &creds.secret_access_key,
            )
            .with_prefix("vps-prod"),
        )
        .unwrap(),
    );
    let service = BackupService::new(
        s3_store.clone(),
        BackupConfig::new("vps-eu-1")
            .with_prefix("vps-prod")
            .with_encryption_key(enc_key.clone()),
    );
    let source = BackupSource::live(sql.clone(), storage.clone());

    // 5. Launch concurrent background writer into `mosetta-sql` DURING Snapshot #1
    let writer_stop = Arc::new(AtomicBool::new(false));
    let writer_commits = Arc::new(AtomicU64::new(0));
    let bg_sql = sql.clone();
    let bg_stop = writer_stop.clone();
    let bg_commits = writer_commits.clone();
    let bg_writer = tokio::spawn(async move {
        let mut next_id = 100i64;
        while !bg_stop.load(Ordering::Relaxed) {
            bg_sql
                .query_prepared(
                    "app_shop",
                    PreparedSql::new(
                        "INSERT INTO orders VALUES (?, ?, ?)",
                        vec![
                            SqlValue::Integer(next_id),
                            SqlValue::Text(format!("live-{next_id}")),
                            SqlValue::Integer(next_id * 10),
                        ],
                    ),
                    QueryPriority::Normal,
                )
                .await
                .unwrap();
            bg_commits.fetch_add(1, Ordering::Relaxed);
            next_id += 1;
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        next_id
    });

    // Wait a moment so background writes are actively flowing when backup begins
    tokio::time::sleep(Duration::from_millis(15)).await;

    // Take Snapshot #1 under active concurrent writes!
    let snap1 = service.backup(&source).await.unwrap();
    assert!(snap1.encrypted);
    assert_eq!(snap1.databases_backed_up, 3);
    assert_eq!(snap1.objects_total, 3);
    assert_eq!(snap1.objects_uploaded, 3);
    assert_eq!(snap1.objects_skipped, 0);
    assert_eq!(s3_server.blob_puts(), 3);

    // Stop concurrent writer cleanly and confirm it kept committing during backup
    writer_stop.store(true, Ordering::Relaxed);
    let _next_id_after_bg = bg_writer.await.unwrap();
    assert!(
        writer_commits.load(Ordering::Relaxed) >= 3,
        "concurrent background writes must proceed without being blocked by online backup"
    );

    // Plant an incomplete/uncommitted snapshot (no `manifest.json`) with a future timestamp and
    // verify `latest` ignores it!
    s3_store
        .put_bytes(
            "vps-prod/snapshots/20991231T235959999Z-partial/databases/registry.sqlite.gz.enc",
            b"incomplete-upload".to_vec(),
            "application/octet-stream",
        )
        .await
        .unwrap();
    assert_eq!(
        service.resolve_snapshot_id("latest").await.unwrap(),
        snap1.snapshot_id
    );

    let v1 = service.verify(&snap1.snapshot_id).await.unwrap();
    assert_eq!(v1.databases_verified, 3);
    assert_eq!(v1.blobs_verified, 3);
    assert!(v1.total_bytes_verified >= large_size as u64);

    // 6. Snapshot #2: delete `only-in-snap1.bin`, add 1 new small object; unchanged 18 MiB + bundle MUST be deduplicated!
    storage
        .delete("media", "temp/only-in-snap1.bin")
        .await
        .unwrap();
    storage
        .put_bytes(
            "media",
            "docs/new-in-snap2.txt",
            b"brand new file added in snapshot 2",
            PutOptions {
                content_type: Some("text/plain".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();

    // Ensure distinct timestamp ordering for snap2
    tokio::time::sleep(Duration::from_millis(5)).await;
    let puts_before_snap2 = s3_server.blob_puts();
    let snap2 = service.backup(&source).await.unwrap();
    assert_ne!(snap2.snapshot_id, snap1.snapshot_id);
    assert_eq!(snap2.objects_total, 3);
    assert_eq!(
        snap2.objects_uploaded, 1,
        "only the 1 new file must be uploaded in snap2"
    );
    assert_eq!(
        snap2.objects_skipped, 2,
        "the 18 MiB file and app-v1.mjs bundle must be deduplicated"
    );
    assert_eq!(
        s3_server.blob_puts() - puts_before_snap2,
        1,
        "HTTP wire check: exactly 1 blob PUT should hit S3 in snap2"
    );

    // 7. Write post-Snapshot #2 rows and capture incremental WAL delta segments!
    sql.query_prepared(
        "app_shop",
        PreparedSql::new(
            "INSERT INTO orders VALUES (9001, 'post-snap2-wal-1', 777), (9002, 'post-snap2-wal-2', 888)",
            vec![],
        ),
        QueryPriority::Normal,
    )
    .await
    .unwrap();
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "INSERT INTO tenants VALUES ('t3-wal', 'scale')",
            vec![],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
    mutable
        .write(
            "code",
            "release/current.json",
            WriteMutableObject {
                body: Some(br#"{"release":"r2-after-wal","active":true}"#.to_vec()),
                content_type: Some("application/json".into()),
                if_match: Some("*".into()),
                ..WriteMutableObject::default()
            },
        )
        .await
        .unwrap()
        .expect("mutable update after snap2 must succeed");

    let wal_report = service.backup_wal_delta("latest", &sql).await.unwrap();
    assert_eq!(wal_report.snapshot_id, snap2.snapshot_id);
    assert!(wal_report.segments_uploaded >= 2);
    assert!(wal_report.batches_uploaded >= 2);

    // Verify snapshot #2 INCLUDING WAL segments!
    let v2 = service.verify("latest").await.unwrap();
    assert_eq!(v2.snapshot_id, snap2.snapshot_id);
    assert_eq!(v2.databases_verified, 3);
    assert!(v2.wal_segments_verified >= 2);
    assert_eq!(v2.blobs_verified, 3);

    // 8. Wrong key & missing key tests (fail-closed!)
    let wrong_key_svc = BackupService::new(
        s3_store.clone(),
        BackupConfig::new("vps-eu-1")
            .with_prefix("vps-prod")
            .with_encryption_key(EncryptionKey::generate_random().unwrap()),
    );
    let err_wrong_verify = wrong_key_svc.verify("latest").await.unwrap_err();
    assert!(
        matches!(err_wrong_verify, BackupError::Decryption(_)),
        "wrong key verify must fail with Decryption, got {err_wrong_verify:?}"
    );
    let bad_restore_sql = tmp.path().join("bad-restore-sql");
    let bad_restore_storage = tmp.path().join("bad-restore-storage");
    let err_wrong_restore = wrong_key_svc
        .restore("latest", &bad_restore_sql, &bad_restore_storage)
        .await
        .unwrap_err();
    assert!(
        matches!(err_wrong_restore, BackupError::Decryption(_)),
        "wrong key restore must fail with Decryption, got {err_wrong_restore:?}"
    );

    let no_key_svc = BackupService::new(
        s3_store.clone(),
        BackupConfig::new("vps-eu-1").with_prefix("vps-prod"),
    );
    assert!(matches!(
        no_key_svc.verify("latest").await.unwrap_err(),
        BackupError::MissingEncryptionKey
    ));

    // 9. Tamper tests: flip 1 byte in (a) stored 18 MiB blob and (b) stored DB file -> verify & restore MUST fail closed!
    let manifest2 = service.load_manifest(&snap2.snapshot_id).await.unwrap();
    let large_obj_entry = manifest2
        .objects
        .iter()
        .find(|o| o.key == "assets/large-video-18mb.bin")
        .unwrap();
    let blob_disk_path = s3_server
        .backing_store
        .root()
        .join("dr-backups")
        .join(&large_obj_entry.blob_key);
    flip_one_byte(&blob_disk_path, 4096);
    assert!(
        service.verify("latest").await.is_err(),
        "1-byte tampered blob MUST fail verify"
    );
    let tamper_sql = tmp.path().join("tamper-sql-1");
    let tamper_st = tmp.path().join("tamper-st-1");
    assert!(
        service.restore("latest", &tamper_sql, &tamper_st).await.is_err(),
        "1-byte tampered blob MUST fail restore"
    );
    // Flip back to restore valid state
    flip_one_byte(&blob_disk_path, 4096);

    let shop_db_entry = manifest2
        .databases
        .iter()
        .find(|d| d.namespace == "app_shop")
        .unwrap();
    let db_disk_path = s3_server
        .backing_store
        .root()
        .join("dr-backups")
        .join(&shop_db_entry.artifact_key);
    flip_one_byte(&db_disk_path, 40);
    assert!(
        service.verify("latest").await.is_err(),
        "1-byte tampered DB artifact MUST fail verify"
    );
    let tamper_sql2 = tmp.path().join("tamper-sql-2");
    let tamper_st2 = tmp.path().join("tamper-st-2");
    assert!(
        service.restore("latest", &tamper_sql2, &tamper_st2).await.is_err(),
        "1-byte tampered DB artifact MUST fail restore"
    );
    flip_one_byte(&db_disk_path, 40);

    // 10. Clean restore into empty directories and verify 1:1 parity!
    let restored_sql_dir = tmp.path().join("restored-sql");
    let restored_storage_dir = tmp.path().join("restored-storage");
    let restore_report = service
        .restore("latest", &restored_sql_dir, &restored_storage_dir)
        .await
        .unwrap();
    assert_eq!(restore_report.snapshot_id, snap2.snapshot_id);
    assert_eq!(restore_report.databases_restored, 3);
    assert!(restore_report.wal_segments_applied >= 2);
    assert_eq!(restore_report.objects_restored, 3);

    // Refuse restoring over a non-empty directory
    assert!(matches!(
        service
            .restore("latest", &restored_sql_dir, &restored_storage_dir)
            .await
            .unwrap_err(),
        BackupError::NonEmptyTarget(_)
    ));

    // Verify PRAGMA integrity_check === "ok" on every restored DB + 1:1 row parity (including WAL delta rows!)
    for ns in ["registry", "app_shop", "pal_blog99"] {
        verify_sqlite_integrity_ok(&restored_sql_dir.join(format!("{ns}.sqlite"))).unwrap();
    }
    let restored_sql = SqlEngine::open_primary(SqlEngineConfig::new(&restored_sql_dir)).unwrap();
    let src_orders = sql
        .query_prepared(
            "app_shop",
            PreparedSql::new("SELECT id, sku, amount FROM orders ORDER BY id", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    let dst_orders = restored_sql
        .query_prepared(
            "app_shop",
            PreparedSql::new("SELECT id, sku, amount FROM orders ORDER BY id", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(src_orders.rows, dst_orders.rows);
    assert!(
        dst_orders
            .rows
            .iter()
            .any(|r| r[0] == SqlValue::Integer(9001) && r[1] == SqlValue::Text("post-snap2-wal-1".into())),
        "WAL delta rows committed after snap2 MUST be present after restore"
    );

    let dst_tenants = restored_sql
        .query_prepared(
            "registry",
            PreparedSql::new("SELECT id, plan FROM tenants ORDER BY id", vec![]),
            QueryPriority::High,
        )
        .await
        .unwrap();
    assert_eq!(dst_tenants.rows.len(), 3);
    assert_eq!(dst_tenants.rows[2][0], SqlValue::Text("t3-wal".into()));

    let restored_mutable = SqlMutableObjects::new(restored_sql.clone(), "registry");
    let rel = restored_mutable
        .read("code", "release/current.json")
        .await
        .unwrap()
        .expect("vps_mutable_objects row must be restored");
    assert_eq!(
        rel.body.as_deref(),
        Some(&br#"{"release":"r2-after-wal","active":true}"#[..])
    );

    let dst_posts = restored_sql
        .query_prepared(
            "pal_blog99",
            PreparedSql::new("SELECT id, slug FROM posts ORDER BY id", vec![]),
            QueryPriority::Normal,
        )
        .await
        .unwrap();
    assert_eq!(dst_posts.rows.len(), 2);

    // Verify restored `mosetta-storage` reads objects natively (including 18 MiB SHA-256 1:1!)
    let restored_storage = ObjectStore::open(
        ObjectStoreConfig::new(&restored_storage_dir).with_layout(StorageLayout::Digest),
    )
    .unwrap();
    assert_eq!(restored_storage.origin().unwrap(), "digest:v1");
    let stream_18mb = restored_storage
        .get_stream("media", "assets/large-video-18mb.bin", ReadOptions::default())
        .await
        .unwrap();
    assert_eq!(stream_18mb.meta.size, large_size as u64);
    assert_eq!(stream_18mb.meta.metadata, large_meta);
    assert_eq!(
        stream_18mb.meta.cache_control,
        "public, max-age=31536000, immutable"
    );
    let mut rdr = stream_18mb.into_reader().unwrap();
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut read_total = 0usize;
    loop {
        let n = rdr.read(&mut buf).await.unwrap();
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        read_total += n;
    }
    assert_eq!(read_total, large_size);
    assert_eq!(bytes_to_hex(&hasher.finalize()), large_expected_sha);

    let restored_txt = restored_storage
        .get_stream("media", "docs/new-in-snap2.txt", ReadOptions::default())
        .await
        .unwrap()
        .collect_bytes()
        .await
        .unwrap();
    assert_eq!(restored_txt, b"brand new file added in snapshot 2");

    // 11. Prune (`keep_snapshots = 1`): deletes Snapshot #1 + orphan blob, leaves Snapshot #2 100% intact!
    let prune_report = service.prune(1).await.unwrap();
    assert_eq!(prune_report.snapshots_kept, 1);
    assert_eq!(prune_report.snapshots_deleted, 1);
    assert!(prune_report.snapshot_objects_deleted >= 4);
    assert_eq!(
        prune_report.orphan_blobs_deleted, 1,
        "exact orphan blob from deleted temp/only-in-snap1.bin must be collected"
    );

    assert_eq!(service.list_snapshots().await.unwrap(), vec![snap2.snapshot_id.clone()]);
    service.verify("latest").await.unwrap();

    let post_prune_sql = tmp.path().join("post-prune-sql");
    let post_prune_storage = tmp.path().join("post-prune-storage");
    let post_prune_restore = service
        .restore("latest", &post_prune_sql, &post_prune_storage)
        .await
        .unwrap();
    assert_eq!(post_prune_restore.databases_restored, 3);
    assert_eq!(post_prune_restore.objects_restored, 3);
    assert!(s3_server.total_requests() > 10);

    restored_sql.shutdown();
    sql.shutdown();
    s3_server.shutdown().await;
}

#[tokio::test]
async fn empty_object_encryption_and_unencrypted_head_dedup_roundtrip() {
    let tmp = TempDir::new().unwrap();
    let src_sql_dir = tmp.path().join("sql");
    let src_storage_dir = tmp.path().join("storage");
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(&src_sql_dir)).unwrap();
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (42);",
            vec![],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();
    let storage = ObjectStore::open(
        ObjectStoreConfig::new(&src_storage_dir).with_layout(StorageLayout::Path),
    )
    .unwrap();
    // 0-byte empty file + regular file
    storage
        .put_bytes("media", "empty.bin", b"", PutOptions::default())
        .await
        .unwrap();
    storage
        .put_bytes("media", "hello.txt", b"hello mosetta", PutOptions::default())
        .await
        .unwrap();

    // 1. Encrypted backup with 0-byte object
    let fs_enc: Arc<dyn BackupStore> =
        Arc::new(FsBackupStore::open(tmp.path().join("bucket-enc")).unwrap());
    let key = EncryptionKey::generate_random().unwrap();
    let enc_svc = BackupService::new(
        fs_enc,
        BackupConfig::new("edge-node").with_encryption_key(key),
    );
    let source = BackupSource::live(sql.clone(), storage.clone());
    let b_enc = enc_svc.backup(&source).await.unwrap();
    assert_eq!(b_enc.objects_uploaded, 2);
    enc_svc.verify("latest").await.unwrap();
    let r_sql = tmp.path().join("restored-enc-sql");
    let r_st = tmp.path().join("restored-enc-storage");
    enc_svc.restore("latest", &r_sql, &r_st).await.unwrap();
    let r_store =
        ObjectStore::open(ObjectStoreConfig::new(&r_st).with_layout(StorageLayout::Path)).unwrap();
    let empty_bytes = r_store
        .get_stream("media", "empty.bin", ReadOptions::default())
        .await
        .unwrap()
        .collect_bytes()
        .await
        .unwrap();
    assert!(empty_bytes.is_empty());

    // 2. Unencrypted mode: delete manifest so previous manifest is absent, verify `HeadObject` dedups blobs!
    let fs_plain: Arc<dyn BackupStore> =
        Arc::new(FsBackupStore::open(tmp.path().join("bucket-plain")).unwrap());
    let plain_svc = BackupService::new(fs_plain.clone(), BackupConfig::new("plain-node"));
    let p1 = plain_svc.backup(&source).await.unwrap();
    assert_eq!(p1.objects_uploaded, 2);
    // Remove manifest.json so Snapshot #2 has no prior manifest and must dedup via `head()`
    fs_plain.delete(&p1.manifest_key).await.unwrap();
    let p2 = plain_svc.backup(&source).await.unwrap();
    assert_eq!(p2.objects_uploaded, 0);
    assert_eq!(p2.objects_skipped, 2);
    plain_svc.verify("latest").await.unwrap();

    sql.shutdown();
}

fn flip_one_byte(path: &std::path::Path, offset: usize) {
    let mut data = std::fs::read(path).unwrap();
    let idx = offset.min(data.len().saturating_sub(1));
    data[idx] ^= 0x01;
    std::fs::write(path, data).unwrap();
}

/// Wrapper BackupStore that pauses on the first `manifest.json` write so tests can assert singleflight.
struct GatedBackupStore {
    inner: Arc<FsBackupStore>,
    gate_armed: AtomicBool,
    entered: Arc<Notify>,
    release: Arc<Notify>,
    concurrent_puts: AtomicUsize,
    max_concurrent_puts: AtomicUsize,
}

impl BackupStore for GatedBackupStore {
    fn put_bytes<'a>(
        &'a self,
        key: &'a str,
        data: Vec<u8>,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), BackupError>> {
        Box::pin(async move {
            let cur = self.concurrent_puts.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_concurrent_puts.fetch_max(cur, Ordering::SeqCst);
            if key.ends_with("/manifest.json") && self.gate_armed.swap(false, Ordering::SeqCst) {
                self.entered.notify_one();
                self.release.notified().await;
            }
            let res = self.inner.put_bytes(key, data, content_type).await;
            self.concurrent_puts.fetch_sub(1, Ordering::SeqCst);
            res
        })
    }

    fn put_stream<'a>(
        &'a self,
        key: &'a str,
        content_length: u64,
        content_type: &'a str,
        stream: BoxByteStream,
    ) -> BoxFuture<'a, Result<(), BackupError>> {
        self.inner.put_stream(key, content_length, content_type, stream)
    }

    fn get_bytes<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<Vec<u8>>, BackupError>> {
        self.inner.get_bytes(key)
    }

    fn get_stream<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<BoxByteStream>, BackupError>> {
        self.inner.get_stream(key)
    }

    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, BackupError>> {
        self.inner.head(key)
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), BackupError>> {
        self.inner.delete(key)
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, BackupError>> {
        self.inner.list_prefix(prefix)
    }
}

#[tokio::test]
async fn scheduler_singleflight_primary_gating_and_graceful_shutdown() {
    let tmp = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(tmp.path().join("sql"))).unwrap();
    sql.query_prepared(
        "registry",
        PreparedSql::new("CREATE TABLE k (id INTEGER PRIMARY KEY); INSERT INTO k VALUES (1);", vec![]),
        QueryPriority::High,
    )
    .await
    .unwrap();
    let storage = ObjectStore::open(ObjectStoreConfig::new(tmp.path().join("storage"))).unwrap();
    storage
        .put_bytes("code", "a.txt", b"hello", PutOptions::default())
        .await
        .unwrap();

    let fs_inner = Arc::new(FsBackupStore::open(tmp.path().join("backup-bucket")).unwrap());
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let gated = Arc::new(GatedBackupStore {
        inner: fs_inner,
        gate_armed: AtomicBool::new(true),
        entered: entered.clone(),
        release: release.clone(),
        concurrent_puts: AtomicUsize::new(0),
        max_concurrent_puts: AtomicUsize::new(0),
    });

    let service = Arc::new(BackupService::new(
        gated.clone(),
        BackupConfig::new("sched-node"),
    ));
    let source = Arc::new(BackupSource::live(sql.clone(), storage.clone()));

    // 1. Start scheduler with `is_primary = false` (replica mode) -> MUST skip all runs!
    let is_primary = Arc::new(AtomicBool::new(false));
    let is_primary_cb = is_primary.clone();
    let scheduler = BackupScheduler::start(
        service.clone(),
        source.clone(),
        BackupSchedulerConfig::every(Duration::from_millis(25)).with_run_immediately(true),
        move || is_primary_cb.load(Ordering::SeqCst),
    );

    tokio::time::sleep(Duration::from_millis(80)).await;
    let m_replica = scheduler.metrics();
    assert_eq!(m_replica.runs_started, 0);
    assert!(m_replica.skipped_not_primary >= 2);
    assert_eq!(
        scheduler.trigger_once().await.unwrap(),
        ScheduledRunOutcome::SkippedNotPrimary
    );

    // 2. Promote to primary -> first backup enters gated `manifest.json` write, concurrent ticks/calls MUST be skipped via singleflight!
    is_primary.store(true, Ordering::SeqCst);
    entered.notified().await;

    // Trigger explicitly while first run is blocked in flight -> MUST return SkippedInFlight!
    let second_outcome = scheduler.trigger_once().await.unwrap();
    assert_eq!(second_outcome, ScheduledRunOutcome::SkippedInFlight);
    tokio::time::sleep(Duration::from_millis(60)).await;

    // Release gated run
    release.notify_one();
    tokio::time::sleep(Duration::from_millis(60)).await;

    // 3. Graceful shutdown stops loop cleanly and waits for any in-flight run
    tokio::time::timeout(Duration::from_secs(3), scheduler.shutdown())
        .await
        .expect("scheduler shutdown must complete promptly");

    let m_final = scheduler.metrics();
    assert!(m_final.runs_succeeded >= 1);
    assert_eq!(m_final.runs_failed, 0);
    assert!(m_final.skipped_in_flight >= 1);
    assert!(m_final.last_snapshot_id.is_some());
    assert_eq!(gated.max_concurrent_puts.load(Ordering::SeqCst), 1);

    // Verify cron parser sanity (2026-12-27T03:30:00Z is Sunday = 0)
    let cron = CronSchedule::parse("30 3 * * 0").unwrap();
    // 2026-12-27 03:30:00 UTC = 1798342200
    assert!(cron.matches_unix_secs(1_798_342_200));
    assert!(!cron.matches_unix_secs(1_798_342_260)); // 03:31

    sql.shutdown();
}

#[tokio::test]
async fn secret_redaction_key_parsing_and_vhost_addressing() {
    let secret_hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let key = EncryptionKey::from_encoded(secret_hex).unwrap();
    let dbg_key = format!("{key:?}");
    assert!(dbg_key.contains("REDACTED"));
    assert!(!dbg_key.contains("01234567"));

    // Reject weak/short key (fail-closed)
    assert!(EncryptionKey::from_encoded("short-key").is_err());

    let s3_cfg = S3BackupConfig::new(
        "https://s3.us-east-1.amazonaws.com",
        "my-dr-bucket",
        "AKIA_SECRET_ID_12345",
        "TOP_SECRET_ACCESS_KEY_99999",
    )
    .with_addressing_style(S3AddressingStyle::VirtualHostStyle)
    .with_region("us-east-1");
    let dbg_cfg = format!("{s3_cfg:?}");
    assert!(!dbg_cfg.contains("AKIA_SECRET_ID_12345"));
    assert!(!dbg_cfg.contains("TOP_SECRET_ACCESS_KEY_99999"));
    assert!(dbg_cfg.contains("REDACTED"));

    let store = S3BackupStore::new(s3_cfg).unwrap();
    let obj_url = store
        .build_object_url("prod/snapshots/s1/manifest.json")
        .unwrap();
    assert_eq!(
        obj_url.as_str(),
        "https://my-dr-bucket.s3.us-east-1.amazonaws.com/prod/snapshots/s1/manifest.json"
    );
    let list_url = store.build_list_url("prod/blobs/", None).unwrap();
    assert_eq!(
        list_url.as_str(),
        "https://my-dr-bucket.s3.us-east-1.amazonaws.com/?list-type=2&prefix=prod%2Fblobs%2F"
    );

    // Ensure dummy stream helper compiles and streams cleanly
    let s: BoxByteStream = Box::pin(futures::stream::iter(vec![Ok::<Bytes, BackupError>(
        Bytes::from_static(b"ok"),
    )]));
    let collected: Vec<Bytes> = s.map(|r| r.unwrap()).collect().await;
    assert_eq!(collected.len(), 1);
}

#[tokio::test]
async fn encrypted_immutable_blobs_survive_delete_readd_and_prune() {
    let tmp = TempDir::new().unwrap();
    let src_sql_dir = tmp.path().join("sql");
    let src_storage_dir = tmp.path().join("storage");
    let backup_dir = tmp.path().join("fs-backup-bucket");

    let sql = SqlEngine::open_primary(SqlEngineConfig::new(&src_sql_dir)).unwrap();
    sql.query_prepared(
        "registry",
        PreparedSql::new(
            "CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
             INSERT INTO items VALUES (1, 'v1');",
            vec![],
        ),
        QueryPriority::High,
    )
    .await
    .unwrap();

    let storage = ObjectStore::open(
        ObjectStoreConfig::new(&src_storage_dir).with_layout(StorageLayout::Path),
    )
    .unwrap();

    let payload = b"same-content-across-delete";
    let fs_store: Arc<dyn BackupStore> = Arc::new(FsBackupStore::open(&backup_dir).unwrap());
    let enc_key = EncryptionKey::generate_random().unwrap();
    let service = BackupService::new(
        fs_store.clone(),
        BackupConfig::new("node-immutable")
            .with_prefix("vps-stage")
            .with_encryption_key(enc_key),
    );
    let source = BackupSource::live(sql.clone(), storage.clone());

    // Snapshot A: `assets/hello.txt` exists
    storage
        .put_bytes(
            "media",
            "assets/hello.txt",
            payload,
            PutOptions {
                content_type: Some("text/plain".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();
    let snap_a = service.backup(&source).await.unwrap();
    assert_eq!(snap_a.objects_uploaded, 1);
    assert_eq!(snap_a.objects_skipped, 0);

    let manifest_a = service.load_manifest(&snap_a.snapshot_id).await.unwrap();
    let entry_a = manifest_a
        .objects
        .iter()
        .find(|o| o.bucket == "media" && o.key == "assets/hello.txt")
        .expect("snapshot A must include assets/hello.txt")
        .clone();
    assert!(entry_a.blob_key.starts_with("vps-stage/blobs/"));
    assert!(entry_a.blob_key.ends_with(".enc"));
    let raw_blob_a_before = fs_store
        .get_bytes(&entry_a.blob_key)
        .await
        .unwrap()
        .expect("blob A must exist in backup store");

    // Snapshot B: `assets/hello.txt` is deleted
    storage.delete("media", "assets/hello.txt").await.unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    let snap_b = service.backup(&source).await.unwrap();
    assert_eq!(snap_b.objects_total, 0);
    service
        .verify(&snap_a.snapshot_id)
        .await
        .expect("verify(A) must pass after snapshot B deletes the file");

    // Snapshot C: `assets/hello.txt` is re-added with the EXACT SAME plaintext bytes
    storage
        .put_bytes(
            "media",
            "assets/hello.txt",
            payload,
            PutOptions {
                content_type: Some("text/plain".into()),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    let snap_c = service.backup(&source).await.unwrap();
    assert_eq!(snap_c.objects_total, 1);
    assert_eq!(snap_c.objects_uploaded, 1);

    let manifest_c = service.load_manifest(&snap_c.snapshot_id).await.unwrap();
    let entry_c = manifest_c
        .objects
        .iter()
        .find(|o| o.bucket == "media" && o.key == "assets/hello.txt")
        .expect("snapshot C must include assets/hello.txt")
        .clone();

    // Immutable key invariant: C MUST NOT overwrite A's blob key!
    assert_eq!(entry_a.plaintext_sha256, entry_c.plaintext_sha256);
    assert_ne!(
        entry_a.blob_key, entry_c.blob_key,
        "re-uploaded encrypted blob must use a distinct immutable object key"
    );
    assert_ne!(
        entry_a.stored_sha256, entry_c.stored_sha256,
        "fresh random nonce must produce distinct ciphertext digest"
    );
    let raw_blob_a_after = fs_store
        .get_bytes(&entry_a.blob_key)
        .await
        .unwrap()
        .expect("blob A must still exist after snapshot C");
    assert_eq!(
        raw_blob_a_before, raw_blob_a_after,
        "blob A bytes must remain strictly unmodified after snapshot C"
    );

    // Helper to restore a snapshot and assert `assets/hello.txt` matches `payload`
    let assert_restore_hello = |label: &str, snapshot_id: String| {
        let svc = &service;
        let base = tmp.path().join(label);
        async move {
            let r_sql = base.join("sql");
            let r_st = base.join("storage");
            let rep = svc.restore(&snapshot_id, &r_sql, &r_st).await.unwrap();
            assert_eq!(rep.objects_restored, 1);
            let restored_store = ObjectStore::open(
                ObjectStoreConfig::new(&r_st).with_layout(StorageLayout::Path),
            )
            .unwrap();
            let restored_bytes = restored_store
                .get_stream("media", "assets/hello.txt", ReadOptions::default())
                .await
                .unwrap()
                .collect_bytes()
                .await
                .unwrap();
            assert_eq!(restored_bytes, payload);
        }
    };

    // Both A and C must verify & restore cleanly right after C!
    service
        .verify(&snap_a.snapshot_id)
        .await
        .expect("verify(A) must pass after snapshot C");
    service
        .verify(&snap_c.snapshot_id)
        .await
        .expect("verify(C) must pass");
    assert_restore_hello("restore-a-before-prune-b", snap_a.snapshot_id.clone()).await;
    assert_restore_hello("restore-c-before-prune-b", snap_c.snapshot_id.clone()).await;

    // Prune snapshot B while keeping A and C: both A and C must stay 100% valid & restorable!
    let prune_b = service.prune_snapshot(&snap_b.snapshot_id).await.unwrap();
    assert_eq!(prune_b.snapshots_deleted, 1);
    assert_eq!(prune_b.snapshots_kept, 2);
    assert_eq!(prune_b.orphan_blobs_deleted, 0);
    assert_eq!(
        service.list_snapshots().await.unwrap(),
        vec![snap_a.snapshot_id.clone(), snap_c.snapshot_id.clone()]
    );

    service
        .verify(&snap_a.snapshot_id)
        .await
        .expect("verify(A) must pass after pruning B");
    service
        .verify(&snap_c.snapshot_id)
        .await
        .expect("verify(C) must pass after pruning B");
    assert_restore_hello("restore-a-after-prune-b", snap_a.snapshot_id.clone()).await;
    assert_restore_hello("restore-c-after-prune-b", snap_c.snapshot_id.clone()).await;

    // Prune(1): keep only C, delete A -> A's orphaned immutable blob MUST be GC'd while C stays valid!
    let prune_keep_c = service.prune(1).await.unwrap();
    assert_eq!(prune_keep_c.snapshots_kept, 1);
    assert_eq!(prune_keep_c.snapshots_deleted, 1);
    assert_eq!(
        prune_keep_c.orphan_blobs_deleted, 1,
        "A's orphaned immutable blob must be garbage-collected once A is pruned"
    );
    assert!(
        fs_store.head(&entry_a.blob_key).await.unwrap().is_none(),
        "A's orphaned blob key must be deleted from the backup store"
    );
    assert!(
        fs_store.head(&entry_c.blob_key).await.unwrap().is_some(),
        "C's live blob key must remain in the backup store"
    );
    service
        .verify(&snap_c.snapshot_id)
        .await
        .expect("verify(C) must pass after prune(1)");
    assert_restore_hello("restore-c-after-prune-1", snap_c.snapshot_id.clone()).await;

    // Consecutive backup D must deduplicate C's immutable blob key without re-uploading
    tokio::time::sleep(Duration::from_millis(5)).await;
    let snap_d = service.backup(&source).await.unwrap();
    assert_eq!(snap_d.objects_uploaded, 0);
    assert_eq!(snap_d.objects_skipped, 1);
    let manifest_d = service.load_manifest(&snap_d.snapshot_id).await.unwrap();
    let entry_d = manifest_d
        .objects
        .iter()
        .find(|o| o.bucket == "media" && o.key == "assets/hello.txt")
        .unwrap();
    assert_eq!(entry_d.blob_key, entry_c.blob_key);
    assert_eq!(entry_d.stored_sha256, entry_c.stored_sha256);
    service
        .verify(&snap_d.snapshot_id)
        .await
        .expect("verify(D) must pass");

    // If a known blob is missing remotely, dedup `head()` check must detect it and upload a fresh immutable blob
    fs_store.delete(&entry_c.blob_key).await.unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    let snap_e = service.backup(&source).await.unwrap();
    assert_eq!(snap_e.objects_uploaded, 1);
    assert_eq!(snap_e.objects_skipped, 0);
    let manifest_e = service.load_manifest(&snap_e.snapshot_id).await.unwrap();
    let entry_e = manifest_e
        .objects
        .iter()
        .find(|o| o.bucket == "media" && o.key == "assets/hello.txt")
        .unwrap();
    assert_ne!(entry_e.blob_key, entry_c.blob_key);
    service
        .verify(&snap_e.snapshot_id)
        .await
        .expect("verify(E) must pass after healing missing remote blob");
    assert_restore_hello("restore-e-after-heal", snap_e.snapshot_id.clone()).await;

    sql.shutdown();
}
