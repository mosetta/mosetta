// Run from a checkout with pnpm dependencies and Docker. Only disposable loopback endpoints are used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const vps = new URL('../../packages/vps/', import.meta.url);
const { build } = createRequire(new URL('package.json', vps))('esbuild');
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

async function until(check) {
  for (let n = 0; n < 100; n++) {
    if (await check()) return;
    await wait(50);
  }
  assert.fail('Timed out waiting for local service');
}

async function testCluster(Coordinator, startWorkerdHost) {
  const token = crypto.randomUUID();
  const env = { VPS_NODE_ID: 'primary', MOSETTA_CLUSTER_ROLE: 'primary', MOSETTA_CLUSTER_TOKEN: token };
  const host = new Coordinator({ registryDb: null, env });
  const app = await startWorkerdHost(env, { ready() {}, dispose() {} }, {
    port: 0, clusterPort: 0,
    createHandler: () => Object.assign(() => new Response(null, { status: 404 }), {
      clusterFetch: host.clusterFetch, internalFetch: fetch, dispose: () => host.dispose(),
    }),
  });
  const url = 'http://127.0.0.1:' + app.cluster.address().port;
  const peer = new Coordinator({
    registryDb: null,
    env: { VPS_NODE_ID: 'worker', MOSETTA_CLUSTER_ROLE: 'worker', MOSETTA_CLUSTER_TOKEN: token, MOSETTA_CLUSTER_URL: url },
  });
  try {
    await until(() => host.directConnected && peer.directConnected);
    assert.equal((await fetch(url + '/cluster/events')).status, 401);
    for (const [source, target, key] of [[host, peer, 'down'], [peer, host, 'up']]) {
      await Promise.all(Array.from({ length: 30 }, () => source.rateLimiter.limit({ key })));
      await wait(100);
      assert.equal((await target.rateLimiter.limit({ key })).success, false);
    }
    app.cluster.closeAllConnections();
    await until(() => !peer.directConnected);
    await until(() => peer.directConnected && host.directConnected);
    console.log('Direct cluster authorization, two-way limit hints and reconnect OK');
  } finally {
    await app.close();
    peer.dispose();
  }
}

async function testSql(Registry, resolveConfig) {
  const id = docker('run', '-d', '-p', '127.0.0.1::8080', '-p', '127.0.0.1::8081',
    '--entrypoint', '/bin/sqld', 'ghcr.io/tursodatabase/libsql-server@sha256:6dd3eb276d9d3604e4a48ac4a999a2e267814732d57d7e94c04ba71482333a67',
    '--db-path', '/tmp/cluster.sqld', '--http-listen-addr', '0.0.0.0:8080', '--admin-listen-addr', '0.0.0.0:8081',
    '--enable-namespaces');
  try {
    const url = 'http://' + docker('port', id, '8080/tcp');
    const admin = 'http://' + docker('port', id, '8081/tcp');
    await until(() => fetch(url + '/health').then(res => res.ok, () => false));
    const db = new Registry({
      config: resolveConfig({
        SQLD_URL: url, SQLD_NAMESPACE_URL: url, SQLD_ADMIN_URL: admin, SQLD_NAMESPACE_MODE: 'header',
      }),
      runtime: {}, mediaProfile: null, baseFetch: fetch, now: Date.now,
    });
    const read = 'SELECT name FROM sqlite_master WHERE name = \'probe\'';
    const app = db.openAppDatabase('sample');
    await app.query('CREATE TABLE probe(id INTEGER)', []);
    assert.equal((await app.query(read, [])).rows.length, 1);
    assert.equal((await db.openInternalDatabase('sample').query(read, [])).rows.length, 0);
    await db.destroyProjectDatabases('sample');
    assert.equal((await db.openAppDatabase('sample').query(read, [])).rows.length, 0);
    console.log('Direct sqld namespace isolation, deletion and fresh re-creation OK');
  } finally {
    docker('rm', '-fv', id);
  }
}

const dir = await mkdtemp(join(tmpdir(), 'mosetta-direct-'));
try {
  const outfile = join(dir, 'cluster.mjs');
  await build({
    stdin: {
      resolveDir: fileURLToPath(vps),
      contents: "export * from './src/vpsClusterCoordinator';export * from './src/vpsDatabaseRegistry';export * from './src/vpsEnvConfig';export { startWorkerdHost } from '../../deploy/vps/single/workerd-entry.mjs';",
    },
    bundle: true, platform: 'node', format: 'esm', outfile,
    banner: { js: 'import {createRequire as makeHostRequire} from "node:module";const require=makeHostRequire(import.meta.url);' },
  });
  const { VpsClusterCoordinator, VpsDatabaseRegistry, resolveVpsConfig, startWorkerdHost } = await import(pathToFileURL(outfile).href);
  await testCluster(VpsClusterCoordinator, startWorkerdHost);
  await testSql(VpsDatabaseRegistry, resolveVpsConfig);
} finally {
  await rm(dir, { recursive: true, force: true });
}
