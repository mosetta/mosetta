import { gunzip, gzip } from '@mosetta/tar';
import { pruneOrphanBlobs } from './blobGc';
import type { IPruneBlobsResult } from './blobGc';
import { SnapshotObjects } from './snapshotObjects';
import { registryRecoveryDump } from './registryRecoveryDump';
import { BackupEnvelopeCrypto } from './crypto';
import { BackupConfigError, BackupIntegrityError } from './errors';
import { INSTANCE_BACKUP_FORMAT, LEGACY_BACKUP_FORMAT, formatSnapshotId, normalizePrefix, sha256Hex } from './manifest';
import type {
  IBackupDatabaseRecord,
  IBackupEnvRecord,
  IBackupRunResult as IManifestBackupRunResult,
  IBackupSnapshotManifest,
  IRestoreSnapshotResult,
  IVerifySnapshotResult,
} from './manifest';
import type { S3BackupBucketClient } from './s3BucketClient';
import type { SqldDumpClient } from './sqldDumpClient';

export interface IBackupRunResult extends IManifestBackupRunResult {
  readonly prunedBlobs?: IPruneBlobsResult;
}

export type { IPruneBlobsResult, IRestoreSnapshotResult, IVerifySnapshotResult };

export interface IInstanceBackupServiceConfig {
  readonly sourceS3: S3BackupBucketClient;
  readonly sourceBuckets: readonly string[];
  readonly sqld: SqldDumpClient;
  readonly backupS3: S3BackupBucketClient;
  readonly backupBucket: string;
  readonly backupPrefix?: string;
  readonly encryptionKey?: string;
  readonly nodeId?: string;
  readonly concurrency?: number;
  readonly now?: () => Date;
  readonly idSuffix?: () => string;
}

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

/**
 * Full VPS instance backup, verification, retention pruning, and disaster-recovery restore service.
 * Reuses unchanged objects through server-side copies and stores independently verifiable snapshots.
 */
export class InstanceBackupService {
  private readonly cfg: IInstanceBackupServiceConfig;

  private readonly prefix: string;

  private readonly snapshotObjects: SnapshotObjects;

  private readonly now: () => Date;

  private readonly idSuffix: () => string;

  constructor(config: IInstanceBackupServiceConfig) {
    if (!config.backupBucket?.trim()) throw new BackupConfigError('InstanceBackupService requires a non-empty backupBucket');
    this.cfg = config;
    this.prefix = normalizePrefix(config.backupPrefix);
    this.snapshotObjects = new SnapshotObjects(config, this.prefix);
    this.now = config.now ?? (() => new Date());
    this.idSuffix = config.idSuffix ?? (() => crypto.randomUUID());
  }

  async backup(options?: {
    readonly envText?: string;
    readonly keepSnapshots?: number;
    readonly pruneBlobs?: boolean;
  }): Promise<IBackupRunResult> {
    const createdAt = this.now();
    const snapshotId = formatSnapshotId(createdAt, this.idSuffix());
    const snapPrefix = `${this.prefix}snapshots/${snapshotId}/`;
    const { databases, dbBytesUploaded } = await this.backupDatabases(snapPrefix);
    const { objects, objectsUploaded, objectsSkipped, blobBytesUploaded } = await this.snapshotObjects.capture(snapshotId, (await this.committedSnapshots().next()).value);
    const env = await this.backupEnvIfEnabled(snapPrefix, options?.envText);
    const manifest: IBackupSnapshotManifest = {
      format: INSTANCE_BACKUP_FORMAT,
      snapshotId,
      createdAt: createdAt.toISOString(),
      ...(this.cfg.nodeId ? { nodeId: this.cfg.nodeId } : {}),
      databases,
      buckets: [...this.cfg.sourceBuckets],
      objects,
      ...(env ? { env } : {}),
    };
    const manifestBytes = ENCODER.encode(`${JSON.stringify(manifest, null, 2)}\n`);
    await this.cfg.backupS3.putBytes({ bucket: this.cfg.backupBucket, key: `${snapPrefix}manifest.json`, bytes: manifestBytes, contentType: 'application/json' });
    const prunedSnapshots = options?.keepSnapshots !== undefined ? await this.pruneSnapshots(options.keepSnapshots) : [];
    const prunedBlobs = options?.pruneBlobs ? await this.pruneOrphanBlobs() : undefined;
    return {
      snapshotId,
      manifest,
      objectsUploaded,
      objectsSkipped,
      bytesUploaded: dbBytesUploaded + blobBytesUploaded + manifestBytes.byteLength,
      prunedSnapshots,
      ...(prunedBlobs ? { prunedBlobs } : {}),
    };
  }

