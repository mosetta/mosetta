// Disposable integration fixture. Run from a pnpm checkout with a locally built image.
// All credentials are random and only the volumes created by this run can be removed.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { singleVpsFetch } from '../../../tools/e2e-canary/lib/singleVpsFetch.mjs';

const require = createRequire(new URL('../../../packages/vps/package.json', import.meta.url));
const { outputFiles } = await require('esbuild').build({
  entryPoints: [fileURLToPath(new URL('../../../packages/s3-media/src/s3Http.ts', import.meta.url))],
  platform: 'node', bundle: true, write: false, format: 'cjs',
});
const sdk = { exports: {} };
Function('module', 'require', outputFiles[0].text)(sdk, require);
const { S3SigV4Signer, Sha256StreamHasher } = sdk.exports;
const id = 'mosetta-' + randomBytes(6).toString('hex');
const image = process.argv[2] || 'ghcr.io/mosetta/mosetta';
const secret = () => randomBytes(32).toString('hex');
const env = {
  S3_ENDPOINT: 'http://' + id + '-s3:9000', S3_REGION: 'us-east-1', S3_ACCESS_KEY_ID: secret().slice(0, 20),
  S3_SECRET_ACCESS_KEY: secret(), MOSETTA_MASTER_KEY: secret(), FS_CACHE_MAX_MB: '4',
};
env.RUSTFS_ACCESS_KEY = env.S3_ACCESS_KEY_ID;
env.RUSTFS_SECRET_KEY = env.S3_SECRET_ACCESS_KEY;
const main = id + '-primary';
const domain = 'mosetta.localhost';
const containers = new Set();
const volumes = new Set();
const credentials = { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY };

function docker(...args) {
  return execFileSync('docker', args, { stdio: 'pipe', env: { ...process.env, ...env }, encoding: 'utf8' }).trim();
}

function run(name, ...args) {
  docker('run', '-d', '--name', name, '--network', id, ...args);
  containers.add(name);
}

function port(name, number) {
  return docker('port', name, String(number)).split(':').pop();
}

function inside(name, script, data = {}) {
  const cmd = 'const input=JSON.parse(require("fs").readFileSync(0,"utf8"));(async()=>{' + script + '})()';
  return execFileSync('docker', ['exec', '-i', name, 'node', '-e', cmd], {
    input: JSON.stringify(data), encoding: 'utf8', stdio: 'pipe',
  }).trim();
}

async function until(check, timeout = 120000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(500);
  }
  throw new Error('Timed out waiting for fixture');
}

function start(name, ...args) {
  const volume = name + '-data';
  docker('volume', 'create', volume);
  volumes.add(volume);
  run(name, '--memory', '2g', '--cpus', '2', '-p', '127.0.0.1::80', '-v', volume + ':/data',
    ...Object.keys(env).filter(k => !k.startsWith('RUSTFS')).flatMap(k => ['-e', k]), ...args, image);
  return singleVpsFetch('https://' + domain, port(name, 80));
}

async function setup(name, request) {
  await until(() => docker('logs', name).includes('Setup token:'));
  const token = docker('logs', name).match(/Setup token: (\w+)/)[1];
  const url = 'https://' + domain + '/setup';
  assert.equal((await request(url)).status, 200);
  assert.equal((await request(url, { method: 'POST', body: 'token=wrong' })).status, 403);
  const body = new URLSearchParams({ token, email: 'owner@example.test', password: secret(), PLATFORM_DOMAIN: domain });
  assert.equal((await request(url, { method: 'POST', body: body.toString() })).status, 202);
}

async function ready(name, request) {
  await until(() => {
    if (docker('inspect', '-f', '{{.State.Running}}', name) !== 'true') throw new Error(name + ' stopped');
    return docker('logs', name).includes('mosetta ready at ');
  }, 240000);
  // A client following the startup log must succeed on its first attempt.
  assert.equal((await request('https://' + domain + '/setup')).status, 410);
  assert.equal((await request('https://' + domain + '/__mosetta_vps_health__')).status, 200);
  return JSON.parse(docker('exec', name, 'mosetta-vps', 'status'));
}

function query(name, ns, sql) {
  return JSON.parse(inside(name, `
    const response = await fetch('http://127.0.0.1:8082' + input.ns + '/v2/pipeline', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requests: [{ type: 'execute', stmt: { sql: input.sql } }, { type: 'close' }] }),
    });
    console.log(JSON.stringify((await response.json()).results[0].response.result.rows));
  `, { ns, sql }));
}

async function s3(method, path) {
  const url = 'http://127.0.0.1:' + port(id + '-s3', 9000) + '/' + path;
  const headers = await S3SigV4Signer.signRequest({ url, method, credentials, region: env.S3_REGION });
  const result = await fetch(url, { method, headers: { ...headers } });
  assert.equal(result.status, 200, path);
  return Buffer.from(await result.arrayBuffer());
}

