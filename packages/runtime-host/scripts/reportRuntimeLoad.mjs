// Run after the opt-in real platform HTTPS workload. Inputs contain no request
// bodies, signing keys, tokens, SQL, or URLs. Units are microseconds in samples.
import { readFileSync } from 'node:fs';

const rows = process.argv.slice(2).flatMap(file =>
  readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)));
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
  const within = ok.filter(([route, , , , latency]) => latency <= group[0].slo[route] * 1000);
  const delta = (part, key) => group[0].after[part][key] === undefined ? '' :
    group.reduce((sum, r) => sum + r.after[part][key] - r.before[part][key], 0);
  const out = {
    system, context, trial, sent: samples.length, failed: samples.length - ok.length,
    http546: samples.filter(s => s[2] === 546).length,
    okPerSec: round(ok.length / sec), onTimePerSec: round(within.length / sec),
    cpuMsPerOk: round(group.reduce((sum, r) => sum + r.finish.cpuMs - r.start.cpuMs, 0) / ok.length),
    rssMiB: round(Math.max(...group.map(r => Math.max(r.finish.rssKiB, r.start.rssKiB))) / 1024),
    admissionUs: delta('orchestrator', 'queue_wait_us_total'), v8QueueUs: delta('engine', 'queue_wait_us'),
    idleQueuedUs: delta('engine', 'idle_while_queued_us'), sqlWaitUs: delta('sql', 'scoped_queue_wait_us'),
    sqlRunUs: delta('sql', 'scoped_statements_us'), sqlCancel: delta('sql', 'scoped_cancellations'),
    peakQueued: group.at(-1).after.engine.peak_queued_invocations ?? '',
    misses: delta('engine', 'context_cache_misses'), codeHits: delta('engine', 'code_cache_hits'),
    codeBytes: group.at(-1).after.engine.code_cache_bytes ?? '',
  };
  for (const route of ['all', ...Object.keys(group[0].slo)]) {
    const routes = route === 'all' ? ok : ok.filter(s => s[0] === route);
    for (const p of [50, 95, 99]) out[route + p] = percentile(routes.map(s => s[4]), p);
    out[route + 'Ttfb95'] = percentile(routes.map(s => s[5]), 95);
  }
  return out;
}

const groups = Object.groupBy(rows, row => [row.system, row.context, row.trial].join('/'));
const output = Object.values(groups).map(summarize);
console.log(Object.keys(output[0]).join(','));
for (const row of output) console.log(Object.values(row).join(','));
