// Run after the opt-in real platform HTTPS workload. Inputs contain no request
// bodies, signing keys, tokens, SQL, or URLs. Units are microseconds in samples.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const round = n => Number(n.toFixed(3));
function percentile(values, p) {
  if (!values.length) return '';
  const sorted = values.slice().sort((a, b) => a - b);
  return round(sorted[Math.ceil(sorted.length * p / 100) - 1] / 1000);
}
function summarize(group) {
  const { system, context, trial } = group[0];
  const samples = group.flatMap(row => row.samples);
  const sec = group.reduce((t, r) => t + r.duration, 0) / 1000;
  const ok = samples.filter(s => s[3]);
  let within = 0;
  let lateAfterDispatch = 0;
  let timed = 0;
  for (const row of group) {
    for (const [route, , , success, latency, , , delayUs] of row.samples) {
      if (!success) continue;
      const budget = row.slo?.[route];
      if (!Number.isFinite(budget) || budget < 0) throw new Error('Missing or invalid route SLO');
      if (latency <= budget * 1000) within++;
      // Phase maxima cannot attribute the delay of an individual request.
      if (Number.isSafeInteger(delayUs)) {
        timed++;
        if (latency - Math.max(0, delayUs) > budget * 1000) lateAfterDispatch++;
      }
    }
  }
  const delta = (part, key) => group[0].after[part][key] === undefined ? '' :
    group.reduce((sum, r) => sum + (r.after[part][key] ?? 0) - (r.before[part][key] ?? 0), 0);
  const out = {
    system, context, trial, sent: samples.length, failed: samples.length - ok.length,
    http546: samples.filter(s => s[2] === 546).length,
    okPerSec: round(ok.length / sec), onTimePerSec: round(within / sec),
    cpuMsPerOk: ok.length ? round(group.reduce((sum, r) => sum + r.finish.cpuMs - r.start.cpuMs, 0) / ok.length) : '',
    rssMiB: round(Math.max(...group.map(r => Math.max(r.finish.rssKiB, r.start.rssKiB))) / 1024),
    admissionUs: delta('orchestrator', 'queue_wait_us_total'), v8QueueUs: delta('engine', 'queue_wait_us'),
    idleQueuedUs: delta('engine', 'idle_while_queued_us'), sqlWaitUs: delta('sql', 'scoped_queue_wait_us'),
    sqlRunUs: delta('sql', 'scoped_statements_us'), sqlCancel: delta('sql', 'scoped_cancellations'),
    peakQueued: group.at(-1).after.engine.peak_queued_invocations ?? '',
    misses: delta('engine', 'context_cache_misses'), codeHits: delta('engine', 'code_cache_hits'),
    codeBytes: group.at(-1).after.engine.code_cache_bytes ?? '',
    wasmHits: delta('engine', 'wasm_cache_hits'),
    wasmBytes: group.at(-1).after.engine.wasm_cache_wire_bytes ?? '',
    wasmEvictions: delta('engine', 'wasm_cache_evictions'),
    descriptors: group.at(-1).finish.descriptors ?? '',
    walLagMs: group.at(-1).after.nodeState?.walLagMs ?? '',
  };
  for (const route of ['all', ...Object.keys(group[0].slo)]) {
    const routes = route === 'all' ? ok : ok.filter(s => s[0] === route);
    for (const p of [50, 95, 99]) out[route + p] = percentile(routes.map(s => s[4]), p);
    out[route + 'Ttfb95'] = percentile(routes.map(s => s[5]), 95);
  }
  out.lateAfterDispatch = timed && timed === ok.length ? lateAfterDispatch : '';
  return out;
}

// --phases emits each completed phase straight away, bounding the memory used for long soaks.
const args = process.argv.slice(2);
const phases = args[0] === '--phases';
if (phases) args.shift();
if (!args.length) throw new Error('Expected at least one NDJSON path');
let header = false;
function emit(row) {
  if (!header) console.log(Object.keys(row).join(','));
  header = true;
  console.log(Object.values(row).join(','));
}
const rows = [];
for (const file of args) {
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    if (phases) emit({ at: r.at ?? '', kind: r.kind, active: r.active, ...summarize([r]) });
    else rows.push(r);
  }
}
if (!phases) {
  const groups = Object.groupBy(rows, row => [row.system, row.context, row.trial].join('/'));
  for (const group of Object.values(groups)) emit(summarize(group));
}
