use mosetta_sql::{SqlEngine, SqlEngineConfig};
use mosetta_storage::{
    EMPTY_SHA256_HEX, GcOptions, ListObjectsV2Request, ObjectStore, ObjectStoreConfig, PutOptions,
    ReadOptions, S3Credentials, S3Gateway, S3GatewayConfig, S3RequestHead, S3ResponseBody,
    SIGV4_DEFAULT_REGION, SIGV4_UNSIGNED_PAYLOAD, SqlMutableObjects, StorageError, StorageLayout,
    WriteMutableObject, bytes_to_hex, presign_url, sign_request,
};
use rusqlite::{Connection, params};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tempfile::TempDir;
use tokio::io::{AsyncRead, AsyncReadExt, ReadBuf};

/// Synthetic chunked AsyncRead producing deterministic bytes without allocating the full payload in RAM.
struct PatternStream {
    remaining: usize,
    offset: usize,
}

impl PatternStream {
    fn new(total_bytes: usize) -> Self {
        Self {
            remaining: total_bytes,
            offset: 0,
        }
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
            *byte = (((self.offset + i) * 31 + 17) & 0xff) as u8;
        }
        self.offset += n;
        self.remaining -= n;
        buf.advance(n);
        Poll::Ready(Ok(()))
    }
}

