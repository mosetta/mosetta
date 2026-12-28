import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Keep only known report fields. In particular, never persist full headers, errors or responses.
const label = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9 ._:+-]{0,119}$/i.test(value) ? value : 'unknown';
const valid = (n) => Number.isFinite(n) && n >= 0;
const rate = (count, seconds) => seconds > 0 ? count / seconds : null;

function distribution(values) {
  const sorted = values.filter(valid).sort((a, b) => a - b);
  const rank = (p) => sorted[Math.ceil(sorted.length * p / 100) - 1] ?? null;
  const mean = sorted.length ? sorted.reduce((sum, x) => sum + x, 0) / sorted.length : null;
  return { mean, p50: rank(50), p95: rank(95), p99: rank(99), max: sorted.at(-1) ?? null };
}

export function summarize(samples) {
  const byStatus = {};
  const nodes = new Map();
  const times = [];
  const dbTimes = [];
  const httpTimes = [];
  const phases = { vpsQueue: [], gate: [], admission: [], render: [] };
  let requests = 0;
  let verifiedRequests = 0;
  let invalidResults = 0;
  let workerBusy = 0;
  for (const sample of samples) {
    if (sample.workerBusy) workerBusy++;
    const status = Number.isInteger(sample.status) ? sample.status : 0;
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    const node = /(?:^|,)\s*node;(?:dur=[\d.]+;)?desc="([a-z0-9._-]{1,48})"/i.exec(sample.serverTiming)?.[1] ?? 'unknown';
    nodes.set(node, (nodes.get(node) ?? 0) + 1);
    const calls = Number.isSafeInteger(sample.requests) && sample.requests > 0 ? sample.requests : 1;
    requests += calls;
    if (sample.ok && valid(sample.ms)) {
      verifiedRequests += calls;
      times.push(sample.ms);
      // A failed order must not contribute just its first successful leg.
      if (Array.isArray(sample.httpMs) && sample.httpMs.length === calls && sample.httpMs.every(valid)) {
        for (const ms of sample.httpMs) httpTimes.push(ms);
      }
      // A checked order has two HTTP legs. Sum like phases within the operation.
      for (const key of Object.keys(phases)) {
        const durations = [...String(sample.serverTiming ?? '').matchAll(new RegExp('(?:^|,)\\s*' + key + ';dur=([0-9.]+)', 'g'))];
        if (durations.length) phases[key].push(durations.reduce((sum, match) => sum + Number(match[1]), 0));
      }
      if (valid(sample.dbMs)) dbTimes.push(sample.dbMs);
    } else if (status >= 200 && status < 300) invalidResults++;
  }
  const count = samples.length;
  const ok = times.length;
  const errors = count - ok;
  return {
    phaseP95: Object.fromEntries(Object.entries(phases).map(([key, values]) => [key, distribution(values).p95])),
    count, ok, errors, errorRate: rate(errors, count), workerBusy, invalidResults, requests, verifiedRequests,
    ...distribution(times), http: { count: httpTimes.length, ...distribution(httpTimes) },
    db: { count: dbTimes.length, ...distribution(dbTimes) }, byStatus, nodes: Object.fromEntries(nodes),
  };
}

function byGroup(samples, key) {
  const groups = Object.groupBy(samples, (sample) => label(sample[key]));
  return Object.fromEntries(Object.entries(groups).sort(([a], [b]) => a.localeCompare(b))
    .map(([id, group]) => [id, summarize(group)]));
}

function hostSummary(host = []) {
  const aggregate = (key, pick = Math.max) => {
    const values = host.map((sample) => sample[key]).filter(valid);
    return values.length ? pick(...values) : null;
  };
  const mean = (...xs) => xs.reduce((sum, n) => sum + n, 0) / xs.length;
  return {
    ...(host.some(item => valid(item.v8Invocations)) ? {
      ...Object.fromEntries(['v8Invocations', 'v8Errors', 'contextHits', 'contextMisses', 'sqlWrites', 'sqlReads',
        'htmlHits', 'htmlMisses'].map(key => [key, aggregate(key, (...xs) => xs.reduce((a, b) => a + b, 0))])),
      peakOpenFds: aggregate('openFds'), peakOpenDbs: aggregate('openDbs'), peakCachedContexts: aggregate('cachedContexts'),
    } : {}),
    ...(host.some(item => valid(item.steal)) ? {
      avgSteal: aggregate('steal', mean), avgIoWait: aggregate('ioWait', mean),
      avgTokio: aggregate('tokioCpu', mean), avgUv: aggregate('uvCpu', mean), avgSql: aggregate('sqlCpu', mean),
    } : {}),
    avgMain: aggregate('mainCpu', mean), peakMain: aggregate('mainCpu'),
    avgNative: aggregate('nativeCpu', mean), peakNative: aggregate('nativeCpu'),
    avgWorker: aggregate('workerCpu', mean), peakWorkerThread: aggregate('hottestWorker'),
    count: host.length, avgCpu: aggregate('cpu', mean), peakCpu: aggregate('cpu'),
    avgEdgeCpu: aggregate('edgeCpu', mean), peakEdgeCpu: aggregate('edgeCpu'),
    minFreeMb: aggregate('freeMb', Math.min), peakRssMb: aggregate('rssMb'),
    peakReadMb: aggregate('readMb'), peakWriteMb: aggregate('writeMb'),
  };
}

