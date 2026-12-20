import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configuration, runtimeEnv } from './config.mjs';
import { databaseEnv, limits, resources } from './sqld.mjs';
import { open, PassiveState, seal } from './passive.mjs';
import { workerCommand, workerdOptions } from './worker-command.mjs';

test('single VPS starts the bundled Node host on loopback with the image digest', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workerd-image-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'workerd');
  const sha256 = 'ab'.repeat(32);
  await writeFile(binary + '.sha256', sha256 + '  workerd\n');
  const command = workerCommand({}, binary);
  assert.equal(command.executable, process.execPath);
  assert.deepEqual(command.args, ['/app/deploy/vps/single/workerd-entry.mjs']);
  assert.equal(command.env.MOSETTA_WORKER_BIND, '127.0.0.1');
  assert.deepEqual(workerdOptions(command.env), { binary, sha256 });
  const settings = { MOSETTA_WORKER_BIND: '0.0.0.0', MOSETTA_WORKERD_CPU_MS: '100' };
  const child = workerCommand(settings, binary);
  assert.equal(child.env.MOSETTA_WORKER_BIND, '127.0.0.1');
  assert.equal(workerdOptions(child.env).cpuMs, 100);
  assert.throws(() => workerCommand({ MOSETTA_VPS_RUNTIME: 'edge-runtime' }, binary), /MOSETTA_VPS_RUNTIME/);
  assert.throws(() => workerCommand({ MOSETTA_WORKERD_BINARY: binary }, binary), /MOSETTA_WORKERD_SHA256/);
  await writeFile(binary + '.sha256', sha256 + '  other\n');
  assert.throws(() => workerCommand({}, binary), /MOSETTA_WORKERD_SHA256/);
});

test('a configured legacy proxy cannot silently switch to direct public traffic', () => {
  assert.throws(() => configuration({ PLATFORM_DOMAIN: 'test.invalid', EGRESS_URL: 'http://proxy' }), /EGRESS_URL/);
});

test('cgroup v1 and v2 quotas bound embedded SQL and honor explicit operator overrides', () => {
  const fixtures = [
    { 'cpu.max': '250000 100000', 'memory.max': '1073741824' },
    { 'cpu/cpu.cfs_quota_us': '250000', 'cpu/cpu.cfs_period_us': '100000', 'memory/memory.limit_in_bytes': '1073741824' },
  ];
  for (const fixture of fixtures) {
    const budget = resources(file => fixture[file] || '', 8 * 2 ** 30, 8);
    assert.deepEqual(budget, { cpu: 2, mb: 1024 });
    const sql = limits({}, budget);
    assert.equal(sql.SQLD_MAX_ACTIVE_NAMESPACES, '16');
    assert.equal(sql.SQLD_SOFT_HEAP_LIMIT_MB, '256');
    assert.equal(sql.SQLD_HARD_HEAP_LIMIT_MB, '307');
    assert.equal(sql.SQLD_MAX_LOG_SIZE, '32');
    assert.equal(sql.SQLD_CHECKPOINT_INTERVAL_S, '300');
    assert.equal(sql.TOKIO_WORKER_THREADS, '1');
    assert.equal(limits({ SQLD_MAX_LOG_SIZE: '12' }, budget).SQLD_MAX_LOG_SIZE, '12');
  }
  assert.deepEqual(resources(() => '', 512 * 1048576, 1), { mb: 512, cpu: 1 });
  const sql = databaseEnv({ SQLD_PRIMARY_GRPC_URL: 'http://primary:5001' }, true);
  assert.equal(sql.SQLD_BACKUP_META_STORE, undefined);
  assert.equal(sql.SQLD_ENABLE_BOTTOMLESS_REPLICATION, undefined);
});

test('public origins and bridge credentials are independent of passive storage', () => {
  const settings = { PLATFORM_DOMAIN: 'example.com', S3_ENDPOINT: 'https://objects.example',
    MOSETTA_MASTER_KEY: randomBytes(32).toString('hex'), S3_ACCESS_KEY_ID: 'remote', S3_SECRET_ACCESS_KEY: 'remote-key' };
  const state = configuration(settings);
  const runtime = runtimeEnv({ ...settings, ...state.config, ...state.secrets }, state.secrets, 'internal');
  assert.equal(runtime.S3_INTERNAL_ENDPOINT, 'http://127.0.0.1:9003');
  assert.equal(runtime.CODE_PUBLIC_ORIGIN, 'https://code.example.com');
  assert.equal(runtime.S3_ENDPOINT, undefined);
  assert.equal(runtime.MOSETTA_MASTER_KEY, undefined);
  assert.notEqual(runtime.S3_ACCESS_KEY_ID, settings.S3_ACCESS_KEY_ID);
  assert.notEqual(runtime.S3_ACCESS_KEY_ID, runtime.S3_PUBLIC_READ_ACCESS_KEY_ID);
  assert.ok(!JSON.stringify(state).includes(settings.MOSETTA_MASTER_KEY));
  assert.throws(() => configuration({ ...settings, S3_BUCKET_CDN: 'mosetta-projects' }));
  assert.throws(() => configuration({ ...settings, PLATFORM_DOMAIN: 'example.com\n:8888' }));
  assert.throws(() => configuration({ ...settings, SQLD_URL: 'http://db', SQLD_PRIMARY_GRPC_URL: 'http://p' }));
});

test('state is authenticated and bound to the master key', () => {
  const master = randomBytes(32).toString('hex');
  const state = { config: { PLATFORM_DOMAIN: 'example.com' }, secrets: { key: 'secret' } };
  const blob = seal(master, state);
  assert.deepEqual(open(master, blob), state);
  assert.ok(!blob.includes('example.com'));
  assert.throws(() => open(master + 'wrong', blob));
  blob[blob.length - 1] ^= 1;
  assert.throws(() => open(master, blob));
});

function bucket(mode) {
  const data = new Map();
  let version = 0;
  return {
    async get(_, name) {
      const row = data.get(name);
      return row ? new Response(row.body, { headers: { etag: row.etag } }) : new Response(null, { status: 404 });
    },
    async put(_, name, body, options = {}) {
      const row = data.get(name);
      if (mode === 'reject' && options.ifNoneMatch) return new Response(null, { status: 501 });
      if (mode === 'strict' && ((options.ifNoneMatch && row) || (options.ifMatch && row?.etag !== options.ifMatch))) {
        return new Response(null, { status: 412 });
      }
      data.set(name, { etag: String(++version), body });
      return new Response(null);
    },
    async delete(_, name) { data.delete(name); },
  };
}

for (const mode of ['strict', 'ignore', 'reject']) {
  test('primary exclusion and release with conditional writes set to ' + mode, async () => {
    const client = bucket(mode);
    const first = new PassiveState(client, {});
    const second = new PassiveState(client, {});
    const lost = () => assert.fail('Unexpected lease loss');
    try {
      await first.acquire(lost);
      assert.equal(first.strict, mode === 'strict');
      await assert.rejects(second.acquire(lost), /Another primary/);
      await first.heartbeat();
      await first.release();
      await second.acquire(lost);
      await assert.rejects(first.heartbeat(), /Expired/);
    } finally {
      await first.release();
      await second.release();
    }
  });
}
