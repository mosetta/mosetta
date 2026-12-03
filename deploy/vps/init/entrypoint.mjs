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
import { seedSystemSiteContent } from '../seed.mjs';
import { restrictGaragePublicReader } from '../garage-reader.mjs';
import { legacyGaragePublicReader } from '../../../packages/vps/src/garagePublicReader.mjs';

const DEFAULT_MIGRATIONS_DIR = process.env.MOSETTA_MIGRATIONS_DIR || '/app/migrations';
const DEFAULT_SEED_DIR = process.env.MOSETTA_SEED_DIR || '/opt/mosetta-seed';
const DEFAULT_CABINET_APP_DIR = process.env.MOSETTA_CABINET_APP_DIR || '/opt/mosetta-seed/cabinet-app';

const DEFAULT_SYSTEM_ROLES = [
  {
    id: 'owner',
    title: 'Owner',
    allowances: JSON.stringify([{ permission: '*', scopeId: '*' }]),
  },
  {
    id: 'editor',
    title: 'Editor',
    allowances: JSON.stringify([
      { permission: 'content.read', scopeId: 'common' },
      { permission: 'content.edit', scopeId: 'common' },
      { permission: 'content.publish', scopeId: 'common' },
    ]),
  },
  {
    id: 'viewer',
    title: 'Viewer',
    allowances: JSON.stringify([{ permission: 'content.read', scopeId: 'common' }]),
  },
];

function deterministicSourceKey(projectId) {
  return crypto.createHash('sha256').update(`vps-seed:${projectId}`).digest('hex');
}

// ---------------------------------------------------------------------------
// Trigger-safe SQLite statement splitter (tracks BEGIN / CASE ... END depth)
// ---------------------------------------------------------------------------
const isWhitespace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
const isWordChar = (ch) => {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
};