function generatorSummary(generator) {
  const keys = ['cpu', 'lagP95', 'lagMax', 'rssMb', 'concurrencyLimit', 'completedInWindow', 'windowSeconds'];
  const result = Object.fromEntries(keys.map((key) => [key, valid(generator?.[key]) ? generator[key] : null]));
  if (valid(generator?.verifiedInWindow)) result.verifiedInWindow = generator.verifiedInWindow;
  result.windowGoodput = result.completedInWindow === null ? null : rate(result.completedInWindow, result.windowSeconds);
  return result;
}

export function stageSummary({ name, seconds, target, scheduled, dropped, peakActive, elapsed, host, generator, samples }) {
  const summary = summarize(samples);
  const load = generatorSummary(generator);
  const sustainable = summary.ok > 0 && summary.p95 < 500 && summary.errorRate < 0.001 && dropped === 0;
  return {
    name: label(name), seconds, target, scheduled, dropped, peakActive, elapsed, sustainable,
    generator: load, startedPerSecond: rate(summary.count, load.windowSeconds ?? seconds), goodput: rate(summary.ok, elapsed),
    requestsPerSecond: rate(summary.requests, elapsed),
    verifiedHttpPerSecond: rate(summary.verifiedRequests, elapsed),
    verifiedWindowPerSecond: valid(generator?.verifiedInWindow) ? rate(generator.verifiedInWindow, load.windowSeconds) : null,
    host: hostSummary(host), summary, byProject: byGroup(samples, 'project'), byCase: byGroup(samples, 'caseId'),
    byProjectCase: Object.fromEntries(Object.entries(Object.groupBy(samples, (s) => label(s.project)))
      .map(([project, group]) => [project, byGroup(group, 'caseId')])),
  };
}

const fmt = (n) => Number.isFinite(n) ? String(Number(n.toFixed(2))) : '—';
const counts = (map) => Object.entries(map).map(([id, n]) => `${id} × ${n}`).join(', ') || '—';

function rowsForStage(stage) {
  const row = (project, id, s) => [
    stage.name, project, id, s.count, s.ok, s.errors, s.invalidResults, s.workerBusy, s.requests,
    fmt(s.mean), s.http.count, fmt(s.http.mean), fmt(s.http.p95),
    fmt(s.p50), fmt(s.p95), fmt(s.p99), fmt(s.max), fmt(s.db.p95), fmt(s.phaseP95.vpsQueue), fmt(s.phaseP95.gate), fmt(s.phaseP95.admission), fmt(s.phaseP95.render), counts(s.byStatus), counts(s.nodes),
  ];
  return [
    row('All', 'All', stage.summary),
    ...Object.entries(stage.byCase).map(([id, s]) => row('All', id, s)),
    ...Object.entries(stage.byProject).flatMap(([project, s]) => [
      row(project, 'All', s),
      ...Object.entries(stage.byProjectCase[project]).map(([id, item]) => row(project, id, item)),
    ]),
  ];
}

