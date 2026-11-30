#!/usr/bin/env node
/**
 * Idempotent init container entrypoint for Mosetta self-hosted VPS (`ghcr.io/mosetta/init`).
 *
 * Runs automatically via Docker Compose (`depends_on: init: condition: service_completed_successfully`)
 * on both first boot and every `docker compose pull && docker compose up -d` upgrade:
 *   1. Waits for Garage v2 Admin API (`http://garage:3903`) and initializes layout, S3 key
 *      (via ImportKey matching `.env`), 4 buckets, permissions, and s3_web public access.
 *   2. Waits for `sqld` (`http://sqld:8080/v2/pipeline`), applies all SQL migrations from
 *      `/app/migrations/*.sql` idempotently, and ensures system projects (`cabinet`, `template`).
 *   3. Uploads prebuilt system code bundles (`/opt/mosetta-seed/{platform,cabinet,api}`) to S3
 *      (`S3_BUCKET_CODE` + `S3_BUCKET_CODE_PRIVATE`) if present.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MIGRATIONS_DIR = process.env.MOSETTA_MIGRATIONS_DIR || '/app/migrations';
const DEFAULT_SEED_DIR = process.env.MOSETTA_SEED_DIR || '/opt/mosetta-seed';

// ---------------------------------------------------------------------------
// Trigger-safe SQLite statement splitter (mirrors @mosetta/sqlite-http)
// ---------------------------------------------------------------------------
const isWordChar = (ch) => {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
};

/**
 * Splits a SQLite migration script into executable statements, preserving semicolons
 * inside `CREATE TRIGGER ... BEGIN ... END;` blocks, string literals, and comments.
 * @param {string} sql
 * @returns {string[]}
 */
export function splitSqlStatements(sql) {
  const statements = [];
  let start = 0;
  let inTriggerBody = false;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (isWordChar(ch)) {
      let end = i + 1;
      while (end < sql.length && isWordChar(sql[end])) end += 1;
      const word = sql.slice(i, end).toUpperCase();
      if (word === 'BEGIN') {
        const prefix = sql.slice(start, i).toUpperCase();
        if (/\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/.test(prefix)) inTriggerBody = true;
      } else if (word === 'END' && inTriggerBody) {
        inTriggerBody = false;
      }
      i = end;
      continue;
    }
    if (ch === ';' && !inTriggerBody) {
      const stmt = sql.slice(start, i).trim();
      if (stmt) statements.push(stmt);
      start = i + 1;
    }
    i += 1;
  }

  const tail = sql.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

// ---------------------------------------------------------------------------
// Garage v2 HTTP Admin API client (zero Docker socket required)
// ---------------------------------------------------------------------------
async function garageAdmin(baseUrl, token, method, route, body, fetchImpl = fetch) {
  const url = `${baseUrl.replace(/\/+$/, '')}${route}`;
  const res = await fetchImpl(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json, text };
}

