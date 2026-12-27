use crate::config::{BackupConfig, EncryptionKey};
use crate::crypto::{
    DEFAULT_CHUNK_SIZE, build_blob_aad, build_blob_upload_stream, encrypted_stream_len,
    spawn_blob_download_verifier,
};
use crate::error::BackupError;
use crate::manifest::StoredObjectEntry;
use crate::s3_client::BackupStore;
use mosetta_storage::{
    ObjectStore, ObjectStoreConfig, PutOptions, ReadOptions, StorageError, StorageLayout,
    bytes_to_hex,
};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use tokio::io::AsyncReadExt;
use uuid::Uuid;

/// Result of syncing all static storage objects into content-addressed blobs in the backup bucket.
pub struct StorageSyncResult {
    pub storage_layout: String,
    pub storage_origin: String,
    pub objects: Vec<StoredObjectEntry>,
    pub objects_uploaded: u64,
    pub objects_skipped: u64,
    pub bytes_uploaded: u64,
}

/// Known content-addressed blob descriptor `(blob_key, stored_sha256, stored_size)` keyed by `plaintext_sha256`.
pub type KnownBlobMap = HashMap<String, (String, String, u64)>;

/// Stream all objects indexed in `mosetta-storage` (`.objects.sqlite`) to immutable
/// `<prefix>blobs/<sha256>` (unencrypted) or `<prefix>blobs/<sha256>.<version>.enc` (encrypted)
/// keys with safe deduplication and constant-RAM streaming.
pub async fn backup_storage_objects(
    store: &dyn BackupStore,
    config: &BackupConfig,
    storage: &Arc<ObjectStore>,
    mut known_blobs: KnownBlobMap,
) -> Result<StorageSyncResult, BackupError> {
    let layout = storage.layout();
    let storage_layout = match layout {
        StorageLayout::Path => "path".to_string(),
        StorageLayout::Digest => "digest".to_string(),
    };
    let storage_origin = storage.origin()?;
    let entries = storage.all_entries()?;

    let mut objects = Vec::with_capacity(entries.len());
    let mut objects_uploaded = 0u64;
    let mut objects_skipped = 0u64;
    let mut bytes_uploaded = 0u64;
    let is_encrypted = config.encryption_key.is_some();
    let blobs_prefix = format!("{}blobs/", config.prefix);

    for (meta, _disk_path) in entries {
        // Determine plaintext SHA-256: `mosetta-storage` stores quoted SHA-256 hex as ETag.
        // Fall back to streaming hash if an entry has a non-SHA256 ETag.
        let mut pinned = match storage
            .get_stream(&meta.bucket, &meta.key, ReadOptions::default())
            .await
        {
            Ok(s) => s,
            Err(StorageError::NotFound) => continue, // deleted concurrently during live backup
            Err(e) => return Err(BackupError::Storage(e)),
        };

        let candidate_sha = extract_sha256_from_etag(&pinned.meta.etag);
        let plaintext_sha256 = match candidate_sha {
            Some(sha) => sha,
            None => {
                // Stream-hash in constant 64 KiB memory, then reopen pinned handle if upload is needed
                let Some(mut rdr) = pinned.into_reader() else {
                    return Err(BackupError::Integrity("missing object body reader".into()));
                };
                let mut h = Sha256::new();
                let mut buf = vec![0u8; DEFAULT_CHUNK_SIZE];
                loop {
                    let n = rdr.read(&mut buf).await?;
                    if n == 0 {
                        break;
                    }
                    h.update(&buf[..n]);
                }
                let sha = bytes_to_hex(&h.finalize());
                pinned = match storage
                    .get_stream(&meta.bucket, &meta.key, ReadOptions::default())
                    .await
                {
                    Ok(s) => s,
                    Err(StorageError::NotFound) => continue,
                    Err(e) => return Err(BackupError::Storage(e)),
                };
                sha
            }
        };

        // 1. Safe dedup via previous committed manifest (or earlier object in this same backup).
        // Confirm prefix, encryption mode, and remote object existence/size before reusing `known_key`
        // so we never reference a missing blob and never overwrite an existing immutable object.
        if let Some((known_key, known_stored_sha, known_stored_size)) =
            known_blobs.get(&plaintext_sha256).cloned()
            && known_key.starts_with(&blobs_prefix)
            && known_key.ends_with(".enc") == is_encrypted
            && store.head(&known_key).await? == Some(known_stored_size)
        {
            objects_skipped += 1;
            objects.push(StoredObjectEntry {
                bucket: pinned.meta.bucket,
                key: pinned.meta.key,
                size: pinned.meta.size,
                etag: pinned.meta.etag,
                content_type: pinned.meta.content_type,
                cache_control: pinned.meta.cache_control,
                metadata: pinned.meta.metadata,
                plaintext_sha256,
                blob_key: known_key,
                stored_sha256: known_stored_sha,
                stored_size: known_stored_size,
            });
            continue;
        }

        // 2. For unencrypted mode, `<prefix>blobs/<plaintext_sha256>` is content-addressed by exact
        // stored bytes (`stored_sha256 == plaintext_sha256`), so it is naturally immutable and can
        // also deduplicate via `HeadObject` if already present in the bucket.
        if !is_encrypted {
            let unencrypted_blob_key = format!("{blobs_prefix}{plaintext_sha256}");
            if let Some(remote_len) = store.head(&unencrypted_blob_key).await?
                && remote_len == pinned.meta.size
            {
                objects_skipped += 1;
                known_blobs.insert(
                    plaintext_sha256.clone(),
                    (
                        unencrypted_blob_key.clone(),
                        plaintext_sha256.clone(),
                        remote_len,
                    ),
                );
                objects.push(StoredObjectEntry {
                    bucket: pinned.meta.bucket,
                    key: pinned.meta.key,
                    size: pinned.meta.size,
                    etag: pinned.meta.etag,
                    content_type: pinned.meta.content_type,
                    cache_control: pinned.meta.cache_control,
                    metadata: pinned.meta.metadata,
                    plaintext_sha256: plaintext_sha256.clone(),
                    blob_key: unencrypted_blob_key,
                    stored_sha256: plaintext_sha256,
                    stored_size: remote_len,
                });
                continue;
            }
        }

        // 3. Allocate a strictly immutable blob key before streaming directly from the pinned disk
        // fd -> optional MEB1 AES-256-GCM -> S3 PutObject. Encrypted blobs always use a fresh random
        // nonce (producing distinct ciphertext and `stored_sha256`), so each upload gets a unique
        // versioned key and NEVER overwrites an object referenced by an older snapshot.
        let blob_key = if is_encrypted {
            format!(
                "{blobs_prefix}{plaintext_sha256}.{}.enc",
                Uuid::new_v4().simple()
            )
        } else {
            format!("{blobs_prefix}{plaintext_sha256}")
        };
        let obj_meta = pinned.meta.clone();
        let Some(reader) = pinned.into_reader() else {
            return Err(BackupError::Integrity("missing object body reader".into()));
        };
        let expected_upload_len = if is_encrypted {
            encrypted_stream_len(obj_meta.size, DEFAULT_CHUNK_SIZE)
        } else {
            obj_meta.size
        };
        let aad = build_blob_aad(&plaintext_sha256);
        let (upload_stream, digest_summary) = build_blob_upload_stream(
            Box::pin(reader),
            config.encryption_key.clone(),
            aad,
            DEFAULT_CHUNK_SIZE,
        )?;

        store
            .put_stream(
                &blob_key,
                expected_upload_len,
                "application/octet-stream",
                upload_stream,
            )
            .await?;

        let summary = digest_summary.lock().clone();
        let actual_pt_sha = summary
            .plaintext_sha256
            .ok_or_else(|| BackupError::Integrity("upload stream did not finish hashing".into()))?;
        let actual_stored_sha = summary
            .stored_sha256
            .ok_or_else(|| BackupError::Integrity("upload stream missing stored digest".into()))?;
        if !actual_pt_sha.eq_ignore_ascii_case(&plaintext_sha256) {
            return Err(BackupError::Integrity(format!(
                "object '{}/{}' SHA-256 changed while streaming",
                obj_meta.bucket, obj_meta.key
            )));
        }
        if summary.stored_size != expected_upload_len {
            return Err(BackupError::Integrity(format!(
                "uploaded size mismatch for blob '{blob_key}': expected {expected_upload_len}, sent {}",
                summary.stored_size
            )));
        }

        objects_uploaded += 1;
        bytes_uploaded += summary.stored_size;
        known_blobs.insert(
            plaintext_sha256.clone(),
            (
                blob_key.clone(),
                actual_stored_sha.clone(),
                summary.stored_size,
            ),
        );

        objects.push(StoredObjectEntry {
            bucket: obj_meta.bucket,
            key: obj_meta.key,
            size: obj_meta.size,
            etag: obj_meta.etag,
            content_type: obj_meta.content_type,
            cache_control: obj_meta.cache_control,
            metadata: obj_meta.metadata,
            plaintext_sha256,
            blob_key,
            stored_sha256: actual_stored_sha,
            stored_size: summary.stored_size,
        });
    }

    objects.sort_by(|a, b| (&a.bucket, &a.key).cmp(&(&b.bucket, &b.key)));

    Ok(StorageSyncResult {
        storage_layout,
        storage_origin,
        objects,
        objects_uploaded,
        objects_skipped,
        bytes_uploaded,
    })
}

