import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { certificates } from '../../packages/sql/test/fixtures/certs.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
export const VPS_DIR = path.join(REPO_ROOT, 'deploy', 'vps');

export const PLATFORM_DOMAIN = 'mosetta.localtest';
export const PROJECTS_DOMAIN = 'sites.localtest';
export const BACKUP_BUCKET = 'mosetta-backups';

export function docker(args, options = {}) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    timeout: options.timeout ?? 180_000,
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    env: options.env ?? process.env,
    cwd: options.cwd ?? REPO_ROOT,
  }).trim();
}

export function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function detectRuntimeImage() {
  const explicit = process.env.MOSETTA_DR_IMAGE?.trim();
  if (explicit) return explicit;
  const raw = docker(['images', '--format', '{{.Repository}}:{{.Tag}}']);
  const candidates = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(mosetta-stage-runtime|mosetta-sql-host|mosetta-embedded):/.test(line) && !line.endsWith(':<none>'));
  for (const image of candidates) {
    try {
      docker([
        'run', '--rm', '--network', 'none', '--entrypoint', 'sh',
        image, '-c', 'test -x /opt/mosetta/workerd && test -f /opt/mosetta/sqld.node',
      ], { timeout: 20_000 });
      return image;
    } catch {
      // keep searching for an image containing both workerd and sqld.node
    }
  }
  throw new Error(
    'No local embedded-runtime Docker image found. Set MOSETTA_DR_IMAGE=<image> '
    + 'or build target embedded-runtime from deploy/vps/single/Dockerfile.',
  );
}

export function buildBackupImage(tag, tempDir) {
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'packages', 'backup', 'scripts', 'bundleCli.mjs')], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    timeout: 60_000,
  });
  const ctxDir = path.join(tempDir, 'backup-image-ctx');
  fs.mkdirSync(ctxDir, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'packages', 'backup', 'dist', 'backup.mjs'), path.join(ctxDir, 'backup.mjs'));
  const baseImage = process.env.MOSETTA_DR_NODE_IMAGE?.trim() || 'node:24-alpine';
  fs.writeFileSync(
    path.join(ctxDir, 'Dockerfile'),
    `FROM ${baseImage}\nWORKDIR /app\nCOPY backup.mjs ./backup.mjs\nENTRYPOINT ["node", "/app/backup.mjs"]\nCMD ["daemon"]\n`,
    'utf8',
  );
  docker(['build', '-q', '-t', tag, ctxDir], { timeout: 120_000 });
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function signS3Request({ method, url, region, accessKeyId, secretAccessKey, body = Buffer.alloc(0) }) {
  const parsed = new URL(url);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const canonicalHeaders = `host:${parsed.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    method,
    parsed.pathname,
    parsed.search ? parsed.search.slice(1) : '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return {
    host: parsed.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function rawHttpRequest({ port, host, method = 'GET', path: reqPath = '/', headers = {}, body = null, timeoutMs = 30_000 }) {
  return new Promise((resolve, reject) => {
    const bodyBuf = body === null || body === undefined
      ? null
      : Buffer.isBuffer(body) ? body : Buffer.from(body);
    const mergedHeaders = { ...headers };
    if (host) mergedHeaders.host = host;
    if (bodyBuf !== null && mergedHeaders['content-length'] === undefined) {
      mergedHeaders['content-length'] = String(bodyBuf.byteLength);
    }
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: reqPath, headers: mergedHeaders, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: buf,
            text: () => buf.toString('utf8'),
            json: () => JSON.parse(buf.toString('utf8')),
          });
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`HTTP ${method} ${reqPath} timed out after ${timeoutMs}ms`)));
    if (bodyBuf !== null) req.write(bodyBuf);
    req.end();
  });
}

export async function startExternalBackupS3({ projectName, accessKeyId, secretAccessKey }) {
  const networkName = `${projectName}-backup-net`;
  const volumeName = `${projectName}-backup-s3-data`;
  const containerName = `${projectName}-backup-s3`;
  const hostPort = await findFreePort();
  const image = process.env.MOSETTA_DR_BACKUP_S3_IMAGE?.trim() || 'rustfs/rustfs:latest';

  docker(['network', 'create', networkName]);
  docker(['volume', 'create', volumeName]);
  docker([
    'run', '-d',
    '--name', containerName,
    '--network', networkName,
    '--network-alias', 'backup-s3',
    '-p', `127.0.0.1:${hostPort}:9000`,
    '-e', `RUSTFS_ACCESS_KEY=${accessKeyId}`,
    '-e', `RUSTFS_SECRET_KEY=${secretAccessKey}`,
    '-e', 'RUSTFS_ADDRESS=:9000',
    '-v', `${volumeName}:/data`,
    image,
  ]);

  const bucketUrl = `http://127.0.0.1:${hostPort}/${BACKUP_BUCKET}`;
  for (let i = 0; i < 60; i += 1) {
    try {
      const headers = signS3Request({ method: 'PUT', url: bucketUrl, region: 'us-east-1', accessKeyId, secretAccessKey });
      const res = await rawHttpRequest({ port: hostPort, host: `127.0.0.1:${hostPort}`, method: 'PUT', path: `/${BACKUP_BUCKET}`, headers });
      if (res.status === 200 || res.status === 409) {
        return { networkName, volumeName, containerName, hostPort };
      }
    } catch {
      // rustfs still starting
    }
    await sleep(500);
  }
  const logs = (() => { try { return docker(['logs', containerName]); } catch { return ''; } })();
  throw new Error(`External backup S3 container did not become ready. Logs:\n${logs.slice(-1500)}`);
}

