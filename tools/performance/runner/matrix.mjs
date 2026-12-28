import { setTimeout as sleep } from 'node:timers/promises';
import { stageSummary } from '../report.mjs';
import { stageRun } from './load.mjs';
import { mixV2 } from './catalog.mjs';

const fast = [40, 160, 320];
const standard = [5, 15, 30, 60, 120, 240, 320];
const heavy = [2, 5, 10, 15, 20, 30, 45, 70, 100, 160, 240, 320];
const staticText = 'mosetta-static-v1\n'.padEnd(1024, 'x');

async function control({ client, origin }, staticResponse) {
  const path = staticResponse ? '/__perf_static__' : '/__mosetta_vps_cap__';
  const { text, status, serverTiming } = await client.request(origin + path, {
    useJar: false, redirect: 'error', timeoutMs: 5000,
  });
  const expected = staticResponse ? status === 200 && text === staticText : status === 404 && text === 'Not found';
  return { status, serverTiming, ok: expected && !serverTiming };
}

// Confirm the actual path. A repeated URL alone does not establish a cache hit.
async function repeated({ client, origin, marker }) {
  const { text, status, serverTiming, headers } = await client.request(origin + '/simple', {
    headers: { accept: 'text/html' }, useJar: false, timeoutMs: 10000,
  });
  const ok = status === 200 && headers?.get('x-mosetta-edge-cache') !== 'HIT' && text.includes('<h1>Simple-' + marker + '-cached</h1>')
    && /(?:^|,\s*)render;dur=/.test(serverTiming);
  return { status, serverTiming, ok, workerBusy: text.includes('Worker capacity unavailable') };
}

// Keep the matrix explicit. Adding a discoverable case cannot silently reweight an experiment.
export const rows = [
  ['caddy.static', 'Caddy fixed response (1 KiB)', fast, p => control(p, true)],
  ['node.empty', 'Node early response (expected 404)', fast, p => control(p, false)],
  ['html.cache', 'HTML cache hit', [10, 40, 80, 160, 240, 320], (p, i) => p.cached(i)],
  ['html.repeat', 'Repeat URL with server render', standard, repeated],
  ['action.noop', 'Empty server action', standard, (p, i) => p.noOp(i)],
  ['sql.point', 'Point SELECT', standard, (p, i) => p.point(i)],
  ['catalog.read', 'JOIN and aggregate SELECT', standard],
  ['html.simple', 'Live SSR without SQL in the tile', standard, (p, i) => p.simple(i)],
  ['workbench.open', 'Workbench HTML', heavy],
  ['editor.content.list-pages', 'Workbench page list', heavy],
  ['catalog.order', 'Order transaction and readback', heavy],
  ['mixed', 'Mixed workload', heavy],
  ['catalog.ssr', 'Live SSR with database', heavy, (p, i) => p.ssr(i)],
];

async function rustControl({ client, origin, catalogUrl, editorVersion }, staticResponse) {
  const { text, status, serverTiming } = await client.request(
    staticResponse ? catalogUrl : origin + '/__mosetta_vps_cap__',
    { useJar: false, redirect: 'error', timeoutMs: 5000 },
  );
  let ok = status === 403 && text === 'Forbidden';
  if (staticResponse) {
    try {
      ok = status === 200 && !!editorVersion && JSON.parse(text).palettes?.['@mosetta/editor']?.latest === editorVersion;
    } catch {
      ok = false;
    }
  }
  return { status, serverTiming, ok: ok && !serverTiming };
}

const nativeRows = [
  ['rt.static', 'Rust static editor catalog', fast, p => rustControl(p, true)],
  ['rt.perimeter', 'Rust public perimeter (expected 403)', fast, p => rustControl(p, false)],
  ...rows.slice(2),
];

export function selectedRows(selection, runtime = 'edge-runtime') {
  const available = runtime === 'mosetta-rt' ? nativeRows : rows;
  if (selection === undefined) return available;
  const ids = selection.split(',');
  const subset = available.filter(([id]) => ids.includes(id));
  if (ids.length !== subset.length) throw new Error('Unknown or duplicate matrix operation');
  return subset;
}

export function matrixCases(cases, runtime) {
  const result = new Map(cases);
  for (const [id, title, , execute] of selectedRows(undefined, runtime)) {
    if (execute) result.set(id, { id, title, execute });
    if (id !== 'mixed' && !result.has(id)) throw new Error('Missing scenario ' + id);
  }
  return result;
}

