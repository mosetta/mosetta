import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createBackupS3FromEnv,
  createInstanceBackupServiceFromEnv,
  createSitePortabilityServiceFromEnv,
  createSourceS3FromEnv,
  createSqldClientFromEnv,
  getSourceBucketsFromEnv,
  mergeEnvWithFile,
  parseCliArgs,
  parseDotEnv,
  readIntOption,
  readStringFlag,
} from '../src/cliConfig';
import { runBackupCli } from '../src/cli';
import { BackupConfigError } from '../src/errors';
import { InstanceBackupService } from '../src/instanceBackup';
import { SitePortabilityService } from '../src/siteArchive';

const BASE_ENV: Record<string, string> = {
  S3_INTERNAL_ENDPOINT: 'http://127.0.0.1:3900',
  S3_ACCESS_KEY_ID: 'src-key',
  S3_SECRET_ACCESS_KEY: 'src-secret',
  BACKUP_S3_ENDPOINT: 'http://127.0.0.1:3901',
  BACKUP_S3_ACCESS_KEY_ID: 'bak-key',
  BACKUP_S3_SECRET_ACCESS_KEY: 'bak-secret',
  BACKUP_S3_BUCKET: 'mosetta-backups',
  SQLD_PRIMARY_URL: 'http://127.0.0.1:8080',
};

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-backup-cli-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('cliConfig parsing and env helpers', () => {
  it('parses commands, positionals, key=value flags, value flags, and boolean flags', () => {
    expect(parseCliArgs([])).toEqual({
      command: 'help',
      positionals: [],
      flags: new Map(),
    });

    const parsed = parseCliArgs([
      'backup',
      'snap-1',
      '--keep',
      '14',
      '--env-file=/etc/mosetta/.env=prod',
      '--prune-blobs',
      '--out',
      'extra',
    ]);
    expect(parsed.command).toBe('backup');
    expect(parsed.positionals).toEqual(['snap-1']);
    expect(parsed.flags.get('keep')).toBe('14');
    expect(parsed.flags.get('env-file')).toBe('/etc/mosetta/.env=prod');
    expect(parsed.flags.get('prune-blobs')).toBe(true);
    expect(parsed.flags.get('out')).toBe('extra');
  });

  it('treats trailing flag and flag followed by another flag as boolean true', () => {
    const parsed = parseCliArgs(['restore', 'latest', '--no-databases', '--no-buckets']);
    expect(parsed.command).toBe('restore');
    expect(parsed.positionals).toEqual(['latest']);
    expect(parsed.flags.get('no-databases')).toBe(true);
    expect(parsed.flags.get('no-buckets')).toBe(true);
  });

  it('parses .env files with comments, quotes, CRLF, and malformed lines', () => {
    const content = [
      '# comment line',
      '   ',
      'INVALID_LINE_NO_EQUALS',
      '=missing-key',
      'PLAIN=hello',
      'DOUBLE="with spaces and = sign"',
      'SINGLE=\'single quoted\'',
      'TRIMMED =  spaced value  ',
    ].join('\r\n');

    expect(parseDotEnv(content)).toEqual({
      PLAIN: 'hello',
      DOUBLE: 'with spaces and = sign',
      SINGLE: 'single quoted',
      TRIMMED: 'spaced value',
    });
  });

  it('merges optional .env file while letting explicit non-empty env vars win', () => {
    const noFile = mergeEnvWithFile({ A: '1' }, undefined);
    expect(noFile.merged).toEqual({ A: '1' });
    expect(noFile.envText).toBeUndefined();

    const missing = mergeEnvWithFile({ A: '1' }, '/nonexistent/path/.env');
    expect(missing.merged).toEqual({ A: '1' });
    expect(missing.envText).toBeUndefined();

    const dir = makeTempDir();
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'FROM_FILE=fileVal\nOVERRIDE=fromFile\nEMPTY_OVERRIDE=keepFile\n', 'utf8');

    const res = mergeEnvWithFile(
      { OVERRIDE: 'fromEnv', EMPTY_OVERRIDE: '', UNDEF_OVERRIDE: undefined, EXTRA: 'envOnly' },
      envFile,
    );
    expect(res.envText).toContain('FROM_FILE=fileVal');
    expect(res.merged).toEqual({
      FROM_FILE: 'fileVal',
      OVERRIDE: 'fromEnv',
      EMPTY_OVERRIDE: 'keepFile',
      EXTRA: 'envOnly',
    });
  });

  it('reads string flags and validates positive integer options', () => {
    const flags = new Map<string, string | boolean>([
      ['name', '  hello  '],
      ['empty', '   '],
      ['bool', true],
    ]);
    expect(readStringFlag(flags, 'name')).toBe('hello');
    expect(readStringFlag(flags, 'empty')).toBeUndefined();
    expect(readStringFlag(flags, 'bool')).toBeUndefined();
    expect(readStringFlag(flags, 'missing')).toBeUndefined();

    expect(readIntOption(undefined, 30)).toBe(30);
    expect(readIntOption('', 30)).toBe(30);
    expect(readIntOption('12', 30)).toBe(12);
    expect(() => readIntOption('0', 30)).toThrow(BackupConfigError);
    expect(() => readIntOption('-3', 30)).toThrow(BackupConfigError);
    expect(() => readIntOption('abc', 30)).toThrow(BackupConfigError);
  });

  it('resolves default and deduplicated custom source buckets from env', () => {
    expect(getSourceBucketsFromEnv({})).toEqual([
      'mosetta-projects',
      'mosetta-code',
      'mosetta-code-private',
      'mosetta-cdn',
    ]);
    expect(getSourceBucketsFromEnv({
      S3_BUCKET_PROJECTS: 'shared-bucket',
      S3_BUCKET_CODE: 'shared-bucket',
      S3_BUCKET_CODE_PRIVATE: 'priv',
      S3_BUCKET_CDN: 'cdn',
    })).toEqual(['shared-bucket', 'priv', 'cdn']);
  });

  it('constructs sqld, S3, instance backup, and site portability clients and validates required env', () => {
    expect(createSqldClientFromEnv({})).toBeDefined();
    expect(createSqldClientFromEnv({
      SQLD_URL: 'http://sqld-alt:8080',
      SQLD_NAMESPACE_URL: 'http://ns:8080',
      SQLD_NAMESPACE_MODE: 'header',
      SQLD_ADMIN_URL: 'http://admin:8081',
      SQLD_AUTH_TOKEN: 'tok',
      SQLD_ADMIN_AUTH_TOKEN: 'adm',
    })).toBeDefined();
    expect(createSqldClientFromEnv({ SQLD_NAMESPACE_MODE: 'invalid-mode' })).toBeDefined();

    expect(() => createSourceS3FromEnv({})).toThrow(BackupConfigError);
    expect(() => createSourceS3FromEnv({ S3_ACCESS_KEY_ID: 'k' })).toThrow(BackupConfigError);
    expect(createSourceS3FromEnv(BASE_ENV)).toBeDefined();

    expect(() => createBackupS3FromEnv({})).toThrow(BackupConfigError);
    expect(() => createBackupS3FromEnv({ BACKUP_S3_ENDPOINT: 'http://x' })).toThrow(BackupConfigError);
    expect(createBackupS3FromEnv(BASE_ENV)).toBeDefined();

    expect(() => createInstanceBackupServiceFromEnv({ ...BASE_ENV, BACKUP_S3_BUCKET: '' })).toThrow(BackupConfigError);
    expect(createInstanceBackupServiceFromEnv({
      ...BASE_ENV,
      BACKUP_CONCURRENCY: 'not-a-number',
      BACKUP_S3_PREFIX: 'prod/',
      BACKUP_ENCRYPTION_KEY: 'secret-key',
      VPS_NODE_ID: 'node-1',
    })).toBeInstanceOf(InstanceBackupService);

    expect(createSitePortabilityServiceFromEnv(BASE_ENV)).toBeInstanceOf(SitePortabilityService);
    expect(createSitePortabilityServiceFromEnv({ ...BASE_ENV, S3_MUTABLE_OBJECTS_SQL: '1' })).toBeInstanceOf(SitePortabilityService);
  });
});