async function waitForEndpoint(label, checkFn, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'timeout';
  while (Date.now() < deadline) {
    try {
      if (await checkFn()) return;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`[init] Timed out waiting for ${label}: ${lastError}`);
}

/**
 * Ensures Garage v2 layout, imported S3 key, 4 buckets, permissions, and s3_web public access.
 * @param {Record<string, string | undefined>} env
 * @param {typeof fetch} [fetchImpl]
 */
export async function bootstrapGarageHttp(env, fetchImpl = fetch) {
  if (env.SKIP_GARAGE_INIT === '1' || env.SKIP_GARAGE_INIT === 'true') {
    console.info('[init] SKIP_GARAGE_INIT enabled — skipping Garage v2 setup');
    return;
  }
  const adminUrl = (env.GARAGE_ADMIN_URL || 'http://garage:3903').replace(/\/+$/, '');
  const adminToken = (env.GARAGE_ADMIN_TOKEN || '').trim();
  const accessKeyId = (env.S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (env.S3_SECRET_ACCESS_KEY || '').trim();
  if (!adminToken || !accessKeyId || !secretAccessKey) {
    throw new Error('[init] GARAGE_ADMIN_TOKEN, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required');
  }

  await waitForEndpoint('Garage Admin API', async () => {
    const res = await fetchImpl(`${adminUrl}/health`);
    return res.status < 500;
  });

  const statusRes = await garageAdmin(adminUrl, adminToken, 'GET', '/v2/GetClusterStatus', undefined, fetchImpl);
  if (!statusRes.ok || !statusRes.json?.nodes?.length) {
    throw new Error(`[init] Garage GetClusterStatus failed (${statusRes.status}): ${statusRes.text}`);
  }

  const layoutVersion = Number(statusRes.json.layoutVersion ?? 0);
  if (layoutVersion === 0) {
    const nodeId = statusRes.json.nodes[0].id;
    const capacity = Number(env.GARAGE_CAPACITY_BYTES || 10 * 1024 * 1024 * 1024);
    const zone = env.GARAGE_ZONE || 'dc1';
    console.info(`[init] Initializing Garage layout for node ${nodeId} (zone=${zone})`);
    const upd = await garageAdmin(adminUrl, adminToken, 'POST', '/v2/UpdateClusterLayout', {
      roles: [{ id: nodeId, zone, capacity, tags: [] }],
    }, fetchImpl);
    if (!upd.ok) throw new Error(`[init] Garage UpdateClusterLayout failed (${upd.status}): ${upd.text}`);
    const apply = await garageAdmin(adminUrl, adminToken, 'POST', '/v2/ApplyClusterLayout', {
      version: 1,
    }, fetchImpl);
    if (!apply.ok) throw new Error(`[init] Garage ApplyClusterLayout failed (${apply.status}): ${apply.text}`);
  }

  const keyInfo = await garageAdmin(adminUrl, adminToken, 'GET', `/v2/GetKeyInfo?id=${encodeURIComponent(accessKeyId)}`, undefined, fetchImpl);
  if (!keyInfo.ok) {
    console.info('[init] Importing platform S3 key into Garage');
    const imp = await garageAdmin(adminUrl, adminToken, 'POST', '/v2/ImportKey', {
      accessKeyId,
      secretAccessKey,
      name: 'mosetta-platform',
    }, fetchImpl);
    if (!imp.ok && imp.status !== 409) {
      throw new Error(`[init] Garage ImportKey failed (${imp.status}): ${imp.text}`);
    }
  }

  const projectsBucket = env.S3_BUCKET_PROJECTS || 'mosetta-projects';
  const codeBucket = env.S3_BUCKET_CODE || 'mosetta-code';
  const codePrivateBucket = env.S3_BUCKET_CODE_PRIVATE || 'mosetta-code-private';
  const cdnBucket = env.S3_BUCKET_CDN || 'mosetta-cdn';
  const allBuckets = [projectsBucket, codeBucket, codePrivateBucket, cdnBucket];
  const publicBuckets = new Set([codeBucket, cdnBucket]);

  for (const alias of allBuckets) {
    let info = await garageAdmin(adminUrl, adminToken, 'GET', `/v2/GetBucketInfo?globalAlias=${encodeURIComponent(alias)}`, undefined, fetchImpl);
    if (!info.ok) {
      console.info(`[init] Creating Garage bucket "${alias}"`);
      info = await garageAdmin(adminUrl, adminToken, 'POST', '/v2/CreateBucket', { globalAlias: alias }, fetchImpl);
      if (!info.ok) throw new Error(`[init] CreateBucket "${alias}" failed (${info.status}): ${info.text}`);
    }
    const bucketId = info.json?.id;
    if (!bucketId) throw new Error(`[init] Bucket "${alias}" response missing id`);

    const allow = await garageAdmin(adminUrl, adminToken, 'POST', '/v2/AllowBucketKey', {
      bucketId,
      accessKeyId,
      permissions: { read: true, write: true, owner: true },
    }, fetchImpl);
    if (!allow.ok) throw new Error(`[init] AllowBucketKey "${alias}" failed (${allow.status}): ${allow.text}`);

    if (publicBuckets.has(alias)) {
      const web = await garageAdmin(adminUrl, adminToken, 'POST', `/v2/UpdateBucket?id=${encodeURIComponent(bucketId)}`, {
        websiteAccess: { enabled: true, indexDocument: 'index.html' },
      }, fetchImpl);
      if (!web.ok) throw new Error(`[init] UpdateBucket websiteAccess "${alias}" failed (${web.status}): ${web.text}`);
    }
  }
  console.info(`[init] Garage ready (${allBuckets.join(', ')})`);
}

// ---------------------------------------------------------------------------
// sqld Hrana v2 HTTP migrations & system projects
// ---------------------------------------------------------------------------
async function hranaExec(sqldUrl, authToken, statements, fetchImpl = fetch) {
  const requests = statements.map((stmt) => ({
    type: 'execute',
    stmt: typeof stmt === 'string'
      ? { sql: stmt }
      : {
        sql: stmt.sql,
        args: (stmt.args ?? []).map((v) => (v === null ? { type: 'null' } : typeof v === 'number' ? { type: 'integer', value: String(v) } : { type: 'text', value: String(v) })),
      },
  }));
  requests.push({ type: 'close' });
  const res = await fetchImpl(`${sqldUrl.replace(/\/+$/, '')}/v2/pipeline`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
    },
    body: JSON.stringify({ requests }),
  });
  if (!res.ok) throw new Error(`[init] sqld HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  for (const item of body.results ?? []) {
    if (item.type === 'error') throw new Error(`[init] sqld error: ${item.error?.message ?? 'unknown'}`);
  }
  return body.results ?? [];
}

/**
 * Applies all `.sql` migrations from `migrationsDir` onto `sqld` idempotently.
 * @param {Record<string, string | undefined>} env
 * @param {{ migrationsDir?: string, fetchImpl?: typeof fetch }} [options]
 */
export async function applyMigrations(env, { migrationsDir = DEFAULT_MIGRATIONS_DIR, fetchImpl = fetch } = {}) {
  const sqldUrl = (env.SQLD_PRIMARY_URL || env.SQLD_URL || 'http://sqld:8080').replace(/\/+$/, '');
  const authToken = (env.SQLD_AUTH_TOKEN || '').trim() || undefined;

  await waitForEndpoint('sqld Hrana HTTP', async () => {
    const res = await hranaExec(sqldUrl, authToken, ['SELECT 1'], fetchImpl);
    return res.length > 0;
  });

  await hranaExec(sqldUrl, authToken, [
    'CREATE TABLE IF NOT EXISTS _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)',
  ], fetchImpl);

  const appliedRes = await hranaExec(sqldUrl, authToken, ['SELECT name FROM _mosetta_migrations'], fetchImpl);
  const applied = new Set((appliedRes[0]?.response?.result?.rows ?? []).map((row) => row[0]?.value).filter(Boolean));

  const files = fs.existsSync(migrationsDir)
    ? fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
    : [];

  let count = 0;
  for (const file of files) {
    const name = file.replace(/\.sql$/, '');
    if (applied.has(name)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const stmts = splitSqlStatements(sql);
    for (const stmt of stmts) {
      await hranaExec(sqldUrl, authToken, [stmt], fetchImpl);
    }
    await hranaExec(sqldUrl, authToken, [
      { sql: 'INSERT INTO _mosetta_migrations (name, applied_at) VALUES (?, ?)', args: [name, new Date().toISOString()] },
    ], fetchImpl);
    count += 1;
  }

  // Ensure baseline system projects (`cabinet` and `template`) exist idempotently.
  const now = new Date().toISOString();
  const systemProjects = [
    { subdomain: 'cabinet', id: env.CABINET_PROJECT?.trim() || crypto.randomUUID() },
    { subdomain: 'template', id: crypto.randomUUID() },
  ];
  for (const sys of systemProjects) {
    const existing = await hranaExec(sqldUrl, authToken, [
      { sql: 'SELECT id FROM projects WHERE subdomain = ?', args: [sys.subdomain] },
    ], fetchImpl);
    if ((existing[0]?.response?.result?.rows ?? []).length === 0) {
      await hranaExec(sqldUrl, authToken, [
        {
          sql: 'INSERT INTO projects (id, subdomain, namespace, status, ready, mode, storage_bucket, storage_prefix, created_at) VALUES (?, ?, ?, \'active\', 1, \'shared\', NULL, ?, ?)',
          args: [sys.id, sys.subdomain, sys.subdomain, `projects/${sys.id}/`, now],
        },
      ], fetchImpl);
      console.info(`[init] Created system project "${sys.subdomain}" (${sys.id})`);
    }
  }

  console.info(`[init] sqld migrations up to date (applied ${count} new, ${files.length} total)`);
}

// ---------------------------------------------------------------------------
// Minimal SigV4 S3 uploader for prebuilt system palettes
// ---------------------------------------------------------------------------
const MIME_BY_EXT = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function signS3Put({ endpoint, bucket, key, bytes, region, accessKeyId, secretAccessKey, contentType }) {
  const url = new URL(`${endpoint.replace(/\/+$/, '')}/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = crypto.createHash('sha256').update(bytes).digest('hex');
  const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = ['PUT', url.pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, crypto.createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
  const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return {
    url: url.toString(),
    headers: {
      'content-type': contentType,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

function walkFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, base));
    else out.push({ full, rel: path.relative(base, full).split(path.sep).join('/') });
  }
  return out;
}

/**
 * Uploads prebuilt system code bundles (`platform/`, `palettes/cabinet/`, `api/`) to S3.
 * @param {Record<string, string | undefined>} env
 * @param {{ seedDir?: string, fetchImpl?: typeof fetch }} [options]
 */
export async function uploadPrebuiltSeeds(env, { seedDir = DEFAULT_SEED_DIR, fetchImpl = fetch } = {}) {
  if (!fs.existsSync(seedDir)) {
    console.info(`[init] No prebuilt seed directory at ${seedDir} — skipping bundle upload`);
    return 0;
  }
  const endpoint = (env.S3_INTERNAL_ENDPOINT || 'http://garage:3900').replace(/\/+$/, '');
  const region = env.S3_REGION || 'auto';
  const accessKeyId = (env.S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (env.S3_SECRET_ACCESS_KEY || '').trim();
  const codeBucket = env.S3_BUCKET_CODE || 'mosetta-code';
  const codePrivateBucket = env.S3_BUCKET_CODE_PRIVATE || 'mosetta-code-private';

  const targets = [
    { name: 'platform', prefix: 'platform/' },
    { name: 'cabinet', prefix: 'palettes/cabinet/' },
    { name: 'api', prefix: 'api/' },
  ];

  let uploaded = 0;
  for (const target of targets) {
    for (const [side, bucket] of [['public', codeBucket], ['private', codePrivateBucket]]) {
      const files = walkFiles(path.join(seedDir, target.name, side));
      for (const file of files) {
        const bytes = fs.readFileSync(file.full);
        const contentType = MIME_BY_EXT[path.extname(file.rel).toLowerCase()] || 'application/octet-stream';
        const signed = signS3Put({
          endpoint,
          bucket,
          key: `${target.prefix}${file.rel}`,
          bytes,
          region,
          accessKeyId,
          secretAccessKey,
          contentType,
        });
        const res = await fetchImpl(signed.url, { method: 'PUT', headers: signed.headers, body: bytes });
        if (!res.ok) throw new Error(`[init] S3 PUT ${bucket}/${target.prefix}${file.rel} failed (${res.status})`);
        uploaded += 1;
      }
    }
  }
  console.info(`[init] Uploaded ${uploaded} prebuilt system bundle file(s)`);
  return uploaded;
}

export async function runInit(env = process.env, options = {}) {
  await bootstrapGarageHttp(env, options.fetchImpl);
  await applyMigrations(env, options);
  await uploadPrebuiltSeeds(env, options);
  console.info('[init] Mosetta VPS initialization complete');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  runInit(process.env).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
