import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WorkerdLoader } from '../src/loader.mjs';
import { RuntimeProcess } from '../src/process.mjs';

const linux = process.platform === 'linux';
const binary = process.env.MOSETTA_WORKERD_BINARY;
const sha256 = process.env.MOSETTA_WORKERD_SHA256;

async function runOwner() {
  const pool = new WorkerdLoader({ binary, sha256, processes: 1 });
  try {
    await pool.ready();
    const worker = pool.load({
      compatibilityDate: '2024-11-01',
      mainModule: 'worker.js',
      modules: { 'worker.js': "export default {fetch:()=>new Response('alive')}" },
      globalOutbound: null,
    });
    const response = await worker.getEntrypoint().fetch(new Request('https://test.invalid'));
    assert.equal(await response.text(), 'alive');
    const disconnected = once(process, 'disconnect');
    process.send({ pid: pool.snapshot().workers[0].pid, dir: pool.slots[0].runtime.dir });
    await disconnected;
  } finally {
    await pool.dispose();
  }
}

async function startTime(pid) {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    // Field 22, counted from the state (field 3) after the parenthesized process name.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch (error) {
    // procfs can lose the task between open (ENOENT) and read (ESRCH).
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    throw error;
  }
}

async function checkParentDeath() {
  const owner = fork(import.meta.filename, ['owner'], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(owner, 'exit');
  let directory;
  try {
    const [{ pid, dir }] = await Promise.race([
      once(owner, 'message', { signal: AbortSignal.timeout(30000) }),
      exited.then(([code, signal]) => {
        throw Error(`Node owner exited early (${signal ?? code})`);
      }),
    ]);
    assert.match(dir, /^\/tmp\/mos-wd-[a-zA-Z0-9]+$/);
    directory = dir;
    const status = await fs.readFile(`/proc/${pid}/status`, 'utf8');
    assert.equal(Number(/^PPid:\s+(\d+)$/m.exec(status)?.[1]), owner.pid);
    assert.equal(await fs.readlink(`/proc/${pid}/exe`), await fs.realpath(binary));
    const started = await startTime(pid);
    assert.ok(started);
    // Signal only the Node process we forked. Observe its child without ever signalling a raw PID.
    assert.ok(owner.kill('SIGKILL'));
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await startTime(pid)) !== started) return;
      await sleep(50);
    }
    assert.fail('workerd still present after Node died (containers need a reaping init, e.g. --init)');
  } finally {
    if (owner.connected) owner.disconnect();
    await exited;
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[2] === 'owner') {
  await runOwner();
} else {
  test('failed spawn and early exit release the broker and temporary files', async () => {
    const directory = await fs.mkdtemp('/tmp/mos-spawn-');
    const path = directory + '/workerd';
    const executable = linux ? path + '.guard' : path;
    try {
      // On Linux the underlying binary exists, but the missing shim must still prevent startup.
      if (linux) await fs.symlink('/bin/sh', path);
      for (const missing of [true, false]) {
        if (!missing) await fs.symlink('/bin/sh', executable);
        const runtime = new RuntimeProcess({ binary: path, memoryMb: 128, cpuMs: 100, startupCpuMs: 500 });
        await assert.rejects(runtime.open(), missing ? { code: 'ENOENT', path: executable } : /workerd did not start/);
        await Promise.all([runtime.close(), runtime.close()]);
        assert.ok(runtime.dead);
        assert.equal(runtime.broker.server.listening, false);
        await assert.rejects(fs.stat(runtime.dir), { code: 'ENOENT' });
      }
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  test('closing during startup leaves no process or broker', async () => {
    const runtime = new RuntimeProcess({ binary: '/missing' });
    const opening = assert.rejects(runtime.open(), /closed during startup/);
    await Promise.all([opening, runtime.close()]);
    assert.equal(runtime.child, undefined);
    assert.equal(runtime.broker.server.listening, false);
    await assert.rejects(fs.stat(runtime.dir), { code: 'ENOENT' });
  });

  test(
    'Linux reaps a real workerd after SIGKILL of its Node owner',
    {
      skip: !linux || !(binary || sha256),
    },
    checkParentDeath
  );
}
