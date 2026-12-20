import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { S3Client } from '../../../packages/s3-media/src/s3Client.ts';
import { HranaSqlDatabase } from '../../../packages/sqlite-http/src/hranaDatabase.ts';
import { LocalCredentials } from '../../../packages/auth-service/src/local/localCredentials.ts';
import { deriveLocalPassword } from '../../../packages/auth-service/src/local/nodeScrypt.ts';
import { runInit } from '../init/entrypoint.mjs';
import { egressServer } from '../public-egress.mjs';
import { configuration, readJson, runtimeEnv, storageConfig, token, writeJson } from './config.mjs';
import { control, wizard } from './control.mjs';
import { databaseEnv, limits, namespaceRouter } from './sqld.mjs';
import { PassiveState } from './passive.mjs';
import { storage } from './storage.mjs';
import { workerCommand } from './worker-command.mjs';

process.umask(0o077);
const children = new Map();
let shuttingDown = false;
let remote;
let objects;

function start(name, args, env, cwd = '/app', executable = name) {
  if (shuttingDown) throw new Error('Shutdown in progress');
  const child = spawn(executable, args, { stdio: 'inherit', env, cwd });
  children.set(name, child);
  child.on('error', fail);
  child.on('exit', (code, signal) => {
    children.delete(name);
    if (!shuttingDown) fail(new Error(name + ' stopped unexpectedly (' + (signal || code) + ')'));
  });
}

async function stopChild(name) {
  const child = children.get(name);
  if (!child) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;
}

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  setTimeout(() => process.exit(1), 40000).unref();
  try {
    await Promise.all([stopChild('caddy'), stopChild('workerd-host')]);
    await objects?.outbox.stop();
    await stopChild('sqld');
    await remote?.release();
    objects?.store.close();
  } catch {
    console.error('Incomplete shutdown');
    code = 1;
  }
  process.exit(code);
}

function fail(error) {
  console.error('Startup or process failure:', error.message);
  void shutdown(1);
}

function lostLease() {
  console.error('Lost S3 primary lease. Stopping writers immediately.');
  for (const child of children.values()) child.kill('SIGKILL');
  process.exit(1);
}

async function listen(server, port) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
}

async function ready(service, url, probe) {
  for (let i = 0; i < 180; i++) {
    try {
      const result = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: 'manual' });
      if (await probe(result)) return;
    } catch { /* The process may be running before its listener or dependencies are ready. */ }
    await sleep(500);
  }
  throw new Error(service + ' health check timed out');
}

async function passive(input) {
  if (!input.MOSETTA_MASTER_KEY) return null;
  if (!input.S3_ENDPOINT || input.MOSETTA_MASTER_KEY.length < 32) throw new Error('Invalid passive storage settings');
  const config = storageConfig(input);
  const client = new S3Client({ ...config, fetch: (url, init) => fetch(url, {
    ...init, signal: AbortSignal.timeout(4500), redirect: 'error',
  }) });
  remote = new PassiveState(client, { ...input, S3_BUCKET_STATE: input.S3_BUCKET_STATE || 'mosetta-state' });
  if (!input.SQLD_URL && !input.SQLD_PRIMARY_GRPC_URL) await remote.acquire(lostLease);
  return remote.load();
}

