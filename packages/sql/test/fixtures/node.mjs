import assert from 'node:assert/strict';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from '@mosetta/sql';

const [mode, path, port] = process.argv.slice(2);
if (mode === 'locked') {
  await assert.rejects(createServer({ path }), /locked/);
} else if (mode === 'replica') {
  const server = await createServer({ path, primaryPort: Number(port) });
  const db = server.database('default');
  async function check(ids) {
    for (let attempt = 0; ; attempt++) {
      try {
        const { rows } = await db.execute('select id from entries order by id');
        assert.deepEqual(rows.flat(), ids);
        return;
      } catch (error) {
        if (attempt === 60) throw error;
        await delay(50);
      }
    }
  }
  try {
    await assert.rejects(server.createDatabase('wrong-role'), /primary/);
    await check([1n]);
    await db.execute('insert into entries values (?)', [2n]);
    await check([1n, 2n]);
    process.send('replicated');
    await new Promise(resolve => process.once('message', resolve));
    await check([1n, 2n]);
  } finally { await server.close(); }
} else if (mode === 'shutdown') {
  // The host stays alive when an unavailable storage directory prevents checkpointing.
  const side = new DatabaseSync(':memory:');
  const server = await createServer({ path });
  const db = await server.createDatabase('default');
  await db.execute('create table entries(id integer primary key)');
  await db.execute('insert into entries values(1)');
  const directory = join(path, 'dbs/default');
  await rename(directory, directory + '-offline');
  try {
    await assert.rejects(server.close(), /shutdown failed/);
    await assert.rejects(db.execute('select 1'), /closed/);
    await assert.rejects(createServer({ path }), /quarantined/);
    assert.equal(side.prepare('select 42 as value').get().value, 42);
  } finally {
    await rename(directory + '-offline', directory);
    side.close();
  }
} else {
  throw new Error('Unsupported fixture');
}
