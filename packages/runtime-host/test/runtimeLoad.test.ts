import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { IProbe } from './runtimeLoad';
import { runRuntimeLoad } from './runtimeLoad';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPORT_SCRIPT = path.resolve(THIS_DIR, '..', 'scripts', 'reportRuntimeLoad.mjs');

const ENV_KEYS = [
  'MOSETTA_BENCH_RPS',
  'MOSETTA_BENCH_MS',
  'MOSETTA_BENCH_TRIAL',
  'MOSETTA_BENCH_PROFILE',
  'MOSETTA_BENCH_CONTINUE_ON_ERROR',
  'MOSETTA_BENCH_SSO',
  'MOSETTA_BENCH_SPLIT',
  'MOSETTA_RT_SYSTEM_THREADS',
  'MOSETTA_RT_CONTEXT_MODE',
  'MOSETTA_RT_PROJECT_CONTEXT_POLICY',
] as const;

const savedEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];

function setBenchEnv(overrides: Record<string, string | undefined>): void {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function makeTempFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-rtload-test-'));
  tempDirs.push(dir);
  return path.join(dir, name);
}

function validResponse(host: string, reqPath: string): { status: number; text: string; ttfb: number } {
  const name = host.split('.')[0];
  if (reqPath === '/workbench') return { status: 302, text: '', ttfb: 0.5 };
  if (reqPath === '/.well-known/jwks.json') return { status: 200, text: '{"keys":[{"kid":"rt-real-e2e-k1"}]}', ttfb: 0.5 };
  if (reqPath === '/.well-known/oauth-protected-resource') {
    return { status: 200, text: '{"authorization_servers":["https://auth.mosetta.link"]}', ttfb: 0.5 };
  }
  if (reqPath === '/') return { status: 200, text: '<h1>' + name + '</h1>', ttfb: 0.5 };
  return { status: 200, text: JSON.stringify({ title: name }), ttfb: 0.5 };
}

function fakeHealth(invocations: number) {
  return {
    orchestrator: { queue_wait_us_total: invocations * 10 },
    engine: {
      queue_wait_us: invocations * 5,
      idle_while_queued_us: 0,
      peak_queued_invocations: 2,
      context_cache_misses: 10,
      code_cache_hits: 0,
      code_cache_bytes: 0,
      wasm_cache_hits: 0,
      wasm_cache_wire_bytes: 0,
      wasm_cache_evictions: 0,
    },
    sql: { scoped_queue_wait_us: 0, scoped_statements_us: invocations * 2, scoped_cancellations: 0 },
  };
}

interface IPhaseRow {
  readonly at: number;
  readonly kind: string;
  readonly active: number;
  readonly trial: number;
  readonly duration: number;
  readonly samples: Array<[string, number, number, number, number, number, number, number]>;
  readonly generator: {
    readonly lagP95Us: number;
    readonly lagMaxUs: number;
    readonly peakPending: number;
    readonly localDrops: number;
    readonly httpFailures: number;
    readonly transportErrors: number;
  };
}

function readPhaseRows(file: string): IPhaseRow[] {
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((line) => JSON.parse(line) as IPhaseRow);
}

