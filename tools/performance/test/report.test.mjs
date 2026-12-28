import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { summarize, writeReport } from '../report.mjs';

const sample = {
  caseId: 'catalog.read', project: 'A', status: 200, ok: true, ms: 12,
  serverTiming: 'node;dur=0;desc="vps10gb", route;dur=3;desc="PRIVATE"',
};
const stage = {
  name: 'steady', seconds: 2, target: 1, scheduled: 2, elapsed: 2.5, dropped: 0, peakActive: 2,
  samples: [sample, { ...sample, project: 'B', caseId: 'catalog.order', ms: 64, dbMs: 42, requests: 2 }],
};
const report = {
  startedAt: '2026-12-22T13:00:00.000Z', profile: 'mixed-v1', version: 'a1b2c3d4',
  topology: 'vps10gb', fixture: 'catalog-v1', cleanup: true,
};

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'performance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('uses nearest ranks of successful operations and counts incorrect 2xx responses', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...sample, ms: 100 - i }));
  const failed = [200, 429, 503, 0].map((status) => ({ ...sample, status, ok: false, ms: 5000, serverTiming: '' }));
  const result = summarize([...rows, ...failed]);
  assert.deepEqual([result.p50, result.p95, result.p99, result.max], [50, 95, 99, 100]);
  assert.equal(result.ok, 100);
  assert.equal(result.errors, 4);
  assert.equal(result.errorRate, 4 / 104);
  assert.equal(result.invalidResults, 1);
  assert.deepEqual(result.byStatus, { 200: 101, 429: 1, 503: 1, 0: 1 });
  assert.deepEqual(result.nodes, { vps10gb: 100, unknown: 4 });
  assert.equal(summarize(failed).p95, null);
  assert.equal(summarize([]).errorRate, null);
});

test('separates starts, successes and HTTP calls, preserving host and per-project metrics without raw data', (t) => {
  const dir = directory(t);
  const host = [
    { cpu: 45, freeMb: 900, edgeCpu: 180, rssMb: 350, readMb: 1, writeMb: 10, extra: 'PRIVATE' },
    { cpu: 65, freeMb: 700, edgeCpu: 320, rssMb: 425, readMb: 5, writeMb: 7 },
  ];
  writeReport(dir, { ...report, stages: [{ ...stage, host }], raw: 'PRIVATE', stopReason: '<script>PRIVATE</script>' });
  const read = (ext) => readFileSync(join(dir, `report.${ext}`), 'utf8');
  for (const ext of ['json', 'md', 'html']) {
    assert.doesNotMatch(read(ext), /PRIVATE|serverTiming|<script>/);
    assert.match(read(ext), /catalog.order/);
  }
  const [s] = JSON.parse(read('json')).stages;
  assert.equal(s.samples, undefined);
  assert.equal(s.sustainable, true);
  assert.equal(s.startedPerSecond, 1);
  assert.equal(s.goodput, 0.8);
  assert.equal(s.requestsPerSecond, 1.2);
  assert.equal(s.byProject.A.p95, 12);
  assert.equal(s.byCase['catalog.order'].p95, 64);
  assert.equal(s.byProjectCase.B['catalog.order'].db.p95, 42);
  assert.deepEqual(s.host, {
    avgMain: null, peakMain: null, avgNative: null, peakNative: null, avgWorker: null, peakWorkerThread: null,
    count: 2, avgCpu: 55, peakCpu: 65, avgEdgeCpu: 250, peakEdgeCpu: 320,
    minFreeMb: 700, peakRssMb: 425, peakReadMb: 5, peakWriteMb: 10,
  });
  assert.match(read('html'), /<meter /);
});

test('rejects empty or incomplete load and enforces strict latency and error limits', (t) => {
  const samples = [...Array(999).fill(sample), { ...sample, ok: false }];
  const stages = [
    { ...stage, samples: [] },
    { ...stage, dropped: 1 },
    { ...stage, samples: [{ ...sample, ms: 500 }] },
    { ...stage, samples, scheduled: 1000 },
    { ...stage, samples: [...samples, sample], scheduled: 1001 },
  ];
  const result = writeReport(directory(t), { ...report, stages, cleanup: false });
  assert.deepEqual(result.stages.map((s) => s.sustainable), [false, false, false, false, true]);
  assert.equal(result.stages[0].host.avgCpu, null);
  assert.equal(result.cleanup, false);
});

