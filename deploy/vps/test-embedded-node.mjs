// Test-only participant, bundled into a temporary directory by test-embedded-cluster.mjs.
import assert from 'node:assert/strict';
import { startEmbeddedSql } from './single/embedded-sql.mjs';
import { VpsDatabaseRegistry } from '../../packages/vps/src/vpsDatabaseRegistry.ts';
import { resolveVpsConfig } from '../../packages/vps/src/vpsEnvConfig.ts';
import { SqldDumpClient } from '../../packages/backup/src/sqldDumpClient.ts';

const host = await startEmbeddedSql(process.env);
try {
  const db = new VpsDatabaseRegistry({
    config: resolveVpsConfig(host.env), runtime: { embeddedSql: host.sql },
    mediaProfile: null, baseFetch: fetch, now: Date.now,
  });
  const primary = db.strongRegistryDb;
  const registry = db.registryRpc;
  const local = process.argv[2] === 'local';
  assert.equal(host.sql.role, local ? 'primary' : 'replica');
  const read = 'select id from cluster_probe order by id';
  if (process.argv[2] === 'reopen') {
    assert.deepEqual((await primary.prepare(read).all()).results, [{ id: 1 }, { id: 2 }]);
    assert.deepEqual((await db.registryDb.prepare(read).all()).results, [{ id: 1 }, { id: 2 }]);
    assert.deepEqual((await db.openAppDatabase('probe').query('select name from names', [])).rows, [['live']]);
    await db.destroyProjectDatabases('probe');
    assert.deepEqual((await db.openAppDatabase('probe').query("select name from sqlite_master where name='names'", [])).rows, []);
  } else {
    await registry.query('create table cluster_probe(id integer primary key)', []);
    await registry.batch([1, 2].map(n => ({ sql: 'insert into cluster_probe values (?)', params: [n] })));
    await assert.rejects(registry.batch([3, 2].map(n => ({ sql: 'insert into cluster_probe values (?)', params: [n] }))));
    assert.deepEqual((await primary.prepare(read).all()).results, [{ id: 1 }, { id: 2 }]);
    const app = db.openAppDatabase('probe');
    const migrations = [{ name: '001_names.sql', sql: 'create table names(name text)' }];
    assert.deepEqual(await app.migrate(migrations), ['001_names.sql']);
    assert.deepEqual(await app.migrate(migrations), []);
    await app.query('insert into names values (?)', ['live']);
    assert.deepEqual((await db.openInternalDatabase('probe').query("select name from sqlite_master where name='names'", [])).rows, []);
    const dumps = new SqldDumpClient({
      url: host.env.SQLD_URL, namespaceUrl: host.env.SQLD_NAMESPACE_URL, adminUrl: host.env.SQLD_ADMIN_URL,
      namespaceMode: 'header', fetchImpl: fetch,
    });
    assert.match(new TextDecoder().decode(await dumps.dumpNamespace('app-probe')), /live/);
    assert.match(new TextDecoder().decode(await dumps.dumpNamespace('default')), /cluster_probe/);
    if (local) {
      const admin = 'http://127.0.0.1:8081/v1/namespaces/app-tools/create';
      const forbidden = await fetch(admin, { method: 'POST', headers: { authorization: 'Bearer ' + process.env.SQLD_AUTH_TOKEN }, body: '{}' });
      assert.equal(forbidden.status, 401);
      const tools = new SqldDumpClient({
        url: 'http://127.0.0.1:8080', adminUrl: 'http://127.0.0.1:8081', namespaceMode: 'header',
        authToken: process.env.SQLD_AUTH_TOKEN, adminAuthToken: process.env.SQLD_ADMIN_AUTH_TOKEN, fetchImpl: fetch,
      });
      const sql = await tools.dumpNamespace('app-probe');
      assert.match(new TextDecoder().decode(sql), /live/);
      await tools.restoreNamespace('app-tools', sql);
      assert.match(new TextDecoder().decode(await tools.dumpNamespace('app-tools')), /live/);
    }
  }
  console.log('VPS registry, atomic writes, application namespaces and dump', process.argv[2]);
} finally { await host.close(); }