/// Verify all unique content-addressed blobs referenced by a manifest (existence, stored SHA-256,
/// AES-256-GCM decryption & authentication tag, plaintext SHA-256, and size) in constant RAM.
///
/// Returns `(unique_blobs_verified, total_plaintext_bytes_verified)`.
pub async fn verify_storage_objects(
    store: &dyn BackupStore,
    objects: &[StoredObjectEntry],
    encryption_key: Option<&EncryptionKey>,
) -> Result<(u64, u64), BackupError> {
    let mut verified_blobs = HashSet::new();
    let mut total_bytes = 0u64;

    for obj in objects {
        if !verified_blobs.insert(obj.blob_key.clone()) {
            continue;
        }
        let stream = store
            .get_stream(&obj.blob_key)
            .await?
            .ok_or_else(|| BackupError::NotFound(obj.blob_key.clone()))?;
        let aad = build_blob_aad(&obj.plaintext_sha256);
        let verifier = spawn_blob_download_verifier(
            stream,
            encryption_key.cloned(),
            aad,
            obj.stored_sha256.clone(),
            obj.plaintext_sha256.clone(),
            obj.size,
            false,
        );
        let summary = verifier.finish().await?;
        total_bytes += summary.plaintext_size;
    }

    Ok((verified_blobs.len() as u64, total_bytes))
}