describe('runBackupCli command dispatch', () => {
  it('prints usage for help variants and throws on unknown commands', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await runBackupCli([], BASE_ENV)).toBe(0);
    expect(await runBackupCli(['help'], BASE_ENV)).toBe(0);
    expect(await runBackupCli(['--help'], BASE_ENV)).toBe(0);
    expect(await runBackupCli(['-h'], BASE_ENV)).toBe(0);
    expect(await runBackupCli(['backup', '--help'], BASE_ENV)).toBe(0);
    expect(logSpy).toHaveBeenCalledTimes(5);

    await expect(runBackupCli(['unknown-cmd'], BASE_ENV)).rejects.toThrow(BackupConfigError);
  });

  it('executes backup, list, verify, restore, and prune-blobs commands', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });

    const backupSpy = vi.spyOn(InstanceBackupService.prototype, 'backup').mockResolvedValue({
      snapshotId: 'snap-2026',
      manifest: {
        format: 'mosetta-instance-backup-v1',
        snapshotId: 'snap-2026',
        createdAt: '2026-12-08T00:00:00.000Z',
        databases: [{ namespace: 'registry', key: 'db/reg.sql.gz', sha256: 'a', rawBytes: 100, compressedBytes: 50 }],
        objects: [],
        env: { algorithm: 'aes-256-gcm', iv: 'iv', authTag: 'tag', ciphertext: 'ct' },
      },
      objectsUploaded: 2,
      objectsSkipped: 1,
      bytesUploaded: 2048,
      prunedSnapshots: ['snap-old'],
      prunedBlobs: { scanned: 5, deleted: 1, bytesReclaimed: 512 },
    } as never);

    expect(await runBackupCli(['backup', '--keep', '7', '--prune-blobs'], BASE_ENV)).toBe(0);
    expect(backupSpy).toHaveBeenCalledWith({ envText: undefined, keepSnapshots: 7, pruneBlobs: true });
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: true, snapshotId: 'snap-2026', envEncrypted: true });

    // --prune-blobs=false overrides BACKUP_PRUNE_BLOBS=1
    expect(await runBackupCli(['backup', '--prune-blobs=false'], { ...BASE_ENV, BACKUP_PRUNE_BLOBS: '1' })).toBe(0);
    expect(backupSpy).toHaveBeenLastCalledWith({ envText: undefined, keepSnapshots: undefined, pruneBlobs: false });

    const listSpy = vi.spyOn(InstanceBackupService.prototype, 'listSnapshots').mockResolvedValue([
      {
        format: 'mosetta-instance-backup-v1',
        snapshotId: 'snap-latest',
        createdAt: '2026-12-08T00:00:00.000Z',
        databases: [],
        objects: [],
      },
    ] as never);

    expect(await runBackupCli(['list'], BASE_ENV)).toBe(0);
    expect(JSON.parse(logs.at(-1)!)).toEqual([
      { snapshotId: 'snap-latest', createdAt: '2026-12-08T00:00:00.000Z', nodeId: null, databases: 0, objects: 0, envEncrypted: false },
    ]);

    const verifySpy = vi.spyOn(InstanceBackupService.prototype, 'verifySnapshot')
      .mockResolvedValueOnce({ ok: true, snapshotId: 'snap-latest', errors: [] } as never)
      .mockResolvedValueOnce({ ok: false, snapshotId: 'snap-explicit', errors: ['mismatch'] } as never);

    expect(await runBackupCli(['verify', 'latest'], BASE_ENV)).toBe(0);
    expect(verifySpy).toHaveBeenNthCalledWith(1, 'snap-latest');
    expect(await runBackupCli(['verify', 'snap-explicit'], BASE_ENV)).toBe(1);
    expect(verifySpy).toHaveBeenNthCalledWith(2, 'snap-explicit');

    // Empty snapshots throws BackupConfigError when resolving latest
    listSpy.mockResolvedValueOnce([]);
    await expect(runBackupCli(['verify'], BASE_ENV)).rejects.toThrow(BackupConfigError);

    const dir = makeTempDir();
    const envOut = path.join(dir, 'nested', '.env.restored');
    const restoreSpy = vi.spyOn(InstanceBackupService.prototype, 'restoreSnapshot').mockResolvedValue({
      snapshotId: 'snap-latest',
      databasesRestored: 0,
      objectsRestored: 3,
      envText: 'SECRET=restored\n',
    } as never);

    expect(await runBackupCli(['restore', 'latest', '--no-databases', '--env-out', envOut], BASE_ENV)).toBe(0);
    expect(restoreSpy).toHaveBeenCalledWith('snap-latest', { restoreDatabases: false, restoreBuckets: true });
    expect(fs.readFileSync(envOut, 'utf8')).toBe('SECRET=restored\n');
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: true, envDecrypted: true, envWritten: true });

    vi.spyOn(InstanceBackupService.prototype, 'pruneOrphanBlobs').mockResolvedValue({
      scanned: 10,
      deleted: 2,
      bytesReclaimed: 1024,
    } as never);
    expect(await runBackupCli(['prune-blobs'], BASE_ENV)).toBe(0);
    expect(JSON.parse(logs.at(-1)!)).toEqual({ ok: true, scanned: 10, deleted: 2, bytesReclaimed: 1024 });
  });

  it('executes export-site and import-site commands and validates required positionals', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });

    await expect(runBackupCli(['export-site'], BASE_ENV)).rejects.toThrow(BackupConfigError);
    await expect(runBackupCli(['import-site'], BASE_ENV)).rejects.toThrow(BackupConfigError);

    const dir = makeTempDir();
    const archiveOut = path.join(dir, 'exports', 'demo.tar.gz');
    const archiveBytes = new Uint8Array([1, 2, 3, 4]);

    vi.spyOn(SitePortabilityService.prototype, 'exportSite').mockResolvedValue({
      archiveBytes,
      manifest: {
        format: 'mosetta-site-archive-v1',
        projectId: 'proj-1',
        subdomain: 'demo',
        palettes: ['@mosetta/ui'],
        files: [{ path: 'pages/home.json' }],
        hasAppDatabase: true,
      },
    } as never);

    expect(await runBackupCli(['export-site', 'demo', '--out', archiveOut], BASE_ENV)).toBe(0);
    expect(new Uint8Array(fs.readFileSync(archiveOut))).toEqual(archiveBytes);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({
      ok: true,
      outputPath: archiveOut,
      archiveBytes: 4,
      projectId: 'proj-1',
      subdomain: 'demo',
    });

    const importSpy = vi.spyOn(SitePortabilityService.prototype, 'importSite').mockResolvedValue({
      targetProjectId: 'proj-2',
      manifest: { subdomain: 'demo' },
      contentFilesRestored: 3,
      mediaFilesRestored: 1,
      appDatabaseRestored: true,
      editorStateRestored: false,
    } as never);

    expect(await runBackupCli(['import-site', archiveOut, '--project-id', 'proj-2'], BASE_ENV)).toBe(0);
    expect(importSpy).toHaveBeenCalledWith(archiveBytes, { targetProjectId: 'proj-2' });
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: true, targetProjectId: 'proj-2', contentFilesRestored: 3 });
  });

  it('runs daemon loop once on start, catches snapshot errors, and exits cleanly on SIGTERM', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(InstanceBackupService.prototype, 'backup').mockRejectedValueOnce(new Error('transient s3 error'));

    const daemonPromise = runBackupCli(['daemon', '--interval-minutes', '60'], {
      ...BASE_ENV,
      BACKUP_RUN_ON_START: '1',
    });

    // Wait a tick for runOnce to settle and enter the wait loop, then signal SIGTERM
    await new Promise((resolve) => setTimeout(resolve, 25));
    process.emit('SIGTERM');

    expect(await daemonPromise).toBe(0);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('transient s3 error'));
  });
});
