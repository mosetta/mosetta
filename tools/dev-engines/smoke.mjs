// Run from the throwaway consumer installed by npm, with no checkout on the runner.
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { IsolatePool } from '@mosetta/isolate';
import { createServer } from '@mosetta/sql';

const target = process.platform + '-' + process.arch;
assert.equal(target, process.argv[2]);
const windows = process.platform === 'win32';
const runtime = windows ? 'node' : 'workerd';
const sql = windows ? 'sqlite' : 'libsql';
console.log(process.version, target);
for (const key of Object.keys(process.env)) {
  if (/^(MOSETTA_|NODE_PATH$|NODE_OPTIONS$)/i.test(key)) throw Error('Unexpected environment override: ' + key);
}
const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
for (const [name, version] of Object.entries(lock.packages[''].dependencies)) {
  if (version.startsWith('file:')) assert.equal(lock.packages['node_modules/' + name].resolved, version);
  if (version === 'latest') {
    const installed = lock.packages['node_modules/' + name];
    assert.match(installed.resolved, /^https:\/\//);
    console.log(name, installed.version);
  }
}

// In npm's tree two versions of DI produce distinct scope identities during SSR.
const di = new Set(Object.entries(lock.packages)
  .filter(([path]) => path.endsWith('node_modules/@mosetta/di'))
  .map(([, item]) => item.version));
assert.equal(di.size, 1, 'Expected one DI version in the development project: ' + [...di].join(', '));

if (fs.existsSync('expected.json')) {
  for (const [name, version] of Object.entries(JSON.parse(fs.readFileSync('expected.json', 'utf8')))) {
    assert.equal(lock.packages['node_modules/' + name].version, version, name + ' latest release');
  }
}

async function checkApis() {
  const pool = new IsolatePool({ engine: 'auto' });
  let answer;
  try {
    assert.equal(pool.engine, runtime);
    const calc = await pool.create({ source: 'export function add(a, b) { return a + b }' });
    answer = await calc.call('add', 20, 22);
    assert.equal(answer, 42);
    await calc.dispose();
  } finally {
    await pool.dispose();
  }

  const options = { path: path.resolve('../db'), engine: 'auto' };
  const writer = await createServer(options);
  try {
    assert.equal(writer.engine, sql);
    const db = await writer.createDatabase('shop');
    await db.execute('create table results(answer integer)');
    await db.execute('insert into results values (?)', [answer]);
  } finally {
    await writer.close();
  }
  const reader = await createServer(options);
  try {
    const db = reader.database('shop');
    assert.deepEqual((await db.execute('select answer from results')).rows, [[42n]]);
  } finally {
    await reader.close();
  }

  // Even on Windows, explicitly configuring a broken binary must not switch engines.
  assert.throws(() => new IsolatePool({ engine: 'auto', binary: 'missing' }), /SHA-256|Windows/);
  await assert.rejects(createServer({ ...options, binary: 'missing' }), /absolute .node/);
  console.log('IsolatePool →', runtime, 'and SQL →', sql, 'including reopen and invalid overrides OK');
}

async function checkPage(origin, heading) {
  const response = await fetch(origin, { signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) {
    const status = await fetch(origin + '/__mosetta_dev__/status.json', { signal: AbortSignal.timeout(5000) });
    const diagnostic = await status.json();
    const code = diagnostic.runtime?.match(/\[([A-Z_]+)\]/)?.[1] ?? (diagnostic.build ? 'BUILD' : 'RUNTIME');
    throw Error('HTTP ' + response.status + ' rendering "' + heading + '" (' + code + ')');
  }
  const html = await response.text();
  assert.ok(html.includes('greetings-from-node-settings'), 'Missing page settings');
  assert.ok(html.match(/<h1>.*?<\/h1>/s)?.[0].includes(heading), 'Expected SSR heading: ' + heading);
}

async function checkReload(origin) {
  const file = 'tiles/hello/hello.component.tsx';
  const original = 'Hello from mosetta';
  const updated = 'Hello after rebuild';
  await checkPage(origin, original);
  const response = await fetch(origin + '/__mosetta__/reload', { signal: AbortSignal.timeout(60_000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  let stream = '';
  let edited = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    stream += chunk;
    if (!edited && stream.includes('event: status\ndata: {"ok":true')) {
      const code = fs.readFileSync(file, 'utf8');
      assert.ok(code.includes(original));
      fs.writeFileSync(file, code.replace(original, updated));
      edited = true;
      stream = '';
    }
    if (edited && stream.includes('data: reload\n\n')) {
      await checkPage(origin, updated);
      return;
    }
  }
  throw Error('Reload stream ended before the edit was served');
}

async function checkDev() {
  const cli = 'node_modules/@mosetta/cli/bin/mosetta.mjs';
  const args = ['dev', '--port', '0', '--no-typecheck', '--no-sandbox'];
  const invalid = spawnSync(process.execPath, [cli, ...args, '--runtime', 'invalid'], { timeout: 30_000 });
  assert.equal(invalid.status, 1);
  assert.ok(/workerd.*node|node.*workerd/.test(invalid.stdout.toString()), 'Expected invalid runtime diagnostic');

  // Windows child.kill() terminates the process without running signal handlers.
  // Forward a single IPC message as Ctrl+C to exercise the CLI's actual cleanup handler.
  const forward = "if(process.send) process.once('message', () => process.emit('SIGINT'))";
  const child = fork(cli, args, {
    execArgv: windows ? ['--import', 'data:text/javascript,' + encodeURIComponent(forward)] : [],
    silent: true,
  });
  const closed = once(child, 'close');
  const profile = '.mosetta/content-profile/';
  let banner;
  let diagnostic = '';
  // Never forward the terminal log: it includes the one-time workbench URL.
  child.stderr.resume();
  createInterface({ input: child.stdout }).on('line', line => {
    if (line.startsWith('dev: ') && !/https?:|key|token|password|secret|login|authorization/i.test(line)) {
      diagnostic = line.slice(0, 240).replace(/[\w+=-]{24,}/g, '[redacted]');
    }
    banner ??= line.match(/^dev: (http:\/\/127\.0\.0\.1:(\d+))\s+\(application runtime: (\w+)\)/);
  });
  try {
    const deadline = Date.now() + 90_000;
    while (!banner) {
      assert.equal(child.exitCode, null, 'CLI exited before readiness. ' + diagnostic);
      assert.ok(Date.now() < deadline, 'Timed out waiting for the CLI banner. ' + diagnostic);
      await delay(100);
    }
    const [, origin, port, engine] = banner;
    assert.equal(engine, runtime);
    assert.ok(Number(port) > 0 && Number(port) !== 3000);
    assert.equal(JSON.parse(fs.readFileSync(profile + 'writer.lock', 'utf8')).pid, child.pid);
    assert.ok(fs.existsSync(profile + 'developer-login.url'));
    const ping = await fetch(origin + '/__mosetta_ping__', { signal: AbortSignal.timeout(10_000) });
    assert.equal(ping.status, 204);
    await checkReload(origin);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      if (windows) child.send('stop');
      else {
        // A terminal interrupt and npm's forwarded signal can both arrive during cleanup.
        child.kill('SIGINT');
        child.kill('SIGTERM');
      }
    }
    const timeout = setTimeout(() => child.kill('SIGKILL'), 20_000);
    await closed;
    clearTimeout(timeout);
  }
  assert.equal(child.exitCode, 0, 'CLI failed to shut down gracefully');
  assert.ok(!fs.existsSync(profile + 'writer.lock'));
  assert.ok(!fs.existsSync(profile + 'developer-login.url'));
  assert.ok(!fs.existsSync('dist'));
  console.log('mosetta dev →', runtime, 'on loopback: SSR, SSE reload, edited page and shutdown OK');
}

await checkApis();
await checkDev();
