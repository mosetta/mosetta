import { HranaShardRouter } from '@mosetta/sqlite-http';
import fs from 'node:fs';
import { BackupConfigError } from './errors';
import { InstanceBackupService } from './instanceBackup';
import { S3BackupBucketClient } from './s3BucketClient';
import type { IS3BackupEndpointConfig } from './s3BucketClient';
import { SitePortabilityService } from './siteArchive';
import { SqlSiteArchiveBucket } from './sqlSiteArchiveBucket';
import { SqldDumpClient } from './sqldDumpClient';

export interface IParsedCliArgs {
  readonly command: string;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | boolean>;
}

/** Parses `command [positionals...] [--flag value] [--bool-flag]`. */
export function parseCliArgs(argv: readonly string[]): IParsedCliArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags.set(token.slice(2, eq), token.slice(eq + 1));
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags.set(key, next);
          i += 1;
        } else {
          flags.set(key, true);
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return {
    command: positionals[0] ?? 'help',
    positionals: positionals.slice(1),
    flags,
  };
}

/** Parses KEY=VALUE lines from an `.env` file without mutating existing process env. */
export function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\''))) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

/** Loads an optional `.env` file, letting explicit `env` values win over file entries. */
export function mergeEnvWithFile(
  env: Record<string, string | undefined>,
  envFilePath?: string,
): { readonly merged: Record<string, string | undefined>; readonly envText?: string } {
  if (!envFilePath || !fs.existsSync(envFilePath)) {
    return { merged: { ...env } };
  }
  const envText = fs.readFileSync(envFilePath, 'utf8');
  const parsed = parseDotEnv(envText);
  const merged: Record<string, string | undefined> = { ...parsed };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== '') merged[key] = value;
  }
  return { merged, envText };
}

function requireEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new BackupConfigError(`Missing required environment variable: ${name}`);
  return value;
}

function sqlNamespaceMode(raw: string | undefined): 'header' | 'subdomain' | 'path' | undefined {
  const mode = raw?.trim();
  return mode === 'header' || mode === 'subdomain' || mode === 'path' ? mode : undefined;
}

export function createSqldClientFromEnv(env: Record<string, string | undefined>): SqldDumpClient {
  return new SqldDumpClient({
    url: env.SQLD_PRIMARY_URL?.trim() || env.SQLD_URL?.trim() || 'http://sqld:8080',
    shardRouter: HranaShardRouter.parse(env.SQLD_SHARDS),
    namespaceUrl: env.SQLD_NAMESPACE_URL?.trim() || undefined,
    namespaceMode: sqlNamespaceMode(env.SQLD_NAMESPACE_MODE),
    adminUrl: env.SQLD_ADMIN_URL?.trim() || undefined,
    authToken: env.SQLD_AUTH_TOKEN?.trim() || undefined,
    adminAuthToken: env.SQLD_ADMIN_AUTH_TOKEN?.trim() || undefined,
  });
}

function sourceS3Config(env: Record<string, string | undefined>): IS3BackupEndpointConfig {
  return {
    endpoint: env.S3_INTERNAL_ENDPOINT?.trim() || 'http://garage:3900',
    region: env.S3_REGION?.trim() || 'auto',
    credentials: {
      accessKeyId: requireEnv(env, 'S3_ACCESS_KEY_ID'),
      secretAccessKey: requireEnv(env, 'S3_SECRET_ACCESS_KEY'),
    },
  };
}

export function createSourceS3FromEnv(env: Record<string, string | undefined>): S3BackupBucketClient {
  return new S3BackupBucketClient(sourceS3Config(env));
}

export function createBackupS3FromEnv(env: Record<string, string | undefined>): S3BackupBucketClient {
  return new S3BackupBucketClient({
    endpoint: requireEnv(env, 'BACKUP_S3_ENDPOINT'),
    region: env.BACKUP_S3_REGION?.trim() || 'auto',
    credentials: {
      accessKeyId: requireEnv(env, 'BACKUP_S3_ACCESS_KEY_ID'),
      secretAccessKey: requireEnv(env, 'BACKUP_S3_SECRET_ACCESS_KEY'),
    },
  });
}

export function getSourceBucketsFromEnv(env: Record<string, string | undefined>): string[] {
  const list = [
    env.S3_BUCKET_PROJECTS?.trim() || 'mosetta-projects',
    env.S3_BUCKET_CODE?.trim() || 'mosetta-code',
    env.S3_BUCKET_CODE_PRIVATE?.trim() || 'mosetta-code-private',
    env.S3_BUCKET_CDN?.trim() || 'mosetta-cdn',
  ];
  return [...new Set(list.filter(Boolean))];
}

export function createInstanceBackupServiceFromEnv(env: Record<string, string | undefined>): InstanceBackupService {
  const concurrencyRaw = Number.parseInt(env.BACKUP_CONCURRENCY ?? '8', 10);
  return new InstanceBackupService({
    sourceS3: createSourceS3FromEnv(env),
    sourceBuckets: getSourceBucketsFromEnv(env),
    sqld: createSqldClientFromEnv(env),
    backupS3: createBackupS3FromEnv(env),
    backupBucket: requireEnv(env, 'BACKUP_S3_BUCKET'),
    backupPrefix: env.BACKUP_S3_PREFIX?.trim() || '',
    encryptionKey: env.BACKUP_ENCRYPTION_KEY?.trim() || undefined,
    nodeId: env.VPS_NODE_ID?.trim() || undefined,
    concurrency: Number.isFinite(concurrencyRaw) && concurrencyRaw > 0 ? concurrencyRaw : 8,
  });
}

export function createSitePortabilityServiceFromEnv(env: Record<string, string | undefined>): SitePortabilityService {
  const sqld = createSqldClientFromEnv(env);
  const projectsBucket = env.S3_BUCKET_PROJECTS?.trim() || 'mosetta-projects';
  const sqlContentManifests = env.S3_MUTABLE_OBJECTS_SQL === '1';
  return new SitePortabilityService({
    s3: sqlContentManifests
      ? new SqlSiteArchiveBucket(sourceS3Config(env), sqld.registryDatabase(), projectsBucket)
      : createSourceS3FromEnv(env),
    projectsBucket,
    cdnBucket: env.S3_BUCKET_CDN?.trim() || 'mosetta-cdn',
    sqld,
    sqlContentManifests,
  });
}

export function readStringFlag(flags: ReadonlyMap<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name);
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

export function readIntOption(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new BackupConfigError(`Expected a positive integer, received "${raw}"`);
  }
  return parsed;
}
