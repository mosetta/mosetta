import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assignment, mixV2 } from '../runner/catalog.mjs';
import { experiment, ramp } from '../runner/experiment.mjs';
import { confirmed100, writeReport } from '../report.mjs';

function output(t) {
  const dir = mkdtempSync(join(tmpdir(), 'target-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the full-minute proof is a separate mix-v2 profile', async () => {
  assert.deepEqual(ramp('capacity-100').slice(0, -1), ramp('capacity').slice(0, 9));
  assert.deepEqual(ramp('capacity-100').at(-1), [90, 60]);
  assert.deepEqual(ramp('capacity').at(-1), [320, 20]);
  await assert.rejects(experiment({ profile: 'capacity-100', selection: 'catalog.read' }), /complete mix/);
});

function stage(name, target, seconds) {
  const scheduled = target * seconds;
  const samples = Array.from({ length: scheduled }, (_, i) => {
    const [project, caseId] = assignment(mixV2, i, target, false);
    return { project: project ? 'B' : 'A', caseId, requests: caseId === 'catalog.order' ? 2 : 1,
      status: 200, ok: true, ms: 650 };
  });
  return { name, target, seconds, scheduled, elapsed: seconds + 0.2, samples, dropped: 0,
    generator: { windowSeconds: seconds, verifiedInWindow: samples.reduce((n, x) => n + x.requests, 0) - 2 } };
}

test('checks both project budgets, in-window and drained rates, revision, recovery and cleanup', t => {
  const data = writeReport(output(t), {
    profile: 'capacity-100.mix-v2', cleanup: true, revisionVerified: true, stopReason: 'configured upper bound',
    stages: [stage('load-90', 90, 60), stage('recovery', 2, 10)],
  });
  assert.equal(data.confirmed100, true);
  const [load, recovery] = data.stages;
  assert.equal(load.sustainable, false);
  assert.equal(load.verifiedHttpPerSecond, 6168 / 60.2);
  assert.equal(load.verifiedWindowPerSecond, 6166 / 60);
  for (const change of [{ dropped: 1 }, { seconds: 58 }, { scheduled: 5399 }, { verifiedHttpPerSecond: 99.99 },
    { verifiedWindowPerSecond: 99.9 }, { byProjectCase: { A: load.byProjectCase.A } }]) {
    assert.equal(confirmed100({ ...data, stages: [{ ...load, ...change }, recovery] }), false);
  }
  for (const change of [{ revisionVerified: false }, { cleanup: false }, { stages: [load] },
    { stopReason: 'repeated failures' }, { stages: [load, { ...recovery, dropped: 1 }] }]) {
    assert.equal(confirmed100({ ...data, ...change }), false);
  }
});

test('a failed receipt removes both legs from verified throughput', t => {
  const load = stage('load-90', 90, 60);
  const order = load.samples.find(s => s.caseId === 'catalog.order');
  order.ok = false;
  const [result] = writeReport(output(t), { stages: [load] }).stages;
  assert.equal(result.requestsPerSecond, 6168 / 60.2);
  assert.equal(result.verifiedHttpPerSecond, 6166 / 60.2);
  assert.equal(result.summary.invalidResults, 1);
});

test('minute ramp checks the full mix at intermediate rates without promoting a lower or aborted step', async t => {
  assert.deepEqual(ramp('capacity-minute').slice(0, 5), ramp('capacity').slice(0, 5));
  assert.deepEqual(ramp('capacity-minute').slice(5), [30, 40, 50, 60, 70, 80, 90].map(rate => [rate, 60]));
  await assert.rejects(experiment({ profile: 'capacity-minute', selection: 'workbench.open' }), /complete mix/);
  const dir = output(t);
  const data = writeReport(dir, {
    profile: 'capacity-minute.mix-v2', cleanup: true, revisionVerified: true, stopReason: 'configured upper bound',
    stages: [stage('load-40', 40, 60), stage('load-90', 90, 60), stage('recovery', 2, 10)],
  });
  assert.equal(data.confirmed100, true);
  const [lower, target, recovery] = data.stages;
  assert.equal(confirmed100({ ...data, stages: [lower, recovery] }), false);
  assert.equal(confirmed100({ ...data, stages: [{ ...lower, dropped: 1 }, target, recovery] }), false);
  assert.equal(confirmed100({ ...data, stages: [lower, { ...target, seconds: 15 }, recovery] }), false);
});
