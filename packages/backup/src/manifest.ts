import { Sha256StreamHasher } from '@mosetta/s3-media/http';

export const LEGACY_BACKUP_FORMAT = 'mosetta-backup-v1' as const;
export const INSTANCE_BACKUP_FORMAT = 'mosetta-backup-v2' as const;
export { LEGACY_SITE_ARCHIVE_FORMAT, SITE_ARCHIVE_FORMAT } from '@mosetta/host-platform/site-archive';
export type { ISiteArchiveFileRecord, ISiteArchiveManifest } from '@mosetta/host-platform/site-archive';

export interface IBackupDatabaseRecord {
  readonly namespace: string;
  readonly path: string;
  readonly compressedBytes: number;
  readonly rawBytes: number;
  readonly sha256: string;
}

export interface IBackupObjectRecord {
  readonly bucket: string;
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly sha256?: string;
  readonly contentType?: string;
}

export interface IBackupEnvRecord {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface IBackupSnapshotManifest {
  readonly format: typeof INSTANCE_BACKUP_FORMAT | typeof LEGACY_BACKUP_FORMAT;
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly nodeId?: string;
  readonly databases: readonly IBackupDatabaseRecord[];
  readonly buckets: readonly string[];
  readonly objects: readonly IBackupObjectRecord[];
  readonly env?: IBackupEnvRecord;
}

export interface IBackupRunResult {
  readonly snapshotId: string;
  readonly manifest: IBackupSnapshotManifest;
  readonly objectsUploaded: number;
  readonly objectsSkipped: number;
  readonly bytesUploaded: number;
  readonly prunedSnapshots: readonly string[];
}

export interface IVerifySnapshotResult {
  readonly ok: boolean;
  readonly snapshotId: string;
  readonly databasesChecked: number;
  readonly objectsChecked: number;
  readonly envVerified: boolean;
  readonly warnings?: readonly string[];
  readonly errors: readonly string[];
}

export interface IRestoreSnapshotResult {
  readonly snapshotId: string;
  readonly databasesRestored: readonly string[];
  readonly objectsRestored: number;
  readonly envText?: string;
}

export function sha256Hex(bytes: Uint8Array): string {
  return Sha256StreamHasher.hashHex(bytes);
}

export function formatSnapshotId(now: Date, suffix: string): string {
  const iso = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `${iso}-${suffix}`;
}

export function normalizePrefix(prefix: string | undefined): string {
  const clean = (prefix ?? '').trim().replace(/^\/+|\/+$/g, '');
  return clean ? `${clean}/` : '';
}
