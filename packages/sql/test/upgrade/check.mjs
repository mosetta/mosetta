import assert from 'node:assert/strict';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const [phase, target, admin] = process.argv.slice(2);
const spaces = ['app-test', 'internal-test'];
const labels = ['seed', 'upgrade', 'rollback'];

async function verify(space, execute) {
  const rows = labels.map((label, index) => [9007199254740993n + BigInt(index), space + ' · ' + label]);
  const index = phase === 'reopen' ? rows.length : labels.indexOf(phase);
  assert.ok(index >= 0);
  if (phase === 'seed') await execute('CREATE TABLE markers (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
  const check = async count => {
    assert.deepEqual(await execute('PRAGMA integrity_check'), [['ok']]);
    assert.deepEqual(await execute('SELECT id, label FROM markers ORDER BY id'), rows.slice(0, count));
  };
  await check(index);
  if (index < rows.length) {
    await execute('INSERT INTO markers VALUES (?, ?)', rows[index]);
    await check(index + 1);
  }
}

// Hrana selects the namespace from Host, regardless of the loopback address.
function http(address, path, host, body) {
  assert.match(address, /^127[.]0[.]0[.]1:\d+$/);
  return new Promise((resolve, reject) => {
    const req = request('http://' + address + path, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(5000), agent: false,
      headers: { host, 'content-type': 'application/json' },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => res.statusCode === 200 ? resolve(text) : reject(Error(path + ': HTTP ' + res.statusCode + ' ' + text)));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

async function oldServer() {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await http(target, '/health', 'localhost');
      break;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(150);
    }
  }
  for (const space of spaces) {
    if (phase === 'seed') await http(admin, '/v1/namespaces/' + space + '/create', 'localhost', {});
    await verify(space, async (sql, params = []) => {
      const args = params.map(value => typeof value === 'bigint'
        ? { type: 'integer', value: String(value) } : { type: 'text', value });
      const { results } = JSON.parse(await http(target, '/v2/pipeline', space + '.sqld', {
        requests: [{ type: 'execute', stmt: { sql, args, want_rows: true } }, { type: 'close' }],
      }));
      for (const result of results) assert.equal(result.type, 'ok', result.error?.message);
      return results[0].response.result.rows.map(row => row.map(cell => cell.type === 'integer' ? BigInt(cell.value) : cell.value));
    });
  }
}

if (phase === 'seed' || phase === 'rollback') {
  await oldServer();
} else {
  assert.ok(phase === 'upgrade' || phase === 'reopen');
  const { createServer } = await import('@mosetta/sql');
  const server = await createServer({ path: target });
  try {
    for (const space of spaces) {
      const db = server.database(space);
      await verify(space, async (sql, args = []) => (await db.execute(sql, args)).rows);
    }
  } finally {
    await server.close();
  }
}
console.log(phase + ': both namespaces and integrity checks passed');