const mediaKey = 'projects/recovery/asset.bin';
const media = randomBytes(3500000);
async function writeMedia(name) {
  const url = 'http://127.0.0.1:9003/mosetta-cdn/' + mediaKey;
  const local = JSON.parse(docker('exec', name, 'cat', '/data/secrets.json'));
  const headers = await S3SigV4Signer.signRequest({
    url, method: 'PUT', payloadHash: Sha256StreamHasher.hashHex(media),
    credentials: { accessKeyId: local.FS_ACCESS_KEY_ID, secretAccessKey: local.FS_SECRET_ACCESS_KEY },
  });
  assert.equal(inside(name, `
    const res = await fetch(input.url, { method: 'PUT', headers: input.headers, body: Buffer.from(input.data, 'base64') });
    console.log(res.status);
  `, { url, headers, data: media.toString('base64') }), '200');
  assert.ok(media.equals(await s3('GET', 'mosetta-cdn/' + mediaKey)));
}

async function verify(request) {
  const response = await request('https://cdn.' + domain + '/' + mediaKey);
  assert.ok(media.equals(Buffer.from(await response.arrayBuffer())));
  const index = await request('https://code.' + domain + '/projects/platform/index.json');
  assert.ok((await index.json()).palettes);
  const status = JSON.parse(docker('exec', main, 'mosetta-vps', 'status'));
  assert.ok(status.cacheBytes > 0 && status.cacheBytes <= 4 * 1048576);
  assert.equal(query(main, '', 'SELECT count(*) FROM users')[0][0].value, '1');
  assert.equal(query(main, '/ns/control', 'SELECT n FROM recovery')[0][0].value, '73001');
}

function hashes() {
  return docker('exec', main, 'sha256sum', '/data/secrets.json', '/data/config.json');
}

try {
  docker('network', 'create', id);
  run(id + '-s3', '-e', 'RUSTFS_ACCESS_KEY', '-e', 'RUSTFS_SECRET_KEY', '-p', '127.0.0.1::9000',
    'rustfs/rustfs@sha256:69bd3c4d8d79b74723bfd68c9fbd9085155d4d4b44a5a136d87502f3075cc68c');
  await until(async () => {
    try { return (await fetch('http://127.0.0.1:' + port(id + '-s3', 9000) + '/health')).ok; }
    catch { return false; }
  });
  for (const role of ['projects', 'code', 'code-private', 'cdn', 'state']) await s3('PUT', 'mosetta-' + role);
  const first = start(main, '-e', 'MOSETTA_TLS=off', '-e', 'SQLD_GRPC_LISTEN_ADDR=0.0.0.0:5001');
  await setup(main, first);
  const status = await ready(main, first);
  assert.ok(status.bottomless && status.sqldBytes > 0 && status.diskFreeBytes > 0);
  assert.equal(status.limits.SQLD_HARD_HEAP_LIMIT_MB, '614');
  const before = hashes();
  const encrypted = await s3('GET', 'mosetta-state/meta/state.enc');
  assert.ok(encrypted.length > 100 && !encrypted.includes(domain) && !encrypted.includes(env.S3_SECRET_ACCESS_KEY));
  const other = id + '-other';
  start(other);
  await until(() => docker('inspect', '-f', '{{.State.Running}}', other) === 'false', 15000);
  assert.equal(docker('wait', other), '1');
  const log = spawnSync('docker', ['logs', other], { encoding: 'utf8' });
  assert.ok(log.stderr.includes('Another primary holds the S3 lease'));
  console.log('Setup, 410, cgroup limits, encrypted state and second-primary exclusion OK');
  assert.equal(inside(main, `
    const res = await fetch('http://127.0.0.1:8081/v1/namespaces/control/create', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    console.log(res.status);
  `), '200');
  query(main, '/ns/control', 'CREATE TABLE recovery AS SELECT 73001 AS n');
  await writeMedia(main);
  await verify(first);
  const replica = id + '-replica';
  const client = start(replica, '-e', 'SQLD_PRIMARY_GRPC_URL=http://' + main + ':5001');
  const worker = await ready(replica, client);
  assert.ok(worker.mode === 'replica' && worker.sqld && !worker.bottomless);
  assert.equal(query(replica, '/ns/control', 'SELECT n FROM recovery')[0][0].value, '73001');
  docker('rm', '-f', replica);
  console.log('Write-through, LRU and gRPC replica read OK');
  await sleep(3000);
  docker('kill', '--signal=KILL', main);
  docker('rm', main);
  docker('volume', 'rm', main + '-data');
  console.log('Removed primary and /data. Waiting for the abandoned lease to expire.');
  await sleep(32000);
  const second = start(main);
  await ready(main, second);
  assert.equal(hashes(), before);
  await verify(second);
  console.log('Automatic recovery of config, secrets, registry, named SQL database, media and platform catalog OK');
} finally {
  for (const name of containers) {
    try { docker('rm', '-fv', name); } catch { /* Already removed. */ }
  }
  for (const volume of volumes) {
    try { docker('volume', 'rm', volume); } catch { /* Already removed. */ }
  }
  docker('network', 'rm', id);
}
