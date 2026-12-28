import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeMatrix } from '../matrix-report.mjs';
import { stageSummary } from '../report.mjs';

function run(t, cells, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'capacity-matrix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = writeMatrix(dir, {
    startedAt: '2026-12-22T13:00:00.000Z', version: 'a1b2c3d4', editor: '0.1.2', cleanup: true, cells, ...extra,
  });
  const read = ext => readFileSync(join(dir, 'report.' + ext), 'utf8');
  assert.deepEqual(JSON.parse(read('json')), data);
  return { data, html: read('html'), md: read('md') };
}

function step(target, ms, { dropped = 0, errors = 0, complete = true, elapsed = 1 } = {}) {
  const samples = Array.from({ length: target - dropped }, (_, i) => ({
    project: i % 2 ? 'A' : 'B', caseId: i % 2 ? 'catalog.order' : 'catalog.read',
    requests: i % 2 ? 2 : 1, workerBusy: i < errors, status: i < errors ? 503 : 200, ok: i >= errors,
    ms, dbMs: 42, serverTiming: 'node;dur=0;desc="vps10gb", render;dur=12',
  }));
  const stage = stageSummary({
    name: 'load-' + target, seconds: 1, scheduled: target, target, elapsed, dropped, samples, peakActive: 6,
    host: [{ cpu: 73, edgeCpu: 241, workerCpu: 111 }], generator: { cpu: 32, windowSeconds: 1, completedInWindow: 4 },
  });
  return { ...stage, complete };
}

const cell = (n, steps, stop = 'ceiling') => ({ id: 'mixed', title: 'Mixed workload', n, steps, stop });

test('compares achieved operation throughput, not the target or HTTP rate, and separates the latency budget', t => {
  const { data, md, html } = run(t, [
    cell(2, [step(10, 98), step(20, 500), step(30, 600, { elapsed: 2 }), step(40, 100, { errors: 2, complete: false })], 'repeated failures'),
    cell(1, [step(10, 200)]),
    cell(10, [step(20, 222), step(50, 250, { dropped: 2 })], 'missed starts'),
  ]);
  const [two, one, ten] = data.cells;
  assert.equal(two.best.goodput, 20);
  assert.equal(two.best.p95, 500);
  assert.equal(two.best.next.target, 40);
  assert.equal(two.best.next.errors, 2);
  assert.equal(two.best.lowerBound, false);
  assert.equal(two.fast.goodput, 10);
  assert.equal(two.fast.next.target, 20);
  assert.equal(one.best.lowerBound, true);
  assert.equal(one.fast.lowerBound, true);
  assert.equal(ten.best.next.dropped, 2);
  assert.equal(ten.best.target, 20);
  assert.equal(two.steps[1].requestsPerSecond, 30);
  assert.equal(two.steps[1].byProjectCase.A['catalog.order'].requests, 20);
  assert.equal(two.steps[1].host.avgWorker, 111);
  assert.equal(two.steps[1].generator.cpu, 32);
  for (const body of [md, html]) {
    assert.match(body, /≥ 10 ops\/s/);
    assert.match(body, /p95 500 ms/);
    assert.match(body, /errors at 40\/s/);
    assert.match(body, /missed starts at 50\/s/);
    assert.match(body, /catalog.order/);
    assert.match(body, /Host %/);
    assert.match(body, /Generator %/);
    assert.match(body, /HTTP\/s/);
    assert.match(body, /Partial/);
    assert.doesNotMatch(body, /NaN|Infinity|undefined/);
  }
  assert.match(md, /1 project \| 2 projects \| 10 projects/);
});

test('missing, empty, errored and partial steps do not claim throughput', t => {
  const { data, md } = run(t, [
    cell(1, [step(10, 250, { complete: false })], 'aborted'),
    cell(2, [step(10, 80, { errors: 1 })], 'failure'),
    cell(10, [step(0, 0)]),
  ]);
  for (const result of data.cells) {
    assert.equal(result.best, null);
    assert.equal(result.fast, null);
  }
  assert.match(md, /Mixed workload · mixed \| — \| — \| —/);
  const empty = run(t, [], { cleanup: false });
  assert.match(empty.html, /Cleanup unconfirmed/);
});

test('report files only contain the approved aggregate fields, including inside nested buckets', t => {
  const item = step(8, 999);
  item.samples = [{ secret: 'PRIVATE' }];
  item.byCase['catalog.order'].headers = 'PRIVATE';
  item.generator.cookie = 'PRIVATE';
  item.host.log = 'PRIVATE';
  item.summary.nodes['<script>PRIVATE</script>'] = 1;
  item.byProjectCase.A['catalog.order'].db.sql = 'PRIVATE';
  const { data, md, html } = run(t, [
    { ...cell(2, [item]), title: '<script>PRIVATE</script>', token: 'PRIVATE' },
  ], { raw: 'PRIVATE' });
  assert.equal(data.cells[0].fast, null);
  assert.equal(data.cells[0].best.goodput, 8);
  assert.equal(data.cells[0].steps[0].summary.nodes.vps10gb, 8);
  for (const contents of [JSON.stringify(data), md, html]) {
    assert.doesNotMatch(contents, /PRIVATE|<script>|serverTiming/);
  }
});

test('keeps the original order of steps, flags unstable repeats, quota stops and failed recovery', t => {
  const clean = step(10, 300);
  const next = { ...step(20, 600, { errors: 1 }), limited: 1 };
  const repeat = { ...step(10, 280, { errors: 1 }), name: 'repeat-10' };
  const finishedAt = '2026-12-22T13:08:00.000Z';
  const { data, md, html } = run(t, [
    cell(10, [clean, next, repeat], 'rate limited'),
    cell(2, [clean, { ...step(10, 600), name: 'repeat-10' }]),
  ], { finishedAt, recovery: [{ n: 10, ok: false, raw: 'PRIVATE' }] });
  assert.equal(data.finishedAt, finishedAt);
  assert.deepEqual(data.recovery, [{ n: 10, ok: false }]);
  assert.equal(data.cells[0].steps[1].limited, 1);
  assert.equal(data.cells[0].steps[2].name, 'repeat-10');
  assert.equal(data.cells[0].best.unstable, true);
  assert.equal(data.cells[0].best.lowerBound, false);
  assert.equal(data.cells[1].best.unstable, false);
  assert.equal(data.cells[1].fast.unstable, true);
  for (const body of [md, html]) {
    assert.match(body, /Unstable on repeat/);
    assert.match(body, /quota at 20\/s/);
    assert.match(body, /10 projects failed/);
    assert.doesNotMatch(body, /PRIVATE/);
  }
});

test('Rust matrix includes runtime counters and excludes unrecognized host attributes', t => {
  const action = step(5, 10);
  Object.assign(action.host, { peakOpenFds: 1250, v8Invocations: 17, v8Errors: 1, raw: 'PRIVATE' });
  const { data, html, md } = run(t, [cell(1, [action])], { runtime: 'mosetta-rt' });
  assert.equal(data.runtime, 'mosetta-rt');
  assert.equal(data.cells[0].steps[0].host.peakOpenFds, 1250);
  assert.equal(data.cells[0].steps[0].host.v8Invocations, 17);
  for (const text of [html, md, JSON.stringify(data)]) {
    assert.match(text, /mosetta-rt/);
    assert.doesNotMatch(text, /PRIVATE/);
  }
  assert.match(md, /Rust runtime samples/);
});
