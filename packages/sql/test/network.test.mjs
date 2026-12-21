import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from '@mosetta/sql';
import { certificates, identity } from './fixtures/certs.mjs';

async function primary(root, port = 0) {
  const child = fork(new URL('./fixtures/primary.mjs', import.meta.url), [root, String(port)], {
    timeout: 55_000, killSignal: 'SIGKILL',
  });
  const exit = once(child, 'exit');
  const [bound] = await Promise.race([once(child, 'message'), exit]);
  assert.ok(Number.isInteger(bound) && bound > 1, 'Primary startup failed');
  return {
    port: bound,
    pause: () => child.kill('SIGSTOP'),
    resume: () => child.kill('SIGCONT'),
    async stop() {
      if (child.connected) child.send('close');
      assert.deepEqual(await exit, [0, null]);
    },
  };
}

test('mTLS binds both identities and primary reads never silently fall back', {
  skip: !process.env.MOSETTA_SQL_BINARY, timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'sql-mtls-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  certificates(root);
  certificates(join(root, 'wrong'));
  let owner = await primary(root);
  const target = { host: '127.0.0.1', port: owner.port, role: 'replica' };
  const path = join(root, 'replica');
  const worker = identity(root, 'worker');
  const other = identity(join(root, 'wrong'), 'worker');
  let replica;
  try {
    for (const tls of [{ ...other, ca: worker.ca }, { ...worker, ca: other.ca }]) {
      await assert.rejects(createServer({ path, replication: { ...target, tls } }));
    }
    replica = await createServer({ path, replication: { ...target, tls: worker } });
    assert.equal(replica.role, 'replica');
    assert.equal(replica.alive, true);
    const local = replica.database('default');
    const strong = replica.database('default', { consistency: 'primary' });
    const read = 'select id from entries order by id';
    const check = async expected => {
      for (let i = 0; ; i++) {
        try {
          assert.deepEqual((await local.execute(read)).rows.flat(), expected);
          break;
        } catch (error) {
          if (i === 50) throw error;
          await delay(100);
        }
      }
    };
    await check([1n]);
    await strong.withSession(async tx => {
      await tx.execute('begin immediate');
      await tx.execute('insert into entries values(2)');
      await tx.execute('commit');
    });
    await check([1n, 2n]);
    // A timed-out session must not reconnect invisibly with lost transaction state.
    await strong.withSession(async tx => {
      await tx.execute(read);
      owner.pause();
      try {
        await assert.rejects(tx.execute(read));
        await check([1n, 2n]);
      } finally { owner.resume(); }
      await assert.rejects(tx.execute(read));
    });
    assert.deepEqual((await strong.execute(read)).rows.flat(), [1n, 2n]);
    const port = owner.port;
    await owner.stop();
    owner = undefined;
    await check([1n, 2n]);
    await assert.rejects(strong.execute(read));
    await assert.rejects(local.execute('insert into entries values(50)'));
    await check([1n, 2n]);
    owner = await primary(root, port);
    await check([1n, 2n, 3n]);
    assert.deepEqual((await strong.execute(read)).rows.flat(), [1n, 2n, 3n]);
    await replica.close();
    assert.equal(replica.alive, false);
    await assert.rejects(createServer({ path }), /role|start|replica/i);
  } finally {
    await replica?.close();
    await owner?.stop();
  }
});

test('immediate close never loses the stop signal on maintenance listeners', {
  skip: !process.env.MOSETTA_SQL_BINARY, timeout: 40_000,
}, async t => {
  const { createServer: tcpServer } = await import('node:net');
  const root = await mkdtemp(join(tmpdir(), 'sql-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const addresses = [tcpServer(), tcpServer()];
  await Promise.all(addresses.map(server => once(server.listen(0, '127.0.0.1'), 'listening')));
  const [httpPort, adminPort] = addresses.map(server => server.address().port);
  await Promise.all(addresses.map(server => new Promise(resolve => server.close(resolve))));
  for (let i = 0; i < 12; i++) {
    const server = await createServer({ path: root, shutdownTimeoutMs: 3000, compatibility: { httpPort, adminPort } });
    await server.close();
  }
});