#[tokio::test]
async fn streaming_over_32mib_sha256_range_206_416_and_etag_304() {
    let dir = TempDir::new().unwrap();
    let store = ObjectStore::open(
        ObjectStoreConfig::new(dir.path()).with_layout(StorageLayout::Digest),
    )
    .unwrap();

    // 34 MiB (> 32 MiB) streamed without full-body RAM buffering
    let total_size = 34 * 1024 * 1024usize;
    let meta = store
        .put_stream(
            "media",
            "videos/large-clip.bin",
            PatternStream::new(total_size),
            PutOptions {
                content_type: Some("application/octet-stream".into()),
                cache_control: Some("public, max-age=31536000, immutable".into()),
                content_length: Some(total_size as u64),
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(meta.size, total_size as u64);

    // Compute expected SHA-256 independently by streaming
    let mut expected_sha = Sha256::new();
    let mut chunk = vec![0u8; 64 * 1024];
    let mut offset = 0usize;
    while offset < total_size {
        let n = (total_size - offset).min(chunk.len());
        for (i, b) in chunk[..n].iter_mut().enumerate() {
            *b = (((offset + i) * 31 + 17) & 0xff) as u8;
        }
        expected_sha.update(&chunk[..n]);
        offset += n;
    }
    let expected_etag = format!("\"{}\"", bytes_to_hex(&expected_sha.finalize()));
    assert_eq!(meta.etag, expected_etag);

    // Stream full object back and verify SHA-256 matches byte-for-byte
    let full = store
        .get_stream("media", "videos/large-clip.bin", ReadOptions::default())
        .await
        .unwrap();
    assert_eq!(full.status, 200);
    assert_eq!(full.content_length, total_size as u64);
    let mut reader = full.into_reader().unwrap();
    let mut read_sha = Sha256::new();
    let mut read_total = 0u64;
    let mut rbuf = vec![0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut rbuf).await.unwrap();
        if n == 0 {
            break;
        }
        read_sha.update(&rbuf[..n]);
        read_total += n as u64;
    }
    assert_eq!(read_total, total_size as u64);
    assert_eq!(
        format!("\"{}\"", bytes_to_hex(&read_sha.finalize())),
        expected_etag
    );

    // Range 206 Partial Content: 1 MiB slice starting at 1 MiB
    let slice_start = 1024 * 1024usize;
    let slice_len = 1024 * 1024usize;
    let partial = store
        .get_stream(
            "media",
            "videos/large-clip.bin",
            ReadOptions {
                range: Some(format!("bytes={}-{}", slice_start, slice_start + slice_len - 1)),
                ..ReadOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(partial.status, 206);
    assert_eq!(partial.content_length, slice_len as u64);
    let slice_bytes = partial.collect_bytes().await.unwrap();
    assert_eq!(slice_bytes.len(), slice_len);
    for (i, &b) in slice_bytes.iter().enumerate() {
        let expected_b = (((slice_start + i) * 31 + 17) & 0xff) as u8;
        assert_eq!(b, expected_b, "mismatch at range byte {i}");
    }

    // 416 Range Not Satisfiable
    let bad_range = store
        .get_stream(
            "media",
            "videos/large-clip.bin",
            ReadOptions {
                range: Some(format!("bytes={}-", total_size + 10)),
                ..ReadOptions::default()
            },
        )
        .await;
    assert!(matches!(
        bad_range,
        Err(StorageError::RangeNotSatisfiable { .. })
    ));

    // 304 Not Modified via If-None-Match
    let not_mod = store
        .get_stream(
            "media",
            "videos/large-clip.bin",
            ReadOptions {
                if_none_match: Some(expected_etag.clone()),
                ..ReadOptions::default()
            },
        )
        .await;
    assert!(matches!(not_mod, Err(StorageError::NotModified { etag }) if etag == expected_etag));
}

#[tokio::test]
async fn concurrent_cas_if_none_match_and_if_match_exactly_one_winner() {
    let dir = TempDir::new().unwrap();
    let store = ObjectStore::open(
        ObjectStoreConfig::new(dir.path()).with_layout(StorageLayout::Digest),
    )
    .unwrap();

    // 1. 16 concurrent If-None-Match: * creates -> EXACTLY 1 succeeds (200), 15 get 412
    let mut handles = Vec::new();
    for i in 0..16 {
        let st = store.clone();
        handles.push(tokio::spawn(async move {
            st.put_bytes(
                "projects",
                "lock/pointer.json",
                format!("{{\"winner\":{i}}}").as_bytes(),
                PutOptions {
                    if_none_match: Some("*".into()),
                    content_type: Some("application/json".into()),
                    ..PutOptions::default()
                },
            )
            .await
        }));
    }
    let mut winners = Vec::new();
    let mut conflicts = 0usize;
    for h in handles {
        match h.await.unwrap() {
            Ok(meta) => winners.push(meta),
            Err(StorageError::PreconditionFailed) => conflicts += 1,
            Err(e) => panic!("unexpected CAS error: {e}"),
        }
    }
    assert_eq!(winners.len(), 1, "exactly 1 If-None-Match:* writer must win");
    assert_eq!(conflicts, 15, "all 15 losers must receive 412");
    let first_etag = winners[0].etag.clone();

    // 2. 16 concurrent If-Match: <first_etag> updates -> EXACTLY 1 succeeds, 15 get 412
    let mut handles2 = Vec::new();
    for i in 0..16 {
        let st = store.clone();
        let etag = first_etag.clone();
        handles2.push(tokio::spawn(async move {
            st.put_bytes(
                "projects",
                "lock/pointer.json",
                format!("{{\"generation\":2,\"winner\":{i}}}").as_bytes(),
                PutOptions {
                    if_match: Some(etag),
                    content_type: Some("application/json".into()),
                    ..PutOptions::default()
                },
            )
            .await
        }));
    }
    let mut winners2 = 0usize;
    let mut conflicts2 = 0usize;
    for h in handles2 {
        match h.await.unwrap() {
            Ok(_) => winners2 += 1,
            Err(StorageError::PreconditionFailed) => conflicts2 += 1,
            Err(e) => panic!("unexpected If-Match error: {e}"),
        }
    }
    assert_eq!(winners2, 1, "exactly 1 If-Match writer must win");
    assert_eq!(conflicts2, 15, "all 15 losers must receive 412");
}

#[tokio::test]
async fn sigv4_header_presign_expiry_tamper_and_list_v2() {
    let dir = TempDir::new().unwrap();
    let store = ObjectStore::open(
        ObjectStoreConfig::new(dir.path()).with_layout(StorageLayout::Digest),
    )
    .unwrap();
    let creds = S3Credentials {
        access_key_id: "mosetta-key".into(),
        secret_access_key: "mosetta-super-secret".into(),
    };
    let gw = S3Gateway::new(store.clone(), S3GatewayConfig::new(creds.clone()));
    let now = UNIX_EPOCH + Duration::from_secs(1_766_800_000);

    // 1. Valid header-signed PUT
    let url = "https://s3.mosetta.dev/code/projects/demo/v1/index.js";
    let body = b"console.log('hello');";
    let payload_hash = mosetta_storage::sigv4::sha256_hex(body);
    let signed = sign_request(
        "PUT",
        url,
        &creds,
        SIGV4_DEFAULT_REGION,
        &payload_hash,
        &BTreeMap::new(),
        now,
    )
    .unwrap();
    let put_resp = gw
        .handle(
            S3RequestHead {
                method: "PUT".into(),
                url: url.into(),
                headers: vec![
                    ("host".into(), "s3.mosetta.dev".into()),
                    ("x-amz-date".into(), signed.x_amz_date.clone()),
                    ("x-amz-content-sha256".into(), signed.x_amz_content_sha256.clone()),
                    ("authorization".into(), signed.authorization.clone()),
                    ("content-type".into(), "application/javascript".into()),
                ],
                external_presigned_only: false,
            },
            std::io::Cursor::new(body),
            now,
        )
        .await;
    assert_eq!(put_resp.status, 200);

    // 2. Tampered header signature -> 403
    let bad_auth = signed.authorization.replace("Signature=", "Signature=0000")[..signed.authorization.len()].to_string();
    let bad_resp = gw
        .handle(
            S3RequestHead {
                method: "PUT".into(),
                url: url.into(),
                headers: vec![
                    ("host".into(), "s3.mosetta.dev".into()),
                    ("x-amz-date".into(), signed.x_amz_date.clone()),
                    ("x-amz-content-sha256".into(), signed.x_amz_content_sha256.clone()),
                    ("authorization".into(), bad_auth),
                ],
                external_presigned_only: false,
            },
            std::io::Cursor::new(body),
            now,
        )
        .await;
    assert_eq!(bad_resp.status, 403);

    // 3. Valid presigned PUT with signed x-amz-meta-* header
    let presign_target = "https://s3.mosetta.dev/code/uploads/avatar.png";
    let mut signed_meta = BTreeMap::new();
    signed_meta.insert("content-type".into(), "image/png".into());
    signed_meta.insert("x-amz-meta-owner".into(), "usr-42".into());
    let presigned_put = presign_url(
        "PUT",
        presign_target,
        &creds,
        SIGV4_DEFAULT_REGION,
        &signed_meta,
        300,
        now,
    )
    .unwrap();

    // 3a. Valid presigned upload -> 200
    let ok_presign = gw
        .handle(
            S3RequestHead {
                method: "PUT".into(),
                url: presigned_put.clone(),
                headers: vec![
                    ("host".into(), "s3.mosetta.dev".into()),
                    ("content-type".into(), "image/png".into()),
                    ("x-amz-meta-owner".into(), "usr-42".into()),
                ],
                external_presigned_only: true,
            },
            std::io::Cursor::new(b"PNGDATA"),
            now + Duration::from_secs(10),
        )
        .await;
    assert_eq!(ok_presign.status, 200);

    // 3b. Expired presigned URL -> 403
    let expired = gw
        .handle(
            S3RequestHead {
                method: "PUT".into(),
                url: presigned_put.clone(),
                headers: vec![
                    ("host".into(), "s3.mosetta.dev".into()),
                    ("content-type".into(), "image/png".into()),
                    ("x-amz-meta-owner".into(), "usr-42".into()),
                ],
                external_presigned_only: true,
            },
            std::io::Cursor::new(b"PNGDATA"),
            now + Duration::from_secs(301),
        )
        .await;
    assert_eq!(expired.status, 403);

    // 3c. Tampered x-amz-meta-owner value -> 403
    let tampered_val = gw
        .handle(
            S3RequestHead {
                method: "PUT".into(),
                url: presigned_put.clone(),
                headers: vec![
                    ("host".into(), "s3.mosetta.dev".into()),
                    ("content-type".into(), "image/png".into()),
                    ("x-amz-meta-owner".into(), "usr-EVIL".into()),
                ],
                external_presigned_only: true,
            },
            std::io::Cursor::new(b"PNGDATA"),
            now + Duration::from_secs(10),
        )
        .await;
    assert_eq!(tampered_val.status, 403);

    // 3d. Injected unsigned extra x-amz-meta-role header -> 403
    let injected_meta = gw
        .handle(
            S3RequestHead {
                method: "PUT".into(),
                url: presigned_put.clone(),
                headers: vec![
                    ("host".into(), "s3.mosetta.dev".into()),
                    ("content-type".into(), "image/png".into()),
                    ("x-amz-meta-owner".into(), "usr-42".into()),
                    ("x-amz-meta-role".into(), "admin".into()),
                ],
                external_presigned_only: true,
            },
            std::io::Cursor::new(b"PNGDATA"),
            now + Duration::from_secs(10),
        )
        .await;
    assert_eq!(injected_meta.status, 403);

    // 4. Valid presigned GET verifies retained metadata is returned
    let presigned_get = presign_url(
        "GET",
        presign_target,
        &creds,
        SIGV4_DEFAULT_REGION,
        &BTreeMap::new(),
        60,
        now,
    )
    .unwrap();
    let get_resp = gw
        .handle(
            S3RequestHead {
                method: "GET".into(),
                url: presigned_get,
                headers: vec![("host".into(), "s3.mosetta.dev".into())],
                external_presigned_only: true,
            },
            std::io::Cursor::new(b""),
            now + Duration::from_secs(5),
        )
        .await;
    assert_eq!(get_resp.status, 200);
    assert!(
        get_resp
            .headers
            .iter()
            .any(|(k, v)| k == "x-amz-meta-owner" && v == "usr-42")
    );

    // 5. ListObjectsV2 via signed request with delimiter & pagination
    store
        .put_bytes("code", "projects/demo/v2/app.js", b"v2", PutOptions::default())
        .await
        .unwrap();
    let list_url = "https://s3.mosetta.dev/code/?list-type=2&prefix=projects%2Fdemo%2F&delimiter=%2F&max-keys=1";
    let list_sig = sign_request(
        "GET",
        list_url,
        &creds,
        SIGV4_DEFAULT_REGION,
        EMPTY_SHA256_HEX,
        &BTreeMap::new(),
        now,
    )
    .unwrap();
    let list_resp = gw
        .handle(
            S3RequestHead {
                method: "GET".into(),
                url: list_url.into(),
                headers: vec![
                    ("host".into(), "s3.mosetta.dev".into()),
                    ("x-amz-date".into(), list_sig.x_amz_date),
                    ("x-amz-content-sha256".into(), SIGV4_UNSIGNED_PAYLOAD.into()),
                    ("authorization".into(), list_sig.authorization),
                ],
                external_presigned_only: false,
            },
            std::io::Cursor::new(b""),
            now,
        )
        .await;
    // Notice payload_hash mismatch (signed EMPTY_SHA256_HEX, sent UNSIGNED-PAYLOAD) -> 403!
    assert_eq!(list_resp.status, 403);

    // Now send exact signed payload hash -> 200 XML
    let list_sig2 = sign_request(
        "GET",
        list_url,
        &creds,
        SIGV4_DEFAULT_REGION,
        EMPTY_SHA256_HEX,
        &BTreeMap::new(),
        now,
    )
    .unwrap();
    let list_ok = gw
        .handle(
            S3RequestHead {
                method: "GET".into(),
                url: list_url.into(),
                headers: vec![
                    ("host".into(), "s3.mosetta.dev".into()),
                    ("x-amz-date".into(), list_sig2.x_amz_date),
                    ("x-amz-content-sha256".into(), list_sig2.x_amz_content_sha256),
                    ("authorization".into(), list_sig2.authorization),
                ],
                external_presigned_only: false,
            },
            std::io::Cursor::new(b""),
            now,
        )
        .await;
    assert_eq!(list_ok.status, 200);
    let xml = match list_ok.body {
        S3ResponseBody::Bytes(b) => String::from_utf8(b).unwrap(),
        _ => panic!("expected XML bytes"),
    };
    assert!(xml.contains("<IsTruncated>true</IsTruncated>"));
    assert!(xml.contains("<CommonPrefixes><Prefix>projects/demo/v1/</Prefix></CommonPrefixes>"));
    assert!(xml.contains("<NextContinuationToken>"));
}

#[tokio::test]
async fn objects_sqlite_schema_compatibility_with_fs_media_and_gc() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join(".objects.sqlite");

    // 1. Create `.objects.sqlite` using the EXACT DDL from `packages/fs-media/src/objectIndex.ts` (`digest:v1`)
    let legacy_key = "assets/logo.svg";
    let legacy_body = b"<svg>mosetta</svg>";
    let key_hash = mosetta_storage::sigv4::sha256_hex(legacy_key.as_bytes());
    let body_etag = format!("\"{}\"", mosetta_storage::sigv4::sha256_hex(legacy_body));
    let obj_dir = dir.path().join("cdn").join(&key_hash[0..2]);
    std::fs::create_dir_all(&obj_dir).unwrap();
    std::fs::write(obj_dir.join(&key_hash), legacy_body).unwrap();

    // Also plant a crash-interrupted staged `.part-<uuid>` intent + an unreferenced orphan `.part-<uuid>`
    let staged_part = ".part-11111111-2222-4333-8444-555555555555";
    let orphan_part = ".part-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    std::fs::write(dir.path().join(staged_part), b"recovered-payload").unwrap();
    std::fs::write(dir.path().join(orphan_part), b"orphan-junk").unwrap();
    let rec_etag = format!("\"{}\"", mosetta_storage::sigv4::sha256_hex(b"recovered-payload"));

    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE source (id INTEGER PRIMARY KEY, origin TEXT NOT NULL);
             CREATE TABLE objects (
               bucket TEXT NOT NULL, key TEXT NOT NULL, size INTEGER NOT NULL, etag TEXT NOT NULL,
               contentType TEXT NOT NULL, cacheControl TEXT NOT NULL, touched INTEGER NOT NULL,
               staged TEXT, metadata TEXT, PRIMARY KEY (bucket, key)
             );
             CREATE INDEX lru ON objects (touched);
             INSERT INTO source VALUES (1, 'digest:v1');",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO objects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                "cdn",
                legacy_key,
                legacy_body.len() as i64,
                &body_etag,
                "image/svg+xml",
                "public, max-age=3600",
                1i64,
                Option::<String>::None,
                r#"{"x-amz-meta-source":"fs-media"}"#,
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO objects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                "cdn",
                "recovered/file.txt",
                17i64,
                &rec_etag,
                "text/plain",
                "",
                2i64,
                Some(staged_part),
                "{}",
            ],
        )
        .unwrap();
    }

    // 2. Open mosetta-storage::ObjectStore on the @mosetta/fs-media root!
    let store = ObjectStore::open(
        ObjectStoreConfig::new(dir.path()).with_layout(StorageLayout::Digest),
    )
    .unwrap();

    // Verify orphan `.part-*` was cleaned on recovery, and staged intent was completed
    assert!(!dir.path().join(orphan_part).exists());
    assert!(!dir.path().join(staged_part).exists());

    let legacy_stream = store
        .get_stream("cdn", legacy_key, ReadOptions::default())
        .await
        .unwrap();
    assert_eq!(legacy_stream.meta.etag, body_etag);
    assert_eq!(legacy_stream.meta.content_type, "image/svg+xml");
    assert_eq!(
        legacy_stream.meta.metadata.get("x-amz-meta-source").map(String::as_str),
        Some("fs-media")
    );
    assert_eq!(legacy_stream.collect_bytes().await.unwrap(), legacy_body);

    let recovered = store
        .get_stream("cdn", "recovered/file.txt", ReadOptions::default())
        .await
        .unwrap();
    assert_eq!(recovered.collect_bytes().await.unwrap(), b"recovered-payload");

    // 3. Test operator_gc: expired object + retired prefix + orphan disk file + orphan .part
    let mut exp_meta = BTreeMap::new();
    exp_meta.insert("expires".into(), "Thu, 01 Jan 1970 00:00:00 GMT".into());
    store
        .put_bytes(
            "cdn",
            "temp/expired.txt",
            b"old",
            PutOptions {
                metadata: exp_meta,
                ..PutOptions::default()
            },
        )
        .await
        .unwrap();
    store
        .put_bytes("cdn", "retired/p1/a.js", b"gone", PutOptions::default())
        .await
        .unwrap();
    let gc_orphan_part = dir.path().join(".part-99999999-8888-4777-8666-555555555555");
    std::fs::write(&gc_orphan_part, b"part").unwrap();
    let orphan_disk = dir.path().join("cdn").join("ff").join("unindexed-blob");
    std::fs::create_dir_all(orphan_disk.parent().unwrap()).unwrap();
    std::fs::write(&orphan_disk, b"ghost").unwrap();

    let report = store
        .operator_gc(GcOptions {
            now: SystemTime::now(),
            part_grace: Duration::from_secs(0),
            purge_expired: true,
            purge_prefixes: vec![("cdn".into(), "retired/p1/".into())],
        })
        .unwrap();
    assert_eq!(report.expired_objects_removed, 1);
    assert_eq!(report.prefix_objects_removed, 1);
    assert_eq!(report.orphan_parts_removed, 1);
    assert_eq!(report.orphan_files_removed, 1);
    assert!(!gc_orphan_part.exists());
    assert!(!orphan_disk.exists());

    // Healthy objects remain intact
    let remaining = store
        .list_v2("cdn", ListObjectsV2Request::default())
        .unwrap();
    assert_eq!(remaining.contents.len(), 2);
}