export function assignMatrix(n) {
  return (ids, slot, rate) => {
    if (ids.length === 1) return [slot % n, ids[0]];
    // Limit SSR to one start per four seconds on a single site and one per
    // two seconds across multiple sites. Other calls rotate independently.
    const interval = rate * (n === 1 ? 4 : 2);
    if (slot % interval === 0) return [slot / interval % n, 'catalog.ssr'];
    const signed = slot - 1 - Math.floor(slot / interval);
    return [signed % n, ids[Math.floor(signed / n) % ids.length]];
  };
}

export async function prime(projects, cases, ids, nextId) {
  for (let j = 0; j < projects.length; j += 2) {
    const results = await Promise.all(projects.slice(j, j + 2).map(async p => {
      for (const id of new Set(ids)) {
        const invoke = () => cases.get(id).execute(p, nextId());
        let res = await invoke();
        if (id === 'html.cache' && res.status === 200 && !res.ok) {
          await sleep(250);
          res = await invoke();
        }
        if (!res.ok) return id + ' warmup HTTP ' + res.status;
      }
    }));
    if (results.some(Boolean)) return results.find(Boolean);
  }
  return null;
}

export function reason(step, stop) {
  if (stop) return stop;
  if (step.dropped) return 'missed starts';
  if (step.summary.errors) return 'errors';
  if (step.summary.p95 >= 2500) return 'latency guard';
  return null;
}

export async function matrixCell({ row, projects, cases, nextId, signal, watch, emit = () => {} }) {
  const [id, title, rates] = row;
  const n = projects.length;
  const ids = id === 'mixed' ? mixV2 : [id];
  const cell = { id, title, n, steps: [], stop: 'ceiling' };
  if (id === 'html.cache') {
    // All sites must hit. Three attempts give the asynchronous write a chance to finish.
    let hits = 0;
    for (const project of projects) {
      let result;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await sleep(250);
        result = await project.cached(nextId());
        if (result.ok || result.status !== 200) break;
      }
      if (result.ok) hits++;
      else if (result.status !== 200 || !/(?:^|,\s*)render;dur=/.test(result.serverTiming)) {
        return { ...cell, stop: 'cache verification failed' };
      }
    }
    if (hits < n) return { ...cell, stop: 'cache hits ' + hits + ' of ' + n };
  }
  const problem = await prime(projects, cases, id === 'mixed' ? [...ids, 'catalog.ssr'] : ids, nextId);
  if (problem) return { ...cell, stop: problem };
  const measure = async (target, seconds, name) => {
    const { stage, stop } = await stageRun({
      name, target, seconds, projects, cases, ids, watch, signal, nextId, assign: assignMatrix(n),
    });
    const step = stageSummary(stage);
    step.complete = stage.scheduled === target * seconds && stage.samples.length === stage.scheduled && !stage.dropped;
    step.limited = stage.samples.filter(sample => sample.limited || sample.status === 429).length;
    cell.steps.push(step);
    emit(step);
    if (!watch.healthy || signal.aborted || stop === 'lost monitoring or interrupted') throw new Error('Matrix interrupted');
    return reason(step, stop);
  };
  let best = null;
  for (const rate of rates) {
    const stop = await measure(rate, 6, 'ramp-' + rate);
    if (stop) {
      cell.stop = stop;
      break;
    }
    best = rate;
  }
  // Check the last clean step again after letting outstanding work drain.
  if (best && !['invalid application result', 'rate limited'].includes(cell.stop)) {
    await sleep(2000);
    const stop = await measure(best, 10, 'repeat-' + best);
    if (stop) cell.stop += ' - repeat ' + stop;
  }
  return cell;
}