  async listSnapshots(): Promise<IBackupSnapshotManifest[]> {
    const manifests: IBackupSnapshotManifest[] = [];
    for await (const manifest of this.committedSnapshots()) manifests.push(manifest);
    return manifests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private async *committedSnapshots(): AsyncGenerator<IBackupSnapshotManifest, undefined> {
    const root = `${this.prefix}snapshots/`;
    const prefixes = await this.cfg.backupS3.listPrefixes(this.cfg.backupBucket, root);
    for (const prefix of prefixes.sort().reverse()) {
      if (!prefix.startsWith(root) || !/^[\w.-]+\/$/.test(prefix.slice(root.length))) continue;
      const obj = await this.cfg.backupS3.getBytes(this.cfg.backupBucket, `${prefix}manifest.json`);
      if (obj) yield JSON.parse(DECODER.decode(obj.bytes)) as IBackupSnapshotManifest;
    }
  }

  async loadManifest(snapshotId: string): Promise<IBackupSnapshotManifest> {
    const key = `${this.prefix}snapshots/${snapshotId}/manifest.json`;
    const obj = await this.cfg.backupS3.getBytes(this.cfg.backupBucket, key);
    if (!obj) throw new BackupIntegrityError(`Backup snapshot "${snapshotId}" manifest not found at ${key}`);
    const manifest = JSON.parse(DECODER.decode(obj.bytes)) as IBackupSnapshotManifest;
    if (manifest.format !== INSTANCE_BACKUP_FORMAT && manifest.format !== LEGACY_BACKUP_FORMAT) {
      throw new BackupIntegrityError(`Unsupported backup manifest format: ${String(manifest.format)}`);
    }
    return manifest;
  }

  async verifySnapshot(snapshotId: string): Promise<IVerifySnapshotResult> {
    const manifest = await this.loadManifest(snapshotId);
    const errors: string[] = [];
    for (const dbRec of manifest.databases) {
      const obj = await this.cfg.backupS3.getBytes(this.cfg.backupBucket, dbRec.path);
      if (!obj) {
        errors.push(`Missing database dump ${dbRec.path}`);
      } else if (sha256Hex(await gunzip(obj.bytes)) !== dbRec.sha256) {
        errors.push(`SHA-256 mismatch for database ${dbRec.namespace}`);
      }
    }
    for (const record of manifest.objects) {
      try {
        await this.snapshotObjects.read(manifest, record);
      } catch (error) {
        if (!(error instanceof BackupIntegrityError)) throw error;
        errors.push(error.message);
      }
    }
    const warnings = manifest.format === LEGACY_BACKUP_FORMAT && manifest.objects.length
      ? ['Historical objects were checked against their recorded size and S3 ETag. This format has no content SHA-256.'] : undefined;
    let envVerified = false;
    if (manifest.env) {
      const envObj = await this.cfg.backupS3.getBytes(this.cfg.backupBucket, manifest.env.path);
      if (!envObj) errors.push(`Missing encrypted env ${manifest.env.path}`);
      else if (sha256Hex(envObj.bytes) !== manifest.env.sha256) errors.push('SHA-256 mismatch for env.enc');
      else if (this.cfg.encryptionKey) {
        await BackupEnvelopeCrypto.decrypt(envObj.bytes, this.cfg.encryptionKey);
        envVerified = true;
      }
    }
    return { ok: errors.length === 0, snapshotId, databasesChecked: manifest.databases.length, objectsChecked: manifest.objects.length, envVerified, warnings, errors };
  }

  async restoreSnapshot(
    snapshotId: string,
    options?: { readonly restoreBuckets?: boolean; readonly restoreDatabases?: boolean },
  ): Promise<IRestoreSnapshotResult> {
    const manifest = await this.loadManifest(snapshotId);
    const databasesRestored: string[] = [];
    if (options?.restoreDatabases !== false) {
      for (const dbRec of manifest.databases) {
        const obj = await this.cfg.backupS3.getBytes(this.cfg.backupBucket, dbRec.path);
        if (!obj) throw new BackupIntegrityError(`Missing database dump ${dbRec.path}`);
        const raw = await gunzip(obj.bytes);
        if (sha256Hex(raw) !== dbRec.sha256) throw new BackupIntegrityError(`SHA-256 mismatch for database "${dbRec.namespace}"`);
        await this.cfg.sqld.restoreNamespace(dbRec.namespace, dbRec.namespace === 'default' ? registryRecoveryDump(raw) : raw);
        databasesRestored.push(dbRec.namespace);
      }
    }
    let objectsRestored = 0;
    if (options?.restoreBuckets !== false) {
      for (const rec of manifest.objects) {
        const downloaded = await this.snapshotObjects.read(manifest, rec);
        await this.cfg.sourceS3.putBytes({ bucket: rec.bucket, key: rec.key, bytes: downloaded.bytes, contentType: rec.contentType ?? downloaded.contentType });
        objectsRestored += 1;
      }
    }
    let envText: string | undefined;
    if (manifest.env && this.cfg.encryptionKey) {
      const envObj = await this.cfg.backupS3.getBytes(this.cfg.backupBucket, manifest.env.path);
      if (!envObj) throw new BackupIntegrityError(`Missing encrypted env ${manifest.env.path}`);
      if (sha256Hex(envObj.bytes) !== manifest.env.sha256) throw new BackupIntegrityError('SHA-256 mismatch for env.enc');
      envText = DECODER.decode(await BackupEnvelopeCrypto.decrypt(envObj.bytes, this.cfg.encryptionKey));
    }
    return { snapshotId, databasesRestored, objectsRestored, envText };
  }

  async pruneSnapshots(keepCount: number): Promise<string[]> {
    const toRemove = (await this.listSnapshots()).slice(Math.max(1, Math.trunc(keepCount)));
    const removedIds: string[] = [];
    for (const snap of toRemove) {
      for (const obj of await this.cfg.backupS3.listAll(this.cfg.backupBucket, `${this.prefix}snapshots/${snap.snapshotId}/`)) {
        await this.cfg.backupS3.deleteKey(this.cfg.backupBucket, obj.key);
      }
      removedIds.push(snap.snapshotId);
    }
    return removedIds;
  }

  async pruneOrphanBlobs(): Promise<IPruneBlobsResult> {
    const snapshots = await this.listSnapshots();
    return pruneOrphanBlobs({
      backupS3: this.cfg.backupS3,
      backupBucket: this.cfg.backupBucket,
      prefix: this.prefix,
      snapshots,
      concurrency: this.cfg.concurrency,
    });
  }

  private async backupDatabases(snapPrefix: string): Promise<{
    readonly databases: IBackupDatabaseRecord[];
    readonly dbBytesUploaded: number;
  }> {
    const projects = await this.cfg.sqld.listProjects();
    const namespaces = ['default'];
    for (const project of projects) {
      namespaces.push(`app-${project.id}`, `internal-${project.id}`);
    }

    const databases: IBackupDatabaseRecord[] = [];
    let dbBytesUploaded = 0;
    for (const ns of namespaces) {
      const dumped = await this.cfg.sqld.dumpNamespace(ns);
      if (!dumped) {
        if (ns === 'default') throw new BackupIntegrityError('The registry database is missing');
        continue;
      }
      const raw = ns === 'default' ? registryRecoveryDump(dumped) : dumped;
      const compressed = await gzip(raw);
      const path = `${snapPrefix}db/${ns}.sql.gz`;
      await this.cfg.backupS3.putBytes({
        bucket: this.cfg.backupBucket,
        key: path,
        bytes: compressed,
        contentType: 'application/gzip',
      });
      databases.push({
        namespace: ns,
        path,
        compressedBytes: compressed.byteLength,
        rawBytes: raw.byteLength,
        sha256: sha256Hex(raw),
      });
      dbBytesUploaded += compressed.byteLength;
    }
    return { databases, dbBytesUploaded };
  }

  private async backupEnvIfEnabled(snapPrefix: string, envText?: string): Promise<IBackupEnvRecord | undefined> {
    if (!envText || !this.cfg.encryptionKey) return undefined;
    const encrypted = await BackupEnvelopeCrypto.encrypt(envText, this.cfg.encryptionKey);
    const path = `${snapPrefix}env.enc`;
    await this.cfg.backupS3.putBytes({
      bucket: this.cfg.backupBucket,
      key: path,
      bytes: encrypted,
      contentType: 'application/json',
    });
    return { path, sha256: sha256Hex(encrypted), bytes: encrypted.byteLength };
  }
}
