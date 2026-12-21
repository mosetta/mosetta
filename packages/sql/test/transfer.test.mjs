import assert from 'node:assert/strict';
import { cp, link, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { createServer } from '@mosetta/sql';
import { activateTransfer, exportTransfer, prepareTransfer } from '@mosetta/sql/transfer';
import { fence, install, manifest, verify } from '../src/transfer/tree.mjs';

const native = process.env.MOSETTA_SQL_BINARY ? test : test.skip;

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'mosetta-sql-transfer-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('rejects invalid receipts, fingerprints and nested paths before loading the addon', async t => {
  const path = await directory(t);
  await assert.rejects(prepareTransfer({ path: '/' }), /directory/);
  await assert.rejects(exportTransfer({ path, id: 'invalid' }), /ID/);
  await assert.rejects(activateTransfer({ path, digest: 'broken' }), /digest/);
  await assert.rejects(exportTransfer({ path, id: crypto.randomUUID(), output: join(path, 'nested') }), /nested/);
  await assert.rejects(activateTransfer({ path, digest: '0'.repeat(64), input: path }), /nested/);
});

test('the inventory covers hidden files and empty directories and rejects unsafe trees', async t => {
  const root = await directory(t);
  const from = join(root, 'from');
  const to = join(root, 'to');
  const id = crypto.randomUUID();
  await mkdir(join(from, 'metastore'), { recursive: true });
  await mkdir(join(from, 'empty'));
  await writeFile(join(from, '.mosetta-role'), 'primary\n');
  await writeFile(join(from, 'metastore/data'), 'content');
  await writeFile(join(from, '.version'), '1');
  const { entries, digest } = await manifest(from, id);
  await mkdir(to);
  await writeFile(join(to, '.version'), '1');
  await writeFile(join(to, '.mosetta-transfer-tmp'), 'partial');
  await install(from, to, entries);
  await verify(to, id, digest);
  await assert.rejects(verify(to, crypto.randomUUID(), digest), /digest/);
  await writeFile(join(to, '.version'), '2');
  await assert.rejects(verify(to, id, digest), /digest/);
  await assert.rejects(install(from, to, entries), /Unexpected/);
  await writeFile(join(to, '.version'), '1');
  await rm(join(to, 'empty'), { recursive: true });
  await assert.rejects(verify(to, id, digest), /digest/);
  await writeFile(join(from, '.sentinel'), '');
  await assert.rejects(manifest(from, id), /clean shutdown/);
  await unlink(join(from, '.sentinel'));
  await symlink('../from', join(from, 'loop'));
  await assert.rejects(manifest(from, id), /linked/);
  await unlink(join(from, 'loop'));
  await link(join(from, '.version'), join(to, 'copy'));
  await assert.rejects(manifest(from, id), /linked/);
});

const names = ['app-test', 'internal-test'];
async function checkAndAppend(path, rows) {
  const server = await createServer({ path });
  try {
    for (const name of names) {
      const db = server.database(name);
      assert.deepEqual((await db.execute('pragma integrity_check')).rows, [['ok']]);
      assert.deepEqual((await db.execute('select * from records order by id')).rows, rows.map(i => [i, name]));
      await db.execute('insert into records values (?, ?)', [BigInt(rows.length + 1), name]);
    }
  } finally { await server.close(); }
}

native('only a stopped primary can export, and a return trip takes new writes back', async t => {
  const root = await directory(t);
  const path = join(root, 'primary');
  const next = join(root, 'new-owner');
  const id = await prepareTransfer({ path: next });
  await assert.rejects(prepareTransfer({ path: next }), /EEXIST/);
  await assert.rejects(createServer({ path: next }), /fenced/);
  const server = await createServer({ path });
  try {
    for (const name of names) {
      const db = await server.createDatabase(name);
      await db.execute('create table records(id integer primary key, origin text)');
      await db.execute('insert into records values (?, ?)', [1n, name]);
    }
    await assert.rejects(exportTransfer({ path, id, output: join(root, 'busy') }), /locked/);
  } finally { await server.close(); }

  const output = join(root, 'snapshot');
  const digest = await exportTransfer({ path, id, output });
  await assert.rejects(createServer({ path }), /fenced/);
  await assert.rejects(createServer({ path: output }), /fenced/);
  assert.equal(await exportTransfer({ path, id, output: join(root, 'recover') }), digest);
  await assert.rejects(exportTransfer({ path, id: crypto.randomUUID(), output: join(root, 'stale') }), /fenced/);

  // The receiving host gets just a copy. No shared path to the old owner is required.
  const input = join(root, 'received');
  await cp(output, input, { recursive: true });
  const activate = { path: next, input, digest };
  const cloned = join(root, 'cloned-reservation');
  await cp(next, cloned, { recursive: true });
  await assert.rejects(activateTransfer({ ...activate, path: cloned }), /reserved/);
  await assert.rejects(activateTransfer({ ...activate, digest: '0'.repeat(64) }), /digest/);
  const data = join(input, 'dbs/app-test/data');
  const original = await readFile(data);
  await writeFile(data, Buffer.alloc(original.length));
  await assert.rejects(activateTransfer(activate), /digest/);
  await writeFile(data, original);
  await writeFile(join(input, 'extra'), 'unexpected');
  await assert.rejects(activateTransfer(activate), /digest/);
  await unlink(join(input, 'extra'));
  await assert.rejects(createServer({ path: next }), /fenced/);
  const results = await Promise.allSettled([activateTransfer(activate), activateTransfer(activate)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  await assert.rejects(activateTransfer(activate));
  // Replaying the previous request cannot fence the new owner with a spent ID.
  await assert.rejects(exportTransfer({ path: next, id, output: join(root, 'stale-id') }), /consumed/);
  await checkAndAppend(next, [1n]);
  await assert.rejects(createServer({ path }), /fenced/);

  const back = join(root, 'return');
  const backId = await prepareTransfer({ path: back });
  await assert.rejects(activateTransfer({ ...activate, path: back }), /reserved/);
  const latest = join(root, 'snapshot-after-writes');
  const latestHash = await exportTransfer({ path: next, output: latest, id: backId });
  await activateTransfer({ path: back, input: latest, digest: latestHash });
  await assert.rejects(createServer({ path: next }), /fenced/);
  await assert.rejects(exportTransfer({ path: back, id, output: join(root, 'old-id') }), /consumed/);
  await checkAndAppend(back, [1n, 2n]);
});

native('a failed preflight keeps the source available and cannot promote a replica', async t => {
  const root = await directory(t);
  const path = join(root, 'primary');
  const id = await prepareTransfer({ path: join(root, 'receiver') });
  const server = await createServer({ path });
  try {
    const db = await server.createDatabase('shop');
    await db.execute('create table items(id integer primary key)');
  } finally { await server.close(); }
  await symlink('dbs', join(path, 'unexpected-link'));
  await assert.rejects(exportTransfer({ path, id, output: join(root, 'refused') }), /linked/);
  await unlink(join(path, 'unexpected-link'));
  const opened = await createServer({ path });
  try { await opened.database('shop').execute('insert into items values(1)'); }
  finally { await opened.close(); }

  const replica = join(root, 'replica');
  await mkdir(replica);
  await writeFile(join(replica, '.mosetta-role'), 'replica\n');
  await assert.rejects(exportTransfer({ path: replica, id, output: join(root, 'denied') }), /primary/);
  await assert.rejects(createServer({ path: replica }), /role/);
  await assert.rejects(readFile(join(replica, fence)), { code: 'ENOENT' });
});
