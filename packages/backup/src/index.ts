export {
  BackupConfigError,
  BackupCryptoError,
  BackupError,
  BackupIntegrityError,
  BackupTransportError,
} from './errors';
export type { IBackupErrorOptions } from './errors';

export { BackupEnvelopeCrypto } from './crypto';
export type { IEncryptedEnvelopeJson } from './crypto';

export {
  INSTANCE_BACKUP_FORMAT,
  SITE_ARCHIVE_FORMAT,
  formatSnapshotId,
  normalizePrefix,
  sha256Hex,
} from './manifest';
export type {
  IBackupDatabaseRecord,
  IBackupEnvRecord,
  IBackupObjectRecord,
  IBackupSnapshotManifest,
  ISiteArchiveFileRecord,
  ISiteArchiveManifest,
} from './manifest';

export { S3BackupBucketClient } from './s3BucketClient';
export type { IS3BackupEndpointConfig, IS3IncrementalSyncStats } from './s3BucketClient';

export { SqldDumpClient } from './sqldDumpClient';
export type { IProjectRowSummary, ISqldDumpClientConfig } from './sqldDumpClient';

export { InstanceBackupService } from './instanceBackup';
export type {
  IBackupRunResult,
  IInstanceBackupServiceConfig,
  IRestoreSnapshotResult,
  IVerifySnapshotResult,
} from './instanceBackup';

export { SitePortabilityService } from './siteArchive';
export type {
  ISiteExportResult,
  ISiteImportResult,
  ISitePortabilityConfig,
} from './siteArchive';

export { runBackupCli } from './cli';
export { parseCliArgs, parseDotEnv } from './cliConfig';
export type { IParsedCliArgs } from './cliConfig';