test('reports generator measurements separately from drain and leaves missing measurements blank', (t) => {
  const dir = directory(t);
  const generator = {
    cpu: 112.5, lagP95: 2, lagMax: 12, rssMb: 124, concurrencyLimit: 80, completedInWindow: 1, windowSeconds: 1.6,
  };
  const stages = [
    { ...stage, dropped: 1, scheduled: 3, generator: { ...generator, raw: 'PRIVATE' } },
    { ...stage, generator: { completedInWindow: 0, windowSeconds: 2 } },
    { ...stage, generator: { completedInWindow: 0, windowSeconds: 0 } },
    stage,
  ];
  writeReport(dir, { ...report, stages });
  const read = (ext) => readFileSync(join(dir, `report.${ext}`), 'utf8');
  const [first, zero, empty, legacy] = JSON.parse(read('json')).stages;
  assert.deepEqual(first.generator, { ...generator, windowGoodput: 0.625 });
  assert.equal(first.startedPerSecond, 1.25);
  assert.equal(first.goodput, 0.8);
  assert.equal(zero.generator.windowGoodput, 0);
  assert.equal(empty.generator.windowGoodput, null);
  assert.equal(legacy.generator.windowGoodput, null);
  assert.equal(legacy.startedPerSecond, 1);
  for (const ext of ['md', 'html']) {
    const body = read(ext);
    assert.match(body, /Load generator/);
    assert.match(body, /Missed starts/);
    assert.match(body, /0\.63/);
    assert.doesNotMatch(body, /Generator limited|PRIVATE|NaN|Infinity/);
  }
});

test('quantiles include both HTTP legs of a successful order, overload is labelled separately', () => {
  const stats = summarize([
    { ...sample, serverTiming: 'vpsQueue;dur=4, render;dur=5, gate;dur=9, vpsQueue;dur=0, render;dur=12' },
    { ...sample, status: 503, ok: false, workerBusy: true },
  ]);
  assert.deepEqual(stats.phaseP95, { vpsQueue: 4, gate: 9, render: 17, admission: null });
  assert.equal(stats.workerBusy, 1);
});

test('means split verified HTTP calls from operation time and omit partial order results', () => {
  const stats = summarize([
    { ok: true, status: 200, ms: 51, httpMs: [50] },
    { ok: true, status: 200, ms: 123, requests: 2, httpMs: [20, 100] },
    { ok: false, status: 503, ms: 200, requests: 2, httpMs: [180, 20] },
  ]);
  assert.equal(stats.mean, 87);
  assert.deepEqual(stats.http, { count: 3, mean: 170 / 3, p50: 50, p95: 100, p99: 100, max: 100 });
  const partial = summarize([{ ok: true, status: 200, ms: 101, requests: 2, httpMs: [100] }]);
  assert.equal(partial.http.count, 0);
  assert.equal(partial.http.mean, null);
  assert.equal(partial.mean, 101);
  assert.equal(summarize([]).mean, null);
});

test('native host summaries add per-interval deltas and keep gauge peaks', (t) => {
  const dir = directory(t);
  const host = [
    { v8Invocations: 9, v8Errors: 1, contextHits: 6, openFds: 71, cachedContexts: 7, openDbs: 3, sqlReads: 23 },
    { v8Invocations: 7, v8Errors: 0, contextHits: 7, openFds: 66, cachedContexts: 5, openDbs: 4, sqlReads: 11 },
  ];
  writeReport(dir, { ...report, runtime: 'mosetta-rt', stages: [{ ...stage, host }] });
  const data = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
  assert.equal(data.runtime, 'mosetta-rt');
  assert.match(readFileSync(join(dir, 'report.html'), 'utf8'), /Rust runtime samples/);
  const h = data.stages[0].host;
  assert.deepEqual([h.v8Invocations, h.v8Errors, h.contextHits, h.sqlReads], [16, 1, 13, 34]);
  assert.deepEqual([h.peakOpenFds, h.peakOpenDbs, h.peakCachedContexts], [71, 4, 7]);
});