export function stopExternalBackupS3(ext) {
  if (!ext) return;
  try { docker(['rm', '-f', ext.containerName], { timeout: 30_000 }); } catch {}
  try { docker(['volume', 'rm', '-f', ext.volumeName], { timeout: 30_000 }); } catch {}
  try { docker(['network', 'rm', ext.networkName], { timeout: 30_000 }); } catch {}
}

export function generateSqlTls(runtimeImage, tlsVolumeName, tempDir) {
  const certDir = path.join(tempDir, `certs-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(certDir, { recursive: true });
  certificates(certDir, ['primary']);
  docker(['volume', 'create', tlsVolumeName]);
  docker([
    'run', '--rm', '--network', 'none',
    '-v', `${tlsVolumeName}:/tls`,
    '-v', `${path.join(certDir, 'primary')}:/src:ro`,
    '--entrypoint', 'sh', runtimeImage, '-ec',
    'cp /src/*.pem /tls/ && chown -R 1000:1000 /tls && chmod 700 /tls && chmod 600 /tls/*.pem',
  ]);
  fs.rmSync(certDir, { recursive: true, force: true });
}

export function initCompactVolumes({ runtimeImage, storageVolumeName, sqlVolumeName }) {
  docker(['volume', 'create', storageVolumeName]);
  docker(['volume', 'create', sqlVolumeName]);
  docker([
    'run', '--rm', '--network', 'none',
    '-v', `${storageVolumeName}:/data/storage`,
    '-v', `${sqlVolumeName}:/data/sql`,
    '--entrypoint', 'sh', runtimeImage, '-ec',
    'chown -R 1000:1000 /data/storage /data/sql && chmod 700 /data/storage /data/sql',
  ]);
  // Initialize FsMediaStore digest index (.objects.sqlite) and write .sealed.json as uid 1000
  docker([
    'run', '--rm', '--network', 'none', '--user', '1000:1000',
    '-v', `${storageVolumeName}:/data/storage`,
    '--entrypoint', 'node', runtimeImage,
    '--input-type=module', '-e',
    'import fs from "node:fs";'
    + 'import { DatabaseSync } from "node:sqlite";'
    + 'const db = new DatabaseSync("/data/storage/.objects.sqlite");'
    + 'db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;'
    + ' CREATE TABLE IF NOT EXISTS source (id INTEGER PRIMARY KEY, origin TEXT NOT NULL);'
    + ' CREATE TABLE IF NOT EXISTS objects (bucket TEXT NOT NULL, key TEXT NOT NULL, size INTEGER NOT NULL, etag TEXT NOT NULL, contentType TEXT NOT NULL, cacheControl TEXT NOT NULL, touched INTEGER NOT NULL, staged TEXT, metadata TEXT, PRIMARY KEY (bucket, key));'
    + ' CREATE INDEX IF NOT EXISTS lru ON objects (touched);");'
    + 'db.prepare("INSERT OR IGNORE INTO source VALUES (1, ?)").run("digest:v1");'
    + 'db.close();'
    + 'fs.writeFileSync("/data/storage/.sealed.json", JSON.stringify({ origin: "vps-dr-bootstrap", manifest: {} }) + "\\n", { mode: 0o600 });',
  ]);
}

export function writeLocalCaddyfile(filePath) {
  const content = [
    '{',
    '  auto_https off',
    '  admin off',
    '}',
    '',
    ':80 {',
    '  @s3 host s3.{$PLATFORM_DOMAIN}',
    '  handle @s3 {',
    '    reverse_proxy garage:3900',
    '  }',
    '',
    '  @code_sql {',
    '    host code.{$PLATFORM_DOMAIN}',
    '    method GET HEAD',
    '    path_regexp ^/projects/[a-z0-9][a-z0-9-]*/(index[.]json|deps/index[.]json|drafts/pool[.]json)$',
    '  }',
    '  handle @code_sql {',
    '    reverse_proxy edge-runtime:9000',
    '  }',
    '',
    '  @code host code.{$PLATFORM_DOMAIN}',
    '  handle @code {',
    '    reverse_proxy garage:3902 {',
    '      header_up Host {$S3_BUCKET_CODE:mosetta-code}.web.garage.internal',
    '    }',
    '  }',
    '',
    '  @cdn host cdn.{$PLATFORM_DOMAIN}',
    '  handle @cdn {',
    '    reverse_proxy garage:3902 {',
    '      header_up Host {$S3_BUCKET_CDN:mosetta-cdn}.web.garage.internal',
    '    }',
    '  }',
    '',
    '  handle {',
    '    reverse_proxy edge-runtime:9000 {',
    '      header_up X-Forwarded-Proto https',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(filePath, content, 'utf8');
}

export function writeDrComposeOverride({
  filePath,
  caddyfilePath,
  envFilePath,
  runtimeImage,
  backupImage,
  backupNetworkName,
  storageVolumeName,
  sqlVolumeName,
  tlsVolumeName,
  ports,
  sqlBootstrap,
}) {
  const yaml = `services:
  caddy:
    ports: !override
      - "127.0.0.1:${ports.httpPort}:80"
    volumes: !override
      - ${caddyfilePath}:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
  edge-runtime:
    image: ${runtimeImage}
    ports: !override
      - "127.0.0.1:${ports.edgePort}:9000"
      - "127.0.0.1:${ports.s3Port}:3900"
      - "127.0.0.1:${ports.sqldPort}:8080"
      - "127.0.0.1:${ports.sqldAdminPort}:8081"
    environment:
      MOSETTA_SQL_BOOTSTRAP: "${sqlBootstrap ? '1' : '0'}"
      MOSETTA_WORKERD_PROCESSES: "1"
    volumes: !override
      - ${storageVolumeName}:/data/storage
      - ${sqlVolumeName}:/data/sql
      - ${tlsVolumeName}:/run/sql-tls:ro
  backup:
    image: ${backupImage}
    build: !reset null
    volumes: !override
      - ${envFilePath}:/app/.env:ro
    networks:
      mosetta: {}
      dr_backup_ext: {}

volumes:
  ${storageVolumeName}:
    external: true
  ${sqlVolumeName}:
    external: true
  ${tlsVolumeName}:
    external: true

networks:
  dr_backup_ext:
    external: true
    name: ${backupNetworkName}
`;
  fs.writeFileSync(filePath, yaml, 'utf8');
}

export function composeRun({ projectName, envFilePath, overridePath, args, timeout = 180_000 }) {
  const fullArgs = [
    'compose',
    '-p', projectName,
    '--env-file', envFilePath,
    '-f', path.join(VPS_DIR, 'docker-compose.yml'),
    '-f', path.join(VPS_DIR, 'docker-compose.compact.yml'),
    '-f', path.join(VPS_DIR, 'docker-compose.embedded.yml'),
    '-f', overridePath,
    ...args,
  ];
  return docker(fullArgs, { timeout });
}

export async function waitForEdgeHealth(edgePort, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'not started';
  while (Date.now() < deadline) {
    try {
      const res = await rawHttpRequest({ port: edgePort, host: 'localhost', path: '/__mosetta_vps_health__', timeoutMs: 5_000 });
      if (res.status === 200) {
        const payload = res.json();
        if (payload?.ok === true && payload?.embeddedSql?.local === true && payload?.embeddedSql?.primary === true) {
          return payload;
        }
        lastError = JSON.stringify(payload);
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(500);
  }
  throw new Error(`edge-runtime did not become healthy within ${timeoutMs}ms (last: ${lastError})`);
}

export function parseDotEnv(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith('\'') && val.endsWith('\''))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function formatDotEnv(entries) {
  return `${Object.entries(entries).map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
}

export function inspectCleanLogs({ projectName, envFilePath, overridePath }) {
  const edgeLogs = composeRun({ projectName, envFilePath, overridePath, args: ['logs', '--no-color', 'edge-runtime'] });
  const caddyLogs = composeRun({ projectName, envFilePath, overridePath, args: ['logs', '--no-color', 'caddy'] });
  const fatalPatterns = [
    /Workerd host startup failed/i,
    /UnhandledPromiseRejection/i,
    /FATAL/i,
    /SQLITE_CORRUPT/i,
    /A sealed primary storage volume is required/i,
    /Missing primary registry/i,
  ];
  const matches = [];
  for (const [svc, text] of [['edge-runtime', edgeLogs], ['caddy', caddyLogs]]) {
    for (const pattern of fatalPatterns) {
      if (pattern.test(text)) matches.push(`${svc}: matched ${pattern}`);
    }
  }
  return { ok: matches.length === 0, matches, edgeLines: edgeLogs.split('\n').length, caddyLines: caddyLogs.split('\n').length };
}
