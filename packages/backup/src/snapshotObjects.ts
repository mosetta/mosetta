import { BackupIntegrityError } from './errors';
import type { IInstanceBackupServiceConfig } from './instanceBackup';
import { INSTANCE_BACKUP_FORMAT, sha256Hex } from './manifest';
import type { IBackupObjectRecord, IBackupSnapshotManifest } from './manifest';
import type { ISnapshotObject } from './s3BucketClient';
import { normalizeEtag, runPool } from './s3BucketClient';

/** A snapshot owns its immutable payloads. Retention and overlapping writers never share a mutable object. */
export class SnapshotObjects {
  constructor(private readonly cfg: IInstanceBackupServiceConfig, private readonly prefix: string) {}

  private key(snapshotId: string, sha256: string): string {
    if (!/^[\da-f]{64}$/.test(sha256)) throw new BackupIntegrityError('Invalid object SHA-256 in snapshot');
    return `${this.prefix}snapshots/${snapshotId}/objects/${sha256}`;
  }

  async read(manifest: IBackupSnapshotManifest, record: IBackupObjectRecord): Promise<ISnapshotObject> {
    const current = manifest.format === INSTANCE_BACKUP_FORMAT;
    const key = current ? this.key(manifest.snapshotId, record.sha256 ?? '') : `${this.prefix}blobs/${record.bucket}/${record.key}`;
    const object = await this.cfg.backupS3.getBytes(this.cfg.backupBucket, key);
    if (!object) throw new BackupIntegrityError(`Missing backup blob ${key}`);
    const valid = current ? sha256Hex(object.bytes) === record.sha256 : !!object.etag && object.etag === normalizeEtag(record.etag);
    if (!valid || object.bytes.byteLength !== record.size) throw new BackupIntegrityError(`Integrity mismatch for backup blob ${key}`);
    return object;
  }

  async capture(snapshotId: string, previous?: IBackupSnapshotManifest): Promise<{
    readonly objects: IBackupObjectRecord[];
    readonly objectsUploaded: number;
    readonly objectsSkipped: number;
    readonly blobBytesUploaded: number;
  }> {
    const objects: IBackupObjectRecord[] = [];
    let objectsUploaded = 0;
    let objectsSkipped = 0;
    let blobBytesUploaded = 0;
    const old = new Map(previous?.objects.map(record => [`${record.bucket}/${record.key}`, record]));
    for (const bucket of this.cfg.sourceBuckets) {
      const listed = await this.cfg.sourceS3.listAll(bucket, '', true);
      await runPool(listed, this.cfg.concurrency ?? 6, async item => {
        const etag = normalizeEtag(item.etag);
        const key = item.key;
        const prior = old.get(`${bucket}/${key}`);
        if (previous?.format === INSTANCE_BACKUP_FORMAT && prior?.sha256 && etag && etag === prior.etag && item.size === prior.size) {
          const copied = await this.cfg.backupS3.copyBytes(this.cfg.backupBucket, this.key(previous.snapshotId, prior.sha256), this.key(snapshotId, prior.sha256));
          if (copied) {
            objects.push(prior);
            objectsSkipped++;
            return;
          }
        }
        const body = await this.cfg.sourceS3.getBytes(bucket, key, etag);
        if (!body || item.size !== body.bytes.byteLength || (etag && body.etag !== etag)) {
          throw new BackupIntegrityError(`Source object changed while capturing ${bucket}/${key}`);
        }
        const sha256 = sha256Hex(body.bytes);
        await this.cfg.backupS3.putBytes({ bucket: this.cfg.backupBucket, key: this.key(snapshotId, sha256), bytes: body.bytes, contentType: body.contentType });
        objects.push({ bucket, key, etag, size: item.size, sha256, contentType: body.contentType });
        objectsUploaded++;
        blobBytesUploaded += item.size;
      });
    }
    objects.sort((a, b) => a.bucket.localeCompare(b.bucket) || a.key.localeCompare(b.key));
    return { objects, objectsUploaded, objectsSkipped, blobBytesUploaded };
  }
}
