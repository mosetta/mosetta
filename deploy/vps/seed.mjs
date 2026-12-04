#!/usr/bin/env node
/**
 * Idempotent system palette and content seeder for Mosetta self-hosted VPS and local Docker stacks.
 *
 * Step A (Code bundles):
 *   Builds `apps/platform`, `apps/cabinet`, and `apps/api` into a temporary directory (always
 *   cleaned up in `finally`) and uploads:
 *     - `public/**`  -> S3_BUCKET_CODE (`mosetta-code`) under `projects/platform/`, `projects/cabinet/`, `projects/api/`
 *     - `private/**` -> S3_BUCKET_CODE_PRIVATE (`mosetta-code-private`) under the same prefixes
 *
 * Step B (Site content manifests + immutable blobs + SQLite registry metadata):
 *   Publishes initial `ISiteManifest` + `blobs/<sha256>.json` to S3_BUCKET_PROJECTS
 *   (`mosetta-projects`) and synchronizes `project_content_heads`, `resource_ownership`,
 *   `project_content_entities`, and `project_content_versions` in `sqld` for:
 *     - `cabinet`  (real pages from `apps/cabinet/pages/*` aligned to built module versions)
 *     - `template` (6 starter entities: `prefabs/theme`, `pages/home`, `pages/mcp`,
 *                   locked `pages/workbench`, `pages/workbenchEditor`, `pages/workbenchList`)
 *     - `landing`  (SSR `pages/home` at `/` using built `@mosetta/editor` + `@mosetta/ui-kit-react`)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withMutableObjects } from './seed-mutable-objects.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const CLI_BIN = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'mosetta.mjs');

const SHARED_RUNTIME_VERSIONS = {
  shared: {
    react: { singleton: true },
    'react-dom': { singleton: true },
    scheduler: { singleton: true },
    '@mosetta/di': { singleton: true },
    '@mosetta/runtime': { singleton: true },
  },
};

const CODE_TARGETS = [
  { name: 'platform', appDir: path.join(REPO_ROOT, 'apps', 'platform'), prefix: 'projects/platform/' },
  { name: 'cabinet', appDir: path.join(REPO_ROOT, 'apps', 'cabinet'), prefix: 'projects/cabinet/' },
  { name: 'api', appDir: path.join(REPO_ROOT, 'apps', 'api'), prefix: 'projects/api/' },
];

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    envFile: path.join(SCRIPT_DIR, '.env'),
    composeFiles: [],
    s3Endpoint: null,
    sqldUrl: null,
    force: false,
    concurrency: 16,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--env' || arg === '--env-file') opts.envFile = path.resolve(argv[++i]);
    else if (arg === '--s3-endpoint') opts.s3Endpoint = argv[++i];
    else if (arg === '--sqld-url') opts.sqldUrl = argv[++i];
    else if (arg === '--compose-file' || arg === '-f') opts.composeFiles.push(path.resolve(argv[++i]));
    else if (arg === '--force') opts.force = true;
    else if (arg === '--concurrency') {
      const parsed = Number(argv[++i]);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 64) {
        throw new Error('--concurrency must be an integer between 1 and 64');
      }
      opts.concurrency = parsed;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node deploy/vps/seed.mjs [options]

Options:
  --env <path>              Path to .env file (default: deploy/vps/.env)
  --s3-endpoint <url>       S3 endpoint URL (default: http://127.0.0.1:\${LOCAL_GARAGE_S3_PORT} or S3_INTERNAL_ENDPOINT)
  --sqld-url <url>          sqld Hrana HTTP endpoint URL (default: http://127.0.0.1:\${LOCAL_SQLD_PORT} or SQLD_URL)
  --compose-file, -f <path> Docker Compose file for internal sqld proxy fallback (repeatable)
  --force                   Rebuild and re-seed bundles and site manifests even if already seeded
  --concurrency <n>         Parallel S3 upload concurrency (default: 16)`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.composeFiles.length === 0) {
    opts.composeFiles.push(path.join(SCRIPT_DIR, 'docker-compose.yml'));
  }
  return opts;
}

// ---------------------------------------------------------------------------
// .env reader
// ---------------------------------------------------------------------------
function readEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing env file ${path.relative(REPO_ROOT, filePath)}. Run bootstrap.mjs first.`);
  }
  const map = new Map();
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\''))) {
      value = value.slice(1, -1);
    }
    map.set(key, value);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Self-contained AWS SigV4 S3 client (path-style, Garage v2 / S3 compatible)
// ---------------------------------------------------------------------------
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986Segment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(bucket, key) {
  const cleanKey = key.replace(/^\/+/, '');
  const segments = [bucket, ...cleanKey.split('/').filter((s) => s.length > 0)];
  return `/${segments.map(encodeRfc3986Segment).join('/')}`;
}

function createS3Client({ endpoint, region, accessKeyId, secretAccessKey, fetchImpl = fetch }) {
  const baseUrl = new URL(endpoint.replace(/\/+$/, ''));
  const basePath = baseUrl.pathname.replace(/\/+$/, '');

  async function request(method, bucket, key, { body = null, contentType = null, cacheControl = null } = {}) {
    const objectPath = encodeS3Path(bucket, key);
    const canonicalUri = `${basePath}${objectPath}`;
    const targetUrl = `${baseUrl.origin}${canonicalUri}`;
    const payloadBuf = body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(body));
    const payloadHash = payloadBuf ? sha256Hex(payloadBuf) : EMPTY_SHA256;

    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const dateStamp = amzDate.slice(0, 8);
    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;

    const canonicalHeaders = `host:${baseUrl.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = [
      method,
      canonicalUri,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    const headers = {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (contentType) headers['content-type'] = contentType;
    if (cacheControl) headers['cache-control'] = cacheControl;

    return fetchImpl(targetUrl, {
      method,
      headers,
      body: payloadBuf,
    });
  }

  async function headObject(bucket, key) {
    const res = await request('HEAD', bucket, key);
    await res.arrayBuffer();
    return { ok: res.ok, status: res.status, etag: res.headers.get('etag') };
  }

  async function getObject(bucket, key) {
    const res = await request('GET', bucket, key);
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, etag: res.headers.get('etag') };
  }

  async function putObject(bucket, key, body, opts = {}) {
    const res = await request('PUT', bucket, key, { body, ...opts });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`S3 PUT ${bucket}/${key} failed with HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return { etag: res.headers.get('etag') };
  }

  return { request, headObject, getObject, putObject };
}

// ---------------------------------------------------------------------------
// Hrana HTTP v2 (/v2/pipeline) client for sqld
// ---------------------------------------------------------------------------
function encodeHranaValue(value) {
  if (value === null || value === undefined) return { type: 'null' };
  if (value instanceof Uint8Array) return { type: 'blob', base64: Buffer.from(value).toString('base64') };
  if (typeof value === 'boolean') return { type: 'integer', value: value ? '1' : '0' };
  if (typeof value === 'number') {
    return Number.isSafeInteger(value)
      ? { type: 'integer', value: String(value) }
      : { type: 'float', value };
  }
  return { type: 'text', value: String(value) };
}

function decodeHranaValue(val) {
  if (!val || val.type === 'null') return null;
  if (val.type === 'blob') return Buffer.from(val.base64, 'base64');
  if (val.type === 'integer' || val.type === 'float') return Number(val.value);
  return val.value ?? null;
}

function isInternalDockerHost(urlString) {
  try {
    const { hostname } = new URL(urlString);
    return hostname === 'sqld' || hostname === 'edge-runtime' || hostname === 'garage' || hostname === 'caddy';
  } catch {
    return false;
  }
}

function createHranaClient(opts, env, rawSqldUrl, fetchImpl = fetch) {
  const cleanUrl = rawSqldUrl.replace(/\/+$/, '');
  const pipelineUrl = `${cleanUrl.startsWith('libsql://') ? `https://${cleanUrl.slice(9)}` : cleanUrl}/v2/pipeline`;
  const authToken = env.get('SQLD_AUTH_TOKEN') || '';
  const useDockerProxy = !opts.sqldUrl && isInternalDockerHost(pipelineUrl);

  async function sendPipeline(requests) {
    const payload = JSON.stringify({ baton: null, requests });
    let rawText;

    if (!useDockerProxy) {
      const headers = { 'content-type': 'application/json' };
      if (authToken) headers.authorization = `Bearer ${authToken}`;
      const res = await fetchImpl(pipelineUrl, { method: 'POST', headers, body: payload });
      rawText = await res.text();
      if (!res.ok) {
        throw new Error(`sqld Hrana HTTP ${res.status}: ${rawText.slice(0, 400)}`);
      }
    } else {
      const composeArgs = ['compose'];
      for (const file of opts.composeFiles) composeArgs.push('-f', file);
      if (fs.existsSync(opts.envFile)) composeArgs.push('--env-file', opts.envFile);
      const authFlag = authToken ? ` --header="Authorization: Bearer ${authToken}"` : '';
      const cmd = `BODY=$(cat); wget -qO- --header="Content-Type: application/json"${authFlag} --post-data="$BODY" "${pipelineUrl}"`;
      composeArgs.push('exec', '-T', 'caddy', 'sh', '-c', cmd);
      const res = spawnSync('docker', composeArgs, {
        cwd: REPO_ROOT,
        input: payload,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      });
      if (res.error || res.status !== 0) {
        throw new Error(`sqld proxy failed: ${(res.stderr || res.error?.message || '').trim()}`);
      }
      rawText = res.stdout;
    }

    const data = JSON.parse(rawText);
    for (const item of data.results ?? []) {
      if (item.type === 'error') {
        throw new Error(`sqld Hrana error: ${item.error?.message ?? JSON.stringify(item.error)}`);
      }
      if (item.type === 'ok' && item.response?.type === 'batch') {
        const err = (item.response.result?.step_errors ?? []).find(Boolean);
        if (err) throw new Error(`sqld Hrana batch error: ${err.message ?? JSON.stringify(err)}`);
      }
    }
    return data;
  }

  async function execute(sql, params, wantRows) {
    const data = await sendPipeline([
      { type: 'execute', stmt: { sql: 'PRAGMA foreign_keys = ON', want_rows: false } },
      {
        type: 'execute',
        stmt: { sql, args: params.map(encodeHranaValue), want_rows: wantRows },
      },
      { type: 'close' },
    ]);
    return data.results[1]?.response?.result;
  }

  async function query(sql, params = []) {
    const execResult = await execute(sql, params, true);
    const cols = (execResult?.cols ?? []).map((c, idx) => c.name ?? `col_${idx}`);
    return (execResult?.rows ?? []).map((row) => {
      const obj = {};
      for (let i = 0; i < cols.length; i += 1) obj[cols[i]] = decodeHranaValue(row[i]);
      return obj;
    });
  }

  async function run(sql, params) {
    const meta = await execute(sql, params, false);
    return { meta: { changes: Number(meta?.affected_row_count ?? 0) } };
  }

  async function batch(statements) {
    const steps = statements.map((stmt, idx) => ({
      ...(idx > 0 ? { condition: { type: 'ok', step: idx - 1 } } : {}),
      stmt: {
        sql: stmt.sql,
        args: (stmt.params ?? []).map(encodeHranaValue),
        want_rows: false,
      },
    }));
    await sendPipeline([
      { type: 'execute', stmt: { sql: 'PRAGMA foreign_keys = ON', want_rows: false } },
      { type: 'batch', batch: { steps } },
      { type: 'close' },
    ]);
  }

  return { query, batch, run };
}

// ---------------------------------------------------------------------------
// File walking, MIME types & parallel worker pool
// ---------------------------------------------------------------------------
function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.json':
    case '.map':
      return 'application/json; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8';
    case '.md':
      return 'text/markdown; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.ico':
      return 'image/x-icon';
    case '.woff2':
      return 'font/woff2';
    case '.woff':
      return 'font/woff';
    case '.wasm':
      return 'application/wasm';
    case '.txt':
      return 'text/plain; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

function listFilesRecursive(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const results = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
        results.push({ fullPath, relPath });
      }
    }
  };
  walk(rootDir);
  return results;
}

async function runPool(items, concurrency, worker) {
  let cursor = 0;
  const count = Math.min(concurrency, items.length);
  const workers = Array.from({ length: count }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

async function uploadDirectory(s3, bucket, prefix, dirPath, concurrency, onlyIfMissing = false) {
  const files = listFilesRecursive(dirPath);
  if (files.length === 0) return 0;

  // Upload immutable artifacts & release manifests first, then `deps/index.json`, then `index.json` last.
  const regular = files.filter((f) => f.relPath !== 'index.json' && f.relPath !== 'deps/index.json');
  const depsMarkers = files.filter((f) => f.relPath === 'deps/index.json');
  const indexMarkers = files.filter((f) => f.relPath === 'index.json');

  const putFile = async (file) => {
    const body = fs.readFileSync(file.fullPath);
    const key = `${prefix}${file.relPath}`;
    const isMutable = file.relPath === 'index.json' || file.relPath === 'deps/index.json';
    await s3.putObject(bucket, key, body, {
      contentType: contentTypeFor(file.fullPath),
      cacheControl: isMutable ? 'no-cache' : 'public, max-age=31536000, immutable',
      onlyIfMissing: isMutable && onlyIfMissing,
    });
  };

  await runPool(regular, concurrency, putFile);
  for (const marker of depsMarkers) await putFile(marker);
  for (const marker of indexMarkers) await putFile(marker);
  return files.length;
}

function readLocalThreeTierCatalog(dir) {
  const indexFile = path.join(dir, 'index.json');
  if (!fs.existsSync(indexFile)) return [];
  const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const out = [];
  for (const [pkg, entry] of Object.entries(index?.palettes ?? {})) {
    const versions = Array.isArray(entry?.versions) ? entry.versions : (entry?.latest ? [entry.latest] : []);
    for (const ver of versions) {
      const mFile = path.join(dir, `${pkg}@${ver}`, 'manifest.json');
      if (!fs.existsSync(mFile)) continue;
      const manifest = JSON.parse(fs.readFileSync(mFile, 'utf8'));
      if (Array.isArray(manifest?.entities)) out.push(...manifest.entities);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Step A: Build & upload code bundles
// ---------------------------------------------------------------------------
async function seedCodeBundles({ s3, codeBucket, codePrivateBucket, force, concurrency }) {
  const catalogs = {
    platformPublic: null,
    platformPrivate: null,
    cabinetPublic: null,
    cabinetPrivate: null,
  };

  const toBuild = [];
  for (const target of CODE_TARGETS) {
    if (force) {
      toBuild.push(target);
      continue;
    }
    const probe = await s3.headObject(codeBucket, `${target.prefix}index.json`);
    if (probe.ok) {
      console.log(`seed: code bundle "${target.name}" already present (${codeBucket}/${target.prefix}index.json), skipping`);
    } else {
      toBuild.push(target);
    }
  }

  if (toBuild.length === 0) {
    return catalogs;
  }

  const tmpRoot = path.join(os.tmpdir(), `mosetta-vps-seed-${process.pid}`);
  fs.mkdirSync(tmpRoot, { recursive: true });
  try {
    for (const target of toBuild) {
      const outDir = path.join(tmpRoot, target.name);
      const started = Date.now();
      console.log(`seed: building ${path.relative(REPO_ROOT, target.appDir)}...`);
      const res = spawnSync(
        process.execPath,
        [CLI_BIN, 'build', '--root', target.appDir, '--out', outDir, '--no-typecheck'],
        { cwd: REPO_ROOT, stdio: 'inherit' },
      );
      if (res.error) {
        throw new Error(`Failed to execute mosetta build for ${target.name}: ${res.error.message}`);
      }
      if (res.status !== 0) {
        throw new Error(`mosetta build for ${target.name} exited with code ${res.status}`);
      }

      const publicDir = path.join(outDir, 'public');
      const privateDir = path.join(outDir, 'private');
      const [pubCount, privCount] = await Promise.all([
        uploadDirectory(s3, codeBucket, target.prefix, publicDir, concurrency),
        uploadDirectory(s3, codePrivateBucket, target.prefix, privateDir, concurrency),
      ]);

      if (target.name === 'platform') {
        catalogs.platformPublic = readLocalThreeTierCatalog(publicDir);
        catalogs.platformPrivate = readLocalThreeTierCatalog(privateDir);
      } else if (target.name === 'cabinet') {
        catalogs.cabinetPublic = readLocalThreeTierCatalog(publicDir);
        catalogs.cabinetPrivate = readLocalThreeTierCatalog(privateDir);
      }

      const elapsed = ((Date.now() - started) / 1000).toFixed(1);
      console.log(
        `seed: uploaded "${target.name}" (${pubCount} public -> ${codeBucket}/${target.prefix}, `
        + `${privCount} private -> ${codePrivateBucket}/${target.prefix}) in ${elapsed}s`,
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  return catalogs;
}

// ---------------------------------------------------------------------------
// Module catalog index & reference alignment
// ---------------------------------------------------------------------------
const TILE_FACETS = new Set([
  'component', 'editor', 'server', 'script', 'styles', 'settings', 'events', 'prefab', 'ssr', 'doc', 'distribution',
]);

function splitPkgAndRest(ref) {
  if (typeof ref !== 'string') return null;
  let slash = ref.indexOf('/');
  if (ref.startsWith('@') && slash > 0) slash = ref.indexOf('/', slash + 1);
  if (slash <= 0) return null;
  const head = ref.slice(0, slash);
  const rest = ref.slice(slash + 1);
  const at = head.lastIndexOf('@');
  if (at <= 0) return null;
  const pkg = head.slice(0, at);
  const version = head.slice(at + 1);
  return pkg && version && rest ? { pkg, version, rest } : null;
}

function parseCanonicalTileId(id) {
  const split = splitPkgAndRest(id);
  if (!split) return null;
  const lastSlash = split.rest.lastIndexOf('/');
  if (lastSlash <= 0) return null;
  const facet = split.rest.slice(lastSlash + 1);
  if (!TILE_FACETS.has(facet)) return null;
  const tile = split.rest.slice(0, lastSlash);
  if (facet === 'distribution' && tile !== '__palette__') return null;
  return { pkg: split.pkg, version: split.version, tile, facet };
}

function parseCanonicalBlueprintRef(ref) {
  const parsed = parseCanonicalTileId(ref);
  if (parsed) return parsed;
  const split = splitPkgAndRest(ref);
  return split ? { pkg: split.pkg, version: split.version, tile: split.rest, facet: 'component' } : null;
}

function formatCanonicalBlueprintRef({ pkg, version, tile, facet }) {
  const lastSeg = tile.includes('/') ? tile.slice(tile.lastIndexOf('/') + 1) : tile;
  if ((!facet || facet === 'component') && !TILE_FACETS.has(lastSeg)) return `${pkg}@${version}/${tile}`;
  return `${pkg}@${version}/${tile}/${facet || 'component'}`;
}

const NUMERIC_PRE_RE = /^[0-9]+$/;

function parseSemverParts(version) {
  const noBuild = version.trim().split('+', 1)[0];
  const dash = noBuild.indexOf('-');
  const coreStr = dash >= 0 ? noBuild.slice(0, dash) : noBuild;
  const preStr = dash >= 0 ? noBuild.slice(dash + 1) : '';
  return {
    core: coreStr.split(/[._]/).map((part) => Number.parseInt(part, 10) || 0),
    pre: preStr ? preStr.split('.') : [],
  };
}

function compareVersionStrings(a, b) {
  const left = parseSemverParts(a);
  const right = parseSemverParts(b);
  for (let i = 0; i < Math.max(left.core.length, right.core.length); i += 1) {
    const delta = (left.core[i] ?? 0) - (right.core[i] ?? 0);
    if (delta) return delta;
  }
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1;
  if (!right.pre.length) return -1;
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i += 1) {
    const li = left.pre[i];
    const ri = right.pre[i];
    if (li === ri) continue;
    const lNum = NUMERIC_PRE_RE.test(li);
    const rNum = NUMERIC_PRE_RE.test(ri);
    if (lNum && rNum) return Number(li) - Number(ri);
    if (lNum !== rNum) return lNum ? -1 : 1;
    return li < ri ? -1 : 1;
  }
  return left.pre.length - right.pre.length;
}

async function ensureCatalogsLoaded(s3, codeBucket, codePrivateBucket, catalogs) {
  const fetchThreeTier = async (bucket, prefix) => {
    const idxRes = await s3.getObject(bucket, `${prefix}index.json`);
    if (!idxRes.ok) return [];
    const index = JSON.parse(idxRes.text);
    const entities = [];
    for (const [pkg, entry] of Object.entries(index?.palettes ?? {})) {
      const ver = entry?.latest;
      if (!ver) continue;
      const mRes = await s3.getObject(bucket, `${prefix}${pkg}@${ver}/manifest.json`);
      if (!mRes.ok) continue;
      const manifest = JSON.parse(mRes.text);
      if (Array.isArray(manifest?.entities)) entities.push(...manifest.entities);
    }
    return entities;
  };

  const [platformPublic, platformPrivate, cabinetPublic, cabinetPrivate] = await Promise.all([
    catalogs.platformPublic ?? fetchThreeTier(codeBucket, 'projects/platform/'),
    catalogs.platformPrivate ?? fetchThreeTier(codePrivateBucket, 'projects/platform/'),
    catalogs.cabinetPublic ?? fetchThreeTier(codeBucket, 'projects/cabinet/'),
    catalogs.cabinetPrivate ?? fetchThreeTier(codePrivateBucket, 'projects/cabinet/'),
  ]);

  const byKey = new Map();
  const ingest = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const id = item?.id;
      if (typeof id !== 'string') continue;
      const parsed = parseCanonicalTileId(id);
      if (!parsed) continue;
      const lookup = `${parsed.pkg}\0${parsed.facet}\0${parsed.tile}`;
      const existing = byKey.get(lookup);
      if (!existing || compareVersionStrings(parsed.version, existing.ver) > 0) {
        byKey.set(lookup, { id, ver: parsed.version, blueprintRef: formatCanonicalBlueprintRef(parsed) });
      }
    }
  };

  ingest(platformPublic);
  ingest(platformPrivate);
  ingest(cabinetPublic);
  ingest(cabinetPrivate);

  return {
    require(ns, type, name) {
      const found = byKey.get(`${ns}\0${type}\0${name}`);
      if (!found) {
        throw new Error(`seed: required built module not found in catalog: ${ns}/${type}/${name}`);
      }
      return type === 'component' ? found.blueprintRef : found.id;
    },
    resolveRef(ref, { legacyNamespace = null } = {}) {
      if (typeof ref !== 'string') return ref;
      const parsed = parseCanonicalBlueprintRef(ref);
      if (!parsed) return ref;
      if (parsed.version === 'live' || parsed.facet === 'prefab') return ref;
      const ns = parsed.pkg === 'mosetta' && legacyNamespace ? legacyNamespace : parsed.pkg;
      const found = byKey.get(`${ns}\0${parsed.facet}\0${parsed.tile}`);
      if (!found) {
        throw new Error(`seed: cannot resolve built version for module reference "${ref}" (looked up ${ns}/${parsed.facet}/${parsed.tile})`);
      }
      return parsed.facet === 'component' ? found.blueprintRef : found.id;
    },
  };
}

function alignTreeRefs(node, resolver, opts) {
  if (!node || typeof node !== 'object') return node;
  if (typeof node.reference === 'string') {
    node.reference = resolver.resolveRef(node.reference, opts);
  }
  if (typeof node.fallback === 'string') {
    node.fallback = resolver.resolveRef(node.fallback, opts);
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      alignTreeRefs(child, resolver, opts);
    }
  }
  return node;
}

function alignDocumentRefs(kind, doc, resolver, opts) {
  const copy = structuredClone(doc);
  if (kind === 'prefabs') {
    if (copy.root) alignTreeRefs(copy.root, resolver, opts);
  } else {
    alignTreeRefs(copy, resolver, opts);
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Content manifest & roots helpers (matches @mosetta/content/manifest & roots)
// ---------------------------------------------------------------------------
const isLinkableComponent = (ref) => {
  const parsed = typeof ref === 'string' ? parseCanonicalBlueprintRef(ref) : null;
  return Boolean(parsed && parsed.version !== 'live' && parsed.facet === 'component');
};
const isServerModule = (ref) => {
  const parsed = typeof ref === 'string' ? parseCanonicalTileId(ref) : null;
  return Boolean(parsed && parsed.version !== 'live' && parsed.facet === 'server');
};
const HANDLER_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

function serverRefsOf(node, refs) {
  if (!node || typeof node !== 'object') return;
  if (node.ssr === false || node.lazy === true) return;
  if (isLinkableComponent(node.reference)) refs.add(node.reference);
  if (isLinkableComponent(node.fallback)) refs.add(node.fallback);
  for (const child of node.children ?? []) {
    serverRefsOf(child, refs);
  }
}

function endpointSpecOf(doc) {
  const spec = doc?.endpoint;
  if (spec?.kind === 'handler' && typeof spec.handler === 'string') {
    return { kind: 'handler', handler: spec.handler };
  }
  if (spec?.kind === 'action' && typeof spec.action === 'string') {
    return { kind: 'action', action: spec.action };
  }
  return null;
}

function endpointEntryOf(doc) {
  const spec = endpointSpecOf(doc);
  if (!spec || typeof doc?.pattern !== 'string' || !doc.pattern.startsWith('/')) return null;
  const targetName = spec.kind === 'handler' ? spec.handler : spec.action;
  if (typeof doc.reference !== 'string' || !isServerModule(doc.reference) || !HANDLER_RE.test(targetName)) {
    return null;
  }
  if (spec.kind === 'action') {
    return { pattern: doc.pattern, kind: 'action', module: doc.reference, action: spec.action };
  }
  const settings = doc.settings && typeof doc.settings === 'object' && !Array.isArray(doc.settings)
    ? doc.settings
    : {};
  return {
    pattern: doc.pattern,
    kind: 'handler',
    module: doc.reference,
    handler: spec.handler,
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
  };
}

function rootsEntryOf(kind, doc) {
  const refs = new Set();
  if (kind === 'prefabs') {
    const root = doc?.root;
    for (const child of root?.children ?? []) serverRefsOf(child, refs);
    if (root && isLinkableComponent(root.fallback)) refs.add(root.fallback);
    return { refs: [...refs].sort() };
  }
  if (doc?.endpoint !== undefined && doc?.endpoint !== null) {
    const endpoint = endpointEntryOf(doc);
    return { refs: [], ...(endpoint ? { endpoint } : {}) };
  }
  const root = isLinkableComponent(doc?.reference) ? doc.reference : undefined;
  if (doc?.ssr === true) serverRefsOf(doc, refs);
  else if (isLinkableComponent(doc?.fallback)) refs.add(doc.fallback);
  return { ...(root ? { root } : {}), refs: [...refs].sort() };
}

function sortManifestRoutes(routes) {
  return [...routes].sort((a, b) => (
    a.pattern === b.pattern ? a.name.localeCompare(b.name) : a.pattern.localeCompare(b.pattern)
  ));
}

// ---------------------------------------------------------------------------
// Site entity builders (cabinet, template, landing)
// ---------------------------------------------------------------------------
function readDiskEntities(appDir, kind, resolver, alignOpts) {
  const baseDir = path.join(appDir, kind);
  if (!fs.existsSync(baseDir)) return [];
  const metaFileName = kind === 'pages' ? 'page.json' : 'prefab.json';
  const entities = [];

  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const entityDir = path.join(baseDir, entry.name);
    const metaPath = path.join(entityDir, metaFileName);
    if (!fs.existsSync(metaPath)) continue;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const liveRev = Number.isSafeInteger(meta.live) && meta.live > 0 ? meta.live : 1;
    const versionPath = path.join(entityDir, 'versions', `${liveRev}.json`);
    if (!fs.existsSync(versionPath)) continue;

    const rawDoc = JSON.parse(fs.readFileSync(versionPath, 'utf8'));
    const doc = alignDocumentRefs(kind, rawDoc, resolver, alignOpts);
    const spec = kind === 'pages' ? endpointSpecOf(doc) : null;
    entities.push({
      kind,
      name: entry.name,
      locked: Boolean(meta.locked),
      type: kind === 'prefabs' ? (meta.type ?? 'unit') : null,
      endpoint: spec ? spec.kind : (meta.endpoint ?? null),
      doc,
    });
  }
  return entities;
}

function buildCabinetEntities(resolver, cabinetDir = path.join(REPO_ROOT, 'apps', 'cabinet')) {
  const alignOpts = { legacyNamespace: '@mosetta/cabinet' };
  const prefabs = readDiskEntities(cabinetDir, 'prefabs', resolver, alignOpts);
  const pages = readDiskEntities(cabinetDir, 'pages', resolver, alignOpts);
  return [...prefabs, ...pages];
}

function buildWelcomeHomeChildren(resolver) {
  const sectionRef = resolver.require('@mosetta/ui-kit-react', 'component', 'section');
  const stackRef = resolver.require('@mosetta/ui-kit-react', 'component', 'stack');
  const columnsRef = resolver.require('@mosetta/ui-kit-react', 'component', 'columns');
  const cardRef = resolver.require('@mosetta/ui-kit-react', 'component', 'card');
  const headingRef = resolver.require('@mosetta/ui-kit-react', 'component', 'heading');
  const textRef = resolver.require('@mosetta/ui-kit-react', 'component', 'text');
  const buttonRef = resolver.require('@mosetta/ui-kit-react', 'component', 'button');
  const listRef = resolver.require('@mosetta/ui-kit-react', 'component', 'list');
  const itemRef = resolver.require('@mosetta/ui-kit-react', 'component', 'item');
  const themeSwitchRef = resolver.require('@mosetta/ui-kit-react', 'component', 'themeSwitch');

  return [
    {
      id: 'welcome-hero',
      reference: sectionRef,
      settings: {},
      children: [
        {
          id: 'hero-stack',
          reference: stackRef,
          settings: { direction: 'vertical', gap: 'lg', align: 'start' },
          children: [
            {
              id: 'hero-topbar',
              reference: stackRef,
              settings: { direction: 'horizontal', gap: 'md', align: 'center' },
              children: [
                {
                  id: 'hero-eyebrow',
                  reference: textRef,
                  settings: { text: '**Mosetta Starter** · Modular Tiles & Blueprints', tone: 'muted', size: 'sm' },
                  children: [],
                },
                {
                  id: 'hero-theme-switch',
                  reference: themeSwitchRef,
                  settings: { look: 'toggle', showSystem: true, systemLabel: 'System' },
                  children: [],
                },
              ],
            },
            {
              id: 'home-title',
              reference: headingRef,
              settings: { text: 'Your Mosetta site is live', level: 1 },
              children: [],
            },
            {
              id: 'home-note',
              reference: textRef,
              settings: {
                text: 'Every block on this page is a real editable tile. Open the visual editor to rewrite copy, rearrange sections, connect external tile palettes by URL, or publish changes instantly without rebuilding.',
                tone: 'muted',
                size: 'lg',
              },
              children: [],
            },
            {
              id: 'hero-actions',
              reference: stackRef,
              settings: { direction: 'horizontal', gap: 'md', align: 'center' },
              children: [
                {
                  id: 'cta-workbench',
                  reference: buttonRef,
                  settings: { text: 'Open Visual Editor', href: '/workbench', variant: 'default', size: 'lg' },
                  children: [],
                },
                {
                  id: 'cta-palettes',
                  reference: buttonRef,
                  settings: { text: 'Manage Tile Palettes', href: '/workbench/palettes', variant: 'outline', size: 'lg' },
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      id: 'welcome-steps',
      reference: sectionRef,
      settings: {},
      children: [
        {
          id: 'steps-grid',
          reference: columnsRef,
          settings: { template: 'repeat(3, 1fr)', gap: '20px', align: 'stretch', stackOnMobile: true },
          children: [
            {
              id: 'step-edit',
              reference: cardRef,
              settings: {
                title: '1. Edit visually',
                description: 'Blueprints are content, not deploys.',
              },
              children: [
                {
                  id: 'step-edit-body',
                  reference: textRef,
                  settings: {
                    text: 'Click any heading, card, or layout in `/workbench` to update settings and publish a new revision in seconds.',
                    tone: 'muted',
                    size: 'sm',
                  },
                  children: [],
                },
                {
                  id: 'step-edit-cta',
                  reference: buttonRef,
                  slot: 'footer',
                  settings: { text: 'Open Workbench', href: '/workbench', variant: 'secondary', size: 'sm' },
                  children: [],
                },
              ],
            },
            {
              id: 'step-palettes',
              reference: cardRef,
              settings: {
                title: '2. Compose tile palettes',
                description: 'Mix local tiles and external HTTPS palettes.',
              },
              children: [
                {
                  id: 'step-palettes-body',
                  reference: textRef,
                  settings: {
                    text: 'Attach any public HTTPS tile host serving `index.json`, or build custom React + SQLite tiles locally with `npx create-mosetta@latest`.',
                    tone: 'muted',
                    size: 'sm',
                  },
                  children: [],
                },
                {
                  id: 'step-palettes-cta',
                  reference: buttonRef,
                  slot: 'footer',
                  settings: { text: 'Tile Palettes', href: '/workbench/palettes', variant: 'outline', size: 'sm' },
                  children: [],
                },
              ],
            },
            {
              id: 'step-portable',
              reference: cardRef,
              settings: {
                title: '3. Own & export your site',
                description: 'Open protocol with zero vendor lock-in.',
              },
              children: [
                {
                  id: 'step-portable-body',
                  reference: textRef,
                  settings: {
                    text: 'Bind your own custom domain via `CNAME`, or export pages, media, and SQLite app data anytime as a standard `.tar.gz` archive.',
                    tone: 'muted',
                    size: 'sm',
                  },
                  children: [],
                },
                {
                  id: 'step-portable-cta',
                  reference: buttonRef,
                  slot: 'footer',
                  settings: { text: 'Publish & Share', href: '/workbench', variant: 'ghost', size: 'sm' },
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      id: 'welcome-sample',
      reference: sectionRef,
      settings: {},
      children: [
        {
          id: 'sample-card',
          reference: cardRef,
          settings: {
            title: 'Starter checklist — edit or delete this section',
            description: 'Try editing these items in the visual editor to see live preview and instant publishing.',
          },
          children: [
            {
              id: 'sample-list',
              reference: listRef,
              settings: { ordered: false },
              children: [
                {
                  id: 'sample-item-1',
                  reference: itemRef,
                  settings: { text: 'Replace the hero heading above with your product or brand name.' },
                  children: [],
                },
                {
                  id: 'sample-item-2',
                  reference: itemRef,
                  settings: { text: 'Toggle light and dark theme tokens using the switch in the top bar or `prefabs/theme`.' },
                  children: [],
                },
                {
                  id: 'sample-item-3',
                  reference: itemRef,
                  settings: { text: 'Run `mosetta dev` locally to author custom React tiles and SQLite server actions.' },
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    },
  ];
}

function buildTemplateEntities(resolver) {
  const playgroundDir = path.join(REPO_ROOT, 'apps', 'playground');
  const pageRootRef = resolver.require('@mosetta/editor', 'component', 'page');
  const hostFallbackRef = resolver.require('@mosetta/editor', 'component', 'hostFallback');
  const mcpServerRef = resolver.require('@mosetta/editor', 'server', 'mcp');

  const loadPlaygroundDoc = (relPath, kind) => {
    const raw = JSON.parse(fs.readFileSync(path.join(playgroundDir, relPath), 'utf8'));
    return alignDocumentRefs(kind, raw, resolver, {});
  };

  return [
    {
      kind: 'prefabs',
      name: 'theme',
      locked: false,
      type: 'unit',
      endpoint: null,
      doc: loadPlaygroundDoc('prefabs/theme/versions/1.json', 'prefabs'),
    },
    {
      kind: 'pages',
      name: 'home',
      locked: false,
      type: null,
      endpoint: null,
      doc: {
        id: 'home',
        reference: pageRootRef,
        pattern: '/',
        fallback: hostFallbackRef,
        ssr: true,
        meta: {
          title: 'Welcome — Mosetta',
          description: 'A modular Mosetta site ready for visual editing and custom tiles.',
        },
        settings: { versions: SHARED_RUNTIME_VERSIONS },
        children: [
          {
            id: 'site',
            reference: 'template@live/theme/prefab',
            children: buildWelcomeHomeChildren(resolver),
          },
        ],
      },
    },
    {
      kind: 'pages',
      name: 'mcp',
      locked: false,
      type: null,
      endpoint: 'handler',
      doc: {
        id: 'mcp',
        reference: mcpServerRef,
        pattern: '/mcp',
        endpoint: { kind: 'handler', handler: 'mcp' },
        settings: {},
        children: [],
      },
    },
    {
      kind: 'pages',
      name: 'workbench',
      locked: true,
      type: null,
      endpoint: null,
      doc: loadPlaygroundDoc('pages/workbench/versions/1.json', 'pages'),
    },
    {
      kind: 'pages',
      name: 'workbenchEditor',
      locked: true,
      type: null,
      endpoint: null,
      doc: loadPlaygroundDoc('pages/workbenchEditor/versions/1.json', 'pages'),
    },
    {
      kind: 'pages',
      name: 'workbenchList',
      locked: true,
      type: null,
      endpoint: null,
      doc: loadPlaygroundDoc('pages/workbenchList/versions/1.json', 'pages'),
    },
    {
      kind: 'pages',
      name: 'workbenchTelemetry',
      locked: true,
      type: null,
      endpoint: null,
      doc: loadPlaygroundDoc('pages/workbenchTelemetry/versions/1.json', 'pages'),
    },
    {
      kind: 'pages',
      name: 'workbenchTelemetryEvents',
      locked: true,
      type: null,
      endpoint: null,
      doc: loadPlaygroundDoc('pages/workbenchTelemetryEvents/versions/1.json', 'pages'),
    },
    {
      kind: 'pages',
      name: 'workbenchTelemetryMetrics',
      locked: true,
      type: null,
      endpoint: null,
      doc: loadPlaygroundDoc('pages/workbenchTelemetryMetrics/versions/1.json', 'pages'),
    },
    {
      kind: 'pages',
      name: 'workbenchTelemetryCatalog',
      locked: true,
      type: null,
      endpoint: null,
      doc: loadPlaygroundDoc('pages/workbenchTelemetryCatalog/versions/1.json', 'pages'),
    },
  ];
}

function buildLandingEntities(resolver) {
  const pageRootRef = resolver.require('@mosetta/editor', 'component', 'page');
  const hostFallbackRef = resolver.require('@mosetta/editor', 'component', 'hostFallback');
  const headingRef = resolver.require('@mosetta/ui-kit-react', 'component', 'heading');
  const textRef = resolver.require('@mosetta/ui-kit-react', 'component', 'text');

  return [
    {
      kind: 'pages',
      name: 'home',
      locked: false,
      type: null,
      endpoint: null,
      doc: {
        id: 'home',
        reference: pageRootRef,
        pattern: '/',
        fallback: hostFallbackRef,
        ssr: true,
        meta: {
          title: 'Mosetta',
          description: 'Self-hosted Mosetta platform.',
        },
        settings: { versions: SHARED_RUNTIME_VERSIONS },
        children: [
          {
            id: 'landing-title',
            reference: headingRef,
            children: [],
            settings: { text: 'Mosetta', level: 1 },
          },
          {
            id: 'landing-note',
            reference: textRef,
            children: [],
            settings: {
              text: 'Self-hosted Mosetta platform is running. Open the cabinet to manage your sites.',
              tone: 'muted',
              size: 'default',
            },
          },
        ],
      },
    },
  ];
}

// ---------------------------------------------------------------------------
// Step B: Seed site content manifests + blobs + SQLite registry rows
// ---------------------------------------------------------------------------
async function seedSiteContent({ s3, db, projectsBucket, project, entities, force, concurrency }) {
  const prefix = project.storage_prefix.endsWith('/') ? project.storage_prefix : `${project.storage_prefix}/`;
  if (!force) {
    const [headRows, manifestProbe] = await Promise.all([
      db.query('SELECT revision FROM project_content_heads WHERE project_id = ?', [project.id]),
      s3.headObject(projectsBucket, `${prefix}manifest.json`),
    ]);
    if (headRows.length > 0 && Number(headRows[0].revision) >= 1 && manifestProbe.ok) {
      console.log(`seed: site "${project.subdomain}" (${project.id}) already seeded, skipping`);
      return;
    }
  }

  const nowMs = Date.now();
  const generation = crypto.randomUUID();
  const config = { namespace: project.namespace || project.subdomain };
  const routes = [];
  const prefabs = {};
  const pageRoots = {};
  const prefabRoots = {};
  const blobsToUpload = new Map();
  const preparedEntities = [];

  for (const entity of entities) {
    const json = JSON.stringify(entity.doc);
    const bytes = Buffer.from(json, 'utf8');
    const digest = sha256Hex(bytes);
    const blobKey = `blobs/${digest}.json`;
    blobsToUpload.set(blobKey, bytes);

    const rootsEntry = rootsEntryOf(entity.kind, entity.doc);
    const pattern = entity.kind === 'pages' && typeof entity.doc.pattern === 'string'
      ? entity.doc.pattern
      : null;

    if (entity.kind === 'pages') {
      if (pattern && pattern.startsWith('/')) {
        routes.push({
          pattern,
          name: entity.name,
          rev: 1,
          blob: blobKey,
          ...(entity.endpoint ? { endpoint: entity.endpoint } : {}),
        });
      }
      pageRoots[entity.name] = rootsEntry;
    } else {
      prefabs[entity.name] = {
        rev: 1,
        blob: blobKey,
        ...(entity.type ? { type: entity.type } : {}),
        ...(entity.endpoint ? { endpoint: entity.endpoint } : {}),
      };
      prefabRoots[entity.name] = rootsEntry;
    }

    preparedEntities.push({
      resourceId: crypto.randomUUID(),
      incarnation: crypto.randomUUID(),
      kind: entity.kind,
      name: entity.name,
      locked: entity.locked ? 1 : 0,
      type: entity.type ?? null,
      endpoint: entity.endpoint ?? null,
      blobKey,
      blobSha256: digest,
      pattern,
      rootsEntryJson: JSON.stringify(rootsEntry),
    });
  }

  const manifest = {
    version: 1,
    revision: 1,
    generation,
    config,
    icon: null,
    routes: sortManifestRoutes(routes),
    gone: [],
    prefabs,
    roots: {
      v: 1,
      pages: pageRoots,
      prefabs: prefabRoots,
    },
  };

  // Upload immutable blobs first, then manifest.json last.
  const blobItems = [...blobsToUpload.entries()];
  await runPool(blobItems, concurrency, async ([blobKey, bytes]) => {
    await s3.putObject(projectsBucket, `${prefix}${blobKey}`, bytes, {
      contentType: 'application/json; charset=utf-8',
      cacheControl: 'public, max-age=31536000, immutable',
    });
  });

  const manifestJson = JSON.stringify(manifest);
  const { etag } = await s3.putObject(projectsBucket, `${prefix}manifest.json`, Buffer.from(manifestJson, 'utf8'), {
    contentType: 'application/json; charset=utf-8',
    cacheControl: 'no-cache',
  });

  // Atomically replace SQL content manifest state for this system project.
  const stmts = [
    { sql: 'DELETE FROM project_content_drafts WHERE project_id = ?', params: [project.id] },
    { sql: 'DELETE FROM project_content_versions WHERE project_id = ?', params: [project.id] },
    { sql: 'DELETE FROM project_content_entities WHERE project_id = ?', params: [project.id] },
    { sql: 'DELETE FROM project_content_gone WHERE project_id = ?', params: [project.id] },
    { sql: 'DELETE FROM project_content_heads WHERE project_id = ?', params: [project.id] },
    { sql: 'DELETE FROM resource_ownership WHERE project_id = ? AND kind IN (\'pages\', \'prefabs\')', params: [project.id] },
    {
      sql: 'INSERT INTO project_content_heads (project_id, revision, generation, config_json, icon_tag, icon_type, synced_revision, manifest_etag, updated_at_ms) VALUES (?, 1, ?, ?, NULL, NULL, 1, ?, ?)',
      params: [project.id, generation, JSON.stringify(config), etag ?? null, nowMs],
    },
  ];

  for (const item of preparedEntities) {
    stmts.push(
      {
        sql: 'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) VALUES (?, ?, ?, ?, ?, ?, 1, \'live\')',
        params: [project.id, item.resourceId, item.kind, `${item.kind}/${item.name}`, item.incarnation, 'common'],
      },
      {
        sql: 'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted) VALUES (?, ?, ?, ?, 1, 2, ?, ?, ?, NULL, 0)',
        params: [project.id, item.resourceId, item.kind, item.name, item.locked, item.type, item.endpoint],
      },
      {
        sql: 'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms) VALUES (?, ?, 1, \'published\', ?, ?, ?, ?, ?)',
        params: [project.id, item.resourceId, item.blobKey, item.blobSha256, item.pattern, item.rootsEntryJson, nowMs],
      },
    );
  }

  await db.batch(stmts);
  console.log(
    `seed: seeded site "${project.subdomain}" (${project.id}): `
    + `${preparedEntities.length} entities, ${blobItems.length} blobs -> ${projectsBucket}/${prefix}manifest.json`,
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = readEnvFile(opts.envFile);

  const accessKeyId = process.env.S3_ACCESS_KEY_ID || env.get('S3_ACCESS_KEY_ID') || '';
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY || env.get('S3_SECRET_ACCESS_KEY') || '';
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Missing S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY in env file. Run bootstrap.mjs first.');
  }

  const localGaragePort = process.env.LOCAL_GARAGE_S3_PORT || env.get('LOCAL_GARAGE_S3_PORT');
  const s3Endpoint = opts.s3Endpoint
    || (localGaragePort ? `http://127.0.0.1:${localGaragePort}` : null)
    || env.get('S3_INTERNAL_ENDPOINT')
    || 'http://127.0.0.1:13900';

  const localSqldPort = process.env.LOCAL_SQLD_PORT || env.get('LOCAL_SQLD_PORT');
  const sqldUrl = opts.sqldUrl
    || (localSqldPort ? `http://127.0.0.1:${localSqldPort}` : null)
    || env.get('SQLD_PRIMARY_URL')
    || env.get('SQLD_URL')
    || 'http://sqld:8080';

  const region = env.get('S3_REGION') || 'auto';
  const projectsBucket = env.get('S3_BUCKET_PROJECTS') || 'mosetta-projects';
  const codeBucket = env.get('S3_BUCKET_CODE') || 'mosetta-code';
  const codePrivateBucket = env.get('S3_BUCKET_CODE_PRIVATE') || 'mosetta-code-private';

  const db = createHranaClient(opts, env, sqldUrl);
  const s3 = withMutableObjects(createS3Client({ endpoint: s3Endpoint, region, accessKeyId, secretAccessKey }), db, {
    enabled: (process.env.S3_MUTABLE_OBJECTS_SQL || env.get('S3_MUTABLE_OBJECTS_SQL')) !== '0',
    codeBucket, codePrivateBucket, projectsBucket,
  });

  // Step A: Code bundles
  const catalogs = await seedCodeBundles({
    s3,
    codeBucket,
    codePrivateBucket,
    force: opts.force,
    concurrency: opts.concurrency,
  });

  // Step B: Site content manifests + blobs + SQLite rows
  const projectRows = await db.query(
    'SELECT id, subdomain, namespace, storage_prefix FROM projects WHERE subdomain IN (\'cabinet\', \'template\', \'landing\')',
  );
  const bySubdomain = new Map(projectRows.map((row) => [String(row.subdomain), {
    id: String(row.id),
    subdomain: String(row.subdomain),
    namespace: row.namespace ? String(row.namespace) : String(row.subdomain),
    storage_prefix: String(row.storage_prefix),
  }]));

  for (const required of ['cabinet', 'template', 'landing']) {
    if (!bySubdomain.has(required)) {
      throw new Error(`System project "${required}" not found in sqld. Run bootstrap.mjs first.`);
    }
  }

  // Only load module catalogs when at least one site needs seeding.
  const siteNeedMap = new Map();
  for (const subdomain of ['cabinet', 'template', 'landing']) {
    const project = bySubdomain.get(subdomain);
    if (opts.force) {
      siteNeedMap.set(subdomain, true);
      continue;
    }
    const prefix = project.storage_prefix.endsWith('/') ? project.storage_prefix : `${project.storage_prefix}/`;
    const [headRows, manifestProbe] = await Promise.all([
      db.query('SELECT revision FROM project_content_heads WHERE project_id = ?', [project.id]),
      s3.headObject(projectsBucket, `${prefix}manifest.json`),
    ]);
    const seeded = headRows.length > 0 && Number(headRows[0].revision) >= 1 && manifestProbe.ok;
    siteNeedMap.set(subdomain, !seeded);
    if (seeded) {
      console.log(`seed: site "${subdomain}" (${project.id}) already seeded, skipping`);
    }
  }

  if ([...siteNeedMap.values()].some(Boolean)) {
    const resolver = await ensureCatalogsLoaded(s3, codeBucket, codePrivateBucket, catalogs);

    const builders = {
      cabinet: () => buildCabinetEntities(resolver),
      template: () => buildTemplateEntities(resolver),
      landing: () => buildLandingEntities(resolver),
    };

    for (const subdomain of ['cabinet', 'template', 'landing']) {
      if (!siteNeedMap.get(subdomain)) continue;
      await seedSiteContent({
        s3,
        db,
        projectsBucket,
        project: bySubdomain.get(subdomain),
        entities: builders[subdomain](),
        force: true,
        concurrency: opts.concurrency,
      });
    }
  }

  console.log('seed: complete');
}

function systemSeedStores(envRecord, fetchImpl) {
  const env = new Map(Object.entries(envRecord).filter(([, v]) => typeof v === 'string'));
  const accessKeyId = (env.get('S3_ACCESS_KEY_ID') || '').trim();
  const secretAccessKey = (env.get('S3_SECRET_ACCESS_KEY') || '').trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('seed: S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required');
  }

  const s3Endpoint = (env.get('S3_INTERNAL_ENDPOINT') || 'http://garage:3900').trim();
  const sqldUrl = (env.get('SQLD_PRIMARY_URL') || env.get('SQLD_URL') || 'http://sqld:8080').trim();
  const region = env.get('S3_REGION') || 'auto';
  const projectsBucket = env.get('S3_BUCKET_PROJECTS') || 'mosetta-projects';
  const codeBucket = env.get('S3_BUCKET_CODE') || 'mosetta-code';
  const codePrivateBucket = env.get('S3_BUCKET_CODE_PRIVATE') || 'mosetta-code-private';

  const db = createHranaClient({ sqldUrl }, env, sqldUrl, fetchImpl);
  const s3 = withMutableObjects(createS3Client({ endpoint: s3Endpoint, region, accessKeyId, secretAccessKey, fetchImpl }), db, {
    enabled: env.get('S3_MUTABLE_OBJECTS_SQL') === '1', codeBucket, codePrivateBucket, projectsBucket,
  });
  return { db, s3, projectsBucket, codeBucket, codePrivateBucket };
}

/** Install the prebuilt catalogues without replacing an already active SQL object. */
export async function uploadPrebuiltCodeBundles(envRecord, { seedDir, concurrency = 8, fetchImpl = fetch }) {
  const { s3, codeBucket, codePrivateBucket } = systemSeedStores(envRecord, fetchImpl);
  let uploaded = 0;
  for (const target of CODE_TARGETS) {
    uploaded += await uploadDirectory(s3, codeBucket, target.prefix, path.join(seedDir, target.name, 'public'), concurrency, true);
    uploaded += await uploadDirectory(s3, codePrivateBucket, target.prefix, path.join(seedDir, target.name, 'private'), concurrency, true);
  }
  return uploaded;
}

