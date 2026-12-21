// Run from a checkout. Only a disposable internal Docker network and new volumes are used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { certificates } from '../../packages/sql/test/fixtures/certs.mjs';

const image = process.env.MOSETTA_SQL_TEST_IMAGE;
assert(image, 'Set MOSETTA_SQL_TEST_IMAGE to a trusted embedded-runtime build');
const dir = await mkdtemp(join(tmpdir(), 'embedded-cluster-'));
const network = 'sql-' + randomUUID();
const containers = [];
const volumes = [];
const docker = (...args) => execFileSync('docker', args, {
  encoding: 'utf8', timeout: 65_000, stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

const secret = () => randomBytes(32).toString('hex');
const env = {
  MOSETTA_WORKER_BIND: '0.0.0.0', MOSETTA_SQL_DIR: '/state/sql', MOSETTA_SQL_TLS_DIR: '/state/tls',
  MOSETTA_CLUSTER_TOKEN: secret(), PLATFORM_DOMAIN: 'product.invalid', PROJECTS_DOMAIN: 'sites.invalid',
  MOSETTA_WORKERD_PROCESSES: '1',
};

function setup(name, volumeName = name) {
  const primary = name === 'primary';
  const volume = network + '-' + volumeName;
  docker('volume', 'create', volume);
  volumes.push(volume);
  docker('run', '--rm', '--network', 'none', '-v', volume + ':/state', '-v', join(dir, name) + ':/source:ro',
    '--entrypoint', 'sh', image, '-ec',
    'mkdir /state/sql /state/tls /state/move; cp /source/*.pem /state/tls/; chown -R node:node /state/*; chmod 700 /state/*');
  const options = {
    ...env, VPS_NODE_ID: name, MOSETTA_CLUSTER_ROLE: primary ? 'primary' : 'worker',
    ...(primary ? { MOSETTA_SQL_BOOTSTRAP: volumeName === 'primary' ? '1' : '0', SQLD_AUTH_TOKEN: secret(), SQLD_ADMIN_AUTH_TOKEN: secret() }
      : { MOSETTA_CLUSTER_URL: 'http://primary:9091', MOSETTA_SQL_PRIMARY: 'primary' }),
  };
  return ['--network', network, '--network-alias', name, '--init', '--read-only', '--user', 'node',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--tmpfs', '/tmp:rw,size=192m,mode=1777',
    '-v', volume + ':/state', ...Object.entries(options).flatMap(([k, v]) => ['-e', k + '=' + v])];
}

function start(name) {
  const id = docker('run', '-d', ...setup(name), image);
  containers.push(id);
  return id;
}

async function health(id, role, online = true, peers = false) {
  const probe = 'const r=await fetch("http://127.0.0.1:9000/__mosetta_vps_health__",{signal:AbortSignal.timeout(14000)});console.log(JSON.stringify(await r.json()))';
  for (let i = 0; i < 50; i++) {
    if (docker('inspect', '-f', '{{.State.Running}}', id) !== 'true') throw new Error('Host exited: ' + docker('logs', id).slice(-200));
    let state;
    try { state = JSON.parse(docker('exec', id, 'node', '--input-type=module', '-e', probe)); } catch {}
    if (state?.embeddedSql?.role === role && state.embeddedSql.local && state.embeddedSql.primary === online
      && state.ok === online && (!peers || state.cluster.directConnected)) return;
    if (i === 49) throw new Error('Unexpected SQL health ' + JSON.stringify(state));
    await sleep(250);
  }
}

function stop(id) {
  docker('stop', '--timeout', '55', id);
  assert.equal(docker('inspect', '-f', '{{.State.ExitCode}}', id), '0');
}

try {
  certificates(dir, ['primary', 'worker', 'probe']);
  const { build } = createRequire(new URL('../../packages/vps/package.json', import.meta.url))('esbuild');
  const outfile = join(dir, 'probe.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('./test-embedded-node.mjs', import.meta.url))],
    bundle: true, platform: 'node', format: 'esm', outfile,
    banner: { js: 'import {createRequire as makeHostRequire} from "node:module";const require=makeHostRequire(import.meta.url);' },
  });
  docker('network', 'create', '--internal', network);
  const standalone = setup('primary', 'fixture');
  try {
    console.log(docker('run', '--rm', ...standalone, '-e', 'MOSETTA_SQL_BOOTSTRAP=1', '--entrypoint', 'node',
      '-v', outfile + ':/app/probe.mjs:ro', image, '/app/probe.mjs', 'local'));
  } catch (error) {
    throw new Error(error.stderr?.slice(-1500) || 'SQL fixture failed');
  }
  const primary = start('primary');
  await health(primary, 'primary');
  const worker = start('worker');
  await health(worker, 'replica', true, true);
  await health(primary, 'primary', true, true);
  for (const id of containers) {
    docker('exec', id, 'sh', '-ec', 'test ! -e /bin/sqld && test ! -e /usr/local/bin/sqld');
  }
  docker('exec', worker, 'node', '--input-type=module', '-e',
    'for (const [port,path] of [[8080,"/dump"],[8081,"/v1/namespaces/app-probe/create"]]) {const res=await fetch("http://primary:"+port+path);if(res.status!==401)throw Error("missing authentication")}');
  console.log('Two Node/workerd hosts, authenticated replication and maintenance endpoints OK');
  const probe = setup('probe');
  function run(phase) {
    try {
      console.log(docker('run', '--rm', ...probe, '--entrypoint', 'node', '-v', outfile + ':/app/probe.mjs:ro',
        image, '/app/probe.mjs', phase));
    } catch (error) {
      throw new Error(error.stderr?.slice(-1500) || 'SQL probe failed');
    }
  }
  run('write');
  stop(primary);
  await health(worker, 'replica', false);
  console.log('Local read survives outage, primary read fails closed');
  docker('start', primary);
  await health(primary, 'primary');
  await health(worker, 'replica', true, true);
  run('reopen');
  stop(worker);
  stop(primary);
  console.log('Recovery, reconnect and clean shutdown OK');
  const next = setup('primary', 'successor');
  const script = fileURLToPath(new URL('./test-sql-handoff.mjs', import.meta.url));
  function transfer(...args) {
    console.log(docker('run', '--rm', '--network', 'none', '--user', 'node', '--entrypoint', 'node',
      '-v', network + '-primary:/a', '-v', network + '-successor:/b', '-v', script + ':/app/transfer.mjs:ro',
      image, '/app/transfer.mjs', ...args));
  }
  transfer('/a/sql', '/b/move/next', '/a/move/export', 'move');
  const nextHost = docker('run', '-d', ...next, '-e', 'MOSETTA_SQL_DIR=/state/move/next', image);
  containers.push(nextHost);
  await health(nextHost, 'primary');
  const fresh = docker('run', '-d', ...setup('worker', 'fresh'), image);
  containers.push(fresh);
  await health(fresh, 'replica', true, true);
  stop(fresh);
  stop(nextHost);
  transfer('/b/move/next', '/a/move/returned', '/b/move/export', 'return');
} finally {
  for (const id of containers.reverse()) {
    try { docker('rm', '-f', id); } catch {}
  }
  for (const volume of volumes) {
    try { docker('volume', 'rm', volume); } catch {}
  }
  try { docker('network', 'rm', network); } catch {}
  await rm(dir, { recursive: true, force: true });
}
