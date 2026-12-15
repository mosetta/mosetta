#!/usr/bin/env node
/**
 * Idempotent bootstrap script for Mosetta self-hosted VPS and local Docker Compose stacks.
 *
 * Responsibilities:
 *   1. (--init-env) Generate missing cryptographic secrets into the target .env file.
 *   2. Initialize single-node Garage v2 layout, create buckets (projects/code/code-private/cdn),
 *      mint/persist S3 credentials into .env, grant bucket permissions, and enable s3_web public
 *      read strictly on code and cdn (never projects or code-private).
 *   3. Wait for sqld and apply all SQL migrations from packages/tenancy/migrations/ into
 *      _mosetta_migrations via Hrana HTTP v2 (/v2/pipeline).
 *   4. Ensure system `platform`, `template`, and `landing` projects (with `common` scopes, default
 *      roles, `platform` palette registration, `origin-policy-v1`, and local `dev-owner` grants
 *      when `DEV_IDP_ENABLED=1`) exist idempotently.
 *   5. Wait for edge-runtime `/__mosetta_vps_health__` to report `{ ok: true, mode: "vps" }`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'tenancy', 'migrations');
const ENV_EXAMPLE_PATH = path.join(SCRIPT_DIR, '.env.example');

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    envFile: path.join(SCRIPT_DIR, '.env'),
    composeFiles: [],
    initEnv: false,
    onlyInitEnv: false,
    skipGarage: false,
    skipHealth: false,
    sqldUrl: null,
    healthUrl: null,
    garageCapacity: '10G',
    garageZone: 'dc1',
    keyName: 'mosetta-platform',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--init-env') opts.initEnv = true;
    else if (arg === '--only-init-env') {
      opts.initEnv = true;
      opts.onlyInitEnv = true;
    } else if (arg === '--skip-garage') opts.skipGarage = true;
    else if (arg === '--skip-health') opts.skipHealth = true;
    else if (arg === '--env' || arg === '--env-file') opts.envFile = path.resolve(argv[++i]);
    else if (arg === '--compose-file' || arg === '-f') opts.composeFiles.push(path.resolve(argv[++i]));
    else if (arg === '--sqld-url') opts.sqldUrl = argv[++i];
    else if (arg === '--health-url') opts.healthUrl = argv[++i];
    else if (arg === '--garage-capacity') opts.garageCapacity = argv[++i];
    else if (arg === '--garage-zone') opts.garageZone = argv[++i];
    else if (arg === '--key-name') opts.keyName = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node deploy/vps/bootstrap.mjs [options]

Options:
  --env <path>              Path to .env file (default: deploy/vps/.env)
  --compose-file, -f <path> Docker Compose file (repeatable; default: deploy/vps/docker-compose.yml)
  --init-env                Generate missing secrets into --env
  --only-init-env           Generate missing secrets and exit without touching Docker
  --skip-garage             Skip Garage v2 initialization (use when pointing at external S3)
  --skip-health             Skip waiting for edge-runtime /__mosetta_vps_health__
  --sqld-url <url>          Direct host URL for sqld Hrana HTTP endpoint
  --health-url <url>        Direct host URL for edge-runtime /__mosetta_vps_health__
  --garage-capacity <size>  Garage single-node layout capacity (default: 10G)
  --garage-zone <name>      Garage zone name (default: dc1)
  --key-name <name>         Garage S3 access key name (default: mosetta-platform)`);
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
// .env file reader / writer (preserves comments and unrelated variables)
// ---------------------------------------------------------------------------
function parseEnvText(text) {
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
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

function readEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return new Map();
  return parseEnvText(fs.readFileSync(filePath, 'utf8'));
}

function upsertEnvFile(filePath, updates) {
  const entries = Object.entries(updates).filter(([, value]) => value !== undefined && value !== null);
  if (entries.length === 0) return;

  let text = '';
  if (fs.existsSync(filePath)) {
    text = fs.readFileSync(filePath, 'utf8');
  } else if (fs.existsSync(ENV_EXAMPLE_PATH)) {
    text = fs.readFileSync(ENV_EXAMPLE_PATH, 'utf8');
  }

  const lines = text ? text.split(/\r?\n/) : [];
  const remaining = new Map(entries);
  const nextLines = lines.map((line) => {
    const match = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (!match) return line;
    const key = match[2];
    if (!remaining.has(key)) return line;
    const value = remaining.get(key);
    remaining.delete(key);
    return `${match[1]}${key}=${value}`;
  });

  if (remaining.size > 0) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== '') nextLines.push('');
    for (const [key, value] of remaining.entries()) {
      nextLines.push(`${key}=${value}`);
    }
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const output = `${nextLines.join('\n').replace(/\n+$/, '')}\n`;
  fs.writeFileSync(filePath, output, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

function ensureSecretsInEnv(envFile) {
  const current = readEnvFile(envFile);
  const generated = {};
  const need = (key, make) => {
    if (!current.get(key)) {
      const value = make();
      generated[key] = value;
      current.set(key, value);
    }
  };

  need('SECRETS_KEY', () => crypto.randomBytes(32).toString('base64'));
  need('PLATFORM_INTERNAL_SECRET', () => crypto.randomBytes(32).toString('base64url'));
  need('IDENTITY_INTERNAL_SECRET', () => crypto.randomBytes(32).toString('base64url'));
  need('IDENTITY_ACTIVE_KID', () => 'vps-k1');
  need('IDENTITY_SIGNING_KEYS', () => {
    const kid = current.get('IDENTITY_ACTIVE_KID') || 'vps-k1';
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = privateKey.export({ format: 'jwk' });
    return JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, kid, alg: 'ES256', use: 'sig' }] });
  });
  need('IDENTITY_AUDIENCE', () => 'mosetta:vps');
  need('PREVIEW_SIGNING_KEY', () => crypto.randomBytes(32).toString('base64url'));
  need('COOKIE_SIGNING_KEY', () => crypto.randomBytes(32).toString('base64url'));
  need('GARAGE_RPC_SECRET', () => crypto.randomBytes(32).toString('hex'));
  need('GARAGE_ADMIN_TOKEN', () => crypto.randomBytes(32).toString('base64url'));
  need('CABINET_PROJECT', () => crypto.randomUUID());

  if (!fs.existsSync(envFile) || Object.keys(generated).length > 0) {
    upsertEnvFile(envFile, generated);
    console.log(
      `bootstrap: populated ${Object.keys(generated).length} secret(s) in ${path.relative(REPO_ROOT, envFile)} `
      + `(${Object.keys(generated).join(', ')})`,
    );
  } else {
    console.log(`bootstrap: all required secrets already present in ${path.relative(REPO_ROOT, envFile)}`);
  }
  return current;
}

// ---------------------------------------------------------------------------
// Docker Compose runner
// ---------------------------------------------------------------------------
function composeBaseArgs(opts) {
  const args = ['compose'];
  for (const file of opts.composeFiles) {
    args.push('-f', file);
  }
  if (fs.existsSync(opts.envFile)) {
    args.push('--env-file', opts.envFile);
  }
  return args;
}

function runCompose(opts, extraArgs, { input = undefined, allowFailure = false } = {}) {
  const args = [...composeBaseArgs(opts), ...extraArgs];
  const res = spawnSync('docker', args, {
    cwd: REPO_ROOT,
    input,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`Failed to execute docker ${args.join(' ')}: ${res.error.message}`);
  }
  if (!allowFailure && res.status !== 0) {
    const detail = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
    throw new Error(`docker ${extraArgs.join(' ')} exited with ${res.status}: ${detail}`);
  }
  return res;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function retry(label, fn, { attempts = 30, delayMs = 1_000 } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts) await sleep(delayMs);
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

// ---------------------------------------------------------------------------
// Garage v2 initialization (layout, buckets, key, s3_web public buckets)
// ---------------------------------------------------------------------------
function garageExec(opts, args, execOpts = {}) {
  return runCompose(opts, ['exec', '-T', 'garage', '/garage', ...args], execOpts);
}

function garageKey(opts, name) {
  const found = garageExec(opts, ['key', 'info', name, '--show-secret'], { allowFailure: true });
  const info = found.status === 0 ? found.stdout : garageExec(opts, ['key', 'create', name]).stdout;
  const id = /Key ID:\s*(\S+)/i.exec(info)?.[1];
  const secret = /Secret key:\s*(\S+)/i.exec(info)?.[1];
  if (!id || !secret) throw new Error(`Could not read Garage credentials for "${name}"`);
  return { id, secret, info };
}

async function bootstrapGarage(opts, env) {
  console.log('bootstrap: waiting for Garage v2...');
  const statusOut = await retry('Garage status', () => {
    const res = garageExec(opts, ['status']);
    return res.stdout;
  }, { attempts: 30, delayMs: 1_000 });

  const nodeMatch = /^\s*([0-9a-f]{16,})\s+/m.exec(statusOut);
  if (!nodeMatch) {
    throw new Error(`Could not parse Garage node ID from status output:\n${statusOut}`);
  }
  const nodeId = nodeMatch[1];

  const layoutOut = garageExec(opts, ['layout', 'show']).stdout;
  const needsLayout = /Current cluster layout version:\s*0\b/i.test(layoutOut)
    || /No nodes currently have a role/i.test(layoutOut);
  if (needsLayout) {
    console.log(`bootstrap: initializing single-node Garage layout for ${nodeId} (${opts.garageZone}, ${opts.garageCapacity})...`);
    garageExec(opts, ['layout', 'assign', '-z', opts.garageZone, '-c', opts.garageCapacity, nodeId]);
    garageExec(opts, ['layout', 'apply', '--version', '1']);
  } else {
    console.log(`bootstrap: Garage layout already active (node ${nodeId})`);
  }

  const projectsBucket = env.get('S3_BUCKET_PROJECTS') || 'mosetta-projects';
  const codeBucket = env.get('S3_BUCKET_CODE') || 'mosetta-code';
  const codePrivateBucket = env.get('S3_BUCKET_CODE_PRIVATE') || 'mosetta-code-private';
  const cdnBucket = env.get('S3_BUCKET_CDN') || 'mosetta-cdn';
  const allBuckets = [projectsBucket, codeBucket, codePrivateBucket, cdnBucket];
  if (new Set(allBuckets).size !== allBuckets.length) throw new Error('Public and private Garage buckets must be distinct');

  const resolvedBuckets = new Set();
  for (const bucket of allBuckets) {
    const probe = garageExec(opts, ['bucket', 'info', bucket], { allowFailure: true });
    if (probe.status !== 0) {
      console.log(`bootstrap: creating Garage bucket "${bucket}"...`);
      garageExec(opts, ['bucket', 'create', bucket]);
    }
    const info = probe.status === 0 ? probe.stdout : garageExec(opts, ['bucket', 'info', bucket]).stdout;
    const bucketId = /^\s*Bucket(?: ID)?:\s*([\da-f]{64})\s*$/im.exec(info)?.[1];
    if (!bucketId || resolvedBuckets.has(bucketId)) throw new Error('Garage bucket roles require four distinct bucket IDs');
    resolvedBuckets.add(bucketId);
  }

  const service = garageKey(opts, opts.keyName);
  const reader = garageKey(opts, `${opts.keyName}-public-read`);
  if (reader.id === service.id) throw new Error('Garage reader must be a separate identity');
  garageExec(opts, ['key', 'deny', '--create-bucket', reader.id]);
  // Garage prints bucket IDs for every grant, including grants on buckets which have since been renamed.
  const grants = reader.info.split(/(?:Authorized buckets:|==== BUCKETS FOR THIS KEY ====)\s*/i)[1];
  if (grants === undefined) throw new Error('Unable to verify Garage reader permissions');
  for (const row of grants.trim().split(/\r?\n/).filter(Boolean)) {
    if (/bucket id|permissions\s+id/i.test(row)) continue;
    const id = /\b[\da-f]{16,64}\b/i.exec(row)?.[0];
    if (!id) throw new Error('Unrecognised Garage bucket grant');
    garageExec(opts, ['bucket', 'deny', '--read', '--write', '--owner', id, '--key', reader.id]);
  }
  for (const bucket of allBuckets) {
    garageExec(opts, ['bucket', 'allow', '--read', '--write', '--owner', bucket, '--key', service.id]);
  }
  for (const publicBucket of [codeBucket, cdnBucket]) {
    garageExec(opts, ['bucket', 'allow', '--read', publicBucket, '--key', reader.id]);
    garageExec(opts, ['bucket', 'website', '--allow', publicBucket]);
  }

  const credentials = {
    S3_ACCESS_KEY_ID: service.id, S3_SECRET_ACCESS_KEY: service.secret,
    S3_PUBLIC_READ_ACCESS_KEY_ID: reader.id, S3_PUBLIC_READ_SECRET_ACCESS_KEY: reader.secret,
  };
  const credentialsUpdated = Object.entries(credentials).some(([name, value]) => env.get(name) !== value);
  if (credentialsUpdated) {
    upsertEnvFile(opts.envFile, credentials);
    for (const [name, value] of Object.entries(credentials)) env.set(name, value);
    console.log(`bootstrap: saved Garage S3 credentials into ${path.relative(REPO_ROOT, opts.envFile)}`);
  }

  console.log(
    `bootstrap: Garage buckets ready (${allBuckets.join(', ')}; `
    + `public web: ${codeBucket}, ${cdnBucket}; private: ${projectsBucket}, ${codePrivateBucket})`,
  );
  return { credentialsUpdated };
}

