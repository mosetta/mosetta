import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCliArgs, replayFiles, replayRecords, resolveReplayConfig } from '../scripts/replayRuntimeLimits.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPLAY_CLI = path.resolve(THIS_DIR, '..', 'scripts', 'replayRuntimeLimits.mjs');
const tempDirs: string[] = [];

function makeTempFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-pm0187-test-'));
  tempDirs.push(dir);
  return path.join(dir, name);
}

function makeWindow(overrides: Record<string, unknown> = {}, stepIdx = 0): Record<string, unknown> {
  return {
    at: 1_735_400_000_000 + stepIdx * 10_000,
    profile: '1000',
    phase: 'uniform-rotation',
    binarySha256: 'a'.repeat(64),
    workers: 4,
    systemThreads: 'auto',
    sent: 100,
    ok: 100,
    failed: 0,
    errorRatePct: 0,
    p95Ms: 25,
    rssPeakMiB: 120,
    cpuMs: 200,
    cpuUtilPct: 80, // 80% on 2 project lanes (workers=4, auto) = 40% per project lane (<= 70%)
    sysInvocations: 0,
    contextCacheMisses: 5,
    cachedContextsEnd: 32,
    admissionQueueWaitUs: 0,
    admissionRejectedFairLimit: 0,
    v8QueueWaitUs: 0,
    http429: 0,
    http503: 0,
    ...overrides,
  };
}