afterEach(() => {
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('runtimeLoad opt-in continue-on-error and generator telemetry', () => {
  it('continues to the next round after 429 when MOSETTA_BENCH_CONTINUE_ON_ERROR=1, keeps 429 in NDJSON, and still fails overall', async () => {
    setBenchEnv({
      MOSETTA_BENCH_PROFILE: 'render',
      MOSETTA_BENCH_RPS: '20',
      MOSETTA_BENCH_MS: '100',
      MOSETTA_BENCH_TRIAL: '0',
      MOSETTA_BENCH_CONTINUE_ON_ERROR: '1',
    });
    const outFile = makeTempFile('continue-429.ndjson');
    const seenRounds: number[] = [];
    let calls = 0;
    let currentRound = 0;
    let loadCallsInRound0 = 0;
    let healthCount = 0;

    const probe: IProbe = {
      pid: process.pid,
      health: () => {
        healthCount++;
        return Promise.resolve(fakeHealth(calls));
      },
      fetch: (host, reqPath) => {
        calls++;
        // Warmup runs 30 sequential calls before the first health() snapshot of each round.
        const inRound0Load = currentRound === 0 && healthCount > 0;
        if (inRound0Load) {
          loadCallsInRound0++;
          if (loadCallsInRound0 <= 2) {
            return Promise.resolve({ status: 429, text: 'secret-429-body-must-not-appear', ttfb: 1.2 });
          }
        }
        return Promise.resolve(validResponse(host, reqPath));
      },
    };

    await expect(
      runRuntimeLoad(probe, outFile, 2, (round) => {
        currentRound = round;
        seenRounds.push(round);
        return Promise.resolve();
      }),
    ).rejects.toThrow(/2 invalid load responses across 1 round\(s\)/);

    expect(seenRounds).toEqual([0, 1]);

    const rawText = fs.readFileSync(outFile, 'utf8');
    expect(rawText).not.toContain('secret-429-body-must-not-appear');
    expect(rawText).not.toContain('/workbench');
    expect(rawText).not.toContain('/api/server-action');

    const rows = readPhaseRows(outFile);
    expect(rows).toHaveLength(12);
    const round0Rows = rows.filter((r) => r.trial === 0);
    const round1Rows = rows.filter((r) => r.trial === 1);
    expect(round0Rows).toHaveLength(6);
    expect(round1Rows).toHaveLength(6);

    const firstPhase = round0Rows[0];
    const samples429 = firstPhase.samples.filter((s) => s[2] === 429 && s[3] === 0);
    expect(samples429).toHaveLength(2);
    expect(firstPhase.generator.httpFailures).toBe(2);
    expect(firstPhase.generator.localDrops).toBe(0);
    expect(firstPhase.generator.transportErrors).toBe(0);
    expect(firstPhase.generator.peakPending).toBeGreaterThanOrEqual(1);
    expect(firstPhase.generator.lagMaxUs).toBeGreaterThanOrEqual(firstPhase.generator.lagP95Us);

    for (const row of round1Rows) {
      expect(row.generator.httpFailures).toBe(0);
      expect(row.generator.localDrops).toBe(0);
      expect(row.generator.transportErrors).toBe(0);
      expect(row.samples.every((s) => s[3] === 1)).toBe(true);
    }

    // Existing reportRuntimeLoad.mjs must remain 100% compatible with the NDJSON rows.
    const csv = execFileSync(process.execPath, [REPORT_SCRIPT, '--phases', outFile], { encoding: 'utf8' });
    expect(csv.trim().split('\n')).toHaveLength(13);
  });

  it('uses each phase budget and leaves dispatch misses unknown for legacy samples', () => {
    const file = makeTempFile('dispatch.ndjson');
    const phase = (budget: number, sample: (number | string)[]) => ({
      system: 'auto', context: 'warm', trial: 1, duration: 1000,
      start: { cpuMs: 0, rssKiB: 10 }, finish: { cpuMs: 5, rssKiB: 10 },
      after: { engine: {}, sql: {}, orchestrator: {} }, slo: { sql: budget }, samples: [sample],
    });
    const report = () => {
      const [keys, values] = execFileSync(process.execPath, [REPORT_SCRIPT, file], { encoding: 'utf8' }).split('\n');
      const cells = values.split(',');
      return Object.fromEntries(keys.split(',').map((key, i) => [key, cells[i]]));
    };
    const sample = ['sql', 1, 200, 1, 80000, 70000, 0, -500];
    const rows = [phase(80, sample), phase(50, sample), phase(50, [...sample.slice(0, 7), 30000])];
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
    expect(report()).toMatchObject({ lateAfterDispatch: '1', onTimePerSec: '0.333' });
    fs.appendFileSync(file, '\n' + JSON.stringify(phase(80, sample.slice(0, 6))));
    expect(report().lateAfterDispatch).toBe('');
  });

  it('keeps default mode stopping at the end of the first bad round when MOSETTA_BENCH_CONTINUE_ON_ERROR is unset', async () => {
    setBenchEnv({
      MOSETTA_BENCH_PROFILE: 'render',
      MOSETTA_BENCH_RPS: '20',
      MOSETTA_BENCH_MS: '100',
      MOSETTA_BENCH_TRIAL: '0',
    });
    const outFile = makeTempFile('default-stop.ndjson');
    const seenRounds: number[] = [];
    let healthCount = 0;
    let loadCalls = 0;

    const probe: IProbe = {
      pid: process.pid,
      health: () => {
        healthCount++;
        return Promise.resolve(fakeHealth(loadCalls));
      },
      fetch: (host, reqPath) => {
        if (healthCount > 0) {
          loadCalls++;
          if (loadCalls === 1) return Promise.resolve({ status: 429, text: 'busy', ttfb: 1 });
        }
        return Promise.resolve(validResponse(host, reqPath));
      },
    };

    await expect(
      runRuntimeLoad(probe, outFile, 2, (round) => {
        seenRounds.push(round);
        return Promise.resolve();
      }),
    ).rejects.toThrow(/1 invalid load responses/);

    expect(seenRounds).toEqual([0]);
    expect(readPhaseRows(outFile)).toHaveLength(6);
  });

  it('never ignores warmup, auth refresh, or health measurement failures even with MOSETTA_BENCH_CONTINUE_ON_ERROR=1', async () => {
    setBenchEnv({
      MOSETTA_BENCH_PROFILE: 'render',
      MOSETTA_BENCH_RPS: '20',
      MOSETTA_BENCH_MS: '100',
      MOSETTA_BENCH_CONTINUE_ON_ERROR: '1',
    });

    // 1. Warmup failure aborts immediately without writing any phase rows
    const warmupFile = makeTempFile('warmup-fail.ndjson');
    const warmupProbe: IProbe = {
      pid: process.pid,
      health: () => Promise.resolve(fakeHealth(0)),
      fetch: () => Promise.resolve({ status: 500, text: 'broken', ttfb: 1 }),
    };
    await expect(runRuntimeLoad(warmupProbe, warmupFile, 2)).rejects.toThrow(/Warmup failed/);
    expect(fs.existsSync(warmupFile)).toBe(false);

    // 2. Auth / beforeRound hook failure aborts immediately without running next round
    const authFile = makeTempFile('auth-fail.ndjson');
    const okProbe: IProbe = {
      pid: process.pid,
      health: () => Promise.resolve(fakeHealth(0)),
      fetch: (host, reqPath) => Promise.resolve(validResponse(host, reqPath)),
    };
    await expect(
      runRuntimeLoad(okProbe, authFile, 3, (round) => {
        if (round === 1) return Promise.reject(new Error('SSO login failed'));
        return Promise.resolve();
      }),
    ).rejects.toThrow(/SSO login failed/);
    expect(readPhaseRows(authFile)).toHaveLength(6);

    // 3. Measurement / health failure aborts immediately
    const healthFile = makeTempFile('health-fail.ndjson');
    const badHealthProbe: IProbe = {
      pid: process.pid,
      health: () => Promise.reject(new Error('health endpoint unavailable')),
      fetch: (host, reqPath) => Promise.resolve(validResponse(host, reqPath)),
    };
    await expect(runRuntimeLoad(badHealthProbe, healthFile, 2)).rejects.toThrow(/health endpoint unavailable/);
    expect(fs.existsSync(healthFile)).toBe(false);
  });

  it('separately accounts for local drops, HTTP failures, transport errors, generator lag p95/max, and peakPending', async () => {
    setBenchEnv({
      MOSETTA_BENCH_PROFILE: 'render',
      MOSETTA_BENCH_RPS: '2000',
      MOSETTA_BENCH_MS: '100',
      MOSETTA_BENCH_TRIAL: '0',
      MOSETTA_BENCH_CONTINUE_ON_ERROR: '1',
    });
    const outFile = makeTempFile('drops-vs-http.ndjson');
    let healthCount = 0;
    let phase0Calls = 0;

    const probe: IProbe = {
      pid: process.pid,
      health: () => {
        healthCount++;
        return Promise.resolve(fakeHealth(phase0Calls));
      },
      fetch: async (host, reqPath) => {
        // Only saturate the very first phase (active=1, before healthCount reaches 2)
        if (healthCount === 1) {
          phase0Calls++;
          const seq = phase0Calls;
          await delay(65);
          if (seq === 1) return { status: 429, text: 'rate-limit-body', ttfb: 65 };
          if (seq === 2) throw new Error('socket-hangup-secret');
        }
        return validResponse(host, reqPath);
      },
    };

    await expect(runRuntimeLoad(probe, outFile, 1)).rejects.toThrow(/invalid load responses across 1 round\(s\)/);

    const rawText = fs.readFileSync(outFile, 'utf8');
    expect(rawText).not.toContain('rate-limit-body');
    expect(rawText).not.toContain('socket-hangup-secret');

    const rows = readPhaseRows(outFile);
    expect(rows).toHaveLength(6);
    const saturated = rows[0];
    expect(saturated.active).toBe(1);
    expect(saturated.generator.peakPending).toBe(96);
    expect(saturated.generator.localDrops).toBeGreaterThan(0);
    expect(saturated.generator.httpFailures).toBe(1);
    expect(saturated.generator.transportErrors).toBe(1);
    expect(saturated.generator.lagP95Us).toBeGreaterThanOrEqual(0);
    expect(saturated.generator.lagMaxUs).toBeGreaterThanOrEqual(saturated.generator.lagP95Us);

    for (const row of rows) {
      expect(Math.max(0, ...row.samples.map(s => s[7]))).toBe(row.generator.lagMaxUs);
      for (const sample of row.samples) {
        expect(sample[6]).toBeGreaterThanOrEqual(0);
        expect(sample[4]).toBeGreaterThanOrEqual(Math.max(0, sample[7]));
      }
    }
    const failedSamples = saturated.samples.filter((s) => s[3] === 0);
    expect(failedSamples.length).toBe(
      saturated.generator.localDrops + saturated.generator.httpFailures + saturated.generator.transportErrors,
    );
    expect(saturated.samples.filter((s) => s[2] === 429 && s[3] === 0)).toHaveLength(1);
  });
});