// ---------------------------------------------------------------------------
// Portable SQLite script splitter (matches @mosetta/sqlite-http)
// ---------------------------------------------------------------------------
const isWordChar = (ch) => {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95;
};

const isWhitespace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';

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

function splitSqlStatements(sql) {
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
// Hrana HTTP v2 (/v2/pipeline) client for sqld (direct fetch or via Caddy container)
// ---------------------------------------------------------------------------
function encodeHranaValue(value) {
  if (value === null || value === undefined) return { type: 'null' };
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
  if (val.type === 'integer' || val.type === 'float') return Number(val.value);
  return val.value ?? null;
}

function isInternalDockerHost(urlString) {
  try {
    const { hostname } = new URL(urlString);
    return hostname === 'sqld' || hostname === 'edge-runtime' || hostname === 'garage';
  } catch {
    return false;
  }
}

function createHranaClient(opts, env) {
  const rawUrl = (opts.sqldUrl || env.get('SQLD_URL') || 'http://sqld:8080').replace(/\/+$/, '');
  const pipelineUrl = `${rawUrl.startsWith('libsql://') ? `https://${rawUrl.slice(9)}` : rawUrl}/v2/pipeline`;
  const authToken = env.get('SQLD_AUTH_TOKEN') || '';
  const useDockerProxy = !opts.sqldUrl && isInternalDockerHost(pipelineUrl);

  async function sendPipeline(requests) {
    const payload = JSON.stringify({ baton: null, requests });
    let rawText;

    if (!useDockerProxy) {
      const headers = { 'content-type': 'application/json' };
      if (authToken) headers.authorization = `Bearer ${authToken}`;
      const res = await fetch(pipelineUrl, { method: 'POST', headers, body: payload });
      rawText = await res.text();
      if (!res.ok) {
        throw new Error(`sqld Hrana HTTP ${res.status}: ${rawText.slice(0, 400)}`);
      }
    } else {
      const authFlag = authToken ? ` --header="Authorization: Bearer ${authToken}"` : '';
      const cmd = `BODY=$(cat); wget -qO- --header="Content-Type: application/json"${authFlag} --post-data="$BODY" "${pipelineUrl}"`;
      const res = runCompose(opts, ['exec', '-T', 'caddy', 'sh', '-c', cmd], { input: payload });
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

  async function query(sql, params = []) {
    const data = await sendPipeline([
      { type: 'execute', stmt: { sql: 'PRAGMA foreign_keys = ON', want_rows: false } },
      {
        type: 'execute',
        stmt: { sql, args: params.map(encodeHranaValue), want_rows: true },
      },
      { type: 'close' },
    ]);
    const execResult = data.results[1]?.response?.result;
    const cols = (execResult?.cols ?? []).map((c, idx) => c.name ?? `col_${idx}`);
    return (execResult?.rows ?? []).map((row) => {
      const obj = {};
      for (let i = 0; i < cols.length; i += 1) obj[cols[i]] = decodeHranaValue(row[i]);
      return obj;
    });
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

  return { query, batch, pipelineUrl, useDockerProxy };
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

async function reconcilePreSquashSchema(db) {
  const schemaRows = await db.query(CATCHUP_SCHEMA_QUERY_SQL);
  const tables = new Set();
  const indexes = new Set();
  const triggers = new Map();
  for (const row of schemaRows) {
    if (row.type === 'table') tables.add(String(row.name));
    else if (row.type === 'index') indexes.add(String(row.name));
    else if (row.type === 'trigger') triggers.set(String(row.name), row.sql ?? null);
  }
  if (tables.size === 0) return [];

  const stmts = [];
  const repaired = [];
  const columnsOf = async (table) => new Set((await db.query(`PRAGMA table_info(${table})`)).map((r) => String(r.name)));

  if (tables.has('tile_palettes')) {
    const cols = await columnsOf('tile_palettes');
    if (!cols.has('id')) {
      stmts.push({ sql: 'ALTER TABLE tile_palettes ADD COLUMN id TEXT', params: [] });
      stmts.push({ sql: "UPDATE tile_palettes SET id = 'pal_' || lower(hex(randomblob(12))) WHERE id IS NULL", params: [] });
      repaired.push('0045_tile_palettes.id');
    } else {
      const missing = await db.query('SELECT 1 AS missing FROM tile_palettes WHERE id IS NULL LIMIT 1');
      if (missing.length > 0) {
        stmts.push({ sql: "UPDATE tile_palettes SET id = 'pal_' || lower(hex(randomblob(12))) WHERE id IS NULL", params: [] });
        repaired.push('0045_tile_palettes.backfill_id');
      }
    }
    if (!indexes.has('tile_palettes_id')) {
      stmts.push({ sql: 'CREATE UNIQUE INDEX IF NOT EXISTS tile_palettes_id ON tile_palettes(id)', params: [] });
      repaired.push('0045_tile_palettes_id');
    }
  }

  if (tables.has('project_io_palette_ensures')) {
    const cols = await columnsOf('project_io_palette_ensures');
    if (!cols.has('palette_id')) {
      stmts.push({ sql: 'ALTER TABLE project_io_palette_ensures ADD COLUMN palette_id TEXT', params: [] });
      repaired.push('0045_project_io_palette_ensures.palette_id');
    }
    const triggerSql = triggers.get('project_io_palette_ensure') ?? null;
    if (!triggers.has('project_io_palette_ensure') || !String(triggerSql ?? '').includes('NEW.palette_id')) {
      stmts.push({ sql: 'DROP TRIGGER IF EXISTS project_io_palette_ensure', params: [] });
      stmts.push({ sql: CATCHUP_PALETTE_TRIGGER_SQL, params: [] });
      repaired.push('0045_project_io_palette_ensure');
    }
  }

  if (tables.has('identity_sessions')) {
    const cols = await columnsOf('identity_sessions');
    if (!cols.has('dismissed_at')) {
      stmts.push({ sql: 'ALTER TABLE identity_sessions ADD COLUMN dismissed_at INTEGER', params: [] });
      repaired.push('0046_identity_sessions.dismissed_at');
    }
  }

  if (tables.has('projects')) {
    if (!tables.has('project_external_tile_hosts')) {
      stmts.push({ sql: CATCHUP_EXTERNAL_TILE_HOSTS_SQL, params: [] });
      repaired.push('0047_project_external_tile_hosts');
    }
    if (!indexes.has('project_external_tile_hosts_by_project')) {
      stmts.push({
        sql: 'CREATE INDEX IF NOT EXISTS project_external_tile_hosts_by_project ON project_external_tile_hosts(project_id)',
        params: [],
      });
      repaired.push('0047_project_external_tile_hosts_by_project');
    }
    if (!tables.has('project_domains')) {
      stmts.push({ sql: CATCHUP_PROJECT_DOMAINS_SQL, params: [] });
      repaired.push('0048_project_domains');
    }
    if (!indexes.has('project_domains_by_project')) {
      stmts.push({
        sql: 'CREATE INDEX IF NOT EXISTS project_domains_by_project ON project_domains(project_id)',
        params: [],
      });
      repaired.push('0048_project_domains_by_project');
    }
  }

  if (stmts.length > 0) {
    await db.batch(stmts);
  }
  return repaired;
}

async function applyRegistryMigrations(db) {
  console.log(`bootstrap: waiting for sqld (${db.pipelineUrl}${db.useDockerProxy ? ' via caddy' : ''})...`);
  await retry('sqld readiness', () => db.query('SELECT 1 AS ok'), { attempts: 30, delayMs: 1_000 });

  await db.query('CREATE TABLE IF NOT EXISTS _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const existingRows = await db.query('SELECT name FROM _mosetta_migrations');
  const appliedSet = new Set(existingRows.map((row) => String(row.name)));

  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => !f.startsWith('.') && f.endsWith('.sql')).sort();
  const newlyApplied = [];

  for (const file of files) {
    const name = file.replace(/\.sql$/, '');
    if (appliedSet.has(name)) continue;

    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const stmts = splitSqlStatements(sql).map((statement) => ({ sql: statement, params: [] }));
    stmts.push({
      sql: 'INSERT INTO _mosetta_migrations (name, applied_at) VALUES (?, ?)',
      params: [name, new Date().toISOString()],
    });
    await db.batch(stmts);
    newlyApplied.push(name);
  }

  const repaired = appliedSet.has('0001_init') ? await reconcilePreSquashSchema(db) : [];
  if (repaired.length > 0) {
    console.log(`bootstrap: reconciled pre-squash registry schema (${repaired.join(', ')})`);
  }

  console.log(
    `bootstrap: sqld migrations up to date (${newlyApplied.length} newly applied, ${files.length} total)`,
  );
}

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

async function ensureSingleSystemProject(db, { subdomain, preferredId, publicOrigin, now }) {
  const existing = await db.query('SELECT id FROM projects WHERE subdomain = ?', [subdomain]);
  let projectId;
  let created = false;
  if (existing.length > 0) {
    projectId = String(existing[0].id);
  } else {
    projectId = preferredId || crypto.randomUUID();
    created = true;
  }

  const stmts = [];
  if (created) {
    stmts.push({
      sql: 'INSERT INTO projects (id, subdomain, status, mode, storage_bucket, storage_prefix, created_at, public_origin, namespace, ready) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 1)',
      params: [projectId, subdomain, 'active', 'shared', `projects/${projectId}/`, now, publicOrigin, subdomain],
    });
  }
  stmts.push(
    {
      sql: 'INSERT OR IGNORE INTO project_scopes (project_id, id, title, title_key, description, revision, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
      params: [projectId, 'common', 'Common', 'common', '', now],
    },
    {
      sql: 'INSERT OR IGNORE INTO project_access_versions (project_id, revision) VALUES (?, 1)',
      params: [projectId],
    },
    {
      sql: 'UPDATE project_resource_catalogues SET source_key = ? WHERE project_id = ? AND source_key IS NULL',
      params: [deterministicSourceKey(projectId), projectId],
    },
  );
  for (const role of DEFAULT_SYSTEM_ROLES) {
    stmts.push({
      sql: 'INSERT OR IGNORE INTO project_roles (project_id, id, title, allowances, includes) VALUES (?, ?, ?, ?, ?)',
      params: [projectId, role.id, role.title, role.allowances, '[]'],
    });
  }

  await db.batch(stmts);
  if (created) {
    console.log(`bootstrap: seeded system project "${subdomain}" (${projectId})`);
  }
  return projectId;
}

async function ensureOriginSourcePolicy(db) {
  const tables = await db.query(
    'SELECT name FROM sqlite_master WHERE type = \'table\' AND name = \'root_source_deployments\'',
  );
  if (tables.length === 0) return;

  await db.batch([
    {
      sql: 'INSERT OR IGNORE INTO root_source_deployments (deployment_id, revision, enabled) VALUES (?, 1, 1)',
      params: ['origin-policy-v1'],
    },
    {
      sql: 'INSERT OR IGNORE INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1)',
      params: [
        'origin-policy-v1',
        'content',
        '0000000000000000000000000000000000000000000000000000000000000001',
        'origin:content',
        'modules/origin/content.js',
        'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        'https://origin-policy.invalid/content',
      ],
    },
    {
      sql: 'INSERT OR IGNORE INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1)',
      params: [
        'origin-policy-v1',
        'personal',
        '0000000000000000000000000000000000000000000000000000000000000002',
        'origin:personal',
        'modules/origin/personal.js',
        'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        'https://origin-policy.invalid/personal',
      ],
    },
    {
      sql: 'INSERT OR IGNORE INTO root_source_pins (deployment_id, slot, pin_id, module_id, path, provider, integrity, source_url, enabled) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1)',
      params: [
        'origin-policy-v1',
        'platform',
        '0000000000000000000000000000000000000000000000000000000000000003',
        'origin:platform',
        'modules/origin/platform.js',
        'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        'https://origin-policy.invalid/platform',
      ],
    },
  ]);
}

async function ensureDevOwnerUser(db, env, projectIds, now) {
  const devIdpEnabled = (process.env.DEV_IDP_ENABLED || env.get('DEV_IDP_ENABLED') || '0').trim() === '1';
  if (!devIdpEnabled) return;

  const platformDomain = env.get('PLATFORM_DOMAIN') || 'mosetta.localhost';
  const issuer = (
    env.get('OIDC_ISSUER')
    || env.get('DEV_IDP_ORIGIN')
    || `https://idp.${platformDomain}`
  ).trim().replace(/\/+$/, '');
  const subject = 'dev-owner';
  const email = 'owner@mosetta.localhost';

  const existing = await db.query(
    'SELECT user_id FROM identities WHERE issuer = ? AND subject = ?',
    [issuer, subject],
  );
  const userId = existing.length > 0 ? String(existing[0].user_id) : 'u_dev_owner';

  const stmts = [];
  if (existing.length === 0) {
    stmts.push(
      {
        sql: 'INSERT OR IGNORE INTO users (id, via, login, project_limit, created_at) VALUES (?, ?, ?, 50, ?)',
        params: [userId, issuer, email, now],
      },
      {
        sql: 'INSERT INTO identities (user_id, issuer, subject, login, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (issuer, subject) DO NOTHING',
        params: [userId, issuer, subject, email, now, now],
      },
    );
  } else {
    stmts.push({
      sql: 'UPDATE users SET project_limit = 50 WHERE id = ? AND project_limit IS NULL',
      params: [userId],
    });
  }

  // The `owner` role carries `[{"permission":"*","scopeId":"*"}]`, which grants full ownership
  // on every seeded project including `@mosetta/platform.operate` on `platform`.
  for (const projectId of projectIds) {
    stmts.push({
      sql: 'INSERT OR IGNORE INTO grants (project_id, user_id, role_id) VALUES (?, ?, ?)',
      params: [projectId, userId, 'owner'],
    });
  }

  await db.batch(stmts);
  console.log(`bootstrap: dev-owner (${userId}, ${email}, iss=${issuer}) granted owner on cabinet, template, landing`);
}

async function ensureSystemProjects(opts, db, env) {
  const platformDomain = env.get('PLATFORM_DOMAIN') || 'mosetta.localhost';
  const now = new Date().toISOString();

  const cabinetId = await ensureSingleSystemProject(db, {
    subdomain: 'platform',
    preferredId: env.get('CABINET_PROJECT') || '',
    publicOrigin: `https://platform.${platformDomain}`,
    now,
  });
  let envUpdated = false;
  if (env.get('CABINET_PROJECT') !== cabinetId) {
    upsertEnvFile(opts.envFile, { CABINET_PROJECT: cabinetId });
    env.set('CABINET_PROJECT', cabinetId);
    envUpdated = true;
  }

  // Register and attach the `@mosetta/platform` tile palette to the `platform` project idempotently.
  await db.batch([
    {
      sql: 'INSERT INTO tile_palettes (id, brand, project_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (brand) DO NOTHING',
      params: [`pal_${crypto.randomBytes(12).toString('hex')}`, '@mosetta/platform', cabinetId, now],
    },
    {
      sql: 'INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, ?, ?) ON CONFLICT (project_id, brand) DO NOTHING',
      params: [cabinetId, '@mosetta/platform', now],
    },
  ]);

  const templateId = await ensureSingleSystemProject(db, {
    subdomain: 'template',
    preferredId: '',
    publicOrigin: null,
    now,
  });

  const landingId = await ensureSingleSystemProject(db, {
    subdomain: 'landing',
    preferredId: '',
    publicOrigin: `https://${platformDomain}`,
    now,
  });

  await ensureOriginSourcePolicy(db);
  await ensureDevOwnerUser(db, env, [cabinetId, templateId, landingId], now);
  await ensureFirstOwnerBootstrapToken(opts, db, env, now);

  console.log(`bootstrap: system projects ready (cabinet=${cabinetId}, template=${templateId}, landing=${landingId})`);
  return { envUpdated };
}

async function ensureFirstOwnerBootstrapToken(opts, db, env, now) {
  const devIdpEnabled = (process.env.DEV_IDP_ENABLED || env.get('DEV_IDP_ENABLED') || '0').trim() === '1';
  if (devIdpEnabled) return;

  await db.batch([{
    sql: `CREATE TABLE IF NOT EXISTS _mosetta_vps_bootstrap (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      token_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      consumed_at TEXT,
      consumed_user_id TEXT
    )`,
    params: [],
  }]);
  const users = await db.query('SELECT COUNT(*) AS cnt FROM users');
  if (Number(users[0]?.cnt ?? 0) > 0) return;
  const existing = await db.query('SELECT id, consumed_at FROM _mosetta_vps_bootstrap WHERE id = 1');
  if (existing.length > 0) return;

  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  await db.batch([{
    sql: 'INSERT OR IGNORE INTO _mosetta_vps_bootstrap (id, token_hash, created_at) VALUES (1, ?, ?)',
    params: [tokenHash, now],
  }]);
  const tokenFile = path.join(path.dirname(opts.envFile), '.bootstrap-token');
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(tokenFile, 0o600);
  const domain = env.get('PLATFORM_DOMAIN') || 'mosetta.localhost';
  console.log(`bootstrap: one-time first-owner bootstrap token saved to ${tokenFile} (mode 0600)`);
  console.log(`bootstrap: claim first owner once via POST https://auth.${domain}/bootstrap/owner (token burns after first use)`);
}

// ---------------------------------------------------------------------------
// edge-runtime health verification
// ---------------------------------------------------------------------------
async function waitForEdgeHealth(opts) {
  const target = opts.healthUrl || 'http://edge-runtime:9000/__mosetta_vps_health__';
  const useDockerProxy = !opts.healthUrl && isInternalDockerHost(target);
  console.log(`bootstrap: waiting for edge-runtime health (${target}${useDockerProxy ? ' via caddy' : ''})...`);

  const payload = await retry('edge-runtime health', async () => {
    let text;
    if (!useDockerProxy) {
      const res = await fetch(target);
      text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    } else {
      const res = runCompose(opts, ['exec', '-T', 'caddy', 'wget', '-qO-', target]);
      text = res.stdout;
    }
    const json = JSON.parse(text);
    if (!json?.ok || json?.mode !== 'vps') {
      throw new Error(`Unexpected health payload: ${text.slice(0, 200)}`);
    }
    return json;
  }, { attempts: 30, delayMs: 1_000 });

  console.log(`bootstrap: edge-runtime healthy (${JSON.stringify(payload)})`);
  return payload;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const opts = parseArgs(process.argv.slice(2));

  let env;
  if (opts.initEnv) {
    env = ensureSecretsInEnv(opts.envFile);
    if (opts.onlyInitEnv) {
      console.log('bootstrap: --only-init-env complete');
      return;
    }
  } else {
    if (!fs.existsSync(opts.envFile)) {
      throw new Error(
        `Missing env file ${path.relative(REPO_ROOT, opts.envFile)}. `
        + 'Run with --init-env first or copy deploy/vps/.env.example.',
      );
    }
    env = readEnvFile(opts.envFile);
  }

  let credentialsUpdated = false;
  if (!opts.skipGarage) {
    const garage = await bootstrapGarage(opts, env);
    credentialsUpdated = garage.credentialsUpdated;
  }

  const db = createHranaClient(opts, env);
  await applyRegistryMigrations(db);
  const { envUpdated } = await ensureSystemProjects(opts, db, env);

  if (credentialsUpdated || envUpdated) {
    console.log('bootstrap: recreating edge-runtime to pick up updated env configuration...');
    runCompose(opts, ['up', '-d', '--force-recreate', 'edge-runtime']);
  }

  if (!opts.skipHealth) {
    await waitForEdgeHealth(opts);
  }

  console.log('bootstrap: complete');
}

main().catch((err) => {
  console.error(`bootstrap: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
