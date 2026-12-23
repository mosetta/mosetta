import { setTimeout as sleep } from 'node:timers/promises';
import { writeReport } from '../report.mjs';
import { stageRun } from './load.mjs';
import { mixV1, mixV2 } from './catalog.mjs';

export const profiles = ['smoke', 'steady', 'capacity', 'isolation', 'capacity-v1', 'capacity-100', 'capacity-minute'];

export function ramp(profile) {
  const rates = [2, 5, 10, 15, 20, 30, 40, 60, 80];
  if (profile === 'capacity-minute') {
    return [...rates.filter(rate => rate <= 20).map(rate => [rate, 20]),
      ...[30, 40, 50, 60, 70, 80, 90].map(rate => [rate, 60])];
  }
  if (profile === 'capacity-100') return [...rates.map(rate => [rate, 20]), [90, 60]];
  return [...rates, 120, 160, 240, 320].map(rate => [rate, 20]);
}

export async function experiment({ projects, cases, profile, selection, watch, signal, report, out, sequence = 0 }) {
  if (['capacity-100', 'capacity-minute'].includes(profile) && selection) throw new Error('Minute profiles require the complete mix');
  const ids = selection ? [selection] : profile === 'capacity-v1' ? mixV1 : mixV2;
  let index = sequence;
  async function run(name, target, seconds, isolation = false) {
    const { stage, stop } = await stageRun({
      name, target, seconds, projects, cases, ids, watch, signal, isolation, nextId: () => ++index,
    });
    report.stages.push(stage);
    const result = writeReport(out, report).stages.at(-1);
    const { count, ok, p95, byStatus } = result.summary;
    console.log(JSON.stringify({ name, target, count, ok, p95, byStatus, dropped: result.dropped,
      peak: result.peakActive, generator: result.generator, host: result.host, stop }));
    return { result, stop };
  }

  // At least one pass through the complete mix on each project, outside the measurements.
  const warm = await run('warmup', 2, ids === mixV2 ? 10 : ids.length);
  if (warm.stop || warm.result.summary.errors) throw new Error('Warm-up validation failed');
  if (profile === 'smoke') return 'smoke complete';
  if (profile === 'steady') {
    const steady = await run('steady', 5, 60);
    if (steady.stop || steady.result.summary.errors) throw new Error('Steady validation failed');
    return 'steady complete';
  }

  let reason = 'configured upper bound';
  let previous = null;
  const isolation = profile === 'isolation';
  for (const [rate, seconds] of ramp(profile)) {
    const { result, stop } = await run('load-' + rate, rate, seconds, isolation);
    if (stop) {
      reason = stop;
      break;
    }
    const { p95, errorRate } = result.summary;
    if (errorRate >= 0.01 || p95 >= 3000) {
      reason = 'error or latency guard';
      break;
    }
    if (previous && result.generator.windowGoodput < 1.1 * previous.generator.windowGoodput
        && p95 > 1.5 * previous.summary.p95) {
      reason = 'throughput plateau';
      break;
    }
    previous = result;
  }

  if (signal.aborted || !watch.healthy) throw new Error('Interrupted or lost host telemetry');
  report.stopReason = reason;
  // The guest limiter has a 60-second sliding window. Don't mislabel an
  // active quota as a failed recovery after the public profile.
  await sleep(reason === 'rate limited' || reason === 'invalid application result' ? 61_000 : 5000);
  const recovery = await run('recovery', 2, 10);
  if (recovery.stop || recovery.result.summary.errors) throw new Error('Failed to recover');
  if (report.stages.some(s => s.samples.some(sample => !sample.ok && [0, 200, 401, 403, 404, 429].includes(sample.status)))
      || reason === 'invalid application result' || reason === 'rate limited'
      || reason === 'lost monitoring or interrupted') throw new Error('Inconclusive ramp');
  return reason;
}
