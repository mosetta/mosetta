#!/usr/bin/env node
/**
 * One-command local Mosetta platform launcher (`pnpm dev:platform`).
 *
 * Orchestrates:
 *   1. Docker daemon availability check
 *   2. Fresh VPS main worker bundle (`node packages/vps/scripts/bundle.mjs`)
 *   3. Auto-generation of gitignored `deploy/local/.env.local` on first run
 *   4. `docker compose up -d` using deploy/vps/docker-compose.yml + deploy/local/docker-compose.local.yml
 *   5. Idempotent `deploy/vps/bootstrap.mjs` (Garage layout/buckets/keys + sqld migrations + system projects + health check)
 *   6. Idempotent `deploy/vps/seed.mjs` (platform/cabinet/api code bundles + cabinet/template/landing content manifests)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LOCAL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(LOCAL_DIR, '..', '..');
const VPS_COMPOSE = path.join(REPO_ROOT, 'deploy', 'vps', 'docker-compose.yml');
const LOCAL_COMPOSE = path.join(LOCAL_DIR, 'docker-compose.local.yml');
const ENV_LOCAL_PATH = path.join(LOCAL_DIR, '.env.local');
const BUNDLE_SCRIPT = path.join(REPO_ROOT, 'packages', 'vps', 'scripts', 'bundle.mjs');
const BOOTSTRAP_SCRIPT = path.join(REPO_ROOT, 'deploy', 'vps', 'bootstrap.mjs');
const SEED_SCRIPT = path.join(REPO_ROOT, 'deploy', 'vps', 'seed.mjs');

const args = process.argv.slice(2);
const withBuilder = args.includes('--builder') || args.includes('--with-builder');
const skipBundle = args.includes('--skip-bundle');
const skipSeed = args.includes('--skip-seed');
const forceSeed = args.includes('--force-seed');

function fail(message) {
  console.error(`\ndev:platform: ${message}`);
  process.exit(1);
}

function run(cmd, cmdArgs, options = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    ...options,
  });
  if (res.error) {
    fail(`failed to run "${cmd} ${cmdArgs.join(' ')}": ${res.error.message}`);
  }
  if (res.status !== 0) {
    fail(`"${cmd} ${cmdArgs.join(' ')}" exited with code ${res.status}`);
  }
  return res;
}

function ensureDockerRunning() {
  const probe = spawnSync('docker', ['info'], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  if (probe.error) {
    fail(
      `Docker CLI not found (${probe.error.code}). Install Docker Desktop (macOS/Windows) or Docker Engine (Linux), `
      + 'or use `pnpm dev` in https://github.com/mosetta/playground for fast single-app development without Docker.',
    );
  }
  if (probe.status !== 0) {
    const detail = (probe.stderr || '').trim().split('\n')[0] || 'daemon unreachable';
    fail(
      `Docker daemon is not running (${detail}). Start Docker Desktop / dockerd and re-run \`pnpm dev:platform\`.`,
    );
  }
}

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return new Map();
  const map = new Map();
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    map.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return map;
}

function ensureLocalEnv() {
  if (fs.existsSync(ENV_LOCAL_PATH)) {
    return parseEnvFile(ENV_LOCAL_PATH);
  }

  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  const signingKeys = JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, kid: 'vps-k1', alg: 'ES256', use: 'sig' }] });

  const defaults = [
    '# Auto-generated local Mosetta platform environment (gitignored).',
    '# Reset with: pnpm dev:platform:reset',
    '',
    'PLATFORM_DOMAIN=mosetta.localhost',
    'PROJECTS_DOMAIN=mosetta.localhost',
    '',
    'LOCAL_HTTP_PORT=80',
    'LOCAL_HTTPS_PORT=443',
    'LOCAL_EDGE_PORT=9090',
    'LOCAL_SQLD_PORT=8088',
    'LOCAL_GARAGE_S3_PORT=13900',
    '',
    'SQLD_URL=http://sqld:8080',
    'SQLD_AUTH_TOKEN=',
    'SQLD_NAMESPACE_URL=http://caddy:8082',
    'SQLD_NAMESPACE_MODE=path',
    'SQLD_ADMIN_URL=http://sqld:8081',
    '',
    'S3_INTERNAL_ENDPOINT=http://garage:3900',
    'S3_MUTABLE_OBJECTS_SQL=1',
    'S3_PUBLIC_ENDPOINT=https://s3.mosetta.localhost',
    'S3_ACCESS_KEY_ID=',
    'S3_SECRET_ACCESS_KEY=',
    'S3_REGION=auto',
    'S3_BUCKET_PROJECTS=mosetta-projects',
    'S3_BUCKET_CODE=mosetta-code',
    'S3_BUCKET_CODE_PRIVATE=mosetta-code-private',
    'S3_BUCKET_CDN=mosetta-cdn',
    'CODE_PUBLIC_ORIGIN=https://code.mosetta.localhost',
    'CDN_PUBLIC_ORIGIN=https://cdn.mosetta.localhost',
    '',
    `GARAGE_RPC_SECRET=${crypto.randomBytes(32).toString('hex')}`,
    `GARAGE_ADMIN_TOKEN=${crypto.randomBytes(32).toString('base64url')}`,
    '',
    `SECRETS_KEY=${crypto.randomBytes(32).toString('base64')}`,
    `PLATFORM_INTERNAL_SECRET=${crypto.randomBytes(32).toString('base64url')}`,
    `IDENTITY_INTERNAL_SECRET=${crypto.randomBytes(32).toString('base64url')}`,
    `IDENTITY_ACTIVE_KID=vps-k1`,
    `IDENTITY_SIGNING_KEYS=${signingKeys}`,
    `IDENTITY_AUDIENCE=mosetta:local`,
    `PREVIEW_SIGNING_KEY=${crypto.randomBytes(32).toString('base64url')}`,
    `COOKIE_SIGNING_KEY=${crypto.randomBytes(32).toString('base64url')}`,
    '',
    'OIDC_ISSUER=https://idp.mosetta.localhost',
    'OIDC_CLIENT_ID=mosetta-local',
    'OIDC_CLIENT_SECRET=mosetta-local-secret',
    'OIDC_IDENTITY_ADAPTER=none',
    'DEV_IDP_ENABLED=1',
    'DEV_IDP_ORIGIN=https://idp.mosetta.localhost',
    '',
    'BUILDER_URL=http://builder:8080',
    'BUILDER_VERSION=0.0.14',
    'EDGE_ISOLATES_DIR=/var/lib/mosetta/isolates',
    'EDGE_MAX_WARM_ISOLATES=64',
    'EDGE_EGRESS_PORT=9001',
    `CABINET_PROJECT=${crypto.randomUUID()}`,
    '',
  ].join('\n');

  fs.writeFileSync(ENV_LOCAL_PATH, defaults, { mode: 0o600 });
  fs.chmodSync(ENV_LOCAL_PATH, 0o600);
  console.log('dev:platform: generated deploy/local/.env.local with fresh random secrets');
  return parseEnvFile(ENV_LOCAL_PATH);
}

function main() {
  console.log('dev:platform: checking Docker daemon...');
  ensureDockerRunning();

  if (!skipBundle) {
    if (!fs.existsSync(BUNDLE_SCRIPT)) {
      fail(`missing ${path.relative(REPO_ROOT, BUNDLE_SCRIPT)} — ensure packages/vps is present`);
    }
    console.log('dev:platform: building VPS main worker bundle...');
    run(process.execPath, [BUNDLE_SCRIPT]);
  }

  const env = ensureLocalEnv();
  const edgePort = process.env.LOCAL_EDGE_PORT || env.get('LOCAL_EDGE_PORT') || '9090';
  const sqldPort = process.env.LOCAL_SQLD_PORT || env.get('LOCAL_SQLD_PORT') || '8088';
  const garageS3Port = process.env.LOCAL_GARAGE_S3_PORT || env.get('LOCAL_GARAGE_S3_PORT') || '13900';
  const httpsPort = process.env.LOCAL_HTTPS_PORT || env.get('LOCAL_HTTPS_PORT') || '443';
  const portSuffix = httpsPort === '443' ? '' : `:${httpsPort}`;

  const composeArgs = [
    'compose',
    '-f', VPS_COMPOSE,
    '-f', LOCAL_COMPOSE,
    '--env-file', ENV_LOCAL_PATH,
    ...(withBuilder ? ['--profile', 'builder'] : []),
    'up', '-d',
  ];

  console.log('dev:platform: starting local platform containers...');
  run('docker', composeArgs);

  console.log('dev:platform: running idempotent Garage + sqld bootstrap...');
  run(process.execPath, [
    BOOTSTRAP_SCRIPT,
    '--env', ENV_LOCAL_PATH,
    '--compose-file', VPS_COMPOSE,
    '--compose-file', LOCAL_COMPOSE,
    '--sqld-url', `http://localhost:${sqldPort}`,
    '--health-url', `http://127.0.0.1:${edgePort}/__mosetta_vps_health__`,
  ]);

  if (!skipSeed) {
    console.log('dev:platform: seeding system code bundles and site content...');
    run(process.execPath, [
      SEED_SCRIPT,
      '--env', ENV_LOCAL_PATH,
      '--s3-endpoint', `http://127.0.0.1:${garageS3Port}`,
      '--sqld-url', `http://localhost:${sqldPort}`,
      ...(forceSeed ? ['--force'] : []),
    ]);
  }

  console.log(`
================================================================================
Mosetta local platform is up!
================================================================================
  Cabinet:      https://platform.mosetta.localhost${portSuffix}
  Landing:      https://mosetta.localhost${portSuffix}
  Dev IdP:      https://idp.mosetta.localhost${portSuffix}
  Auth:         https://auth.mosetta.localhost${portSuffix}
  API / MCP:    https://api.mosetta.localhost${portSuffix}
  Edge Health:  http://127.0.0.1:${edgePort}/__mosetta_vps_health__

TLS trust tip (first run only — Caddy uses an internal self-signed CA):
  - Trust CA in system keychain (if running Caddy locally) or extract container CA:
      docker compose -f deploy/vps/docker-compose.yml -f deploy/local/docker-compose.local.yml \\
        cp caddy:/data/caddy/pki/authorities/local/root.crt deploy/local/caddy-root.crt
  - For Node CLI / smoke tests:
      NODE_EXTRA_CA_CERTS=deploy/local/caddy-root.crt \\
        node tools/e2e-canary/scripts/apiSmoke.mjs --target local

Stop stack:   pnpm dev:platform:down
Reset state:  pnpm dev:platform:reset
================================================================================`);
}

main();
