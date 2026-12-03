import fs from 'node:fs';
import path from 'node:path';
import { Errors } from '@mosetta/core';
import {
  createInstanceBackupServiceFromEnv,
  createSitePortabilityServiceFromEnv,
  mergeEnvWithFile,
  parseCliArgs,
  readIntOption,
  readStringFlag,
} from './cliConfig';
import type { IParsedCliArgs } from './cliConfig';
import { BackupConfigError } from './errors';
import type { InstanceBackupService } from './instanceBackup';

const USAGE = [
  'Mosetta Backup, VPS Migration & Site Portability CLI',
  '',
  'Commands:',
  '  backup [--env-file <path>] [--keep <N>] [--prune-blobs]',
  '  list [--env-file <path>]',
  '  verify [snapshotId|latest] [--env-file <path>]',
  '  restore [snapshotId|latest] [--no-databases] [--no-buckets] [--env-out <path>] [--env-file <path>]',
  '  prune-blobs [--env-file <path>]',
  '  export-site <subdomain|projectId> [--out <file.tar.gz>] [--env-file <path>]',
  '  import-site <file.tar.gz> [--project-id <uuid>] [--env-file <path>]',
  '  daemon [--env-file <path>] [--interval-minutes <N>] [--keep <N>] [--prune-blobs]',
].join('\n');

async function resolveSnapshotId(service: InstanceBackupService, requested?: string): Promise<string> {
  if (requested && requested !== 'latest') return requested;
  const snapshots = await service.listSnapshots();
  if (snapshots.length === 0) {
    throw new BackupConfigError('No backup snapshots found in the configured backup bucket');
  }
  return snapshots[0].snapshotId;
}

async function runBackupCommand(
  parsed: IParsedCliArgs,
  env: Record<string, string | undefined>,
  envText?: string,
): Promise<number> {
  const service = createInstanceBackupServiceFromEnv(env);
  const keepRaw = readStringFlag(parsed.flags, 'keep') ?? env.BACKUP_RETENTION_COUNT;
  const keepSnapshots = keepRaw ? readIntOption(keepRaw, 30) : undefined;
  const pruneFlag = parsed.flags.get('prune-blobs');
  const pruneBlobs = pruneFlag !== undefined
    ? pruneFlag !== 'false' && pruneFlag !== '0'
    : /^(1|true)$/i.test(env.BACKUP_PRUNE_BLOBS?.trim() ?? '');
  const result = await service.backup({ envText, keepSnapshots, pruneBlobs });
  console.log(
    JSON.stringify(
      {
        ok: true,
        snapshotId: result.snapshotId,
        createdAt: result.manifest.createdAt,
        databases: result.manifest.databases.map((d) => ({
          namespace: d.namespace,
          rawBytes: d.rawBytes,
          compressedBytes: d.compressedBytes,
        })),
        objectsTotal: result.manifest.objects.length,
        objectsUploaded: result.objectsUploaded,
        objectsSkipped: result.objectsSkipped,
        bytesUploaded: result.bytesUploaded,
        envEncrypted: Boolean(result.manifest.env),
        prunedSnapshots: result.prunedSnapshots,
        ...(result.prunedBlobs ? { prunedBlobs: result.prunedBlobs } : {}),
      },
      null,
      2,
    ),
  );
  return 0;
}

async function runPruneBlobsCommand(env: Record<string, string | undefined>): Promise<number> {
  const service = createInstanceBackupServiceFromEnv(env);
  const result = await service.pruneOrphanBlobs();
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  return 0;
}

async function runListCommand(env: Record<string, string | undefined>): Promise<number> {
  const service = createInstanceBackupServiceFromEnv(env);
  const snapshots = await service.listSnapshots();
  console.log(
    JSON.stringify(
      snapshots.map((s) => ({
        snapshotId: s.snapshotId,
        createdAt: s.createdAt,
        nodeId: s.nodeId ?? null,
        databases: s.databases.length,
        objects: s.objects.length,
        envEncrypted: Boolean(s.env),
      })),
      null,
      2,
    ),
  );
  return 0;
}