function tables(stages) {
  return [
    ['Load and completion',
      ['Stage', 'Target/s', 'Scheduled', 'Dropped', 'Started/s', 'OK/s', 'HTTP/s', 'Verified HTTP/s', 'Verified in window/s', 'Peak active', 'Elapsed s', 'Error %', 'p95 ms', 'Outcome'],
      stages.map((s) => [
        s.name, s.target, s.scheduled, s.dropped, fmt(s.startedPerSecond), fmt(s.goodput), fmt(s.requestsPerSecond),
        fmt(s.verifiedHttpPerSecond), fmt(s.verifiedWindowPerSecond), s.peakActive, fmt(s.elapsed), s.summary.count ? fmt(s.summary.errorRate * 100) : '—', fmt(s.summary.p95),
        s.dropped ? 'Missed starts' : !s.summary.count ? 'No data' : s.sustainable ? 'Within limits' : 'Outside limits',
      ])],
    ['Load generator',
      ['Stage', 'CPU %', 'Start lag p95 ms', 'Start lag max ms', 'RSS MiB', 'Concurrency limit', 'Window s', 'OK in window', 'Window OK/s'],
      stages.map(({ name, generator: g }) => [name, ...[g.cpu, g.lagP95, g.lagMax, g.rssMb, g.concurrencyLimit,
        g.windowSeconds, g.completedInWindow, g.windowGoodput].map(fmt)])],
    ['Operations and latency in milliseconds',
      ['Stage', 'Project', 'Case', 'Started', 'OK', 'Errors', 'Invalid 2xx', 'Worker busy', 'HTTP calls', 'Mean operation', 'Timed HTTP', 'Mean HTTP', 'HTTP p95', 'p50', 'p95', 'p99', 'Max', 'DB p95', 'Host queue p95', 'Gate p95', 'Admission p95', 'Render p95', 'Status', 'Node'],
      stages.flatMap(rowsForStage)],
    ['CPU by thread group (100% per core)',
      ['Stage', 'Mean main thread', 'Peak main thread', 'Mean workers', 'Peak worker thread', 'Mean native threads', 'Peak native threads', 'Mean Tokio', 'Mean libuv', 'Mean SQL thread'],
      stages.map(({ name, host: h }) => [name, ...[h.avgMain, h.peakMain, h.avgWorker, h.peakWorkerThread,
        h.avgNative, h.peakNative, h.avgTokio, h.avgUv, h.avgSql].map(fmt)])],
    ...(stages.some(({ host }) => valid(host.v8Invocations)) ? [[
      'Rust runtime samples',
      ['Stage', 'V8 calls', 'V8 errors', 'Context hits', 'Context misses', 'Peak contexts', 'HTML hits', 'HTML misses',
        'SQL reads', 'SQL writes', 'Peak open DBs', 'Peak open FDs'],
      stages.map(({ name, host: h }) => [name, ...[h.v8Invocations, h.v8Errors, h.contextHits, h.contextMisses,
        h.peakCachedContexts, h.htmlHits, h.htmlMisses, h.sqlReads, h.sqlWrites, h.peakOpenDbs, h.peakOpenFds].map(fmt)]),
    ]] : []),
    ['Host resources',
      ['Stage', 'Samples', 'Avg CPU %', 'Peak CPU %', 'Mean steal %', 'Mean I/O wait %', 'Avg edge CPU %', 'Peak edge CPU %', 'Min available MiB', 'Peak edge anon MiB', 'Peak edge read MiB/s', 'Peak edge write MiB/s'],
      stages.map(({ name, host: h }) => [name, h.count, ...[h.avgCpu, h.peakCpu, h.avgSteal, h.avgIoWait, h.avgEdgeCpu, h.peakEdgeCpu,
        h.minFreeMb, h.peakRssMb, h.peakReadMb, h.peakWriteMb].map(fmt)])],
  ];
}

function graph(stages, title, value) {
  const max = Math.max(1, ...stages.map(value));
  const bars = stages.map((stage) => {
    const n = value(stage);
    return `<div><span>${stage.name}</span><meter min="0" max="${max}" value="${n ?? 0}" aria-label="${stage.name}"></meter>${fmt(n)}</div>`;
  });
  return `<section><h2>${title}</h2>${bars.join('')}</section>`;
}

function htmlTable([title, headers, rows]) {
  const row = (cells, tag) => `<tr>${cells.map((cell) => `<${tag}>${cell}</${tag}>`).join('')}</tr>`;
  return `<h2>${title}</h2><div class="scroll"><table><thead>${row(headers, 'th')}</thead>
    <tbody>${rows.map((r) => row(r, 'td')).join('')}</tbody></table></div>`;
}

