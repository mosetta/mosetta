import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertPhaseLoadValid,
  buildProfileComparison,
  computePercentileMs,
  CSV_COLUMNS,
  formatCsvReport,
  formatJsonReport,
  formatMarkdownReport,
  parseLsofFdCount,
  parseProcStatCpuMs,
  parseProcStatusRssKiB,
  parsePsCpuTimeMs,
  parsePsOutput,
  sanitizeHealthSnapshot,
  summarizePhaseRecord,
} from '../scripts/rareProjectsMetrics.mjs';
import {
  buildSyntheticWorkerModules,
  buildWorkloadPlan,
  RARE_PROJECT_PROFILES,
  resolveWorkloadConfig,
  STANDARD_PHASES,
} from '../scripts/rareProjectsWorkload.mjs';
import { generateReportFromFiles } from '../scripts/reportRareProjectsBench.mjs';
import { replayFiles } from '../scripts/replayRuntimeLimits.mjs';
import {
  buildIsolatedRuntimeEnv,
  identifyRuntimeBinary,
  normalizeSystemThreads,
  resolveNativeRuntimeBinary,
  runRareProjectsBenchmark,
  RUNTIME_ENV_WHITELIST,
} from '../scripts/runRareProjectsBench.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(THIS_DIR, '..');
const REPORT_CLI = path.join(PKG_ROOT, 'scripts', 'reportRareProjectsBench.mjs');
const RELEASE_BIN = path.join(
  PKG_ROOT,
  'native',
  'target',
  'release',
  process.platform === 'win32' ? 'mosetta-rt.exe' : 'mosetta-rt',
);
const NATIVE_BIN = process.env.MOSETTA_RT_BIN && fs.existsSync(process.env.MOSETTA_RT_BIN)
  ? process.env.MOSETTA_RT_BIN
  : (fs.existsSync(RELEASE_BIN) ? RELEASE_BIN : null);

