import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { IsolatePool } from '@mosetta/isolate';
import { WorkerdLoader } from '@mosetta/isolate/loader';
import { createServer } from '@mosetta/sql';
import { prepareTransfer } from '@mosetta/sql/transfer';

const target = process.platform + '-' + process.arch;
assert.equal(target, process.argv[2]);
for (const key of ['MOSETTA_SQL_BINARY', 'MOSETTA_SQL_SHA256', 'MOSETTA_WORKERD_BINARY', 'MOSETTA_WORKERD_SHA256'])
  assert.equal(process.env[key], undefined);
const packages = readdirSync(new URL('./node_modules/@mosetta', import.meta.url)).sort();
console.log(process.version, target, packages);
assert.equal(typeof WorkerdLoader, 'function');
if (process.platform === 'win32') {
  assert.deepEqual(packages, ['isolate', 'sql']);
  assert.throws(() => new IsolatePool(), /WSL2/);
  await assert.rejects(createServer({ path: './data' }), /WSL2/);
} else {
  assert.deepEqual(packages, ['isolate', 'isolate-' + target, 'sql', 'sql-' + target]);
  const pool = new IsolatePool();
  const server = await createServer({ path: './data' });
  try {
    const calc = await pool.create({ source: 'export function add(a,b) { return a+b }' });
    const busy = await pool.create({
      source: 'export function compute() { for (;;) {} }',
      limits: { cpuMs: 100, timeoutMs: 8000 },
    });
    await assert.rejects(busy.call('compute'), /546.*cpu/i);
    assert.equal(pool.snapshot().cpu, 1);
    await busy.dispose();
    const answer = await calc.call('add', 20, 22);
    assert.equal(answer, 42);
    const db = await server.createDatabase('shop');
    await db.execute('create table results(answer integer)');
    await db.execute('insert into results values (?)', [answer]);
    assert.deepEqual((await db.execute('select answer from results')).rows, [[42n]]);
    await calc.dispose();
  } finally { await server.close(); await pool.dispose(); }
  assert.ok(await prepareTransfer({ path: './destination' }));
  console.log('IsolatePool -> SQL -> 42n and offline transfer reservation OK');
}
