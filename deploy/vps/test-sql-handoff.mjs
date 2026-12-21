// Mounted into an offline, disposable container. Both directories are on dedicated test volumes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from '@mosetta/sql';
import { activateTransfer, exportTransfer, prepareTransfer } from '@mosetta/sql/transfer';

const binary = '/opt/mosetta/sqld.node';
const sha256 = readFileSync(binary + '.sha256', 'utf8').split(' ')[0];
const [source, destination, output, phase] = process.argv.slice(2);
const common = { binary, sha256 };
const id = await prepareTransfer({ path: destination, ...common });
const digest = await exportTransfer({ path: source, output, id, ...common });
await assert.rejects(createServer({ path: source, ...common }), /fenced/);
await activateTransfer({ path: destination, input: output, digest, ...common });
const server = await createServer({ path: destination, ...common });
try {
  const db = server.database('default');
  const expected = phase === 'move' ? [[1n], [2n]] : [[1n], [2n], [3n]];
  assert.deepEqual((await db.execute('select id from cluster_probe order by id')).rows, expected);
  assert.deepEqual((await db.execute('pragma integrity_check')).rows, [['ok']]);
  if (phase === 'move') await db.execute('insert into cluster_probe values(3)');
} finally { await server.close(); }
console.log('Verified fenced handoff:', phase);