#[tokio::test]
async fn vps_mutable_objects_atomic_cas_and_purge() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path())).unwrap();
    let mutable = SqlMutableObjects::new(sql.clone(), "registry");

    // 1. Initial create with If-None-Match: *
    let created = mutable
        .write(
            "code",
            "projects/demo/index.json",
            WriteMutableObject {
                body: Some(b"{\"rev\":1}".to_vec()),
                if_none_match: Some("*".into()),
                content_type: Some("application/json".into()),
                cache_control: Some("no-cache".into()),
                ..WriteMutableObject::default()
            },
        )
        .await
        .unwrap()
        .expect("initial write should succeed");
    let etag1 = created.etag.clone().unwrap();

    // 2. Second If-None-Match: * must fail (412 -> Ok(None))
    let dup = mutable
        .write(
            "code",
            "projects/demo/index.json",
            WriteMutableObject {
                body: Some(b"{\"rev\":2}".to_vec()),
                if_none_match: Some("*".into()),
                ..WriteMutableObject::default()
            },
        )
        .await
        .unwrap();
    assert!(dup.is_none());

    // 3. Valid If-Match update succeeds, stale If-Match fails
    let updated = mutable
        .write(
            "code",
            "projects/demo/index.json",
            WriteMutableObject {
                body: Some(b"{\"rev\":2}".to_vec()),
                if_match: Some(etag1.clone()),
                content_type: Some("application/json".into()),
                ..WriteMutableObject::default()
            },
        )
        .await
        .unwrap()
        .expect("If-Match update should succeed");
    assert_ne!(updated.etag, Some(etag1.clone()));

    let stale = mutable
        .write(
            "code",
            "projects/demo/index.json",
            WriteMutableObject {
                body: Some(b"{\"rev\":3}".to_vec()),
                if_match: Some(etag1),
                ..WriteMutableObject::default()
            },
        )
        .await
        .unwrap();
    assert!(stale.is_none());

    // 4. Read back and purge by glob
    let read_back = mutable
        .read("code", "projects/demo/index.json")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(read_back.body.as_deref(), Some(b"{\"rev\":2}".as_slice()));

    let purged = mutable.purge_glob("code", "projects/demo/*").await.unwrap();
    assert_eq!(purged, 1);
    assert!(mutable.read("code", "projects/demo/index.json").await.unwrap().is_none());
}
