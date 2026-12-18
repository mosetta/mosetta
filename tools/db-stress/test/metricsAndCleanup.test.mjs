import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyOutcome, MetricsCollector, percentile, renderMarkdownReport } from '../lib/metrics.mjs';
import { CleanupTracker, StageClient } from '../lib/stageClient.mjs';
import { resolveTargetConfig } from '../lib/safety.mjs';

test('percentile and MetricsCollector compute accurate p50/p95/p99 and status buckets', () => {
  assert.equal(percentile([], 95), 0);
  assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50), 50);
  assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95), 100);

  const collector = new MetricsCollector('test.wave');
  collector.record({ durationMs: 25, status: 200 });
  collector.record({ durationMs: 40, status: 409, logicalConflict: true });
  collector.record({ durationMs: 80, status: 409 });
  collector.record({ durationMs: 320, status: 500, errorText: 'SQLITE_BUSY: database is locked' });
  collector.record({ durationMs: 15, status: 200, staleRead: true });

  const summary = collector.summarize();
  assert.equal(summary.total, 5);
  assert.equal(summary.counts['2xx'], 2);
  assert.equal(summary.counts['409'], 2);
  assert.equal(summary.counts['5xx'], 1);
  assert.equal(summary.ratesPct.ok2xx, 40);
  assert.equal(summary.ratesPct.conflict409, 40);
  assert.equal(summary.ratesPct.error5xx, 20);
  assert.equal(summary.flagCounts.SQLITE_BUSY, 1);
  assert.equal(summary.flagCounts.STALE_READ, 1);
  assert.equal(summary.latencyMs.p50, 40);
  assert.equal(summary.latencyMs.max, 320);

  const md = renderMarkdownReport({
    startedAt: '2026-12-18T10:00:00Z',
    finishedAt: '2026-12-18T10:01:00Z',
    durationMs: 60_000,
    passed: true,
    runs: [{ scenario: 'scenario-1', target: 'stage-vps', status: 'findings', metrics: [summary], findings: ['SQLITE_BUSY=1'] }],
    thresholds: [{ scenario: 'scenario-1', target: 'stage-vps', summary: 'SQLITE_BUSY observed at concurrency=30' }],
  });
  assert.match(md, /\| scenario-1 \| `stage-vps` \| `test\.wave` \| 5 \| 40 \|/);
  assert.match(md, /SQLITE_BUSY=1/);
  assert.match(md, /Detected Thresholds/);
});

test('classifyOutcome detects D1 limits, gRPC Code 13, and payload ceilings', () => {
  const busy = classifyOutcome({ status: 500, errorText: 'database is locked' });
  assert.equal(busy.bucket, '5xx');
  assert.ok(busy.flags.includes('SQLITE_BUSY'));

  const d1 = classifyOutcome({ status: 500, errorText: 'D1_ERROR: too many SQL variables' });
  assert.ok(d1.flags.includes('D1_LIMIT'));

  const grpc = classifyOutcome({ status: 503, errorText: 'gRPC code: 13 logger closed' });
  assert.ok(grpc.flags.includes('GRPC_CODE_13'));

  const big = classifyOutcome({ status: 413, errorText: 'TOO_LARGE' });
  assert.ok(big.flags.includes('PAYLOAD_LIMIT'));
});

test('CleanupTracker runs tasks in LIFO order even when one cleanup step fails', async () => {
  const order = [];
  const tracker = new CleanupTracker();
  tracker.register('site-retire', async () => { order.push('site-retire'); });
  tracker.register('failing-step', async () => {
    order.push('failing-step');
    throw new Error('transient revoke error');
  });
  tracker.register('token-revoke', async () => { order.push('token-revoke'); });

  const results = await tracker.runAll();
  assert.deepEqual(order, ['token-revoke', 'failing-step', 'site-retire']);
  assert.equal(results.length, 3);
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, false);
  assert.match(results[1].error, /transient revoke error/);
  assert.equal(results[2].ok, true);
});

test('StageClient refuses any request targeting production before invoking fetch', async () => {
  let fetchCalled = false;
  const client = new StageClient({
    targetConfig: resolveTargetConfig('stage-vps'),
    e2eSecret: 'dummy-secret-value',
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response('ok', { status: 200 });
    },
  });

  await assert.rejects(
    client.request('https://platform.mosetta.org/api/server-action/'),
    /SAFETY FAIL-CLOSED/,
  );
  await assert.rejects(
    client.request('https://demo.mosetta.app/'),
    /SAFETY FAIL-CLOSED/,
  );
  assert.equal(fetchCalled, false);
});
