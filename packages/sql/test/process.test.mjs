import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { createServer } from '@mosetta/sql';

const native = process.env.MOSETTA_SQL_BINARY ? test : test.skip;

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'mosetta-sql-host-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function launch(mode, path, port = 0) {
  const child = fork(new URL('./fixtures/node.mjs', import.meta.url), [mode, path, String(port)], {
    timeout: 30_000, killSignal: 'SIGKILL',
  });
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(mode + ' exited with ' + (signal ?? code)));
    });
  });
  return { child, exit };
}

native('locks a directory, forwards writes and serves local reads after the primary closes', async t => {
  const path = await directory(t);
  const primary = await createServer({ path: join(path, 'primary'), listen: true });
  try {
    assert.ok(primary.port > 0);
    await launch('locked', join(path, 'primary')).exit;
    const db = await primary.createDatabase('default');
    await db.execute('create table entries(id integer primary key)');
    await db.execute('insert into entries values(1)');
    const { child, exit } = launch('replica', join(path, 'replica'), primary.port);
    try {
      const message = new Promise(resolve => child.once('message', resolve));
      assert.equal(await Promise.race([message, exit]), 'replicated');
      assert.deepEqual((await db.execute('select id from entries order by id')).rows, [[1n], [2n]]);
      await primary.close();
    } finally {
      if (child.connected) child.send('primary closed');
      await exit;
    }
  } finally { await primary.close(); }
});

native('contains a failed checkpoint and reopens data only after the owner exits', async t => {
  const path = await directory(t);
  await launch('shutdown', path).exit;
  const server = await createServer({ path });
  try {
    const db = server.database('default');
    assert.deepEqual((await db.execute('pragma integrity_check')).rows, [['ok']]);
    assert.deepEqual((await db.execute('select id from entries')).rows, [[1n]]);
    await db.execute('insert into entries values(2)');
  } finally { await server.close(); }
});