/**
 * Idempotently seeds Step B system site manifests (`cabinet`, `template`, `landing`)
 * using prebuilt three-tier catalogs from `seedDir` (or S3 fallback).
 * Used by `ghcr.io/mosetta/init` so fresh VPS installations have live Cabinet/Template
 * pages on first boot without running `mosetta build` at container runtime.
 */
export async function seedSystemSiteContent(
  envRecord,
  {
    seedDir = null,
    cabinetDir = path.join(REPO_ROOT, 'apps', 'cabinet'),
    force = false,
    concurrency = 8,
    fetchImpl = fetch,
  } = {},
) {
  const { db, s3, projectsBucket, codeBucket, codePrivateBucket } = systemSeedStores(envRecord, fetchImpl);

  const readLocalCatalog = (relDir) => {
    if (!seedDir) return null;
    const full = path.join(seedDir, relDir);
    return fs.existsSync(path.join(full, 'index.json')) ? readLocalThreeTierCatalog(full) : null;
  };
  const catalogs = {
    platformPublic: readLocalCatalog('platform/public'),
    platformPrivate: readLocalCatalog('platform/private'),
    cabinetPublic: readLocalCatalog('cabinet/public'),
    cabinetPrivate: readLocalCatalog('cabinet/private'),
  };

  const projectRows = await db.query(
    'SELECT id, subdomain, namespace, storage_prefix FROM projects WHERE subdomain IN (\'cabinet\', \'template\', \'landing\')',
  );
  const bySubdomain = new Map(projectRows.map((row) => [String(row.subdomain), {
    id: String(row.id),
    subdomain: String(row.subdomain),
    namespace: row.namespace ? String(row.namespace) : String(row.subdomain),
    storage_prefix: String(row.storage_prefix),
  }]));

  const siteNeedMap = new Map();
  for (const subdomain of ['cabinet', 'template', 'landing']) {
    const project = bySubdomain.get(subdomain);
    if (!project) continue;
    if (force) {
      siteNeedMap.set(subdomain, true);
      continue;
    }
    const prefix = project.storage_prefix.endsWith('/') ? project.storage_prefix : `${project.storage_prefix}/`;
    const [headRows, manifestProbe] = await Promise.all([
      db.query('SELECT revision FROM project_content_heads WHERE project_id = ?', [project.id]),
      s3.headObject(projectsBucket, `${prefix}manifest.json`),
    ]);
    const seeded = headRows.length > 0 && Number(headRows[0].revision) >= 1 && manifestProbe.ok;
    siteNeedMap.set(subdomain, !seeded);
    if (seeded) {
      console.log(`seed: site "${subdomain}" (${project.id}) already seeded, skipping`);
    }
  }

  const seededSites = [];
  if ([...siteNeedMap.values()].some(Boolean)) {
    const resolver = await ensureCatalogsLoaded(s3, codeBucket, codePrivateBucket, catalogs);
    const builders = {
      cabinet: () => buildCabinetEntities(resolver, cabinetDir),
      template: () => buildTemplateEntities(resolver),
      landing: () => buildLandingEntities(resolver),
    };

    for (const subdomain of ['cabinet', 'template', 'landing']) {
      if (!siteNeedMap.get(subdomain)) continue;
      await seedSiteContent({
        s3,
        db,
        projectsBucket,
        project: bySubdomain.get(subdomain),
        entities: builders[subdomain](),
        force: true,
        concurrency,
      });
      seededSites.push(subdomain);
    }
  }

  return seededSites;
}

export { compareVersionStrings, parseCanonicalBlueprintRef, parseCanonicalTileId };

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(`seed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
