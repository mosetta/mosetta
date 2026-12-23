import { channel } from 'node:diagnostics_channel';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { aggregate, installProfile } from './host-profile.mjs';

const env = { MOSETTA_VPS_LOCAL_PROFILE: '1' };
const snapshot = () => ({
  active: 3, warm: 5, rotations: 2, grants: ['private'],
  workers: [{ pid: 123, active: 3, keys: 5, name: 'private' }],
});

function arm(t, loader, config = env) {
  const root = mkdtempSync(join(tmpdir(), 'profile-test-'));
  const stop = installProfile(config, loader, { root, duration: 100, poll: 10 });
  t.after(() => {
    stop();
    rmSync(root, { recursive: true, force: true });
  });
  const dir = join(root, readdirSync(root)[0]);
  assert.equal(statSync(dir).mode & 0o077, 0);
  writeFileSync(join(dir, 'start'), '');
  return { dir, stop };
}

test('profiles are opt-in and raw frame identifiers never enter the summary', () => {
  assert.equal(installProfile({}, { snapshot }), undefined);
  const url = new URL('./host-profile.mjs', import.meta.url).href;
  const frame = { url, functionName: 'private', lineNumber: 2, columnNumber: 4 };
  const result = aggregate({
    nodes: [
      { id: 1, callFrame: frame, children: [2, 3] },
      { id: 2, callFrame: { ...frame, url: 'https://private.invalid' } },
      { id: 3, callFrame: { ...frame, url: 'node:internal/crypto/private' } },
    ],
    samples: [1, 2, 3, 2],
  });
  assert.deepEqual(result, {
    samples: 4, leaf: { 'host:3:5': 1, other: 2, 'node:crypto': 1 }, caller: { 'host:3:5': 4 },
  });
});

test('one local capture writes only bounded aggregates to a private file', async t => {
  const { dir } = arm(t, { snapshot });
  const file = join(dir, 'summary.json');
  for (let n = 0; n < 200 && !existsSync(file); n++) await delay(25);
  assert.equal(statSync(file).mode & 0o077, 0);
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /private|https?:|file:|node_modules|functionName|pid|grants/);
  const summary = JSON.parse(text);
  assert.match(summary.sha256, /^[a-f0-9]{64}$/);
  assert.ok(summary.samples > 0);
  assert.deepEqual(summary.points[0].workers, [{ active: 3, keys: 5 }]);
  assert.deepEqual(readdirSync(dir).sort(), ['start', 'summary.json']);
});

test('shutdown disarms pending diagnostics', async t => {
  const { dir, stop } = arm(t, { snapshot });
  stop();
  await delay(25);
  assert.deepEqual(readdirSync(dir), ['start']);
});

test('an unavailable worker snapshot leaves the host running and logs no details', async t => {
  const errors = [];
  t.mock.method(console, 'error', message => { errors.push(message); });
  const { dir } = arm(t, { snapshot() { throw Error('private'); } });
  for (let n = 0; n < 100 && !errors.length; n++) await delay(25);
  assert.deepEqual(errors, ['Local host diagnostics failed']);
  assert.deepEqual(readdirSync(dir), ['start']);
});

test('queue sampling keeps numeric intervals only and removes diagnostics listeners after capture', async t => {
  const statement = channel('mosetta.sql.statement');
  const lookup = channel('mosetta.vps.lookup');
  const session = channel('mosetta.vps.session');
  const { dir } = arm(t, { snapshot() {
    statement.publish({ kind: 'projectCommit', ms: 23, private: 'private' });
    lookup.publish({ kind: 'browser', ms: 7, assisting: true });
    session.publish({ kind: 'writer', ms: 4 });
    statement.publish({ kind: 'private', ms: 8 });
    lookup.publish({ kind: 'manifest', ms: NaN });
    return snapshot();
  } });
  const file = join(dir, 'summary.json');
  for (let n = 0; n < 100 && !existsSync(file); n++) await delay(25);
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /private|manifest/);
  const { queues, observed } = JSON.parse(text);
  assert.ok(observed > 0);
  assert.ok(queues[0].assisted > 0);
  assert.equal(queues[0].metrics['sql.projectCommit'].max, 23);
  assert.equal(queues[0].metrics['wait.browser'].p50, 7);
  assert.equal(queues[0].metrics['slot.writer'].p95, 4);
  for (const bus of [statement, lookup, session]) assert.equal(bus.hasSubscribers, false);
});

