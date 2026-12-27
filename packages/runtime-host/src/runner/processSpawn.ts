import type { ChildProcess } from 'node:child_process';
import { RuntimeHostError } from '../errors/runtimeHostError';
import type { IRuntimeHostOptions } from '../types/runtimeTypes';

export interface IReadyAnnouncement {
  readonly event: string;
  readonly pid: number;
  readonly httpAddr: string;
  readonly internalAddr: string;
  readonly engine: string;
}

export function buildServeArgs(options: IRuntimeHostOptions, dataDir: string): string[] {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const internalPort = options.internalPort ?? 0;
  const args = [
    'serve',
    '--public', `${host}:${port}`,
    '--internal', `127.0.0.1:${internalPort}`,
    '--data-dir', dataDir,
    '--announce-json',
  ];
  if (options.sqlDir) args.push('--sql-dir', options.sqlDir);
  if (options.storageDir) args.push('--storage-dir', options.storageDir);
  if (options.syncMode) args.push('--sync-mode', options.syncMode);
  if (options.platformDomain) args.push('--platform-domain', options.platformDomain);
  if (options.projectsDomain) args.push('--projects-domain', options.projectsDomain);
  if (options.workers !== undefined) args.push('--workers', String(options.workers));
  if (options.mock) args.push('--mock');
  if (options.disableRateLimit) args.push('--disable-rate-limit');
  if (options.disableEdgeCache) args.push('--disable-edge-cache');
  if (options.role) args.push('--role', options.role);
  return args;
}

export function tryParseAnnouncement(line: string): IReadyAnnouncement | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<IReadyAnnouncement>;
    if (parsed.event === 'ready' && typeof parsed.httpAddr === 'string' && typeof parsed.internalAddr === 'string') {
      return {
        event: parsed.event,
        pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
        httpAddr: parsed.httpAddr,
        internalAddr: parsed.internalAddr,
        engine: typeof parsed.engine === 'string' ? parsed.engine : 'unknown',
      };
    }
    return null;
  } catch {
    // safe: ignore non-JSON informational stdout lines emitted prior to ready announcement
    return null;
  }
}

export function waitForReadyAnnouncement(
  child: ChildProcess,
  timeoutMs: number,
  stderrLines: string[],
): Promise<IReadyAnnouncement> {
  return new Promise((resolve, reject) => {
    let stdoutBuf = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function detach(): void {
      if (timer !== undefined) clearTimeout(timer);
      child.stdout?.removeAllListeners('data');
      child.removeAllListeners('error');
      child.removeAllListeners('exit');
    }

    function fail(err: RuntimeHostError): void {
      if (settled) return;
      settled = true;
      detach();
      reject(err);
    }

    function onData(chunk: Buffer): void {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const announced = tryParseAnnouncement(line);
        if (announced && !settled) {
          settled = true;
          detach();
          resolve(announced);
          return;
        }
      }
    }

    function onError(err: Error): void {
      fail(new RuntimeHostError('STARTUP_FAILED', `Failed to spawn mosetta-rt: ${err.message}`, { parentError: err }));
    }

    function onExit(code: number | null, signal: NodeJS.Signals | null): void {
      const tail = stderrLines.slice(-10).join('\n');
      const detail = tail ? `\n${tail}` : '';
      fail(new RuntimeHostError(
        'PROCESS_EXITED',
        `mosetta-rt exited before becoming ready (code=${String(code)}, signal=${String(signal)})${detail}`,
      ));
    }

    timer = setTimeout(() => {
      fail(new RuntimeHostError('STARTUP_TIMEOUT', `Timed out waiting ${timeoutMs}ms for mosetta-rt ready announcement`));
    }, timeoutMs);

    child.stdout?.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

export function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function onExit(): void {
      if (timer !== undefined) clearTimeout(timer);
      resolve(true);
    }
    timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}
