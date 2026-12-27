import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Errors } from '@mosetta/core';
import { RuntimeControlClient } from '../client/controlClient';
import { RuntimeHostError } from '../errors/runtimeHostError';
import { RuntimeBinaryResolver } from '../resolver/binaryResolver';
import type {
  IRuntimeCacheInvalidation,
  IRuntimeHostHandle,
  IRuntimeHostOptions,
  IRuntimeLogEntry,
  IRuntimeLogsOptions,
  IRuntimeModuleDeploy,
  IRuntimeModuleDeployResult,
  IRuntimeModuleEvict,
  IRuntimeModuleEvictResult,
  IRuntimeRouteRegistration,
  IRuntimeSecretInput,
  IRuntimeSqlMigrateResult,
  IRuntimeSqlMigration,
  IRuntimeStatus,
  IRuntimeStoragePut,
} from '../types/runtimeTypes';
import { buildServeArgs, waitForChildExit, waitForReadyAnnouncement } from './processSpawn';
import type { IReadyAnnouncement } from './processSpawn';

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const FS_CLEANUP_RETRY_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;

function terminateChild(child: ChildProcess, force: boolean): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    child.kill();
    return;
  }
  child.kill(force ? 'SIGKILL' : 'SIGTERM');
}

function cleanupTempDir(dir: string): void {
  try {
    fs.rmSync(dir, FS_CLEANUP_RETRY_OPTIONS);
  } catch {
    // safe: best-effort cleanup of ephemeral temp data directory
  }
}

/** Manages the lifecycle of a single `mosetta-rt` child process via its loopback Control Plane. */
export class RuntimeHostHandle implements IRuntimeHostHandle {
  readonly url: string;

  readonly internalUrl: string;

  readonly pid: number;

  readonly dataDir: string;

  readonly engine: string;

  private readonly child: ChildProcess;

  private readonly client: RuntimeControlClient;

  private readonly ownsDataDir: boolean;

  private readonly shutdownTimeoutMs: number;

  private closePromise: Promise<void> | null = null;

  constructor(params: {
    readonly child: ChildProcess;
    readonly client: RuntimeControlClient;
    readonly ready: IReadyAnnouncement;
    readonly dataDir: string;
    readonly ownsDataDir: boolean;
    readonly shutdownTimeoutMs: number;
  }) {
    this.child = params.child;
    this.client = params.client;
    this.url = `http://${params.ready.httpAddr}`;
    this.internalUrl = `http://${params.ready.internalAddr}`;
    this.pid = params.ready.pid || params.child.pid || 0;
    this.engine = params.ready.engine;
    this.dataDir = params.dataDir;
    this.ownsDataDir = params.ownsDataDir;
    this.shutdownTimeoutMs = params.shutdownTimeoutMs;
  }

  deployModule(spec: IRuntimeModuleDeploy): Promise<IRuntimeModuleDeployResult> {
    return this.client.deployModule(spec);
  }

  evictModule(spec: IRuntimeModuleEvict): Promise<IRuntimeModuleEvictResult> {
    return this.client.evictModule(spec);
  }

  registerRoute(route: IRuntimeRouteRegistration): Promise<{ readonly ok: boolean; readonly host: string }> {
    return this.client.registerRoute(route);
  }

  invalidateCache(spec?: IRuntimeCacheInvalidation): Promise<{ readonly ok: boolean; readonly scope: string }> {
    return this.client.invalidateCache(spec);
  }

  setSecret(secret: IRuntimeSecretInput): Promise<{ readonly ok: boolean }> {
    return this.client.setSecret(secret);
  }

  putObject(object: IRuntimeStoragePut): Promise<{ readonly ok: boolean; readonly size: number; readonly etag?: string }> {
    return this.client.putObject(object);
  }

  migrateSql(
    namespace: string,
    migrations: readonly IRuntimeSqlMigration[],
  ): Promise<IRuntimeSqlMigrateResult> {
    return this.client.migrateSql(namespace, migrations);
  }

  health(): Promise<IRuntimeStatus> {
    return this.client.status();
  }

  logs(options?: IRuntimeLogsOptions): AsyncIterable<IRuntimeLogEntry> {
    return this.client.logs(options);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  private async performClose(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try {
        await this.client.shutdown();
      } catch {
        // fallback: control channel already closed, terminate child directly
        terminateChild(this.child, false);
      }
      const exited = await waitForChildExit(this.child, this.shutdownTimeoutMs);
      if (!exited) {
        terminateChild(this.child, process.platform === 'win32');
        const afterTerm = await waitForChildExit(this.child, 1_500);
        if (!afterTerm) {
          terminateChild(this.child, true);
          await waitForChildExit(this.child, 1_500);
        }
      }
    }
    if (this.ownsDataDir) cleanupTempDir(this.dataDir);
  }
}

/**
 * Spawns `mosetta-rt serve` and returns a Control Plane handle (`IRuntimeHostHandle`).
 * Supports `port: 0` (`listen(0)`), passes the control token strictly via environment variable,
 * and never proxies HTTP/SQL/S3 data-plane traffic through Node.js.
 */
export async function createRuntime(options: IRuntimeHostOptions = {}): Promise<IRuntimeHostHandle> {
  const binary = RuntimeBinaryResolver.resolve({
    binaryPath: options.binaryPath,
    env: options.env,
  });
  const ownsDataDir = !options.dataDir;
  const dataDir = options.dataDir
    ? path.resolve(options.dataDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-rt-'));
  const controlToken = options.controlToken ?? crypto.randomBytes(32).toString('hex');
  const args = buildServeArgs(options, dataDir);

  const child = spawn(binary.path, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...(options.env ?? process.env),
      MOSETTA_RT_CONTROL_TOKEN: controlToken,
    },
  });

  const stderrLines: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    for (const rawLine of chunk.toString('utf8').split('\n')) {
      const line = rawLine.replace(/\r$/, '');
      if (!line.trim()) continue;
      stderrLines.push(line);
      if (stderrLines.length > 40) stderrLines.shift();
      options.onStderr?.(line);
    }
  });

  try {
    const ready = await waitForReadyAnnouncement(
      child,
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      stderrLines,
    );
    const client = new RuntimeControlClient({
      internalUrl: `http://${ready.internalAddr}`,
      controlToken,
      fetchImpl: options.fetchImpl,
    });
    return new RuntimeHostHandle({
      child,
      client,
      ready,
      dataDir,
      ownsDataDir,
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
    });
  } catch (caught) {
    terminateChild(child, true);
    await waitForChildExit(child, 1_000);
    if (ownsDataDir) cleanupTempDir(dataDir);
    const err = Errors.toError(caught);
    if (err instanceof RuntimeHostError) throw err;
    throw new RuntimeHostError('STARTUP_FAILED', err.message, { parentError: err });
  }
}