test('counter-only captures never start the CPU profiler or keep request information', async t => {
  const window = channel('mosetta.vps.window');
  const worker = channel('mosetta.isolate.transport');
  const { dir } = arm(t, { snapshot() {
    window.publish({ kind: 'entered', ms: 37, url: 'https://private.invalid' });
    window.publish({ kind: 'pacedSite', ms: 29, hostname: 'private' });
    window.publish({ kind: 'pacedAction', ms: 19, path: 'private' });
    worker.publish({ kind: 'inline', ms: 13, meta: 'private' });
    worker.publish({ kind: 'separate', ms: 10 });
    worker.publish({ kind: 'prepare', ms: .01 });
    worker.publish({ kind: 'invalid', ms: 123 });
    return snapshot();
  } }, { MOSETTA_VPS_LOCAL_PROFILE: 'queues' });
  const file = join(dir, 'summary.json');
  for (let n = 0; n < 100 && !existsSync(file); n++) await delay(25);
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /private|invalid|https?:/);
  const { queues, samples, elapsed, leaf, caller } = JSON.parse(text);
  assert.deepEqual({ samples, elapsed, leaf, caller }, { samples: 0, elapsed: 0, leaf: {}, caller: {} });
  const row = queues[0].metrics;
  if (process.platform === 'linux') {
    assert.equal(row['host.poolRoundTrip'].n, 1);
    assert.ok(row['host.poolRoundTrip'].max >= 0);
  }
  assert.equal(row['window.entered'].p95, 37);
  assert.equal(row['window.pacedSite'].total, 29);
  assert.equal(row['window.pacedAction'].total, 19);
  assert.equal(row['worker.inline'].total, 13);
  assert.equal(row['worker.separate'].n, 1);
  assert.equal(row['worker.prepare'].p50, .01);
  assert.equal(window.hasSubscribers, false);
  assert.equal(worker.hasSubscribers, false);
});

test('rotation counts include every event and only bounded, anonymous details', async t => {
  const rotations = channel('mosetta.isolate.rotation');
  assert.equal(rotations.hasSubscribers, false);
  let sent = false;
  const { dir } = arm(t, { snapshot() {
    if (!sent) {
      sent = true;
      const base = { kind: 'quota', sameProfile: true, active: 0, admitted: 8192,
        maxRequests: 8192, warm: 11, retired: 1, pid: 123, key: 'private' };
      rotations.publish({ ...base, kind: 'private' });
      rotations.publish({ ...base, warm: 'private' });
      rotations.publish({ ...base, kind: 'group', sameProfile: false, maxRequests: null });
      for (let i = 0; i < 40; i++) rotations.publish(base);
    }
    return snapshot();
  } }, { MOSETTA_VPS_LOCAL_PROFILE: 'queues' });
  const file = join(dir, 'summary.json');
  for (let n = 0; n < 100 && !existsSync(file); n++) await delay(25);
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /private|pid/);
  const { queues: [row] } = JSON.parse(text);
  assert.deepEqual(row.rotations.counts, { dead: 0, quota: 40, capacity: 0, group: 1 });
  assert.equal(row.rotations.events.length, 32);
  const { ms, ...details } = row.rotations.events[0];
  assert.ok(ms >= 0 && ms <= row.ms);
  assert.deepEqual(details, { kind: 'group', sameProfile: false, active: 0, admitted: 8192,
    maxRequests: null, warm: 11, retired: 1 });
  assert.equal(rotations.hasSubscribers, false);
});

test('local 503 totals keep only fixed labels and are not latency metrics', async t => {
  const failures = channel('mosetta.vps.failure');
  assert.equal(failures.hasSubscribers, false);
  const { dir } = arm(t, { snapshot() {
    for (const key of ['post.callerFailed', 'get.beforeCaller', 'readerFull', 'lookupExpired', 'get.beforeCaller',
      'private', 'post.private', '__proto__', { kind: 'post.callerFailed', user: 'private' }]) failures.publish(key);
    return snapshot();
  } }, { MOSETTA_VPS_LOCAL_PROFILE: 'queues' });
  const file = join(dir, 'summary.json');
  for (let n = 0; n < 100 && !existsSync(file); n++) await delay(25);
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /private|__proto__/);
  const { queues } = JSON.parse(text);
  assert.deepEqual(queues[0].failures, { 'post.callerFailed': 1, 'get.beforeCaller': 2, readerFull: 1, lookupExpired: 1 });
  assert.deepEqual(Object.keys(queues[0].metrics), process.platform === 'linux' ? ['host.poolRoundTrip'] : []);
  assert.equal(failures.hasSubscribers, false);
});