/// Restore all objects from a snapshot manifest into a clean `target_storage_dir`, rebuilding a native
/// `.objects.sqlite` index with matching layout, origin, metadata, and verified SHA-256 per object.
///
/// Returns `(objects_restored, total_bytes_restored)`.
pub async fn restore_storage_objects(
    store: &dyn BackupStore,
    storage_layout: &str,
    storage_origin: &str,
    objects: &[StoredObjectEntry],
    encryption_key: Option<&EncryptionKey>,
    target_storage_dir: &Path,
) -> Result<(u64, u64), BackupError> {
    let layout = match storage_layout {
        "digest" => StorageLayout::Digest,
        "path" | "" => StorageLayout::Path,
        other => {
            return Err(BackupError::Integrity(format!(
                "unsupported storage layout '{other}' in manifest"
            )));
        }
    };
    let mut cfg = ObjectStoreConfig::new(target_storage_dir).with_layout(layout);
    if layout == StorageLayout::Path && !storage_origin.is_empty() {
        cfg.origin = Some(storage_origin.to_string());
    }
    let object_store = ObjectStore::open(cfg)?;

    let mut restored_count = 0u64;
    let mut restored_bytes = 0u64;

    for obj in objects {
        let stream = store
            .get_stream(&obj.blob_key)
            .await?
            .ok_or_else(|| BackupError::NotFound(obj.blob_key.clone()))?;
        let aad = build_blob_aad(&obj.plaintext_sha256);
        let mut dl = spawn_blob_download_verifier(
            stream,
            encryption_key.cloned(),
            aad,
            obj.stored_sha256.clone(),
            obj.plaintext_sha256.clone(),
            obj.size,
            true,
        );

        // Pipe verified/decrypted plaintext stream straight into `ObjectStore::put_stream` (constant RAM!)
        let put_opts = PutOptions {
            content_type: Some(obj.content_type.clone()),
            cache_control: Some(obj.cache_control.clone()),
            content_length: Some(obj.size),
            expected_sha256_hex: Some(obj.plaintext_sha256.clone()),
            metadata: obj.metadata.clone(),
            ..PutOptions::default()
        };
        let put_res = object_store
            .put_stream(&obj.bucket, &obj.key, &mut dl.reader, put_opts)
            .await;
        let verify_res = dl.finish().await;

        // Fail closed on either decryption/integrity failure OR local store write failure
        verify_res?;
        let meta = put_res?;
        if meta.size != obj.size {
            return Err(BackupError::Integrity(format!(
                "restored object '{}/{}' size mismatch",
                obj.bucket, obj.key
            )));
        }

        restored_count += 1;
        restored_bytes += meta.size;
    }

    Ok((restored_count, restored_bytes))
}

fn extract_sha256_from_etag(etag: &str) -> Option<String> {
    let inner = etag.trim().trim_matches('"');
    if inner.len() == 64 && inner.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        Some(inner.to_string())
    } else {
        None
    }
}