export async function matrixRun({ projects, cases, watch, signal, nextId, report, save, beforeGroup = () => {}, selection }) {
  if (projects.length !== 10 || projects.map(p => p.marker).join('') !== 'ABCDEFGHIJ'
      || projects.some(p => !Number.isSafeInteger(p.sessionExpiresAt))) throw new Error('Matrix fixtures incomplete');
  const all = matrixCases(cases, watch.runtime);
  const subset = selectedRows(selection, watch.runtime);
  const started = Date.now();
  const end = Math.min(started + 37 * 60000, ...projects.map(p => p.sessionExpiresAt - 300000));
  for (const n of [1, 2, 10]) {
    const cohort = projects.slice(0, n);
    for (const row of subset) {
      if (signal.aborted || !watch.healthy || Date.now() >= end) throw new Error('Matrix time or health limit');
      if (report.cells.some(c => c.id === row[0] && c.n === n)) continue;
      if (row[0] === 'html.repeat' && report.cells.some(c => c.n === n && c.id === 'html.cache' && c.steps.length)) continue;
      await beforeGroup(n, row[0]);
      const cell = await matrixCell({ row, projects: cohort, cases: all, nextId, watch, signal });
      report.cells.push(cell);
      console.log(n, cell.id, cell.stop, cell.steps.map(s => [s.target, s.summary.ok, s.summary.errors, Math.round(s.summary.p95)]));
      save(report);
      if (cell.stop !== 'ceiling') await sleep(2500);
    }
    // A read against the real host verifies recovery and project ownership without spending guest quota.
    await sleep(3000);
    const problem = await prime(cohort, all, ['sql.point', 'workbench.open'], nextId);
    (report.recovery ??= []).push({ n, ok: problem === null });
    save(report);
    if (problem) throw new Error('Failed to recover after cohort ' + n);
  }
  report.finishedAt = new Date().toISOString();
}

// One independent midpoint when the original ladder leaves a wide interval.
// A probe under a quota or with invalid data must not be interpreted as saturation.
export function midpoint(cell) {
  if (cell.stop.includes('rate limited') || cell.stop.includes('invalid') || cell.stop.includes('missed')) return null;
  const clean = cell.steps.filter(s => s.complete && !s.summary.errors && !s.dropped);
  if (!clean.length || cell.steps.some(s => s.name.startsWith('mid-') || s.limited)) return null;
  const low = Math.max(...clean.map(s => s.target));
  if (cell.steps.some(s => s.target === low && (!s.complete || s.summary.errors))) return null;
  const high = Math.min(...cell.steps.filter(s => s.target > low && s.summary.workerBusy > 0).map(s => s.target));
  return Number.isFinite(high) && high / low >= 1.4 && high - low > 1 ? Math.floor((high + low) / 2) : null;
}

export async function refineMatrix({ projects, cases, watch, signal, nextId, report, save, beforeGroup = () => {} }) {
  const all = matrixCases(cases, watch.runtime);
  const end = Math.min(Date.parse(report.startedAt) + 35 * 60000, ...projects.map(p => p.sessionExpiresAt - 300000));
  const probes = report.cells.map(cell => ({ cell, target: midpoint(cell) })).filter(item => item.target);
  for (const { cell, target } of probes) {
    if (Date.now() + 30000 >= end) break;
    if (signal.aborted || !watch.healthy) throw new Error('Matrix interrupted');
    await beforeGroup(cell.n, cell.id);
    const cohort = projects.slice(0, cell.n);
    const ids = cell.id === 'mixed' ? mixV2 : [cell.id];
    const problem = await prime(cohort, all, cell.id === 'mixed' ? [...ids, 'catalog.ssr'] : ids, nextId);
    if (problem) throw new Error('Midpoint warmup failed for ' + cell.id);
    const { stage, stop } = await stageRun({
      name: 'mid-' + target, target, seconds: 8, projects: cohort, cases: all, ids, watch, signal,
      nextId, assign: assignMatrix(cell.n),
    });
    const step = stageSummary(stage);
    step.complete = stage.scheduled === target * 8 && stage.samples.length === stage.scheduled && !stage.dropped;
    step.limited = stage.samples.filter(sample => sample.limited || sample.status === 429).length;
    cell.steps.push(step);
    console.log('Midpoint', cell.id, cell.n, target, step.summary.ok, step.summary.errors, stop);
    save(report);
    if (stop || step.summary.errors) await sleep(3500);
    if (stop === 'invalid application result' || stop === 'rate limited') break;
  }
  if (probes.length) {
    const problem = await prime(projects, all, ['sql.point', 'workbench.open'], nextId);
    report.recovery.push({ n: 10, ok: problem === null });
    if (problem) throw new Error('Recovery failed after midpoint checks');
  }
  report.finishedAt = new Date().toISOString();
  save(report);
}