function markdownTable([title, headers, rows]) {
  const line = (cells) => `| ${cells.join(' | ')} |`;
  return [`## ${title}\n`, line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

// Throughput and the latency SLO are separate results. Never use an aborted
// window, a partial order or a setup/cleanup failure to confirm capacity.
const minuteProfiles = new Set(['capacity-100.mix-v2', 'capacity-minute.mix-v2']);

export function confirmed100(report) {
  const load = report.stages.at(-2), recovery = report.stages.at(-1);
  if (!minuteProfiles.has(report.profile) || !report.cleanup || !report.revisionVerified
      || report.stopReason !== 'configured upper bound' || load?.name !== 'load-90'
      || load.target !== 90 || load.scheduled !== 5400 || !(load.seconds >= 59.998 && load.elapsed >= 59.998)
      || load.dropped !== 0 || load.summary.ok !== 5400 || load.summary.errors !== 0
      || !(load.verifiedHttpPerSecond >= 100 && load.verifiedWindowPerSecond >= 100)
      || recovery?.name !== 'recovery' || recovery.summary.ok !== 20 || recovery.summary.errors !== 0
      || recovery.dropped !== 0 || recovery.scheduled !== 20) return false;
  // Freeze the mix-v2 work budget. Each owner must independently read
  // back every order and see the complete set of project-specific cases.
  const expected = { 'catalog.ssr': 15, 'catalog.read': 767, 'catalog.order': 384,
    'editor.content.list-pages': 767, 'workbench.open': 767 };
  return ['A', 'B'].every(id => load.byProject[id]?.ok === 2700 && Object.entries(expected).every(([key, n]) => {
    const item = load.byProjectCase[id]?.[key];
    return item?.ok === n && item.requests === (key === 'catalog.order' ? n * 2 : n);
  }))
    && report.stages.every(s => !s.summary.invalidResults && !s.summary.errors && !s.dropped);
}

export function writeReport(directory, report) {
  const stages = report.stages.map(stageSummary);
  const data = {
    startedAt: label(report.startedAt), profile: label(report.profile), version: label(report.version),
    runtime: label(report.runtime), topology: label(report.topology), fixture: label(report.fixture), stages,
    stopReason: report.stopReason ? label(report.stopReason) : null, cleanup: report.cleanup === true,
  };
  if (minuteProfiles.has(data.profile)) {
    data.revisionVerified = report.revisionVerified === true;
    data.confirmed100 = confirmed100(data);
  }
  const title = `Performance · ${data.profile}`;
  const intro = [
    `${data.startedAt} · ${data.topology} · ${data.runtime} · ${data.version} · ${data.fixture}`,
    `Stop reason · ${data.stopReason ?? 'None'} · Cleanup ${data.cleanup ? 'confirmed' : 'unconfirmed'}`,
    ...(data.confirmed100 === undefined ? [] : [`100 verified HTTP/s for 60 s · ${data.confirmed100 ? 'confirmed' : 'unconfirmed'}`]),
    'Verified HTTP/s includes all requests of fully validated operations, including drain time. The window column counts only operations completed within the load window.',
    'A stage passes with p95 below 500 ms, errors below 0.1% and no dropped operations. Dropped work limits conclusions about capacity.',
    'Started/s and Window OK/s count starts and successful completions during the load window. OK/s and HTTP/s include time spent waiting for outstanding requests after the window closes.',
    'Operation and HTTP durations use successful operations only. HTTP samples cover each timed request through reading its response body, including both requests for an order. Start lag measures how late operations started. Status and node counts describe operation samples. A dash means no data.',
    'Host CPU includes I/O wait. Generator and edge CPU use 100% per core. Memory and I/O for the edge container include its child processes.',
  ];
  const sections = tables(stages);
  const md = [`# ${title}`, ...intro, ...sections.map(markdownTable)].join('\n\n');
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>
body{font:15px/1.5 system-ui;color:#162f42;margin:3vw;font-variant-numeric:tabular-nums}p{max-width:90ch}
main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(360px,100%),1fr));gap:2rem}
section div{display:grid;grid-template-columns:30% 1fr 5rem;gap:.8rem;align-items:center}meter{width:100%;height:1.6rem}
.scroll{overflow:auto}table{border-collapse:collapse;white-space:nowrap;width:100%;text-align:right}
th,td{padding:.5rem .7rem}th{background:#163951;color:white}tr:nth-child(even){background:#eff6fa}tr:hover{background:#d9f4ed}
</style><h1>${title}</h1>${intro.map((s) => `<p>${s}</p>`).join('')}
<main>${graph(stages, 'Successful operations per second', (s) => s.goodput)}
${graph(stages, 'p95 latency in ms', (s) => s.summary.p95)}</main>${sections.map(htmlTable).join('')}</html>`;
  mkdirSync(directory, { recursive: true });
  for (const [ext, content] of Object.entries({ json: JSON.stringify(data, null, 2), md, html })) {
    writeFileSync(join(directory, `report.${ext}`), `${content}\n`);
  }
  return data;
}
