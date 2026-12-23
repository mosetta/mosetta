import { setTimeout as sleep } from 'node:timers/promises';
import { assignment } from './catalog.mjs';

export const concurrencyLimit = 128;

export function stopCondition(stage) {
  const { samples, dropped } = stage;
  const recent = samples.slice(-30);
  if (recent.some(s => s.status === 429 || s.limited)) return 'rate limited';
  if (recent.some(s => !s.ok && s.status === 200)) return 'invalid application result';
  if (recent.filter(s => !s.ok).length >= 3) return 'repeated failures';
  if (recent.length === 30 && recent.filter(s => s.ms > 3000).length >= 20) return 'sustained latency';
  if (dropped >= 5) return 'missed starts';
  return null;
}

export async function stageRun({ name, target, seconds, projects, cases, ids, watch, signal, nextId, isolation = false, assign = assignment }) {
  if (!Number.isInteger(target) || target < 1 || target > 320 || !Number.isInteger(seconds)
      || seconds < 1 || seconds > 180) throw new Error('Stage outside limits');
  const stage = { name, seconds, target, scheduled: 0, dropped: 0, peakActive: 0, samples: [] };
  const pending = new Set();
  const lags = [];
  const first = watch.samples.length;
  const cpu = process.cpuUsage();
  const start = performance.now();
  const deadline = start + seconds * 1000;
  let completedInWindow = 0;
  let verifiedInWindow = 0;
  let stop = null;
  let rssMb = 0;
  async function perform(slot) {
    const [index, caseId] = assign(ids, slot, target, isolation);
    const project = projects[index];
    const before = performance.now();
    let result;
    try {
      result = await cases.get(caseId).execute(project, nextId());
    } catch {
      result = { status: 0, ok: false };
    }
    const now = performance.now();
    if (result.ok && now <= deadline && !stop) {
      completedInWindow++;
      verifiedInWindow += Number.isSafeInteger(result.requests) && result.requests > 0 ? result.requests : 1;
    }
    stage.samples.push({ ...result, caseId, project: project.marker, ms: now - before });
    stop ??= stopCondition(stage);
  }

  // Open loop. Slow responses must not silently reduce the offered load.
  for (let slot = 0; slot < seconds * target && !stop; slot++) {
    const due = start + slot * 1000 / target;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    if (stop) break;
    if (signal.aborted || !watch.healthy || Date.now() - watch.last > 6000) {
      stop = 'lost monitoring or interrupted';
      break;
    }
    stage.scheduled++;
    const lag = Math.max(0, performance.now() - due);
    if (pending.size >= concurrencyLimit || lag > 100) {
      stage.dropped++;
      stop = stopCondition(stage);
      continue;
    }
    lags.push(lag);
    const task = perform(slot).finally(() => pending.delete(task));
    pending.add(task);
    stage.peakActive = Math.max(stage.peakActive, pending.size);
    rssMb = Math.max(rssMb, process.memoryUsage.rss() / 1048576);
  }
  if (!stop && performance.now() < deadline) await sleep(deadline - performance.now());
  const windowSeconds = Math.min(seconds, (performance.now() - start) / 1000);
  await Promise.all(pending);
  stage.elapsed = (performance.now() - start) / 1000;
  stage.host = watch.samples.slice(first);
  const used = process.cpuUsage(cpu);
  lags.sort((a, b) => a - b);
  stage.generator = {
    cpu: (used.user + used.system) / (10000 * stage.elapsed), concurrencyLimit, completedInWindow, verifiedInWindow,
    windowSeconds, rssMb, lagP95: lags[Math.ceil(lags.length * 0.95) - 1] ?? null, lagMax: lags.at(-1) ?? null,
  };
  stage.seconds = windowSeconds;
  return { stage, stop };
}
