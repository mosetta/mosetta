import { BackupIntegrityError } from './errors';
import { INSTANCE_BACKUP_FORMAT, LEGACY_BACKUP_FORMAT } from './manifest';
import type { IBackupSnapshotManifest } from './manifest';
import type { S3BackupBucketClient } from './s3BucketClient';

export interface IPruneBlobsOptions {
  readonly backupS3: S3BackupBucketClient;
  readonly backupBucket: string;
  readonly prefix: string;
  readonly snapshots: readonly IBackupSnapshotManifest[];
  readonly concurrency?: number;
}

export interface IPruneBlobsResult {
  readonly snapshotsScanned: number;
  readonly blobsScanned: number;
  readonly blobsKept: number;
  readonly blobsDeleted: number;
  readonly bytesReclaimed: number;
  readonly deletedKeys: readonly string[];
  readonly skippedReason?: string;
}

function isArrayValue(value: unknown): boolean {
  return Array.isArray(value);
}

function collectReferencedBlobKeys(
  snapshots: readonly IBackupSnapshotManifest[],
  blobsPrefix: string,
): Set<string> {
  const referenced = new Set<string>();
  for (const manifest of snapshots) {
    if ((manifest.format !== INSTANCE_BACKUP_FORMAT && manifest.format !== LEGACY_BACKUP_FORMAT) || !isArrayValue(manifest.objects)) {
      throw new BackupIntegrityError(
        `Cannot prune orphan blobs: invalid snapshot manifest "${String(manifest.snapshotId)}"`,
      );
    }
    if (manifest.format === INSTANCE_BACKUP_FORMAT) continue;
    for (const rec of manifest.objects) {
      referenced.add(`${blobsPrefix}${rec.bucket}/${rec.key}`);
    }
  }
  return referenced;
}

async function runDeletePool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let index = 0;
  const lanes = Array.from({ length: limit }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await worker(current);
    }
  });
  await Promise.all(lanes);
}

/**
 * Deletes blobs under `${prefix}blobs/` that are not referenced by any retained snapshot manifest.
 * Refuses to delete anything when zero snapshots exist to prevent accidental wipes on empty/wrong prefixes.
 */
export async function pruneOrphanBlobs(options: IPruneBlobsOptions): Promise<IPruneBlobsResult> {
  const blobsPrefix = `${options.prefix}blobs/`;
  const existing = await options.backupS3.listAll(options.backupBucket, blobsPrefix);

  if (options.snapshots.length === 0) {
    return {
      snapshotsScanned: 0,
      blobsScanned: existing.length,
      blobsKept: existing.length,
      blobsDeleted: 0,
      bytesReclaimed: 0,
      deletedKeys: [],
      skippedReason: 'No retained snapshots found; skipping blob garbage collection for safety',
    };
  }

  const referenced = collectReferencedBlobKeys(options.snapshots, blobsPrefix);
  const orphans = existing.filter((obj) => !referenced.has(obj.key));

  const deletedKeys: string[] = [];
  let bytesReclaimed = 0;
  if (orphans.length > 0) {
    await runDeletePool(orphans, options.concurrency ?? 8, async (obj) => {
      await options.backupS3.deleteKey(options.backupBucket, obj.key);
      deletedKeys.push(obj.key);
      bytesReclaimed += obj.size;
    });
  }
  deletedKeys.sort();

  return {
    snapshotsScanned: options.snapshots.length,
    blobsScanned: existing.length,
    blobsKept: existing.length - deletedKeys.length,
    blobsDeleted: deletedKeys.length,
    bytesReclaimed,
    deletedKeys,
  };
}
