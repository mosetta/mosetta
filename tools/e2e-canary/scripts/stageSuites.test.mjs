import assert from 'node:assert/strict';
import test from 'node:test';
import { runStageSuites } from './stageSuites.mjs';
import StageTimings from './stageTimings.mjs';

const names = ['public-front', 'api-smoke', 'adapter-parity', 'stage-fleet', 'workbench-ui', 'platform-full', 'site-archive'];

test('only the anonymous browser overlaps parity, both finish before the next browser', async () => {
  const calls = [];
  const active = new Set();
  const overlaps = [];
  const summary = await runStageSuites('stage-cf', 'all', async (command) => {
    calls.push(command);
    const task = command[2] === '--adapter' ? command[1] : command.at(-1);
    if (active.size) overlaps.push([...active, task]);
    active.add(task);
    await Promise.resolve();
    active.delete(task);
    return 0;
  });
  assert.deepEqual(overlaps, [['test:public', 'scripts/adapterParity.mjs']]);
  assert.deepEqual(calls, [
    ['node', 'scripts/apiSmoke.mjs'],
    ['pnpm', 'run', 'test:public'],
    ['node', 'scripts/adapterParity.mjs', '--adapter', 'stage-cf', '--out', 'reports/parity-stage-cf.json'],
    ['pnpm', 'run', 'test:fleet'],
    ['pnpm', 'run', 'test:ui'],
    ['pnpm', 'run', 'test:full'],
    ['pnpm', 'run', 'test:archive'],
  ]);
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.suites.map((s) => s.suite), names);
  assert.ok(summary.suites.every((s) => s.status === 'passed' && s.durationMs >= 0 && s.durationMs <= summary.durationMs));
});

test('failures in either parallel branch fail the run without dropping subsequent suites', async () => {
  const summary = await runStageSuites('stage-vps', 'all', async (command) => {
    if (command.includes('test:public')) throw new Error('test spawn error');
    if (command.includes('scripts/adapterParity.mjs')) return 12;
    return 0;
  });
  assert.equal(summary.ok, false);
  assert.deepEqual(summary.suites.map((s) => s.status), ['failed', 'passed', 'failed', 'passed', 'passed', 'passed', 'passed']);
  assert.equal(summary.suites[2].exitCode, 12);
});

test('single-suite dispatch runs exactly the selected suite', async () => {
  for (const name of names) {
    const commands = [];
    const summary = await runStageSuites('stage-vps', name, async (command) => {
      commands.push(command);
      return 0;
    });
    assert.equal(commands.length, 1);
    assert.deepEqual(summary.suites.filter((s) => s.status !== 'skipped').map((s) => s.suite), [name]);
  }
});

test('rejects prod and invalid selections before launching a process', async () => {
  const run = () => assert.fail('unexpected suite');
  await assert.rejects(runStageSuites('prod', 'all', run), /Expected stage/);
  await assert.rejects(runStageSuites('stage-vps', 'unknown', run), /Unsupported stage suite/);
});

test('step timings include only source references and durations', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const reporter = new StageTimings();
  const step = { title: 'private', duration: 123, location: { file: '/private/tests/platform-full.spec.mjs', line: 42 } };
  reporter.onStepEnd({}, {}, { ...step, category: 'pw:api' });
  reporter.onStepEnd({}, {}, { ...step, category: 'test.step' });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [['[stage-step] platform-full.spec.mjs:42 123ms']]);
});

test('pooled stages isolate signed-in suites, keep latency separate and overlap three browser suites', async () => {
  const active = new Set();
  const overlaps = [];
  const leases = [];
  const released = [];
  const reports = [];
  const pool = {
    async acquire() {
      const lease = 'fixture-' + leases.length;
      leases.push(lease);
      return lease;
    },
    async release(lease) {
      released.push(lease);
    },
  };
  const perSuite = new Map();
  const summary = await runStageSuites('stage-cf', 'all', async (command, env) => {
    const name = env.MOSETTA_E2E_REPORT;
    reports.push(name);
    if (name === 'public-front') {
      assert.equal(env.MOSETTA_E2E_POOL, '0');
      assert.equal(env.MOSETTA_E2E_LEASE, '');
      assert.equal(env.E2E_SIGN_IN_SECRET, '');
    } else if (name === 'stage-fleet') {
      assert.equal(env.MOSETTA_E2E_POOL, '0');
      assert.equal(env.MOSETTA_E2E_LEASE, '');
      assert.equal(Object.hasOwn(env, 'E2E_SIGN_IN_SECRET'), false);
    } else {
      assert.equal(env.MOSETTA_E2E_POOL, '1');
      perSuite.set(name, env.MOSETTA_E2E_LEASE);
    }
    active.add(name);
    if (active.size > 1) overlaps.push([...active]);
    await new Promise((resolve) => setImmediate(resolve));
    active.delete(name);
    return 0;
  }, pool);
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.suites.map((entry) => entry.suite), names);
  assert.deepEqual(reports, ['api-smoke', 'public-front', 'adapter-parity', 'stage-fleet', 'workbench-ui', 'platform-full', 'site-archive']);
  assert.deepEqual(overlaps, [
    ['public-front', 'adapter-parity'],
    ['stage-fleet', 'workbench-ui'],
    ['stage-fleet', 'workbench-ui', 'platform-full'],
    ['stage-fleet', 'workbench-ui', 'platform-full', 'site-archive'],
  ]);
  assert.equal(new Set(perSuite.values()).size, 5);
  assert.deepEqual([...perSuite.values()], leases);
  assert.deepEqual(released.sort(), [...leases].sort());
  assert.ok(!JSON.stringify(summary).includes('fixture-'));
});

test('pool exhaustion, child failures and rejected release fail closed with no shared-identity retries', async (t) => {
  const messages = t.mock.method(console, 'error', () => {});
  let index = 0;
  const released = [];
  const commands = [];
  const pool = {
    async acquire() {
      index += 1;
      if (index === 1) throw new Error('do-not-log');
      return 'lease-' + index;
    },
    async release(lease) {
      released.push(lease);
      if (lease === 'lease-4') throw new Error('do-not-log');
    },
  };
  const summary = await runStageSuites('stage-vps', 'all', async (command, env) => {
    commands.push(env.MOSETTA_E2E_REPORT);
    if (env.MOSETTA_E2E_LEASE === 'lease-2') throw new Error('do-not-log');
    return env.MOSETTA_E2E_LEASE === 'lease-3' ? 8 : 0;
  }, pool);
  assert.equal(summary.ok, false);
  assert.deepEqual(summary.suites.map((entry) => entry.status), ['passed', 'failed', 'failed', 'passed', 'failed', 'failed', 'passed']);
  assert.equal(summary.suites[4].exitCode, 8);
  assert.deepEqual(commands, ['public-front', 'adapter-parity', 'stage-fleet', 'workbench-ui', 'platform-full', 'site-archive']);
  assert.deepEqual(released.sort(), ['lease-2', 'lease-3', 'lease-4', 'lease-5']);
  assert.ok(!JSON.stringify(messages.mock.calls).includes('do-not-log'));
  assert.ok(!JSON.stringify(summary).includes('lease-'));
});
