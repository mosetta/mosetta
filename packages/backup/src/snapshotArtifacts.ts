import { Errors } from '@mosetta/core';
import { gunzip } from '@mosetta/tar';
import { BackupEnvelopeCrypto } from './crypto';
import { BackupIntegrityError } from './errors';
import { sha256Hex } from './manifest';
import type { IBackupDatabaseRecord, IBackupEnvRecord } from './manifest';
import { registryRecoveryDump } from './registryRecoveryDump';
import type { S3BackupBucketClient } from './s3BucketClient';

const DECODER = new TextDecoder();

export interface ISnapshotArtifactStore {
  readonly backupS3: S3BackupBucketClient;
  readonly backupBucket: string;
  readonly encryptionKey?: string;
}

export interface IPreparedDatabaseRestore {
  readonly namespace: string;
  readonly sql: Uint8Array;
}

/** Verifies and prepares database dumps and encrypted env artifacts for snapshot verification and preflighted restores. */
export class SnapshotArtifacts {
  constructor(private readonly store: ISnapshotArtifactStore) {}

  async verifyDatabase(dbRec: IBackupDatabaseRecord): Promise<string | null> {
    const obj = await this.store.backupS3.getBytes(this.store.backupBucket, dbRec.path);
    if (!obj) return `Missing database dump ${dbRec.path}`;
    try {
      const raw = await gunzip(obj.bytes);
      return sha256Hex(raw) === dbRec.sha256 ? null : `SHA-256 mismatch for database ${dbRec.namespace}`;
    } catch (caught) {
      // safe: corrupted gzip payload is reported in verification errors rather than crashing verifySnapshot
      return `Corrupted database dump ${dbRec.path}: ${Errors.toError(caught).message}`;
    }
  }

  async verifyEnv(envRec: IBackupEnvRecord): Promise<{ readonly verified: boolean; readonly error?: string }> {
    const envObj = await this.store.backupS3.getBytes(this.store.backupBucket, envRec.path);
    if (!envObj) return { verified: false, error: `Missing encrypted env ${envRec.path}` };
    if (sha256Hex(envObj.bytes) !== envRec.sha256) return { verified: false, error: 'SHA-256 mismatch for env.enc' };
    if (!this.store.encryptionKey) return { verified: false };
    try {
      await BackupEnvelopeCrypto.decrypt(envObj.bytes, this.store.encryptionKey);
      return { verified: true };
    } catch (caught) {
      // safe: wrong encryption key or malformed envelope is reported in verification errors
      return { verified: false, error: Errors.toError(caught).message };
    }
  }

  async decryptEnv(envRec: IBackupEnvRecord): Promise<string> {
    const envObj = await this.store.backupS3.getBytes(this.store.backupBucket, envRec.path);
    if (!envObj) throw new BackupIntegrityError(`Missing encrypted env ${envRec.path}`);
    if (sha256Hex(envObj.bytes) !== envRec.sha256) throw new BackupIntegrityError('SHA-256 mismatch for env.enc');
    return DECODER.decode(await BackupEnvelopeCrypto.decrypt(envObj.bytes, this.store.encryptionKey!));
  }

  async prepareDatabases(records: readonly IBackupDatabaseRecord[]): Promise<IPreparedDatabaseRestore[]> {
    const prepared: IPreparedDatabaseRestore[] = [];
    for (const dbRec of records) {
      const obj = await this.store.backupS3.getBytes(this.store.backupBucket, dbRec.path);
      if (!obj) throw new BackupIntegrityError(`Missing database dump ${dbRec.path}`);
      let raw: Uint8Array;
      try {
        raw = await gunzip(obj.bytes);
      } catch (caught) {
        throw new BackupIntegrityError(`Corrupted database dump ${dbRec.path}`, {
          parentError: Errors.toError(caught),
        });
      }
      if (sha256Hex(raw) !== dbRec.sha256) {
        throw new BackupIntegrityError(`SHA-256 mismatch for database "${dbRec.namespace}"`);
      }
      prepared.push({
        namespace: dbRec.namespace,
        sql: dbRec.namespace === 'default' ? registryRecoveryDump(raw) : raw,
      });
    }
    return prepared;
  }
}