const FAKE_SHA256 = 'a'.repeat(64);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildSyntheticPhaseRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    at: 1735400000000,
    binary: { sha256: FAKE_SHA256, sizeBytes: 123456, version: '0.1.0', engine: 'v8' },
    profile: '1000',
    projectCount: 1000,
    seed: 20261228,
    trial: 0,
    phase: 'uniform-rotation',
    moduleMode: 'per-project',
    sqlMode: 'read',
    workers: 4,
    contextMode: 'warm',
    targetRps: 60,
    scheduledDurationMs: 2000,
    durationMs: 2050,
    maxScheduleLagMs: 4.5,
    sloMs: { render: 150, data: 100, cold: 300 },
    clientMaxInflight: 14,
    rollout: null,
    usageStart: { rssKiB: 102400, cpuMs: 1000, descriptors: 80, descriptorSource: 'lsof' },
    usageSamples: [{ rssKiB: 143360, cpuMs: 1450, descriptors: 112, descriptorSource: 'lsof' }],
    usageEnd: { rssKiB: 122880, cpuMs: 1900, descriptors: 96, descriptorSource: 'lsof' },
    healthBefore: {
      version: '0.1.0',
      sql: {
        open_dbs: 10,
        scoped_queue_wait_us: 100,
        scoped_statements_us: 500,
        scoped_rejections: 0,
        scoped_cancellations: 0,
      },
      orchestrator: {
        cold_starts: 10,
        warm_hits: 50,
        lru_evictions: 0,
        warm_modules: 10,
        queue_wait_us_total: 200,
        queue_wait_us_max: 50,
        rejected_fair_limit: 0,
        sys_total: 0,
      },
      engine: {
        worker_threads: 4,
        context_cache_misses: 10,
        context_cache_hits: 50,
        cached_contexts: 10,
        code_cache_hits: 0,
        code_cache_misses: 10,
        code_cache_bytes: 0,
        queue_wait_us: 300,
        idle_while_queued_us: 20,
        queued_invocations: 0,
        peak_queued_invocations: 3,
        total_errors: 0,
      },
      js_sources: { index_entries: 2, indexed_bytes: 4096 },
    },
    healthAfter: {
      version: '0.1.0',
      sql: {
        open_dbs: 64,
        scoped_queue_wait_us: 900,
        scoped_statements_us: 6500,
        scoped_rejections: 1,
        scoped_cancellations: 0,
      },
      orchestrator: {
        cold_starts: 95,
        warm_hits: 85,
        lru_evictions: 12,
        warm_modules: 95,
        queue_wait_us_total: 1400,
        queue_wait_us_max: 350,
        rejected_fair_limit: 1,
        sys_total: 0,
      },
      engine: {
        worker_threads: 4,
        context_cache_misses: 95,
        context_cache_hits: 85,
        cached_contexts: 64,
        code_cache_hits: 5,
        code_cache_misses: 95,
        code_cache_bytes: 8192,
        queue_wait_us: 2300,
        idle_while_queued_us: 120,
        queued_invocations: 0,
        peak_queued_invocations: 9,
        total_errors: 1,
      },
      js_sources: { index_entries: 2, indexed_bytes: 4096 },
    },
    samples: [
      ['render', 1, 200, 1, 1, 1, 18000, 15000, ''],
      ['render', 2, 200, 1, 0, 1, 4000, 3000, ''],
      ['data', 3, 200, 1, 1, 1, 24000, 21000, ''],
      ['data', 4, 200, 1, 0, 1, 7000, 6000, ''],
      ['render', 5, 200, 1, 0, 2, 160000, 155000, ''],
      ['render', 6, 429, 0, 0, 0, 12000, 12000, 'http_429'],
      ['render', 7, 503, 0, 0, 0, 14000, 14000, 'http_503'],
      ['render', 8, 200, 0, 0, 1, 9000, 8000, 'stale_version'],
      ['data', 9, 0, 0, 0, 0, 5000, 5000, 'client_drop'],
      ['render', 10, 0, 0, 0, 0, 8000, 8000, 'transport'],
    ],
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('PM-0186 environment isolation, binary identity, and strict resolution', () => {
  it('passes only the minimal OS whitelist and blocks dangerous ambient env variables', () => {
    const dangerousEnv: Record<string, string> = {
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/fake-home',
      TMPDIR: '/tmp',
      TZ: 'UTC',
      BACKUP_S3_ENDPOINT: 'https://s3.dangerous.invalid',
      BACKUP_S3_BUCKET: 'prod-backups',
      BACKUP_ENCRYPTION_KEY: 'super-secret-backup-key',
      S3_ACCESS_KEY_ID: 'AKIAFAKEKEY',
      S3_SECRET_ACCESS_KEY: 'super-secret-s3-key',
      MOSETTA_RT_PRJ_CPU_MS: '999999',
      MOSETTA_RT_CONTEXT_MODE: 'fresh',
      MOSETTA_RT_PROJECT_CONTEXT_POLICY: 'isolated',
      MOSETTA_RT_ISOLATED_PROJECTS: '["p00000"]',
      MOSETTA_CLUSTER_TOKEN: 'leaked-cluster-token',
      MOSETTA_BALANCER_PEERS: 'n2=replica@http://10.0.0.2:9000',
      MOSETTA_SQL_SYNC_MODE: 'fullfsync',
      HTTP_PROXY: 'http://127.0.0.1:8888',
      HTTPS_PROXY: 'http://127.0.0.1:8888',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      PRIVATE_API_TOKEN: 'do-not-leak',
    };

    const isolated = buildIsolatedRuntimeEnv({ contextMode: 'warm' }, 'ephemeral-token', dangerousEnv);

    expect(isolated.PATH).toBe('/usr/bin:/bin');
    expect(isolated.HOME).toBe('/tmp/fake-home');
    expect(isolated.TMPDIR).toBe('/tmp');
    expect(isolated.TZ).toBe('UTC');
    expect(isolated.MOSETTA_RT_CONTROL_TOKEN).toBe('ephemeral-token');
    expect(isolated.MOSETTA_RT_CONTEXT_MODE).toBe('warm');

    const allowedKeys = new Set<string>([
      ...RUNTIME_ENV_WHITELIST,
      'MOSETTA_RT_CONTROL_TOKEN',
      'MOSETTA_RT_CONTEXT_MODE',
    ]);
    for (const key of Object.keys(isolated)) {
      expect(allowedKeys.has(key)).toBe(true);
    }

    expect(isolated.BACKUP_S3_ENDPOINT).toBeUndefined();
    expect(isolated.BACKUP_ENCRYPTION_KEY).toBeUndefined();
    expect(isolated.S3_SECRET_ACCESS_KEY).toBeUndefined();
    expect(isolated.MOSETTA_RT_PRJ_CPU_MS).toBeUndefined();
    expect(isolated.MOSETTA_RT_PROJECT_CONTEXT_POLICY).toBeUndefined();
    expect(isolated.MOSETTA_CLUSTER_TOKEN).toBeUndefined();
    expect(isolated.HTTP_PROXY).toBeUndefined();
    expect(isolated.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(isolated.PRIVATE_API_TOKEN).toBeUndefined();
  });

  it('fails loudly when an explicit binary path or MOSETTA_RT_BIN is missing instead of falling back', () => {
    const dir = makeTempDir('mosetta-pm0186-bin-');
    const missingPath = path.join(dir, 'does-not-exist-mosetta-rt');

    expect(() => resolveNativeRuntimeBinary(missingPath, {})).toThrow(/Explicit mosetta-rt binary path/);
    expect(() => resolveNativeRuntimeBinary('', {})).toThrow(/Explicit mosetta-rt binary path/);
    expect(() => resolveNativeRuntimeBinary(dir, {})).toThrow(/Explicit mosetta-rt binary path/);
    expect(() => resolveNativeRuntimeBinary(undefined, { MOSETTA_RT_BIN: missingPath })).toThrow(/MOSETTA_RT_BIN/);

    const validFile = path.join(dir, 'fake-rt');
    fs.writeFileSync(validFile, 'fake-binary-bytes', 'utf8');
    expect(resolveNativeRuntimeBinary(validFile, {})).toBe(path.resolve(validFile));

    expect(normalizeSystemThreads(undefined, 4)).toBe('auto');
    expect(normalizeSystemThreads('auto', 4)).toBe('auto');
    expect(normalizeSystemThreads('dynamic', 4)).toBe('dynamic');
    expect(normalizeSystemThreads('2', 4)).toBe(2);
    expect(normalizeSystemThreads(1, 2)).toBe(1);
    expect(() => normalizeSystemThreads(0, 4)).toThrow(/systemThreads/);
    expect(() => normalizeSystemThreads(4, 4)).toThrow(/systemThreads/);
    expect(() => normalizeSystemThreads('1.5', 4)).toThrow(/systemThreads/);
    expect(() => normalizeSystemThreads('bogus', 4)).toThrow(/systemThreads/);
  });

  it('computes binary sha256 without exposing paths and strips storage.root from health snapshots', async () => {
    const dir = makeTempDir('mosetta-pm0186-sha-');
    const fakeBin = path.join(dir, 'mosetta-rt-dummy');
    const payload = Buffer.from('mosetta-rt-test-payload-v1', 'utf8');
    fs.writeFileSync(fakeBin, payload);

    const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
    const identity = await identifyRuntimeBinary(fakeBin);
    expect(identity).toEqual({ sha256: expectedSha, sizeBytes: payload.byteLength });
    expect('path' in identity).toBe(false);
    expect(JSON.stringify(identity)).not.toContain(dir);

    const sanitized = sanitizeHealthSnapshot({
      ok: true,
      ready: true,
      version: '0.1.0',
      role: 'primary',
      dataDir: '/secret/local/dataDir',
      storage: { ready: true, root: '/secret/local/storage/root' },
      sql: { open_dbs: 5, total_reads: 100, path: '/secret/db.sqlite' },
      orchestrator: { cold_starts: 3, warm_modules: 2 },
      engine: { engine_name: 'v8', context_cache_misses: 3 },
      js_sources: { index_entries: 1, indexed_bytes: 1024 },
    });
    const text = JSON.stringify(sanitized);
    expect(text).not.toContain('/secret/');
    expect(sanitized.storage).toEqual({ ready: true });
    expect(sanitized.sql).toEqual({ open_dbs: 5, total_reads: 100 });
    expect(sanitized.engine).toEqual({ engine_name: 'v8', context_cache_misses: 3 });
  });
});

describe('PM-0186 workload planner determinism and invariants', () => {
  it('produces byte-identical 5-phase plans for identical seeds across 10, 1000, and 10000 profiles', () => {
    for (const profileKey of ['10', '1000', '10000'] as const) {
      const preset = RARE_PROJECT_PROFILES[profileKey];
      const a = buildWorkloadPlan({ ...preset, baseRps: 50, phaseDurationMs: 1000, seed: 424242, trial: 1 });
      const b = buildWorkloadPlan({ ...preset, baseRps: 50, phaseDurationMs: 1000, seed: 424242, trial: 1 });
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
      expect(a.phases.map((p: { name: string }) => p.name)).toEqual([...STANDARD_PHASES]);
    }

    const planSeedA = buildWorkloadPlan({ projectCount: 1000, baseRps: 50, phaseDurationMs: 1000, seed: 101 });
    const planSeedB = buildWorkloadPlan({ projectCount: 1000, baseRps: 50, phaseDurationMs: 1000, seed: 202 });
    expect(planSeedA.phases[1].requests.map((r: { projectIndex: number }) => r.projectIndex))
      .not.toEqual(planSeedB.phases[1].requests.map((r: { projectIndex: number }) => r.projectIndex));
  });

  it('keeps total aggregate traffic comparable across 10, 1000, and 10000 registered projects', () => {
    const shared = {
      seed: 20261228,
      baseRps: 80,
      phaseDurationMs: 1000,
      peakMultiplier: 2.5,
      cooldownMultiplier: 0.5,
      sqlRatio: 0.25,
      rolloutCount: 10,
    };
    const plans = [10, 1000, 10000].map((projectCount) => buildWorkloadPlan({ ...shared, projectCount }));

    for (let phaseIdx = 0; phaseIdx < STANDARD_PHASES.length; phaseIdx += 1) {
      const p10 = plans[0].phases[phaseIdx];
      const p1000 = plans[1].phases[phaseIdx];
      const p10000 = plans[2].phases[phaseIdx];

      expect(p1000.requests.length).toBe(p10.requests.length);
      expect(p10000.requests.length).toBe(p10.requests.length);
      expect(p1000.targetRps).toBe(p10.targetRps);
      expect(p10000.targetRps).toBe(p10.targetRps);
      expect(p1000.requests.map((r: { offsetMs: number }) => r.offsetMs))
        .toEqual(p10.requests.map((r: { offsetMs: number }) => r.offsetMs));
      expect(p10000.requests.map((r: { route: string }) => r.route))
        .toEqual(p10.requests.map((r: { route: string }) => r.route));
    }

    expect(plans[2].phases[0].uniqueProjectsPlanned).toBe(10);
    expect(Math.max(...plans[2].phases[0].requests.map((r: { projectIndex: number }) => r.projectIndex))).toBe(9);
    expect(plans[2].phases[1].uniqueProjectsPlanned).toBe(plans[2].phases[1].requests.length);
    expect(plans[2].phases[2].rolloutTargets.some((idx: number) => idx < 10)).toBe(true);
    expect(plans[2].phases[2].rolloutTargets.some((idx: number) => idx >= 10)).toBe(true);
    expect(plans[2].phases[3].requests.length).toBe(200);
    expect(plans[2].phases[4].requests.length).toBe(40);
  });

  it('rejects invalid configuration bounds and generates valid versioned worker sources', () => {
    expect(() => resolveWorkloadConfig({ projectCount: 0 })).toThrow(/projectCount/);
    expect(() => resolveWorkloadConfig({ baseRps: -1 })).toThrow(/baseRps/);
    expect(() => resolveWorkloadConfig({ sqlMode: 'invalid' })).toThrow(/sqlMode/);
    expect(() => resolveWorkloadConfig({ moduleMode: 'invalid' })).toThrow(/moduleMode/);

    const v1 = buildSyntheticWorkerModules(1, 'read');
    const v2 = buildSyntheticWorkerModules(2, 'read-write');
    expect(v1.modules['version.mjs']).toContain('MODULE_VERSION = 1');
    expect(v2.modules['version.mjs']).toContain('MODULE_VERSION = 2');
    expect(v1.modules['index.mjs']).toContain('SELECT ? AS project_id');
    expect(v2.modules['index.mjs']).toContain('pm0186_hits');
  });
});

describe('PM-0186 metrics, dropped/late/zero-load validation, cleanup, and report CLI', () => {
  it('parses ps CPU/RSS, lsof descriptors, and Linux /proc metrics accurately', () => {
    expect(parsePsCpuTimeMs('0:01.23')).toBe(1230);
    expect(parsePsCpuTimeMs('01:02:03')).toBe(3723000);
    expect(parsePsCpuTimeMs('1-02:03:04.50')).toBe(93784500);
    expect(parsePsOutput('  24576   0:12.34 \n')).toEqual({ rssKiB: 24576, cpuMs: 12340 });

    const lsofSample = ['p1234', 'fcwd', 'ftxt', 'frtd', 'f0', 'f1', 'f2', 'f15', 'f104'].join('\n');
    expect(parseLsofFdCount(lsofSample)).toBe(5);

    expect(parseProcStatusRssKiB('Name:\tmosetta-rt\nVmRSS:\t  65536 kB\nThreads:\t8\n')).toBe(65536);
    const procStat = '1234 (mosetta rt (v8)) S 1 1234 1234 0 -1 4194304 100 0 0 0 125 75 0 0 20 0 4 0 100 0 0';
    expect(parseProcStatCpuMs(procStat, 100)).toBe(2000);

    expect(computePercentileMs([], 95)).toBeNull();
    expect(computePercentileMs([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 100000], 95)).toBe(100);
    expect(computePercentileMs([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 100000], 50)).toBe(5);
  });

  it('accurately counts dropped and late requests against sent total and rejects zero-load or all-failed runs', () => {
    const summary = summarizePhaseRecord(buildSyntheticPhaseRecord());
    expect(summary.binarySha256).toBe(FAKE_SHA256);
    expect(summary.sent).toBe(10);
    expect(summary.ok).toBe(5);
    expect(summary.failed).toBe(5);
    expect(summary.withinSlo).toBe(4);
    expect(summary.lateResponses).toBe(1);
    expect(summary.lateAfterDispatch).toBeNull();
    // 4 within SLO out of 10 scheduled (not out of 5 ok!) so drops cannot inflate on-time %
    expect(summary.onTimePct).toBe(40);
    expect(summary.maxScheduleLagMs).toBe(4.5);
    expect(summary.validLoad).toBe(true);
    expect(summary.p50Ms).toBe(18);
    expect(summary.p95Ms).toBe(160);
    expect(summary.p99Ms).toBe(160);
    expect(summary.coldResponses).toBe(2);
    expect(summary.coldStartP95Ms).toBe(24);
    expect(summary.rssPeakMiB).toBe(140);
    expect(summary.cpuMs).toBe(900);
    expect(summary.fdsPeak).toBe(112);
    expect(summary.openDbsEnd).toBe(64);
    expect(summary.orchestratorColdStarts).toBe(85);
    expect(summary.contextCacheMisses).toBe(85);
    expect(summary.admissionQueueWaitUs).toBe(1200);
    expect(summary.v8QueueWaitUs).toBe(2000);
    expect(summary.sqlQueueWaitUs).toBe(800);
    expect(summary.http429).toBe(1);
    expect(summary.http503).toBe(1);
    expect(summary.staleVersionErrors).toBe(1);
    expect(summary.clientDrops).toBe(1);
    expect(summary.transportErrors).toBe(1);
    expect(summary.engineErrors).toBe(1);
    expect(summary.sysInvocations).toBe(0);

    expect(() => assertPhaseLoadValid(summary, { requireZeroFailures: true })).toThrow(/failed 5\/10/);

    const zeroLoad = summarizePhaseRecord(buildSyntheticPhaseRecord({ samples: [] }));
    expect(zeroLoad.validLoad).toBe(false);
    expect(() => assertPhaseLoadValid(zeroLoad)).toThrow(/zero scheduled requests/);

    const allFailed = summarizePhaseRecord(buildSyntheticPhaseRecord({
      samples: [
        ['render', 0, 500, 0, 0, 0, 5000, 5000, 'http_500'],
        ['render', 1, 0, 0, 0, 0, 5000, 5000, 'client_drop'],
      ],
    }));
    expect(allFailed.validLoad).toBe(false);
    expect(() => assertPhaseLoadValid(allFailed)).toThrow(/zero successful responses/);
  });

  it('preserves end-to-end misses when measuring latency after dispatch', () => {
    const samples = [
      ['render', 1, 200, 1, 0, 1, 160000, 155000, '', 0, 10000],
      ['data', 2, 200, 1, 0, 1, 100001, 99000, '', 1000, 0],
      ['data', 3, 200, 1, 0, 1, 100000, 99000, '', 2000, -500],
      ['data', 4, 0, 0, 0, 0, 200000, 200000, 'client_drop', 3000, 200000],
    ];
    const summary = summarizePhaseRecord(buildSyntheticPhaseRecord({ samples }));
    expect(summary.lateResponses).toBe(2);
    expect(summary.lateAfterDispatch).toBe(1);
    expect(formatCsvReport([summary]).split('\n')[1].split(',').at(-1)).toBe('1');
    const comparisons = buildProfileComparison([summary]);
    expect(comparisons[0].entries[0].lateAfterDispatch).toBe(1);
    expect(formatMarkdownReport([summary], comparisons)).toContain('Late after dispatch');
    expect(summary.failed).toBe(1);
    samples.push(samples[0].slice(0, 9));
    expect(summarizePhaseRecord(buildSyntheticPhaseRecord({ samples })).lateAfterDispatch).toBeNull();
  });

  it('cleans up temporary workspace on startup crash and on all-failed run errors', async () => {
    if (process.platform === 'win32') return;
    const dir = makeTempDir('mosetta-pm0186-cleanup-');
    const tempRoot = path.join(dir, 'isolated-tmp');
    fs.mkdirSync(tempRoot, { recursive: true });

    // Case 1: binary exits immediately before announcing ready
    const crashBin = path.join(dir, 'crash-rt.sh');
    fs.writeFileSync(crashBin, '#!/bin/sh\necho "fatal boot error" >&2\nexit 1\n', { mode: 0o755 });
    await expect(runRareProjectsBenchmark({
      binaryPath: crashBin,
      tempRoot,
      projectCount: 10,
      baseRps: 10,
      phaseDurationMs: 100,
    })).rejects.toThrow(/exited before ready/);
    expect(fs.readdirSync(tempRoot)).toEqual([]);

    // Case 2: fake runtime announces ready, health works, but every project request fails (500)
    const failingServerBin = path.join(dir, 'fail-500-rt.mjs');
    const fakeScript = [
      `#!${process.execPath}`,
      'import http from "node:http";',
      'const pub = http.createServer((_req, res) => { res.statusCode = 500; res.end("boom"); });',
      'const intl = http.createServer((req, res) => {',
      '  res.setHeader("content-type", "application/json");',
      '  if (req.url === "/__mosetta_vps_health__") {',
      '    res.end(JSON.stringify({ ok: true, version: "0.0.0-fake", sql: { open_dbs: 0 }, orchestrator: { cold_starts: 0, sys_total: 0 }, engine: { context_cache_misses: 0 } }));',
      '    return;',
      '  }',
      '  if (req.url === "/__mosetta_rt_control__/shutdown") {',
      '    res.end(JSON.stringify({ ok: true }));',
      '    setImmediate(() => { pub.close(); intl.close(); process.exit(0); });',
      '    return;',
      '  }',
      '  res.statusCode = 404; res.end("{}");',
      '});',
      'await new Promise((r) => pub.listen(0, "127.0.0.1", r));',
      'await new Promise((r) => intl.listen(0, "127.0.0.1", r));',
      'console.log(JSON.stringify({ event: "ready", pid: process.pid, httpAddr: "127.0.0.1:" + pub.address().port, internalAddr: "127.0.0.1:" + intl.address().port, engine: "fake" }));',
      '',
    ].join('\n');
    fs.writeFileSync(failingServerBin, fakeScript, { mode: 0o755 });

    await expect(runRareProjectsBenchmark({
      binaryPath: failingServerBin,
      tempRoot,
      projectCount: 10,
      baseRps: 20,
      phaseDurationMs: 100,
    })).rejects.toThrow(/zero successful responses/);
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  });

  it('builds cross-profile 10/1000/10000 comparisons and renders CSV, Markdown, and JSON via CLI', async () => {
    const dir = makeTempDir('mosetta-pm0186-report-');
    const ndjsonPath = path.join(dir, 'matrix.ndjson');
    const records = [
      buildSyntheticPhaseRecord({
        profile: '10',
        projectCount: 10,
        usageStart: { rssKiB: 81920, cpuMs: 100, descriptors: 50, descriptorSource: 'lsof' },
        usageSamples: [],
        usageEnd: { rssKiB: 81920, cpuMs: 250, descriptors: 52, descriptorSource: 'lsof' },
        samples: [
          ['render', 0, 200, 1, 0, 1, 4000, 3000, ''],
          ['data', 1, 200, 1, 0, 1, 5000, 4000, ''],
        ],
      }),
      buildSyntheticPhaseRecord({
        profile: '1000',
        projectCount: 1000,
        usageStart: { rssKiB: 102400, cpuMs: 100, descriptors: 80, descriptorSource: 'lsof' },
        usageSamples: [],
        usageEnd: { rssKiB: 122880, cpuMs: 600, descriptors: 96, descriptorSource: 'lsof' },
        samples: [
          ['render', 100, 200, 1, 1, 1, 12000, 10000, ''],
          ['data', 200, 200, 1, 1, 1, 15000, 12000, ''],
        ],
      }),
      buildSyntheticPhaseRecord({
        profile: '10000',
        projectCount: 10000,
        usageStart: { rssKiB: 204800, cpuMs: 100, descriptors: 120, descriptorSource: 'lsof' },
        usageSamples: [],
        usageEnd: { rssKiB: 266240, cpuMs: 1100, descriptors: 160, descriptorSource: 'lsof' },
        samples: [
          ['render', 5000, 200, 1, 1, 1, 20000, 16000, ''],
          ['data', 9000, 200, 1, 1, 1, 25000, 20000, ''],
        ],
      }),
    ];
    fs.writeFileSync(ndjsonPath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

    const summaries = records.map((r) => summarizePhaseRecord(r));
    const comparisons = buildProfileComparison(summaries);
    expect(comparisons).toHaveLength(1);
    expect(comparisons[0].baselineProjectCount).toBe(10);
    expect(comparisons[0].entries.map((e: { projectCount: number }) => e.projectCount)).toEqual([10, 1000, 10000]);
    expect(comparisons[0].entries[2].rssDeltaVsBaselineMiB).toBe(180);
    expect(comparisons[0].entries[2].p95RatioVsBaseline).toBe(5);

    const csv = formatCsvReport(summaries);
    expect(csv.split('\n')[0]).toBe(CSV_COLUMNS.join(','));
    expect(csv).toContain(FAKE_SHA256);
    const md = formatMarkdownReport(summaries, comparisons);
    expect(md).toContain(FAKE_SHA256);
    expect(md).toContain('Cross-Profile Comparison by Phase');
    const jsonParsed = JSON.parse(formatJsonReport(summaries, comparisons));
    expect(jsonParsed.binarySha256s).toEqual([FAKE_SHA256]);
    expect(jsonParsed.phases).toHaveLength(3);

    const streamedOut = path.join(dir, 'phases.csv');
    const streamed = await generateReportFromFiles({
      files: [ndjsonPath],
      format: 'csv',
      phases: true,
      outPath: streamedOut,
    });
    expect(streamed.count).toBe(3);
    expect(fs.readFileSync(streamedOut, 'utf8').trim().split('\n')).toHaveLength(4);

    const cliMd = execFileSync(process.execPath, [REPORT_CLI, '--format', 'md', ndjsonPath], {
      encoding: 'utf8',
    });
    expect(cliMd).toContain('| 10000 |');
    expect(cliMd).toContain(FAKE_SHA256);
  });
});

describe.skipIf(!NATIVE_BIN)('PM-0186 short real native smoke (10 projects, zero sys)', () => {
  it('runs all 5 phases against real mosetta-rt with sha256 identity, zero path leaks, and clean teardown', async () => {
    const dir = makeTempDir('mosetta-pm0186-smoke-');
    const tempRoot = path.join(dir, 'rt-tmp');
    const ndjsonPath = path.join(dir, 'smoke10.ndjson');

    const result = await runRareProjectsBenchmark({
      binaryPath: NATIVE_BIN!,
      tempRoot,
      profile: '10',
      projectCount: 10,
      seed: 20261228,
      trial: 0,
      baseRps: 40,
      phaseDurationMs: 250,
      peakMultiplier: 2,
      cooldownMultiplier: 0.5,
      cooldownPauseMs: 50,
      sqlMode: 'read',
      sqlRatio: 0.25,
      moduleMode: 'per-project',
      rolloutCount: 4,
      workers: 2,
      maxInFlight: 32,
      syncMode: 'normal',
      requireZeroFailures: true,
      outPath: ndjsonPath,
    });

    expect(fs.readdirSync(tempRoot)).toEqual([]);
    expect(result.setup.engine).toBe('v8');
    expect(result.binary.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.binary.sizeBytes).toBeGreaterThan(0);
    expect(result.summaries.map((s: { phase: string }) => s.phase)).toEqual([...STANDARD_PHASES]);

    const ndjsonRaw = fs.readFileSync(ndjsonPath, 'utf8');
    const ndjsonLines = ndjsonRaw.trim().split('\n');
    expect(ndjsonLines).toHaveLength(STANDARD_PHASES.length);
    for (const line of ndjsonLines) {
      const row = JSON.parse(line) as { systemThreads: string; samples: number[][]; maxScheduleLagMs: number };
      expect(row.systemThreads).toBe('auto');
      expect(Math.max(0, ...row.samples.map(s => s[10])) / 1000).toBe(row.maxScheduleLagMs);
      expect(row.samples.every(s => s[9] >= 0 && s[6] >= Math.max(0, s[10]))).toBe(true);
    }
    expect(ndjsonRaw).toContain(result.binary.sha256);
    expect(ndjsonRaw).not.toContain(NATIVE_BIN!);
    expect(ndjsonRaw).not.toContain(tempRoot);
    expect(ndjsonRaw).not.toContain('mosetta-pm0186-');

    const replay = await replayFiles([ndjsonPath], {
      projectConcurrency: { fixed: 64, min: 16, max: 96, step: 4 },
      cacheContextsPerThread: { fixed: 32, min: 16, max: 64, step: 4 },
      rssLimitMiB: 256,
    });
    expect(replay.aggregates.windows).toBe(STANDARD_PHASES.length);
    expect(replay.aggregates.restartsDetected).toBe(0);

    for (const summary of result.summaries) {
      expect(summary.binarySha256).toBe(result.binary.sha256);
      expect(summary.validLoad).toBe(true);
      expect(summary.sent).toBeGreaterThan(0);
      expect(summary.ok).toBe(summary.sent);
      expect(summary.failed).toBe(0);
      expect(summary.clientDrops).toBe(0);
      expect(summary.staleVersionErrors).toBe(0);
      expect(summary.mismatchErrors).toBe(0);
      expect(summary.sysInvocations).toBe(0);
      expect(summary.okPerSec).toBeGreaterThan(0);
      expect(summary.onTimePct).toBeGreaterThan(0);
      expect(summary.p95Ms).not.toBeNull();
      expect(summary.p95Ms).toBeGreaterThan(0);
      expect(summary.p99Ms).toBeGreaterThanOrEqual(summary.p95Ms!);
      expect(summary.rssPeakMiB).toBeGreaterThan(0);
      expect(summary.cpuMs).not.toBeNull();
      if (process.platform === 'linux' || process.platform === 'darwin') {
        expect(summary.fdsPeak).toBeGreaterThan(0);
      }
    }

    const totalColdMisses = result.summaries.reduce(
      (sum: number, s: { contextCacheMisses: number | null }) => sum + (s.contextCacheMisses ?? 0),
      0,
    );
    const totalOrchColdStarts = result.summaries.reduce(
      (sum: number, s: { orchestratorColdStarts: number | null }) => sum + (s.orchestratorColdStarts ?? 0),
      0,
    );
    expect(totalColdMisses).toBeGreaterThan(0);
    expect(totalOrchColdStarts).toBeGreaterThan(0);

    const rolloutPhase = result.summaries.find((s: { phase: string }) => s.phase === 'version-rollout');
    expect(rolloutPhase).toBeDefined();
    expect(rolloutPhase!.rolloutTargets).toBe(4);
    expect(rolloutPhase!.rolloutSucceeded).toBe(4);
    expect(rolloutPhase!.rolloutFailed).toBe(0);

    const totalV2 = result.summaries.reduce(
      (sum: number, s: { v2Responses: number }) => sum + s.v2Responses,
      0,
    );
    expect(totalV2).toBeGreaterThan(0);

    const finalPhase = result.summaries.at(-1);
    expect(finalPhase).toBeDefined();
    expect(finalPhase!.openDbsEnd).toBeGreaterThanOrEqual(1);

    for (const format of ['csv', 'md', 'json'] as const) {
      const report = await generateReportFromFiles({ files: [ndjsonPath], format });
      expect(report.count).toBe(5);
      expect(report.output).toContain(result.binary.sha256);
      expect(report.output).not.toContain(NATIVE_BIN!);
      expect(report.output).not.toContain(tempRoot);
    }
  }, 30000);
});
