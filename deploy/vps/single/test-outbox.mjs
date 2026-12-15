#!/usr/bin/env node
// Run against a configured, disposable local-disk container with the default buckets:
// node deploy/vps/single/test-outbox.mjs <container>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmdirSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

async function query(sql, ...params) {
  const args = params.map((value) => ({ type: 'text', value }));
  const requests = [{ type: 'execute', stmt: { sql, args, want_rows: true } }, { type: 'close' }];
  const response = await fetch('http://127.0.0.1:8082/v2/pipeline', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requests }), signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  const [item] = (await response.json()).results;
  assert.equal(item.type, 'ok', item.error?.message);
  const { rows, cols } = item.response.result;
  return rows.map((row) => Object.fromEntries(row.map((cell, i) => [
    cols[i].name, cell.type === 'integer' ? Number(cell.value) : cell.value ?? null,
  ])));
}

async function testContainer() {
  const { DatabaseSync } = await import('node:sqlite');
  const index = new DatabaseSync('/data/storage/.objects.sqlite', { readOnly: true });
  const local = index.prepare("SELECT origin='local' AS local FROM source WHERE id=1").get()?.local;
  index.close();
  assert.equal(local, 1, 'This failure injection requires local storage without S3');
  const prefix = 'projects/outbox-' + crypto.randomUUID();
  const keys = ['index.json', 'deps/index.json', 'drafts/pool.json'].map((suffix) => prefix + '/' + suffix);
  const path = (key) => '/data/storage/mosetta-code/' + key;
  const filter = "bucket='mosetta-code' AND object_key IN (?,?,?)";
  async function waitFor(test) {
    const until = Date.now() + 12000;
    let rows;
    do {
      rows = await query(`SELECT * FROM vps_code_outbox WHERE ${filter} ORDER BY object_key`, ...keys);
      if (rows.length === keys.length && rows.every(test)) return rows;
      await sleep(40);
    } while (Date.now() < until);
    assert.fail('Outbox timeout: ' + JSON.stringify(rows));
  }

  // Force one real PUT failure per key without changing any existing bucket objects.
  const watchers = [];
  writeFileSync(path(prefix), 'block', { flag: 'wx' });
  try {
    try {
      await query(`INSERT INTO vps_mutable_objects(bucket,object_key,body,etag)
        SELECT 'mosetta-code',column1,CAST('{"n":1}' AS BLOB),'"1"' FROM (VALUES (?),(?),(?))`, ...keys);
      await waitFor((row) => row.revision === 1 && row.synced_revision === 0 && !row.lease_id && row.next_attempt_ms > 0);
    } finally {
      unlinkSync(path(prefix));
    }
    const first = await waitFor((row) => row.synced_revision === 1);
    const writes = new Map(keys.map((key) => [key, 0]));
    for (const key of keys) {
      assert.deepEqual(JSON.parse(readFileSync(path(key))), { n: 1 });
      watchers.push(watch(dirname(path(key)), (event, name) => {
        if (event === 'rename' && path(key) === dirname(path(key)) + '/' + name) writes.set(key, writes.get(key) + 1);
      }));
    }
    // Independent commits, all within the first cooldown. Only their latest state should be written.
    for (let n = 2; n <= 12; n++) {
      await query(`UPDATE vps_mutable_objects SET body=CAST(? AS BLOB),etag=? WHERE ${filter}`,
        JSON.stringify({ n }), JSON.stringify(String(n)), ...keys);
    }
    const last = await waitFor((row) => row.synced_revision === 12);
    await sleep(50);
    for (const [i, row] of last.entries()) {
      const elapsed = row.next_attempt_ms - first[i].next_attempt_ms;
      assert.ok(elapsed >= 1000, 'Cooldown violated');
      assert.deepEqual(JSON.parse(readFileSync(path(row.object_key))), { n: 12 });
      assert.equal(writes.get(row.object_key), 1, 'Unexpected number of atomic replacements');
      console.log(row.object_key.slice(prefix.length + 1), 'retry OK, 11 updates -> 1 PUT, gap', elapsed, 'ms');
    }
  } finally {
    for (const watcher of watchers) watcher.close();
    if ((await query(`SELECT object_key FROM vps_mutable_objects WHERE ${filter}`, ...keys)).length === keys.length) {
      await query(`UPDATE vps_mutable_objects SET body=NULL,etag=NULL WHERE ${filter}`, ...keys);
      await waitFor((row) => row.synced_revision === row.revision && !row.lease_id);
      for (const key of keys) assert.equal(existsSync(path(key)), false);
      await query(`DELETE FROM vps_mutable_objects WHERE ${filter}`, ...keys);
      await query(`DELETE FROM vps_code_outbox WHERE ${filter}`, ...keys);
      for (const dir of ['/deps', '/drafts', '']) {
        if (existsSync(path(prefix) + dir)) rmdirSync(path(prefix) + dir);
      }
    }
  }
}

if (process.argv[1] === '-') {
  await testContainer();
} else {
  const container = process.argv[2] || '';
  assert.match(container, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'Expected a local test container name or ID');
  execFileSync('docker', ['exec', '-i', container, 'node', '--input-type=module', '-'], {
    input: readFileSync(new URL(import.meta.url)), stdio: ['pipe', 'inherit', 'inherit'],
  });
}
