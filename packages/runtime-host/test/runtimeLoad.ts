import { execFileSync } from 'node:child_process';
import { appendFileSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export interface IProbe {
  readonly pid: number;
  readonly fetch: (host: string, path: string, post: boolean) => Promise<{
    readonly text: string;
    readonly status: number;
    readonly ttfb: number;
  }>;
  readonly health: () => Promise<unknown>;
}

const action = '/api/server-action/@mosetta/editor@1.0.0/articles/server/read';
const slo = { ssr: 150, sql: 100, auth: 75, api: 75, private: 100, neighbor: 100 };
type TRoute = keyof typeof slo;
const profiles: Record<string, readonly TRoute[]> = {
  render: ['ssr', 'ssr', 'ssr', 'private'],
  identity: ['api', 'auth', 'private', 'auth'],
  database: ['sql', 'sql', 'sql', 'auth'],
  mixed: ['ssr', 'sql', 'auth', 'ssr', 'private', 'api', 'sql'],
};

function usage(pid: number) {
  const [rss, time] = execFileSync('ps', ['-o', 'rss=,time=', '-p', String(pid)], { encoding: 'utf8' }).trim().split(/\s+/);
  const descriptors = process.platform === 'linux' ? readdirSync('/proc/' + pid + '/fd').length : null;
  return { descriptors, rssKiB: Number(rss), cpuMs: Math.round(time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) * 1000) };
}

async function check(probe: IProbe, route: TRoute, project: number) {
  const name = 'load' + project;
  const host = route === 'auth' || route === 'api' ? route : name;
  const url = {
    ssr: '/', sql: action, neighbor: action, private: '/workbench',
    auth: '/.well-known/jwks.json', api: '/.well-known/oauth-protected-resource',
  }[route];
  const res = await probe.fetch(host + '.mosetta.link', url, url === action);
  const expected = { ssr: '<h1>' + name + '</h1>', sql: '"' + name + '"', neighbor: '"' + name + '"',
    auth: 'rt-real-e2e-k1', api: 'https://auth.mosetta.link', private: '' }[route];
  const ok = res.status === (route === 'private' ? 302 : 200) && res.text.includes(expected);
  return { status: res.status, ttfb: res.ttfb, ok };
}

function percentileUs(values: Uint32Array, count: number, p: number): number {
  if (!count) return 0;
  const slice = values.subarray(0, count);
  slice.sort();
  return slice[Math.ceil(count * p / 100) - 1];
}