function makeRawNdjsonLine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    at: 1_735_400_000_000,
    binary: { sha256: 'b'.repeat(64), sizeBytes: 1024, version: '0.1.0', engine: 'v8' },
    profile: '10',
    projectCount: 10,
    seed: 1,
    trial: 0,
    phase: 'hot-top10',
    workers: 4,
    systemThreads: 'auto',
    targetRps: 40,
    durationMs: 1000,
    sloMs: { render: 150, data: 100, cold: 300 },
    usageStart: { rssKiB: 102400, cpuMs: 100, descriptors: 40, descriptorSource: 'procfs' },
    usageEnd: { rssKiB: 112640, cpuMs: 250, descriptors: 42, descriptorSource: 'procfs' },
    healthBefore: {
      ok: true,
      ready: true,
      sql: { open_dbs: 2 },
      orchestrator: { cold_starts: 0, warm_hits: 0, lru_evictions: 0, queue_wait_us_total: 0, rejected_fair_limit: 0, sys_total: 0 },
      engine: { worker_threads: 4, context_cache_misses: 0, context_cache_hits: 0, cached_contexts: 10, queue_wait_us: 0, total_errors: 0 },
    },
    healthAfter: {
      ok: true,
      ready: true,
      sql: { open_dbs: 4 },
      orchestrator: { cold_starts: 10, warm_hits: 30, lru_evictions: 0, queue_wait_us_total: 0, rejected_fair_limit: 0, sys_total: 0 },
      engine: { worker_threads: 4, context_cache_misses: 10, context_cache_hits: 30, cached_contexts: 12, queue_wait_us: 0, total_errors: 0 },
    },
    samples: Array.from({ length: 30 }, (_, i) => ['render', i % 10, 200, 1, i < 10 ? 1 : 0, 1, 5000, 4000, '']),
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('PM-0187 Stage 1 offline shadow replay (replayRuntimeLimits)', () => {
  it('holds on steady load, insufficient samples, or missing rssLimitMiB and reports honest non-causal checks', () => {
    const res = replayRecords(
      Array.from({ length: 4 }, (_, i) => makeWindow({}, i)),
      {
        projectConcurrency: { fixed: 64, min: 16, max: 96, step: 4 },
        cacheContextsPerThread: { fixed: 32, min: 16, max: 64, step: 4 },
        rssLimitMiB: 256,
      },
    );
    expect(res.mode).toBe('offline-shadow-replay');
    expect(res.causalGainProven).toBe(false);
    expect(res.caveat).toContain('do not prove causal');
    expect(res.checks).toEqual({
      projectConcurrencyWithinBounds: true,
      cachePerThreadWithinBounds: true,
      systemReserveTargeted: false,
      projectWeightsTargeted: false,
      liveEnforcementVerified: false,
    });
    expect(res.aggregates.projectConcurrency.changes).toBe(0);
    expect(res.aggregates.cacheContextsPerThread.changes).toBe(0);

    // Without operator rssLimitMiB, never guesses RAM headroom
    const noLimit = replayRecords(
      [
        makeWindow({ admissionQueueWaitUs: 400_000, contextCacheMisses: 50, cachedContextsEnd: 64 }, 0),
        makeWindow({ admissionQueueWaitUs: 400_000, contextCacheMisses: 50, cachedContextsEnd: 64 }, 1),
      ],
      {
        projectConcurrency: { fixed: 64, min: 16, max: 96, step: 4 },
        cacheContextsPerThread: { fixed: 32, min: 16, max: 64, step: 4 },
        confirmWindows: 1,
        cooldownMs: 0,
      },
    );
    expect(noLimit.aggregates.projectConcurrency.changes).toBe(0);
    expect(noLimit.aggregates.cacheContextsPerThread.changes).toBe(0);
  });

  it('computes CPU headroom strictly against projectLaneCount (not total workers) and rejects unknown or mixed sys+project CPU as headroom', () => {
    const cfg = {
      projectConcurrency: { fixed: 64, min: 32, max: 80, step: 4 },
      cacheContextsPerThread: { fixed: 32, min: 16, max: 64, step: 4 },
      rssLimitMiB: 256,
      confirmWindows: 2,
      cooldownMs: 0,
    };

    // 4 workers + auto => 2 project lanes (max headroom 140%, high >= 180%).
    // 195% CPU with sysInvocations=0 is 97.5% of the 2 project lanes -> NOT headroom, triggers step-down under queue!
    const saturatedProjectLanes = replayRecords(
      [
        makeWindow({ at: 1000, workers: 4, cpuUtilPct: 195, sysInvocations: 0, admissionQueueWaitUs: 300_000, contextCacheMisses: 50, cachedContextsEnd: 64 }, 0),
        makeWindow({ at: 7000, workers: 4, cpuUtilPct: 195, sysInvocations: 0, admissionQueueWaitUs: 300_000, contextCacheMisses: 50, cachedContextsEnd: 64 }, 1),
      ],
      cfg,
    );
    expect(saturatedProjectLanes.decisions[1].projectConcurrency).toEqual({ action: 'down', value: 60, reason: 'pressure_step_down' });
    expect(saturatedProjectLanes.aggregates.cacheContextsPerThread.up).toBe(0);

    // 150% CPU on 2 project lanes (75% per project lane > 70% headroom cap) -> MUST NOT grow
    const noHeadroomAt150 = replayRecords(
      [
        makeWindow({ at: 1000, workers: 4, cpuUtilPct: 150, sysInvocations: 0, admissionQueueWaitUs: 300_000, contextCacheMisses: 50, cachedContextsEnd: 64 }, 0),
        makeWindow({ at: 7000, workers: 4, cpuUtilPct: 150, sysInvocations: 0, admissionQueueWaitUs: 300_000, contextCacheMisses: 50, cachedContextsEnd: 64 }, 1),
      ],
      cfg,
    );
    expect(noHeadroomAt150.aggregates.projectConcurrency.changes).toBe(0);
    expect(noHeadroomAt150.aggregates.cacheContextsPerThread.changes).toBe(0);

    // Mixed sys + project CPU (sysInvocations > 0) or unknown sysInvocations -> NEVER treated as CPU headroom
    const mixedSys = replayRecords(
      [
        makeWindow({ at: 1000, workers: 4, cpuUtilPct: 60, sysInvocations: 12, admissionQueueWaitUs: 300_000, contextCacheMisses: 50, cachedContextsEnd: 64 }, 0),
        makeWindow({ at: 7000, workers: 4, cpuUtilPct: 60, sysInvocations: undefined, admissionQueueWaitUs: 300_000, contextCacheMisses: 50, cachedContextsEnd: 64 }, 1),
      ],
      { ...cfg, confirmWindows: 1 },
    );
    expect(mixedSys.aggregates.projectConcurrency.changes).toBe(0);
    expect(mixedSys.aggregates.cacheContextsPerThread.changes).toBe(0);

    // Dynamic split or mismatched telemetry thread split -> NEVER treated as known headroom
    const dynamicSplit = replayRecords(
      [
        makeWindow({ at: 1000, workers: 4, systemThreads: 'dynamic', cpuUtilPct: 60, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 0),
        makeWindow({ at: 7000, workers: 4, systemThreads: 'dynamic', cpuUtilPct: 60, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 1),
      ],
      { ...cfg, systemReserve: { inflight: 32, threads: 'dynamic' } },
    );
    expect(dynamicSplit.aggregates.projectConcurrency.changes).toBe(0);

    const mismatchedSplit = replayRecords(
      [
        makeWindow({ at: 1000, workers: 4, systemThreads: 2, cpuUtilPct: 60, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 0),
        makeWindow({ at: 7000, workers: 4, systemThreads: 2, cpuUtilPct: 60, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 1),
      ],
      { ...cfg, systemReserve: { inflight: 32, threads: 1 } },
    );
    expect(mismatchedSplit.aggregates.projectConcurrency.changes).toBe(0);

    // Legacy records WITHOUT systemThreads MUST NOT assume 'auto' without explicit operator declaration
    const legacyNoDeclaration = replayRecords(
      [
        makeWindow({ at: 1000, workers: 4, systemThreads: undefined, cpuUtilPct: 80, sysInvocations: 0, admissionQueueWaitUs: 300_000, contextCacheMisses: 50, cachedContextsEnd: 64 }, 0),
        makeWindow({ at: 7000, workers: 4, systemThreads: undefined, cpuUtilPct: 80, sysInvocations: 0, admissionQueueWaitUs: 300_000, contextCacheMisses: 50, cachedContextsEnd: 64 }, 1),
      ],
      cfg,
    );
    expect(legacyNoDeclaration.aggregates.projectConcurrency.changes).toBe(0);
    expect(legacyNoDeclaration.aggregates.cacheContextsPerThread.changes).toBe(0);

    // Legacy records WITH explicit operator --system-threads auto allow growth when project lanes have headroom
    const legacyWithOperatorAuto = replayRecords(
      [
        makeWindow({ at: 1000, workers: 4, systemThreads: undefined, cpuUtilPct: 100, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 0),
        makeWindow({ at: 7000, workers: 4, systemThreads: undefined, cpuUtilPct: 100, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 1),
      ],
      { ...cfg, systemReserve: { inflight: 32, threads: 'auto' } },
    );
    expect(legacyWithOperatorAuto.decisions[1].projectConcurrency).toEqual({ action: 'up', value: 68, reason: 'pressure_step_up' });

    // Recorded systemThreads=1 on 4 workers => 3 project lanes (max headroom 210%): 180% CPU IS headroom;
    // Recorded systemThreads=2 on 4 workers => 2 project lanes (max headroom 140%, high >= 180%): 180% CPU steps DOWN!
    const threeProjectLanes = replayRecords(
      [
        makeWindow({ at: 1000, workers: 4, systemThreads: 1, cpuUtilPct: 180, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 0),
        makeWindow({ at: 7000, workers: 4, systemThreads: 1, cpuUtilPct: 180, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 1),
      ],
      cfg,
    );
    expect(threeProjectLanes.decisions[1].projectConcurrency).toEqual({ action: 'up', value: 68, reason: 'pressure_step_up' });

    const twoProjectLanes = replayRecords(
      [
        makeWindow({ at: 1000, workers: 4, systemThreads: 2, cpuUtilPct: 180, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 0),
        makeWindow({ at: 7000, workers: 4, systemThreads: 2, cpuUtilPct: 180, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 1),
      ],
      cfg,
    );
    expect(twoProjectLanes.decisions[1].projectConcurrency).toEqual({ action: 'down', value: 60, reason: 'pressure_step_down' });

    // Genuine headroom (100% <= 2*70% = 140%, recorded auto split, sysInvocations=0) + substantial queue -> steps up
    const genuineHeadroom = replayRecords(
      [
        makeWindow({ at: 1000, workers: 4, systemThreads: 'auto', cpuUtilPct: 100, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 0),
        makeWindow({ at: 7000, workers: 4, systemThreads: 'auto', cpuUtilPct: 100, sysInvocations: 0, admissionQueueWaitUs: 300_000 }, 1),
      ],
      cfg,
    );
    expect(genuineHeadroom.decisions[1].projectConcurrency).toEqual({ action: 'up', value: 68, reason: 'pressure_step_up' });
  });

  it('rolls back immediately when all requests fail and there is no latency percentile', () => {
    const busy = { cpuUtilPct: 60, sysInvocations: 0, admissionQueueWaitUs: 300_000 };
    const result = replayRecords([
      makeWindow(busy, 0), makeWindow(busy, 1),
      makeWindow({ ok: 0, failed: 100, errorRatePct: 100, p95Ms: null }, 2),
    ], {
      projectConcurrency: { fixed: 64, min: 32, max: 80, step: 4 },
      cacheContextsPerThread: { fixed: 32, min: 16, max: 64, step: 4 },
      rssLimitMiB: 256, confirmWindows: 2, cooldownMs: 0,
    });
    expect(result.decisions[1].projectConcurrency.value).toBe(68);
    expect(result.decisions[2].metricsMissing).toBe(true);
    expect(result.aggregates.metricDropouts).toBe(1);
    expect(result.decisions[2].projectConcurrency).toEqual({ action: 'rollback', value: 64, reason: 'error_rate_rollback' });
  });

  it('never recommends growth on 503 without substantial queue, on nodeNotReady, on high errorRate, on tiny queue, or on single-project 429', () => {
    const cfg = {
      projectConcurrency: { fixed: 64, min: 32, max: 80, step: 4 },
      cacheContextsPerThread: { fixed: 32, min: 16, max: 64, step: 4 },
      rssLimitMiB: 256,
      minQueueUsPerReq: 2000,
      confirmWindows: 1,
      cooldownMs: 0,
    };

    // 1. HTTP 503 with zero/low internal queue (e.g. drain or memory 503) MUST NOT step up concurrency or cache
    const unexplained503 = replayRecords(
      [
        makeWindow({ at: 1000, http503: 3, admissionQueueWaitUs: 100, contextCacheMisses: 50, cachedContextsEnd: 64 }, 0),
        makeWindow({ at: 7000, http503: 4, admissionQueueWaitUs: 100, contextCacheMisses: 50, cachedContextsEnd: 64 }, 1),
      ],
      cfg,
    );
    expect(unexplained503.aggregates.projectConcurrency.up).toBe(0);
    expect(unexplained503.aggregates.cacheContextsPerThread.up).toBe(0);

    // 2. Node not ready (ready=false / draining=true / storage.ready=false) MUST NOT grow even with queue & headroom
    const notReady = replayRecords(
      [
        makeWindow({ at: 1000, admissionQueueWaitUs: 400_000, contextCacheMisses: 50, cachedContextsEnd: 64, healthAfter: { ok: true, ready: false } }, 0),
        makeWindow({ at: 7000, admissionQueueWaitUs: 400_000, contextCacheMisses: 50, cachedContextsEnd: 64, healthAfter: { ok: true, ready: true, nodeState: { draining: true } } }, 1),
        makeWindow({ at: 13000, admissionQueueWaitUs: 400_000, contextCacheMisses: 50, cachedContextsEnd: 64, healthAfter: { ok: true, ready: true, storage: { ready: false } } }, 2),
      ],
      cfg,
    );
    expect(notReady.aggregates.projectConcurrency.up).toBe(0);
    expect(notReady.aggregates.cacheContextsPerThread.up).toBe(0);
    expect(notReady.decisions.every((d: { nodeNotReady: boolean }) => d.nodeNotReady)).toBe(true);

    // 3. Error rate >= threshold while AT fixed MUST hold (never grow!)
    const highErrorsAtFixed = replayRecords(
      [
        makeWindow({ at: 1000, errorRatePct: 6, admissionQueueWaitUs: 400_000, contextCacheMisses: 50, cachedContextsEnd: 64 }, 0),
      ],
      cfg,
    );
    expect(highErrorsAtFixed.decisions[0].projectConcurrency).toEqual({ action: 'hold', value: 64, reason: 'error_rate_hold' });
    expect(highErrorsAtFixed.decisions[0].cacheContextsPerThread).toEqual({ action: 'hold', value: 32, reason: 'error_rate_hold' });

    // 4. Tiny queue + high network p95 + single-project 429 MUST hold
    const falseSignals = replayRecords(
      [makeWindow({ at: 1000, admissionQueueWaitUs: 10, p95Ms: 600, http429: 20 }, 0)],
      cfg,
    );
    expect(falseSignals.aggregates.projectConcurrency.changes).toBe(0);
  });

  it('shrinks per-thread cache with deadband hysteresis and handles PeerBalancerStatus/NodeState replica returns accurately', () => {
    const memStream = [
      makeWindow({ at: 1000, rssPeakMiB: 230 }, 0),
      makeWindow({ at: 2000, rssPeakMiB: 235 }, 1),
      makeWindow({ at: 3000, rssPeakMiB: 240 }, 2),
      makeWindow({ at: 4000, rssPeakMiB: 242 }, 3),
      makeWindow({ at: 10000, rssPeakMiB: 195, contextCacheMisses: 50, cachedContextsEnd: 56 }, 4),
      makeWindow({ at: 16000, rssPeakMiB: 150, contextCacheMisses: 50, cachedContextsEnd: 56 }, 5),
      makeWindow({ at: 22000, rssPeakMiB: 148, contextCacheMisses: 50, cachedContextsEnd: 56 }, 6),
    ];
    const memRes = replayRecords(memStream, {
      projectConcurrency: { fixed: 64, min: 32, max: 96, step: 4 },
      cacheContextsPerThread: { fixed: 32, min: 16, max: 64, step: 4 },
      rssLimitMiB: 256,
      confirmWindows: 2,
      cooldownMs: 5000,
    });
    expect(memRes.decisions[1].cacheContextsPerThread).toEqual({ action: 'down', value: 28, reason: 'pressure_step_down' });
    expect(memRes.decisions[3].cacheContextsPerThread.reason).toBe('cooldown_active');
    expect(memRes.decisions[4].cacheContextsPerThread).toEqual({ action: 'hold', value: 28, reason: 'no_confirmed_pressure' });
    expect(memRes.decisions[6].cacheContextsPerThread).toEqual({ action: 'up', value: 32, reason: 'pressure_step_up' });

    const repStream = [
      makeWindow({
        at: 1000,
        healthAfter: {
          ok: true,
          ready: true,
          balancer: [
            { nodeId: 'p1', role: 'primary', healthy: true, state: { draining: false, storageReady: true, replicationSynced: true } },
            { nodeId: 'w1', role: 'worker', healthy: true, state: { draining: false, replicationSynced: true } }, // missing storageReady -> unhealthy
          ],
        },
      }, 0),
      makeWindow({
        at: 7000,
        healthAfter: {
          ok: true,
          ready: true,
          balancer: [
            { nodeId: 'w1', role: 'worker', healthy: true, state: { draining: false, storageReady: true, replicationSynced: true } },
          ],
        },
      }, 1),
    ];
    const repRes = replayRecords(repStream, { rssLimitMiB: 256 });
    expect(repRes.decisions[0].replicaReturned).toBe(false);
    expect(repRes.decisions[1].replicaReturned).toBe(true);
    expect(repRes.decisions[1].projectConcurrency.reason).toBe('replica_return_stabilize');
  });

  it('resets streaks across NaN/undefined/insufficient gaps, handles resets & reorders, validates CLI, and avoids spread on many windows', () => {
    const cfg = {
      projectConcurrency: { fixed: 64, min: 32, max: 80, step: 4 },
      cacheContextsPerThread: { fixed: 32, min: 16, max: 64, step: 4 },
      rssLimitMiB: 256,
      confirmWindows: 2,
      cooldownMs: 0,
      maxMissingBeforeRollback: 2,
    };
    const gapRes = replayRecords(
      [
        makeWindow({ at: 1000, admissionQueueWaitUs: 300_000 }, 0),
        makeWindow({ at: 7000, rssPeakMiB: Number.NaN, p95Ms: undefined }, 1),
        makeWindow({ at: 13000, admissionQueueWaitUs: 300_000 }, 2),
        makeWindow({ at: 19000, sent: 5, admissionQueueWaitUs: 300_000 }, 3),
        makeWindow({ at: 25000, admissionQueueWaitUs: 300_000 }, 4),
      ],
      cfg,
    );
    expect(gapRes.aggregates.projectConcurrency.changes).toBe(0);

    const faultRes = replayRecords(
      [
        makeWindow({ at: 1000, admissionQueueWaitUs: 300_000, healthBefore: { orchestrator: { cold_starts: 10 } }, healthAfter: { ok: true, ready: true, orchestrator: { cold_starts: 50 } } }, 0),
        makeWindow({ at: 7000, admissionQueueWaitUs: 300_000, healthBefore: { orchestrator: { cold_starts: 50 } }, healthAfter: { ok: true, ready: true, orchestrator: { cold_starts: 90 } } }, 1),
        makeWindow({ at: 13000, healthBefore: { orchestrator: { cold_starts: 0 } }, healthAfter: { ok: true, ready: true, orchestrator: { cold_starts: 5 } } }, 2),
        makeWindow({ at: 19000, admissionQueueWaitUs: 300_000 }, 3),
        makeWindow({ at: 25000, admissionQueueWaitUs: 300_000 }, 4),
        makeWindow({ at: 20000 }, 5),
        makeWindow({ at: 30000, admissionQueueWaitUs: 300_000 }, 6),
        makeWindow({ at: 36000, admissionQueueWaitUs: 300_000 }, 7),
        makeWindow({ at: 42000, p95Ms: Number.NaN }, 8),
        makeWindow({ at: 48000, rssPeakMiB: undefined }, 9),
        makeWindow({ at: 54000, admissionQueueWaitUs: 300_000 }, 10),
        makeWindow({ at: 60000, admissionQueueWaitUs: 300_000 }, 11),
        makeWindow({ at: 66000, operatorRollback: true }, 12),
      ],
      cfg,
    );
    expect(faultRes.decisions[2].projectConcurrency).toEqual({ action: 'rollback', value: 64, reason: 'restart_reset' });
    expect(faultRes.decisions[5].projectConcurrency).toEqual({ action: 'rollback', value: 64, reason: 'time_reordered_reset' });
    expect(faultRes.decisions[9].projectConcurrency).toEqual({ action: 'rollback', value: 64, reason: 'metric_dropout_rollback' });
    expect(faultRes.decisions[12].projectConcurrency).toEqual({ action: 'rollback', value: 64, reason: 'operator_rollback' });

    // Compact long-stream summary check (verifies loop-based min/max without spread)
    const many = Array.from({ length: 1500 }, (_, i) => makeWindow({ at: 1000 + i * 1000 }, i));
    const manyRes = replayRecords(many, cfg);
    expect(manyRes.aggregates.windows).toBe(1500);
    expect(manyRes.aggregates.projectConcurrency.minSeen).toBe(64);
    expect(manyRes.aggregates.projectConcurrency.maxSeen).toBe(64);

    expect(() => resolveReplayConfig({ projectConcurrency: { fixed: 64, min: 60, max: 64, step: 10 } })).toThrow(/step/);
    expect(() => resolveReplayConfig({ rssLimitMiB: Number.NaN })).toThrow(/rssLimitMiB/);
    expect(() => parseCliArgs(['--concurrency'])).toThrow(/Missing value/);
    expect(() => parseCliArgs(['--concurrency', '64:16:NaN:4', 'f.ndjson'])).toThrow(/Invalid --concurrency/);
    expect(() => parseCliArgs(['--rss-limit-mib', 'NaN', 'f.ndjson'])).toThrow(/rssLimitMiB/);
    expect(() => parseCliArgs(['--system-threads', '0', 'f.ndjson'])).toThrow(/systemReserve\.threads/);
    expect(() => parseCliArgs(['--system-threads', 'bogus', 'f.ndjson'])).toThrow(/systemReserve\.threads/);
    expect(() => parseCliArgs(['--system-threads'])).toThrow(/Missing value/);
    expect(() => parseCliArgs(['--bogus', 'f.ndjson'])).toThrow(/Unknown flag/);

    // --system-threads and --system-reserve combine cleanly in either order
    const orderA = parseCliArgs(['--system-threads', '1', '--system-reserve', '48', 'f.ndjson']);
    const orderB = parseCliArgs(['--system-reserve', '48', '--system-threads', '1', 'f.ndjson']);
    expect(orderA.overrides.systemReserve).toEqual({ inflight: 48, threads: 1 });
    expect(orderB.overrides.systemReserve).toEqual({ inflight: 48, threads: 1 });
    expect(parseCliArgs(['--system-threads', 'auto', 'f.ndjson']).overrides.systemReserve).toEqual({ threads: 'auto' });
    expect(parseCliArgs(['--system-threads', 'dynamic', 'f.ndjson']).overrides.systemReserve).toEqual({ threads: 'dynamic' });
  });

  it('produces distinct bounded recommendations for two operator configs and runs CLI on a local fixture file', async () => {
    const stream = [
      makeWindow({ at: 1000, rssPeakMiB: 120, contextCacheMisses: 40, cachedContextsEnd: 64 }, 0),
      makeWindow({ at: 7000, rssPeakMiB: 120, contextCacheMisses: 40, cachedContextsEnd: 64 }, 1),
    ];
    const smallVps = replayRecords(stream, {
      projectConcurrency: { fixed: 16, min: 8, max: 24, step: 2 },
      cacheContextsPerThread: { fixed: 16, min: 8, max: 24, step: 4 },
      rssLimitMiB: 128,
      confirmWindows: 2,
      cooldownMs: 0,
    });
    const largeVps = replayRecords(stream, {
      projectConcurrency: { fixed: 64, min: 32, max: 96, step: 4 },
      cacheContextsPerThread: { fixed: 32, min: 16, max: 64, step: 4 },
      rssLimitMiB: 512,
      confirmWindows: 2,
      cooldownMs: 0,
    });
    expect(smallVps.aggregates.cacheContextsPerThread.final).toBe(12);
    expect(smallVps.aggregates.projectConcurrency.final).toBe(14);
    expect(largeVps.aggregates.cacheContextsPerThread.final).toBe(36);
    expect(largeVps.aggregates.projectConcurrency.final).toBe(64);

    const fixtureFile = makeTempFile('local-pm0186-fixture.ndjson');
    const lines = [
      makeRawNdjsonLine({ at: 1000, profile: '10' }),
      makeRawNdjsonLine({
        at: 7000,
        profile: '10',
        usageStart: { rssKiB: 112640, cpuMs: 250, descriptors: 42, descriptorSource: 'procfs' },
        usageEnd: { rssKiB: 115000, cpuMs: 400, descriptors: 42, descriptorSource: 'procfs' },
        healthBefore: {
          ok: true,
          ready: true,
          sql: { open_dbs: 4 },
          orchestrator: { cold_starts: 10, warm_hits: 30, lru_evictions: 0, queue_wait_us_total: 0, rejected_fair_limit: 0, sys_total: 0 },
          engine: { worker_threads: 4, context_cache_misses: 10, context_cache_hits: 30, cached_contexts: 12, queue_wait_us: 0, total_errors: 0 },
        },
        healthAfter: {
          ok: true,
          ready: true,
          sql: { open_dbs: 4 },
          orchestrator: { cold_starts: 10, warm_hits: 60, lru_evictions: 0, queue_wait_us_total: 0, rejected_fair_limit: 0, sys_total: 0 },
          engine: { worker_threads: 4, context_cache_misses: 10, context_cache_hits: 60, cached_contexts: 12, queue_wait_us: 0, total_errors: 0 },
        },
      }),
      makeRawNdjsonLine({ at: 13000, profile: '1000' }),
    ];
    fs.writeFileSync(fixtureFile, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');

    const fileRes = await replayFiles([fixtureFile]);
    expect(fileRes.aggregates.windows).toBe(3);
    expect(fileRes.aggregates.restartsDetected).toBe(1);

    const cliOut = execFileSync(
      process.execPath,
      [
        REPLAY_CLI,
        '--concurrency', '64:16:96:4',
        '--cache-per-thread', '32:16:64:4',
        '--rss-limit-mib', '256',
        '--system-threads', 'auto',
        '--system-reserve', '32',
        fixtureFile,
      ],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(cliOut);
    expect(parsed.decisions).toBeUndefined();
    expect(parsed.config.systemReserve).toEqual({ inflight: 32, threads: 'auto', unit: 'system_inflight_slots_and_threads' });
    expect(parsed.aggregates.windows).toBe(3);
    expect(parsed.aggregates.restartsDetected).toBe(1);
    expect(parsed.checks.liveEnforcementVerified).toBe(false);
  });
});