function skipQuoted(sql, start, closeChar, doubledEscape) {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === closeChar) {
      if (doubledEscape && sql[i + 1] === closeChar) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

/**
 * Splits a SQLite migration script into executable statements, preserving semicolons
 * inside `CREATE TRIGGER ... BEGIN ... CASE ... END ... END;` blocks, string literals,
 * bracket-quoted identifiers, and comments.
 * @param {string} sql
 * @returns {string[]}
 */
export function splitSqlStatements(sql) {
  const statements = [];
  let stmtStart = 0;
  let hasToken = false;
  let headWords = [];
  let isTrigger = false;
  let blockDepth = 0;

  const pushStatement = (endIndex) => {
    if (hasToken) {
      const trimmed = sql.slice(stmtStart, endIndex).trim();
      if (trimmed.length > 0) statements.push(trimmed);
    }
    stmtStart = endIndex + 1;
    hasToken = false;
    headWords = [];
    isTrigger = false;
    blockDepth = 0;
  };

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = i < sql.length ? i + 2 : sql.length;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      hasToken = true;
      i = skipQuoted(sql, i, ch, true);
      continue;
    }
    if (ch === '[') {
      hasToken = true;
      i = skipQuoted(sql, i, ']', false);
      continue;
    }
    if (ch === ';') {
      if (blockDepth === 0) pushStatement(i);
      i += 1;
      continue;
    }
    if (isWordChar(ch)) {
      const wordStart = i;
      while (i < sql.length && isWordChar(sql[i])) i += 1;
      const word = sql.slice(wordStart, i).toUpperCase();
      hasToken = true;

      if (headWords.length < 3) {
        headWords.push(word);
        if (
          headWords[0] === 'CREATE'
          && (headWords[1] === 'TRIGGER'
            || ((headWords[1] === 'TEMP' || headWords[1] === 'TEMPORARY') && headWords[2] === 'TRIGGER'))
        ) {
          isTrigger = true;
        }
      }

      if (isTrigger) {
        if (word === 'BEGIN' && blockDepth === 0) blockDepth = 1;
        else if (word === 'CASE' && blockDepth > 0) blockDepth += 1;
        else if (word === 'END' && blockDepth > 0) blockDepth -= 1;
      }
      continue;
    }

    hasToken = true;
    i += 1;
  }

  pushStatement(sql.length);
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
  let readerId = env.S3_PUBLIC_READ_ACCESS_KEY_ID?.trim();
  let readerSecret = env.S3_PUBLIC_READ_SECRET_ACCESS_KEY?.trim();
  if (!readerId && !readerSecret && env.PLATFORM_INTERNAL_SECRET?.trim().length >= 32) {
    const derived = await legacyGaragePublicReader(env.PLATFORM_INTERNAL_SECRET.trim());
    readerId = derived.accessKeyId;
    readerSecret = derived.secretAccessKey;
  }
  if (!readerId || !readerSecret || readerId === accessKeyId) {
    throw new Error('[init] A separate S3 identity for public reads is required');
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

  const admin = (method, endpoint, body) => garageAdmin(adminUrl, adminToken, method, endpoint, body, fetchImpl);
  for (const [id, secret, name] of [[accessKeyId, secretAccessKey, 'mosetta-platform'], [readerId, readerSecret, 'mosetta-public-read']]) {
    const info = await admin('GET', `/v2/GetKeyInfo?id=${encodeURIComponent(id)}`);
    if (info.ok) continue;
    if (info.status !== 404) throw new Error(`[init] Garage GetKeyInfo failed (${info.status})`);
    const imp = await admin('POST', '/v2/ImportKey', { accessKeyId: id, secretAccessKey: secret, name });
    if (!imp.ok && imp.status !== 409) throw new Error(`[init] Garage ImportKey failed (${imp.status})`);
  }

  const projectsBucket = env.S3_BUCKET_PROJECTS || 'mosetta-projects';
  const codeBucket = env.S3_BUCKET_CODE || 'mosetta-code';
  const codePrivateBucket = env.S3_BUCKET_CODE_PRIVATE || 'mosetta-code-private';
  const cdnBucket = env.S3_BUCKET_CDN || 'mosetta-cdn';
  const allBuckets = [projectsBucket, codeBucket, codePrivateBucket, cdnBucket];
  const publicBuckets = new Set([codeBucket, cdnBucket]);
  if (new Set(allBuckets).size !== allBuckets.length) throw new Error('[init] S3 bucket roles must be distinct');
  const bucketIds = new Map();

  for (const alias of allBuckets) {
    let info = await garageAdmin(adminUrl, adminToken, 'GET', `/v2/GetBucketInfo?globalAlias=${encodeURIComponent(alias)}`, undefined, fetchImpl);
    if (!info.ok) {
      console.info(`[init] Creating Garage bucket "${alias}"`);
      info = await garageAdmin(adminUrl, adminToken, 'POST', '/v2/CreateBucket', { globalAlias: alias }, fetchImpl);
      if (!info.ok) throw new Error(`[init] CreateBucket "${alias}" failed (${info.status}): ${info.text}`);
    }
    const bucketId = info.json?.id;
    if (!bucketId) throw new Error(`[init] Bucket "${alias}" response missing id`);
    bucketIds.set(alias, bucketId);
  }
  if (new Set(bucketIds.values()).size !== allBuckets.length) throw new Error('[init] S3 bucket aliases must refer to distinct buckets');

  await restrictGaragePublicReader(admin, readerId, new Set([...publicBuckets].map((alias) => bucketIds.get(alias))));

  for (const [alias, bucketId] of bucketIds) {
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

const CATCHUP_SCHEMA_QUERY_SQL = `SELECT type, name, sql FROM sqlite_schema
WHERE (type = 'table' AND name IN ('projects', 'tile_palettes', 'project_io_palette_ensures', 'identity_sessions', 'project_external_tile_hosts', 'project_domains'))
   OR (type = 'index' AND name IN ('tile_palettes_id', 'project_external_tile_hosts_by_project', 'project_domains_by_project'))
   OR (type = 'trigger' AND name = 'project_io_palette_ensure')`;

const CATCHUP_PALETTE_TRIGGER_SQL = `CREATE TRIGGER project_io_palette_ensure AFTER INSERT ON project_io_palette_ensures BEGIN
  INSERT INTO project_io_assert(required) SELECT NULL WHERE EXISTS(
    SELECT 1 FROM projects other WHERE other.id <> NEW.project_id AND COALESCE(other.namespace, other.subdomain) = NEW.brand
  );
  INSERT INTO tile_palettes(id, brand, project_id, created_at)
    VALUES(COALESCE(NEW.palette_id, 'pal_' || lower(hex(randomblob(12)))), NEW.brand, NEW.project_id, NEW.created_at_ms)
    ON CONFLICT(brand) DO NOTHING;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM tile_palettes WHERE brand = NEW.brand AND project_id = NEW.project_id
  );
  INSERT INTO palette_attachments(project_id, brand, attached_at) VALUES(NEW.project_id, NEW.brand, NEW.created_at_ms)
    ON CONFLICT(project_id, brand) DO NOTHING;
  UPDATE project_io_palette_ensures SET next_generation = (SELECT source_generation FROM project_resource_catalogues WHERE project_id = NEW.project_id)
    WHERE operation_id = NEW.operation_id;
  INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS(
    SELECT 1 FROM project_io_palette_ensures WHERE operation_id = NEW.operation_id
      AND next_generation IN (previous_generation, previous_generation + 1)
  );
END`;

const CATCHUP_EXTERNAL_TILE_HOSTS_SQL = `CREATE TABLE IF NOT EXISTS project_external_tile_hosts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  label TEXT,
  allow_server_actions INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, url)
)`;

const CATCHUP_PROJECT_DOMAINS_SQL = `CREATE TABLE IF NOT EXISTS project_domains (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  domain TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  verification_token TEXT NOT NULL,
  verified_at TEXT,
  created_at TEXT NOT NULL
)`;

function hranaRows(execResult) {
  const cols = (execResult?.cols ?? []).map((c, idx) => c.name ?? `col_${idx}`);
  return (execResult?.rows ?? []).map((row) => {
    const obj = {};
    for (let i = 0; i < cols.length; i += 1) {
      const cell = row[i];
      obj[cols[i]] = !cell || cell.type === 'null' ? null : (cell.value ?? null);
    }
    return obj;
  });
}

async function reconcilePreSquashSchema(sqldUrl, authToken, fetchImpl) {
  const schemaRes = await hranaExec(sqldUrl, authToken, [CATCHUP_SCHEMA_QUERY_SQL], fetchImpl);
  const schemaRows = hranaRows(schemaRes[0]?.response?.result);
  const tables = new Set();
  const indexes = new Set();
  const triggers = new Map();
  for (const row of schemaRows) {
    if (row.type === 'table' && row.name) tables.add(String(row.name));
    else if (row.type === 'index' && row.name) indexes.add(String(row.name));
    else if (row.type === 'trigger' && row.name) triggers.set(String(row.name), row.sql ?? null);
  }
  if (tables.size === 0) return [];

  const stmts = [];
  const repaired = [];
  const columnsOf = async (table) => {
    const res = await hranaExec(sqldUrl, authToken, [`PRAGMA table_info(${table})`], fetchImpl);
    return new Set(hranaRows(res[0]?.response?.result).map((r) => String(r.name ?? '')).filter(Boolean));
  };

  if (tables.has('tile_palettes')) {
    const cols = await columnsOf('tile_palettes');
    if (!cols.has('id')) {
      stmts.push('ALTER TABLE tile_palettes ADD COLUMN id TEXT');
      stmts.push("UPDATE tile_palettes SET id = 'pal_' || lower(hex(randomblob(12))) WHERE id IS NULL");
      repaired.push('0045_tile_palettes.id');
    } else {
      const missingRes = await hranaExec(sqldUrl, authToken, ['SELECT 1 AS missing FROM tile_palettes WHERE id IS NULL LIMIT 1'], fetchImpl);
      if ((missingRes[0]?.response?.result?.rows ?? []).length > 0) {
        stmts.push("UPDATE tile_palettes SET id = 'pal_' || lower(hex(randomblob(12))) WHERE id IS NULL");
        repaired.push('0045_tile_palettes.backfill_id');
      }
    }
    if (!indexes.has('tile_palettes_id')) {
      stmts.push('CREATE UNIQUE INDEX IF NOT EXISTS tile_palettes_id ON tile_palettes(id)');
      repaired.push('0045_tile_palettes_id');
    }
  }

  if (tables.has('project_io_palette_ensures')) {
    const cols = await columnsOf('project_io_palette_ensures');
    if (!cols.has('palette_id')) {
      stmts.push('ALTER TABLE project_io_palette_ensures ADD COLUMN palette_id TEXT');
      repaired.push('0045_project_io_palette_ensures.palette_id');
    }
    const triggerSql = triggers.get('project_io_palette_ensure') ?? null;
    if (!triggers.has('project_io_palette_ensure') || !String(triggerSql ?? '').includes('NEW.palette_id')) {
      stmts.push('DROP TRIGGER IF EXISTS project_io_palette_ensure');
      stmts.push(CATCHUP_PALETTE_TRIGGER_SQL);
      repaired.push('0045_project_io_palette_ensure');
    }
  }

  if (tables.has('identity_sessions')) {
    const cols = await columnsOf('identity_sessions');
    if (!cols.has('dismissed_at')) {
      stmts.push('ALTER TABLE identity_sessions ADD COLUMN dismissed_at INTEGER');
      repaired.push('0046_identity_sessions.dismissed_at');
    }
  }

  if (tables.has('projects')) {
    if (!tables.has('project_external_tile_hosts')) {
      stmts.push(CATCHUP_EXTERNAL_TILE_HOSTS_SQL);
      repaired.push('0047_project_external_tile_hosts');
    }
    if (!indexes.has('project_external_tile_hosts_by_project')) {
      stmts.push('CREATE INDEX IF NOT EXISTS project_external_tile_hosts_by_project ON project_external_tile_hosts(project_id)');
      repaired.push('0047_project_external_tile_hosts_by_project');
    }
    if (!tables.has('project_domains')) {
      stmts.push(CATCHUP_PROJECT_DOMAINS_SQL);
      repaired.push('0048_project_domains');
    }
    if (!indexes.has('project_domains_by_project')) {
      stmts.push('CREATE INDEX IF NOT EXISTS project_domains_by_project ON project_domains(project_id)');
      repaired.push('0048_project_domains_by_project');
    }
  }

  if (stmts.length > 0) {
    await hranaExec(sqldUrl, authToken, ['BEGIN', ...stmts, 'COMMIT'], fetchImpl);
  }
  return repaired;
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

  if (applied.has('0001_init')) {
    const repaired = await reconcilePreSquashSchema(sqldUrl, authToken, fetchImpl);
    if (repaired.length > 0) {
      console.info(`[init] Reconciled pre-squash registry schema (${repaired.join(', ')})`);
    }
  }

  // Ensure baseline system projects (`cabinet`, `template`, `landing`), scopes, roles,
  // cabinet palette attachment, and origin source policy exist idempotently.
  const now = new Date().toISOString();
  const platformDomain = (env.PLATFORM_DOMAIN || 'mosetta.localhost').trim();
  const systemProjects = [
    {
      subdomain: 'cabinet',
      preferredId: env.CABINET_PROJECT?.trim() || '',
      publicOrigin: `https://platform.${platformDomain}`,
    },
    {
      subdomain: 'template',
      preferredId: '',
      publicOrigin: null,
    },
    {
      subdomain: 'landing',
      preferredId: '',
      publicOrigin: `https://${platformDomain}`,
    },
  ];

  let cabinetId = '';
  for (const sys of systemProjects) {
    const existing = await hranaExec(sqldUrl, authToken, [
      { sql: 'SELECT id FROM projects WHERE subdomain = ?', args: [sys.subdomain] },
    ], fetchImpl);
    const existingId = existing[0]?.response?.result?.rows?.[0]?.[0]?.value;
    const projectId = existingId ? String(existingId) : (sys.preferredId || crypto.randomUUID());
    if (sys.subdomain === 'cabinet') cabinetId = projectId;

    const stmts = [];
    if (!existingId) {
      stmts.push({
        sql: 'INSERT INTO projects (id, subdomain, namespace, status, ready, mode, storage_bucket, storage_prefix, public_origin, created_at) VALUES (?, ?, ?, \'active\', 1, \'shared\', NULL, ?, ?, ?)',
        args: [projectId, sys.subdomain, sys.subdomain, `projects/${projectId}/`, sys.publicOrigin, now],
      });
    }
    stmts.push(
      {
        sql: 'INSERT OR IGNORE INTO project_scopes (project_id, id, title, title_key, description, revision, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
        args: [projectId, 'common', 'Common', 'common', '', now],
      },
      {
        sql: 'INSERT OR IGNORE INTO project_access_versions (project_id, revision) VALUES (?, 1)',
        args: [projectId],
      },
      {
        sql: 'UPDATE project_resource_catalogues SET source_key = ? WHERE project_id = ? AND source_key IS NULL',
        args: [deterministicSourceKey(projectId), projectId],
      },
    );
    for (const role of DEFAULT_SYSTEM_ROLES) {
      stmts.push({
        sql: 'INSERT OR IGNORE INTO project_roles (project_id, id, title, allowances, includes) VALUES (?, ?, ?, ?, ?)',
        args: [projectId, role.id, role.title, role.allowances, '[]'],
      });
    }
    await hranaExec(sqldUrl, authToken, stmts, fetchImpl);
    if (!existingId) {
      console.info(`[init] Created system project "${sys.subdomain}" (${projectId})`);
    }
  }

  if (cabinetId) {
    await hranaExec(sqldUrl, authToken, [
      {
        sql: 'INSERT INTO tile_palettes (id, brand, project_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (brand) DO NOTHING',
        args: [`pal_${crypto.randomBytes(12).toString('hex')}`, '@mosetta/cabinet', cabinetId, now],
      },
      {
        sql: 'INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, ?, ?) ON CONFLICT (project_id, brand) DO NOTHING',
        args: [cabinetId, '@mosetta/cabinet', now],
      },
    ], fetchImpl);
  }

  const originTables = await hranaExec(sqldUrl, authToken, [
    'SELECT name FROM sqlite_master WHERE type = \'table\' AND name = \'root_source_deployments\'',
  ], fetchImpl);
  if ((originTables[0]?.response?.result?.rows ?? []).length > 0) {
    await hranaExec(sqldUrl, authToken, [
      {
        sql: 'INSERT OR IGNORE INTO root_source_deployments (deployment_id, revision, enabled) VALUES (?, 1, 1)',
        args: ['origin-policy-v1'],
      },
      {
        sql: 'INSERT OR IGNORE INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1)',
        args: ['origin-policy-v1', 'content', '00000000000000000000000000000001', 'origin:content', 'modules/origin/content.js', 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/content'],
      },
      {
        sql: 'INSERT OR IGNORE INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1)',
        args: ['origin-policy-v1', 'personal', '00000000000000000000000000000002', 'origin:personal', 'modules/origin/personal.js', 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/personal'],
      },
      {
        sql: 'INSERT OR IGNORE INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1)',
        args: ['origin-policy-v1', 'platform', '00000000000000000000000000000003', 'origin:platform', 'modules/origin/platform.js', 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'https://origin-policy.invalid/platform'],
      },
    ], fetchImpl);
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
 * Uploads prebuilt system code bundles (`projects/platform/`, `projects/cabinet/`, `projects/api/`) to S3.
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
    { name: 'platform', prefix: 'projects/platform/' },
    { name: 'cabinet', prefix: 'projects/cabinet/' },
    { name: 'api', prefix: 'projects/api/' },
  ];

  const tasks = [];
  for (const target of targets) {
    for (const [side, bucket] of [['public', codeBucket], ['private', codePrivateBucket]]) {
      const files = walkFiles(path.join(seedDir, target.name, side));
      for (const file of files) {
        tasks.push({ target, bucket, file });
      }
    }
  }

  const concurrency = Math.max(1, Math.min(16, Number(env.INIT_UPLOAD_CONCURRENCY || 8)));
  let nextIdx = 0;
  let uploaded = 0;
  const worker = async () => {
    while (nextIdx < tasks.length) {
      const item = tasks[nextIdx++];
      const bytes = fs.readFileSync(item.file.full);
      const contentType = MIME_BY_EXT[path.extname(item.file.rel).toLowerCase()] || 'application/octet-stream';
      const signed = signS3Put({
        endpoint,
        bucket: item.bucket,
        key: `${item.target.prefix}${item.file.rel}`,
        bytes,
        region,
        accessKeyId,
        secretAccessKey,
        contentType,
      });
      const res = await fetchImpl(signed.url, { method: 'PUT', headers: signed.headers, body: bytes });
      if (!res.ok) throw new Error(`[init] S3 PUT ${item.bucket}/${item.target.prefix}${item.file.rel} failed (${res.status})`);
      uploaded += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, tasks.length)) }, () => worker()));
  console.info(`[init] Uploaded ${uploaded} prebuilt system bundle file(s)`);
  return uploaded;
}

export async function runInit(env = process.env, options = {}) {
  await bootstrapGarageHttp(env, options.fetchImpl);
  await applyMigrations(env, options);
  const uploaded = await uploadPrebuiltSeeds(env, options);
  const seedDir = options.seedDir ?? DEFAULT_SEED_DIR;
  const cabinetDir = options.cabinetDir ?? DEFAULT_CABINET_APP_DIR;
  if (uploaded > 0 || fs.existsSync(seedDir)) {
    const seededSites = await seedSystemSiteContent(env, {
      seedDir,
      cabinetDir,
      fetchImpl: options.fetchImpl,
    });
    if (seededSites.length > 0) {
      console.info(`[init] Seeded system site manifests: ${seededSites.join(', ')}`);
    }
  }
  console.info('[init] Mosetta VPS initialization complete');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  runInit(process.env).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