// Open-loop arrival times include any delay in the load generator. A saturated
// client records a drop rather than silently extending the interval or sampling
// only the requests the server completed quickly.
async function measureRuntimeRound(
  probe: IProbe,
  file: string,
  round: number,
  continueOnError: boolean,
): Promise<number> {
  const rate = Number(process.env.MOSETTA_BENCH_RPS || '400');
  const ms = Number(process.env.MOSETTA_BENCH_MS || '1000');
  const trial = Number(process.env.MOSETTA_BENCH_TRIAL || '0') + round;
  const profile = process.env.MOSETTA_BENCH_PROFILE;
  const system = process.env.MOSETTA_RT_SYSTEM_THREADS ?? 'auto';
  const globalMode = process.env.MOSETTA_RT_CONTEXT_MODE ?? 'warm';
  const projects = process.env.MOSETTA_RT_PROJECT_CONTEXT_POLICY === 'isolated' ? 'isolated'
    : process.env.MOSETTA_BENCH_SPLIT === '1' ? 'split' : 'reusable';
  const context = globalMode === 'warm' && projects !== 'reusable' ? 'warm-' + projects : globalMode;
  if (!(rate > 0 && rate <= 10000 && ms >= 100 && ms <= 60000)) throw new Error('Invalid workload');
  if (profile && !profiles[profile]) throw new Error('Unknown load profile');
  let failures = 0;
  for (let i = 0; i < 10; i++) {
    for (const route of ['ssr', 'sql', 'private'] as const) {
      const res = await check(probe, route, i);
      if (!res.ok) throw new Error('Warmup failed for ' + i + '/' + route + ' (' + res.status + ')');
    }
  }
  for (const [kind, routes] of Object.entries(profiles)) {
    if (profile && profile !== kind) continue;
    for (const active of [1, 2, 3, 4, 8, 10]) {
      const arrivals = Math.floor(rate * ms / 1000);
      const maxArrivals = arrivals + (active < 10 ? Math.ceil(ms / 50) : 0) + 4;
      // Append the planned offset and signed dispatch delay in microseconds.
      // Existing latency and TTFB include positive delay, as in older recordings.
      const samples: Array<[TRoute, number, number, number, number, number, number, number]> = [];
      const lagsUs = new Uint32Array(maxArrivals);
      let lagCount = 0;
      let lagMaxUs = 0;
      let peakPending = 0;
      let localDrops = 0;
      let httpFailures = 0;
      let transportErrors = 0;
      const pending = new Set<Promise<void>>();
      const before = await probe.health();
      const start = usage(probe.pid);
      const epoch = performance.now();
      const run = async (route: TRoute, id: number, sent: number, lag: number, plannedUs: number, delayUs: number) => {
        let result: Awaited<ReturnType<typeof check>> | null;
        try {
          result = await check(probe, route, id);
        } catch {
          result = null;
        }
        const latency = Math.round((performance.now() - sent + lag) * 1000);
        if (!result) {
          failures++;
          transportErrors++;
          samples.push([route, id, 0, 0, latency, Math.round(lag * 1000), plannedUs, delayUs]);
          return;
        }
        if (!result.ok) {
          failures++;
          httpFailures++;
        }
        samples.push([route, id, result.status, result.ok ? 1 : 0, latency, Math.round((lag + result.ttfb) * 1000), plannedUs, delayUs]);
      };
      let site = 0;
      let nextB = active < 10 ? 0 : Infinity;
      const submit = (route: TRoute, id: number, due: number) => {
        const sent = performance.now();
        const lag = Math.max(0, sent - due);
        const plannedUs = Math.round((due - epoch) * 1000);
        const delayUs = Math.round((sent - due) * 1000);
        const lagUs = Math.max(0, delayUs);
        if (lagUs > lagMaxUs) lagMaxUs = lagUs;
        if (lagCount < lagsUs.length) lagsUs[lagCount++] = Math.min(0xffffffff, lagUs);
        if (pending.size >= 96) {
          failures++;
          localDrops++;
          samples.push([route, id, 0, 0, lagUs, lagUs, plannedUs, delayUs]);
          return;
        }
        const job = run(route, id, sent, lag, plannedUs, delayUs).finally(() => pending.delete(job));
        pending.add(job);
        if (pending.size > peakPending) peakPending = pending.size;
      };
      let i = 0;
      while (i < arrivals || nextB < ms) {
        const nextMain = i < arrivals ? i * 1000 / rate : Infinity;
        const offset = Math.min(nextMain, nextB);
        const wait = epoch + offset - performance.now();
        if (wait > 0) await delay(wait);
        if (offset === nextB) {
          submit('neighbor', 9, epoch + nextB);
          nextB += 50;
        }
        if (offset !== nextMain) continue;
        const route = routes[i % routes.length];
        i++;
        const index = (site % active + trial + active) % (active === 10 ? 10 : 9);
        if (route !== 'auth' && route !== 'api') site++;
        submit(route, index, epoch + offset);
      }
      await Promise.all(pending);
      const duration = Math.max(ms, performance.now() - epoch);
      const finish = usage(probe.pid);
      const after = await probe.health();
      appendFileSync(file, JSON.stringify({
        at: Date.now(), kind, active, trial, system, context, rate, ms, duration, slo,
        sso: process.env.MOSETTA_BENCH_SSO === '1',
        before, after, start, finish,
        generator: {
          lagP95Us: percentileUs(lagsUs, lagCount, 95),
          lagMaxUs,
          peakPending,
          localDrops,
          httpFailures,
          transportErrors,
        },
        samples,
      }) + '\n');
    }
  }
  if (failures && !continueOnError) throw new Error(failures + ' invalid load responses. See measurements.');
  return failures;
}

export async function measureRuntime(probe: IProbe, file: string, round = 0): Promise<void> {
  await measureRuntimeRound(probe, file, round, false);
}

export async function runRuntimeLoad(
  probe: IProbe,
  file: string,
  rounds: number,
  beforeRound?: (round: number) => Promise<void>,
): Promise<void> {
  const continueOnError = process.env.MOSETTA_BENCH_CONTINUE_ON_ERROR === '1';
  let totalFailures = 0;
  let failedRounds = 0;
  for (let round = 0; round < rounds; round++) {
    if (beforeRound) await beforeRound(round);
    const failures = await measureRuntimeRound(probe, file, round, continueOnError);
    if (failures > 0) {
      totalFailures += failures;
      failedRounds++;
    }
  }
  if (totalFailures > 0) {
    throw new Error(totalFailures + ' invalid load responses across ' + failedRounds + ' round(s). See measurements.');
  }
}