async function boot(input, previous, owner) {
  const state = configuration(input, previous);
  const { config, secrets } = state;
  const env = { ...input, ...config, ...secrets };
  const secret = token();
  const replica = Boolean(env.SQLD_PRIMARY_GRPC_URL);
  if (remote && !previous && !owner) throw new Error('Remote state unavailable');
  if (remote && !replica && !env.SQLD_URL && !remote.active) throw new Error('Primary lease required');
  const external = Boolean(env.SQLD_URL);
  const runtime = runtimeEnv(env, secrets, secret);
  runtime.PALETTE_FRAMEWORK_VERSION ||= readFileSync('/opt/mosetta-seed/author-sdk', 'utf8').trim();
  const worker = workerCommand(runtime);
  const local = next => {
    writeJson('secrets', { ...next.secrets, MOSETTA_MASTER_KEY: input.MOSETTA_MASTER_KEY, pending: next.pending && { owner: next.pending, config: next.config } });
    writeJson('config', next.config);
  };
  const persist = async next => {
    if (replica || (external && remote && previous && !previous.config.SQLD_URL)) {
      throw new Error('Configure the primary node');
    }
    if (remote) await remote.save(next);
    local(next);
  };
  if (!external) {
    mkdirSync('/data/sqld', { recursive: true });
    const sql = databaseEnv(env, Boolean(remote));
    start('sqld', ['--enable-namespaces', '--snapshot-at-shutdown'], sql, '/data/sqld');
    await listen(namespaceRouter(sql), 8082);
  }
  const db = new HranaSqlDatabase({ url: runtime.SQLD_PRIMARY_URL || runtime.SQLD_URL, authToken: env.SQLD_AUTH_TOKEN });
  const accounts = new LocalCredentials(db, deriveLocalPassword);
  objects = storage(runtime, storageConfig(env), db);
  await listen(objects.privateServer, 9003);
  await listen(objects.publicServer, 9004);
  if (!replica) {
    await runInit({ ...runtime, SKIP_GARAGE_INIT: '1' });
    await accounts.migrate();
    await objects.outbox.ready();
    await objects.outbox.flush();
    objects.outbox.start();
    let pending = previous?.pending;
    if (owner) {
      if (await db.prepare('SELECT id FROM users LIMIT 1').first()) throw new Error('Registry is already configured');
      pending = await accounts.prepareOwner(owner.email, env.OIDC_ISSUER
        ? { issuer: env.OIDC_ISSUER, subject: owner.subject } : owner.password);
      await persist({ ...state, pending });
    }
    if (pending) {
      await accounts.installOwner(pending);
      if (remote) await sleep(1200);
      await persist(state);
    }
    if (!await db.prepare('SELECT id FROM users LIMIT 1').first()) throw new Error('Missing owner in restored registry');
  }
  // An ephemeral worker may override any number of local settings. It never writes
  // those overrides into the original primary's recovery object.
  if (!owner && !previous?.pending) {
    if (remote?.active && JSON.stringify(previous) !== JSON.stringify(state)) await persist(state);
    else local(state);
  }
  if (!env.EGRESS_URL) await listen(egressServer('127.0.0.1'), 9001);
  writeFileSync('/run/mosetta.token', secret, { mode: 0o600 });
  const status = () => ({
    mode: external ? 'external' : replica ? 'replica' : 'primary',
    bottomless: Boolean(remote && !replica && !external), sqld: children.has('sqld'),
    edge: children.has('workerd-host'), caddy: children.has('caddy'), limits: external ? null : limits(env),
  });
  await listen(control({ secret, accounts, status, store: objects.store, state, persist }), 9002);
  start('workerd-host', worker.args, worker.env, '/app', worker.executable);
  await ready('Workerd host', 'http://127.0.0.1:9000/__mosetta_vps_health__', async r => r.ok && (await r.json()).ok);
  const tls = env.MOSETTA_TLS !== 'off';
  start('caddy', ['run', '--config', '/app/Caddyfile'], {
    PATH: process.env.PATH, HOME: '/data/caddy', XDG_DATA_HOME: '/data', XDG_CONFIG_HOME: '/data/caddy',
    PLATFORM_DOMAIN: env.PLATFORM_DOMAIN, PUBLIC_SCHEME: runtime.PUBLIC_SCHEME,
    TRANSPORT: tls ? 'secure' : 'ingress',
    LOCAL_ISSUER: /(^|[.])localhost$/.test(env.PLATFORM_DOMAIN) ? 'issuer internal' : '',
  });
  // Caddy may still be initializing certificate storage after spawn. Both ingress
  // modes expose this terminal response only once the application routes are live.
  await ready('Caddy', 'http://127.0.0.1/setup', r => r.status === 410);
  console.info('mosetta ready at ' + runtime.PUBLIC_SCHEME + '://platform.' + env.PLATFORM_DOMAIN);
}

async function main() {
  const config = readJson('config');
  const saved = readJson('secrets');
  const { pending, MOSETTA_MASTER_KEY, ...secrets } = saved ?? {};
  const input = { ...config, ...secrets, MOSETTA_MASTER_KEY, ...process.env };
  const restored = await passive(input);
  if (restored) {
    console.info('Authenticated encrypted S3 state');
    return boot({ ...restored.config, ...restored.secrets, ...process.env, MOSETTA_MASTER_KEY: input.MOSETTA_MASTER_KEY }, restored);
  }
  if (config || pending) {
    if (remote) throw new Error('No matching state in the configured recovery bucket');
    if (!saved) throw new Error('Missing secrets for existing installation');
    return boot(input, { config: config || pending.config, secrets, pending: pending?.owner });
  }
  if (input.SQLD_PRIMARY_GRPC_URL) throw new Error('Replica requires shared S3 state or a provisioned configuration');
  wizard(input, (settings, owner) => {
    (async () => {
      if (remote && ['S3_ENDPOINT', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'MOSETTA_MASTER_KEY', 'SQLD_URL']
        .some(k => settings[k] !== input[k])) throw new Error('Cannot override active S3 settings during setup');
      const recovered = remote ? null : await passive(settings);
      if (recovered) throw new Error('Existing installation found. Restart with S3 and master key in the environment.');
      await boot(settings, null, owner);
    })().catch(fail);
  });
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
main().catch(fail);