async function runVerifyCommand(parsed: IParsedCliArgs, env: Record<string, string | undefined>): Promise<number> {
  const service = createInstanceBackupServiceFromEnv(env);
  const snapshotId = await resolveSnapshotId(service, parsed.positionals[0]);
  const result = await service.verifySnapshot(snapshotId);
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

async function runRestoreCommand(parsed: IParsedCliArgs, env: Record<string, string | undefined>): Promise<number> {
  const service = createInstanceBackupServiceFromEnv(env);
  const snapshotId = await resolveSnapshotId(service, parsed.positionals[0]);
  const restoreDatabases = !parsed.flags.has('no-databases');
  const restoreBuckets = !parsed.flags.has('no-buckets');
  const envOut = readStringFlag(parsed.flags, 'env-out');

  const result = await service.restoreSnapshot(snapshotId, { restoreDatabases, restoreBuckets });
  let envWritten = false;
  if (envOut && result.envText !== undefined) {
    fs.mkdirSync(path.dirname(path.resolve(envOut)), { recursive: true });
    fs.writeFileSync(envOut, result.envText, { mode: 0o600 });
    envWritten = true;
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        snapshotId: result.snapshotId,
        databasesRestored: result.databasesRestored,
        objectsRestored: result.objectsRestored,
        envDecrypted: result.envText !== undefined,
        envWritten,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function runExportSiteCommand(parsed: IParsedCliArgs, env: Record<string, string | undefined>): Promise<number> {
  const target = parsed.positionals[0]?.trim();
  if (!target) throw new BackupConfigError('export-site requires <subdomain|projectId>');
  const service = createSitePortabilityServiceFromEnv(env);
  const exported = await service.exportSite(target);
  const outPath = readStringFlag(parsed.flags, 'out') ?? `${exported.manifest.subdomain}.mosetta-site.tar.gz`;
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, exported.archiveBytes);
  console.log(
    JSON.stringify(
      {
        ok: true,
        outputPath: outPath,
        archiveBytes: exported.archiveBytes.byteLength,
        projectId: exported.manifest.projectId,
        subdomain: exported.manifest.subdomain,
        palettes: exported.manifest.palettes,
        filesCount: exported.manifest.files.length,
        hasAppDatabase: exported.manifest.hasAppDatabase,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function runImportSiteCommand(parsed: IParsedCliArgs, env: Record<string, string | undefined>): Promise<number> {
  const archivePath = parsed.positionals[0]?.trim();
  if (!archivePath) throw new BackupConfigError('import-site requires <file.tar.gz>');
  const bytes = new Uint8Array(fs.readFileSync(archivePath));
  const service = createSitePortabilityServiceFromEnv(env);
  const targetProjectId = readStringFlag(parsed.flags, 'project-id');
  const imported = await service.importSite(bytes, targetProjectId ? { targetProjectId } : undefined);
  console.log(
    JSON.stringify(
      {
        ok: true,
        targetProjectId: imported.targetProjectId,
        sourceSubdomain: imported.manifest.subdomain,
        contentFilesRestored: imported.contentFilesRestored,
        mediaFilesRestored: imported.mediaFilesRestored,
        appDatabaseRestored: imported.appDatabaseRestored,
        editorStateRestored: imported.editorStateRestored,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function runDaemonCommand(
  parsed: IParsedCliArgs,
  env: Record<string, string | undefined>,
  envFilePath?: string,
): Promise<number> {
  const intervalMin = readIntOption(
    readStringFlag(parsed.flags, 'interval-minutes') ?? env.BACKUP_INTERVAL_MINUTES,
    360,
  );
  const runOnStart = (env.BACKUP_RUN_ON_START ?? '1').trim() !== '0';
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeWait: (() => void) | undefined;

  const stop = (): void => {
    stopped = true;
    if (timer) clearTimeout(timer);
    wakeWait?.();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const runOnce = async (): Promise<void> => {
    const fresh = mergeEnvWithFile(env, envFilePath);
    try {
      await runBackupCommand(parsed, fresh.merged, fresh.envText);
    } catch (caught) {
      console.error(`[backup-daemon] snapshot failed: ${Errors.toError(caught).message}`);
    }
  };

  console.info(`[backup-daemon] started (interval=${intervalMin}m, runOnStart=${runOnStart})`);
  if (runOnStart && !stopped) await runOnce();
  while (!stopped) {
    await new Promise<void>((resolve) => {
      wakeWait = resolve;
      timer = setTimeout(resolve, intervalMin * 60_000);
    });
    wakeWait = undefined;
    timer = undefined;
    if (!stopped) await runOnce();
  }
  console.info('[backup-daemon] stopped');
  return 0;
}

type TCommandHandler = (ctx: {
  readonly parsed: IParsedCliArgs;
  readonly env: Record<string, string | undefined>;
  readonly envText?: string;
  readonly envFilePath?: string;
}) => Promise<number>;

const COMMAND_HANDLERS: Readonly<Record<string, TCommandHandler>> = {
  backup: (ctx) => runBackupCommand(ctx.parsed, ctx.env, ctx.envText),
  list: (ctx) => runListCommand(ctx.env),
  verify: (ctx) => runVerifyCommand(ctx.parsed, ctx.env),
  restore: (ctx) => runRestoreCommand(ctx.parsed, ctx.env),
  'prune-blobs': (ctx) => runPruneBlobsCommand(ctx.env),
  'export-site': (ctx) => runExportSiteCommand(ctx.parsed, ctx.env),
  'import-site': (ctx) => runImportSiteCommand(ctx.parsed, ctx.env),
  daemon: (ctx) => runDaemonCommand(ctx.parsed, ctx.env, ctx.envFilePath),
};

const HELP_COMMANDS = new Set(['help', '--help', '-h']);

/** Main CLI entrypoint for `@mosetta/backup`. Returns process exit code. */
export async function runBackupCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (HELP_COMMANDS.has(parsed.command) || parsed.flags.has('help')) {
    console.log(USAGE);
    return 0;
  }

  const handler = COMMAND_HANDLERS[parsed.command];
  if (!handler) {
    throw new BackupConfigError(`Unknown command "${parsed.command}". Run with --help for usage.`);
  }

  const envFilePath = readStringFlag(parsed.flags, 'env-file') ?? env.BACKUP_ENV_FILE?.trim() ?? undefined;
  const { merged, envText } = mergeEnvWithFile(env, envFilePath);
  return handler({ parsed, env: merged, envText, envFilePath });
}
