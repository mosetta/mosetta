import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SQLD_IMAGE = 'ghcr.io/tursodatabase/libsql-server:latest';
export const CADDY_IMAGE = 'caddy:2-alpine';

export async function runDocker(args, { timeoutMs = 60_000, allowFail = false } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('docker', args, {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    if (allowFail) {
      return {
        ok: false,
        stdout: String(error.stdout ?? '').trim(),
        stderr: String(error.stderr ?? '').trim(),
        message: error instanceof Error ? error.message : String(error),
      };
    }
    throw new Error(`docker ${args.join(' ')} failed: ${error.stderr || error.message}`);
  }
}

export async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export async function waitForHttpHealth(url, { timeoutMs = 30_000, intervalMs = 300 } = {}) {
  const deadline = performance.now() + timeoutMs;
  let lastErr = '';
  while (performance.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (res.ok || res.status === 404) return;
      lastErr = `HTTP ${res.status}`;
    } catch (error) {
      lastErr = error instanceof Error ? error.message : String(error);
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${url} (${lastErr})`);
}

/**
 * Collects FD count, VmRSS (MiB), and log pattern counts from a running sqld container.
 */
export async function inspectSqldContainer(containerName) {
  const fdRes = await runDocker(
    ['exec', containerName, 'sh', '-c', 'ls /proc/1/fd 2>/dev/null | wc -l'],
    { allowFail: true, timeoutMs: 10_000 },
  );
  const rssRes = await runDocker(
    ['exec', containerName, 'sh', '-c', "awk '/VmRSS:/ {print $2}' /proc/1/status 2>/dev/null"],
    { allowFail: true, timeoutMs: 10_000 },
  );
  const statsRes = await runDocker(
    ['stats', '--no-stream', '--format', '{{.MemUsage}}|{{.CPUPerc}}', containerName],
    { allowFail: true, timeoutMs: 15_000 },
  );
  const logsRes = await runDocker(['logs', containerName], { allowFail: true, timeoutMs: 15_000 });
  const combinedLogs = `${logsRes.stdout}\n${logsRes.stderr}`;

  const fdCount = Number.parseInt(fdRes.stdout, 10);
  const rssKb = Number.parseInt(rssRes.stdout, 10);
  const [memUsage = '', cpuPerc = ''] = statsRes.stdout.split('|');

  const countMatches = (re) => (combinedLogs.match(re) ?? []).length;

  return {
    container: containerName,
    fdCount: Number.isFinite(fdCount) ? fdCount : null,
    rssMiB: Number.isFinite(rssKb) ? Math.round((rssKb / 1024) * 100) / 100 : null,
    dockerMemUsage: memUsage.trim() || null,
    dockerCpuPerc: cpuPerc.trim() || null,
    logCounts: {
      grpcCode13: countMatches(/code:\s*13|Code:\s*Internal|"logger closed"/gi),
      deallocated: countMatches(/deallocated/gi),
      loggerClosed: countMatches(/logger closed/gi),
      namespaceDoesntExist: countMatches(/NamespaceDoesntExist|namespace .* doesn't exist/gi),
      failedPrecondition: countMatches(/FailedPrecondition|code:\s*9/gi),
    },
  };
}

/**
 * Isolated Docker network + container lab with guaranteed cleanup.
 */
export class DockerLab {
  constructor(prefix) {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    this.id = `mosetta-stress-${prefix}-${suffix}`.toLowerCase();
    this.networkName = `${this.id}-net`;
    this.containers = [];
    this.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `${this.id}-`));
  }

  async init() {
    await runDocker(['network', 'create', this.networkName]);
  }

  /**
   * Starts a sqld container (primary or replica) plus a Caddy path-mode namespace router (`/ns/<ns>/*` -> `Host: <ns>.sqld`).
   */
  async startSqldNode({
    name,
    role = 'primary',
    maxActiveNamespaces = 64,
    primaryGrpcTarget = null,
    nofile = 65536,
  }) {
    const containerName = `${this.id}-${name}`;
    const routerName = `${this.id}-${name}-ns`;
    const httpPort = await getFreePort();
    const adminPort = role === 'primary' ? await getFreePort() : null;
    const nsPort = await getFreePort();

    const sqldCmd = [
      'sqld',
      '--db-path',
      `/var/lib/sqld/${name}.sqld`,
      '--http-listen-addr',
      '0.0.0.0:8080',
      '--enable-namespaces',
      '--max-active-namespaces',
      String(maxActiveNamespaces),
    ];
    if (role === 'primary') {
      sqldCmd.push('--admin-listen-addr', '0.0.0.0:8081', '--grpc-listen-addr', '0.0.0.0:5001');
    } else {
      if (!primaryGrpcTarget) throw new Error('Replica node requires primaryGrpcTarget');
      sqldCmd.push('--primary-grpc-url', primaryGrpcTarget);
    }

    const dockerArgs = [
      'run', '-d',
      '--name', containerName,
      '--network', this.networkName,
      '--network-alias', name,
      '--ulimit', `nofile=${nofile}:${nofile}`,
      '-e', `SQLD_NODE=${role}`,
      '-e', 'RUST_LOG=info',
      '-p', `127.0.0.1:${httpPort}:8080`,
    ];
    if (adminPort) {
      dockerArgs.push('-p', `127.0.0.1:${adminPort}:8081`);
    }
    dockerArgs.push(SQLD_IMAGE, ...sqldCmd);

    await runDocker(dockerArgs);
    this.containers.push(containerName);
    await waitForHttpHealth(`http://127.0.0.1:${httpPort}/health`);

    const caddyfilePath = path.join(this.tmpDir, `Caddyfile.${name}`);
    const caddyfile = [
      ':8082 {',
      '\t@ns path_regexp ns ^/ns/([a-zA-Z0-9_-]+)(/.*)$',
      '\thandle @ns {',
      '\t\trewrite * {re.ns.2}',
      `\t\treverse_proxy ${name}:8080 {`,
      '\t\t\theader_up Host {re.ns.1}.sqld',
      '\t\t}',
      '\t}',
      '\trespond 404',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(caddyfilePath, caddyfile, 'utf8');

    await runDocker([
      'run', '-d',
      '--name', routerName,
      '--network', this.networkName,
      '--network-alias', `${name}-ns`,
      '-p', `127.0.0.1:${nsPort}:8082`,
      '-v', `${caddyfilePath}:/etc/caddy/Caddyfile:ro`,
      CADDY_IMAGE,
    ]);
    this.containers.push(routerName);
    await waitForHttpHealth(`http://127.0.0.1:${nsPort}/`);

    return {
      name,
      containerName,
      routerName,
      // Use `localhost` rather than `127.0.0.1` so `sqld --enable-namespaces` does not parse `127` as a namespace name.
      httpUrl: `http://localhost:${httpPort}`,
      adminUrl: adminPort ? `http://127.0.0.1:${adminPort}` : null,
      namespaceUrl: `http://127.0.0.1:${nsPort}`,
      grpcInternalUrl: `http://${name}:5001`,
    };
  }

  async stopContainer(containerName) {
    await runDocker(['stop', '-t', '2', containerName]);
  }

  async startContainer(containerName, healthUrl) {
    await runDocker(['start', containerName]);
    if (healthUrl) await waitForHttpHealth(healthUrl);
  }

  async teardown() {
    for (const name of [...this.containers].reverse()) {
      await runDocker(['rm', '-f', name], { allowFail: true });
    }
    this.containers = [];
    await runDocker(['network', 'rm', this.networkName], { allowFail: true });
    fs.rmSync(this.tmpDir, { recursive: true, force: true });
  }
}
