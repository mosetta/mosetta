import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const sizes = [1, 2, 10];
const dash = '—';
const label = value => typeof value === 'string' && /^[a-z0-9][a-z0-9 ._:+/()%,-]{0,135}$/i.test(value) ? value : 'unknown';
const fmt = value => Number.isFinite(value) ? String(Number(value.toFixed(2))) : dash;
const fields = (source, names) => Object.fromEntries(names.split(' ').map(key => {
  const value = source?.[key];
  return [key, Number.isFinite(value) && value >= 0 ? value : null];
}));
const map = (source, pattern, convert) => Object.fromEntries(Object.entries(source ?? {})
  .filter(([id]) => pattern.test(id)).map(([id, value]) => [id, convert(value)]));
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const caseId = /^[a-z][a-z0-9.-]{0,79}$/;
const projectId = /^[A-J]$/;

// Even the JSON download contains only aggregates. Samples can contain session details.
function summary(s) {
  return {
    ...fields(s, 'count ok errors errorRate invalidResults workerBusy requests p50 p95 p99 max'),
    db: fields(s?.db, 'count p50 p95 p99 max'),
    phaseP95: fields(s?.phaseP95, 'gate admission render'),
    byStatus: map(s?.byStatus, /^(0|[1-5]\d\d)$/, count),
    nodes: map(s?.nodes, /^(vps10gb|vps4gb|vps10gb-primary|vps4gb-worker|unknown)$/, count),
  };
}

function step(s) {
  return {
    name: label(s.name), complete: s.complete === true, sustainable: s.sustainable === true,
    ...fields(s, 'target seconds scheduled dropped peakActive elapsed startedPerSecond goodput requestsPerSecond limited'),
    summary: summary(s.summary),
    host: fields(s.host, 'count avgCpu peakCpu avgEdgeCpu peakEdgeCpu avgMain peakMain avgWorker peakWorkerThread'
      + ' avgNative peakNative minFreeMb peakRssMb peakReadMb peakWriteMb avgTokio avgSql avgSteal avgIoWait'
      + ' v8Invocations v8Errors contextHits contextMisses sqlWrites sqlReads htmlHits htmlMisses'
      + ' peakOpenFds peakOpenDbs peakCachedContexts'),
    generator: fields(s.generator, 'cpu lagP95 lagMax rssMb concurrencyLimit completedInWindow windowSeconds windowGoodput'),
    byCase: map(s.byCase, caseId, summary),
    byProject: map(s.byProject, projectId, summary),
    byProjectCase: map(s.byProjectCase, projectId, cases => map(cases, caseId, summary)),
  };
}

function clean(s) {
  return s.complete && s.goodput > 0 && s.summary.ok > 0 && s.summary.errors === 0 && s.dropped === 0;
}

function belowBudget(s) {
  return s.summary.p95 !== null && s.summary.p95 < 500;
}

function bestStep(steps, stop, strict) {
  const valid = s => clean(s) && (!strict || belowBudget(s));
  const winner = steps.filter(valid).sort((a, b) => b.goodput - a.goodput)[0];
  if (!winner) return null;
  const boundary = steps.filter(s => s.target > winner.target
    && (s.summary.errors > 0 || s.dropped > 0 || (strict && s.summary.p95 >= 500)))
    .sort((a, b) => a.target - b.target)[0];
  const unstable = steps.some(s => s.target === winner.target && !valid(s));
  return {
    name: winner.name, target: winner.target, goodput: winner.goodput, p95: winner.summary.p95, unstable,
    lowerBound: stop === 'ceiling' && steps.every(valid),
    next: boundary ? {
      target: boundary.target, errors: boundary.summary.errors, dropped: boundary.dropped,
      limited: boundary.limited, p95: boundary.summary.p95,
    } : null,
  };
}

function sanitize(report) {
  const cells = report.cells.map(({ id, title, n, stop, steps }) => {
    if (!sizes.includes(n)) throw new Error('Unsupported project count');
    const ordered = steps.map(step);
    return {
      id: label(id), title: label(title), n, stop: label(stop), steps: ordered,
      best: bestStep(ordered, stop, false), fast: bestStep(ordered, stop, true),
    };
  });
  const recovery = (report.recovery ?? []).filter(r => sizes.includes(r.n)).map(({ n, ok }) => ({ n, ok: ok === true }));
  return { runtime: label(report.runtime), version: label(report.version), startedAt: label(report.startedAt), editor: label(report.editor),
    finishedAt: report.finishedAt ? label(report.finishedAt) : null, recovery, cleanup: report.cleanup === true, cells };
}

function matrixCell(best) {
  if (!best) return { tone: 'empty', lines: [dash] };
  const { lowerBound, goodput, p95, target, next } = best;
  const lines = [(lowerBound ? '≥ ' : '') + fmt(goodput) + ' ops/s', 'p95 ' + fmt(p95) + ' ms · target ' + fmt(target) + '/s'];
  if (next) {
    const reason = [next.limited ? 'quota' : next.errors && 'errors', next.dropped && 'missed starts'].filter(Boolean).join(' + ');
    lines.push((reason || 'p95 ≥ 500 ms') + ' at ' + fmt(next.target) + '/s');
  }
  if (best.unstable) return { tone: 'failed', lines: [...lines, 'Unstable on repeat'] };
  return { tone: p95 === null ? 'empty' : p95 < 500 ? 'fast' : 'slow', lines };
}

function matrix(groups, key) {
  return [...groups.values()].map(group => [
    { lines: [group[0].title, group[0].id] },
    ...sizes.map(n => matrixCell(group.find(cell => cell.n === n)?.[key])),
  ]);
}

function tables(group) {
  const rows = fn => group.flatMap(({ n, steps }) => steps.map(s => [n, s.name, fmt(s.target), ...fn(s)]));
  const steps = rows(s => {
    const { summary: m } = s;
    const outcome = !s.complete ? 'Partial' : clean(s) ? 'Clean' : m.errors ? 'Errors' : s.dropped ? 'Missed starts' : 'No data';
    return [{ tone: clean(s) ? 'fast' : 'failed', lines: [outcome] },
      ...[s.seconds, s.elapsed, s.goodput, s.requestsPerSecond, m.p95, m.ok, m.errors, s.limited, s.dropped, s.peakActive].map(fmt)];
  });
  const resources = rows(({ host: h, generator: g }) => [h.avgCpu, h.peakCpu, h.avgEdgeCpu, h.avgMain, h.avgWorker,
    h.avgNative, h.minFreeMb, g.cpu, g.lagP95, g.windowGoodput].map(fmt));
  const breakdown = group.flatMap(({ n, id, steps }) => steps.flatMap(s => {
    const cases = Object.keys(s.byCase).length ? s.byCase : { [id]: s.summary };
    return Object.entries(cases).map(([name, m]) => [n, s.name, fmt(s.target), name,
      ...[m.count, m.requests, m.p50, m.p95, m.p99, m.db.p95, m.errors, m.invalidResults, m.workerBusy].map(fmt),
      Object.entries(m.byStatus).map(([code, value]) => code + ' × ' + fmt(value)).join(', ') || dash]);
  }));
  return [
    ['Load steps', ['Projects', 'Step', 'Target/s', 'Outcome', 'Load s', 'Total s', 'OK ops/s', 'HTTP/s', 'p95 ms', 'OK', 'Errors', 'Quota', 'Missed', 'Peak active'], steps],
    ['Operations', ['Projects', 'Step', 'Target/s', 'Operation', 'Starts', 'HTTP calls', 'p50 ms', 'p95 ms', 'p99 ms', 'DB p95 ms', 'Errors',
      'Invalid 2xx', 'Busy 503', 'Status × count'], breakdown],
    ...(group.some(c => c.steps.some(s => s.host.v8Invocations !== null)) ? [[
      'Rust runtime samples',
      ['Projects', 'Step', 'Target/s', 'V8 calls', 'V8 errors', 'Context hits', 'Context misses', 'Peak contexts',
        'HTML hits', 'HTML misses', 'SQL reads', 'SQL writes', 'Peak open DBs', 'Peak open FDs'],
      rows(({ host: h }) => [h.v8Invocations, h.v8Errors, h.contextHits, h.contextMisses, h.peakCachedContexts,
        h.htmlHits, h.htmlMisses, h.sqlReads, h.sqlWrites, h.peakOpenDbs, h.peakOpenFds].map(fmt)),
    ]] : []),
    ['Resources', ['Projects', 'Step', 'Target/s', 'Host %', 'Peak host %', 'Edge %', 'Main thread %', 'Workers %', 'Native %',
      'Free MiB', 'Generator %', 'Lag p95 ms', 'Window OK/s'], resources],
  ];
}

const styles = `
*{box-sizing:border-box}body{margin:0 auto;padding:clamp(16px,4vw,56px);max-width:1380px;color:#183346;background:#f8fafc;
font:15px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}p{margin:.5rem 0;max-width:100ch;color:#42596b;overflow-wrap:anywhere}
h1,h2,h3{letter-spacing:-.02em;line-height:1.2}h1{font-size:clamp(26px,4vw,40px);margin:0 0 1rem}
h2{font-size:22px;margin:2.2rem 0 .75rem}h3{margin:1rem 0 .4rem;font-size:15px}
.scroll{overflow:auto;background:white;border:1px solid #d5e0e6;border-radius:10px;margin:12px 0}
table{width:100%;border-spacing:0;border-collapse:collapse;font-size:13px;white-space:nowrap;text-align:right}
th,td{padding:7px 10px}thead{background:#19384c;color:#fff}tbody tr+tr{border-top:1px solid #dce5eb}
tbody tr:nth-child(even){background:#f3f7fa}tbody tr:hover{background:#e8f1f7}
.matrix{text-align:left;white-space:normal}.matrix th,.matrix td{width:25%;min-width:160px;padding:12px;vertical-align:top}
.matrix strong{font-size:17px}.matrix td+td{border-left:2px solid white}
small{display:block;font-size:13px;margin-top:3px}.fast{background:#def4eb;color:#0c5948}
.slow{background:#fff0d4;color:#794610}.failed{background:#ffe5e2;color:#8f2f24}.empty{color:#607689;background:#edf2f6}
details{border-top:1px solid #d5e0e6;padding:14px 0}summary{cursor:pointer;font-size:17px;font-weight:650}
@media(max-width:720px){.matrix :is(th,td):first-child{position:sticky;left:0;min-width:126px;overflow-wrap:anywhere}
.matrix td:first-child{background:white;border-right:1px solid #d5e0e6}.matrix th:first-child{background:#19384c}.matrix strong{font-size:15px}}
@media print{body{padding:0}table{font-size:10px}td,th{padding:3px}.scroll{overflow:visible}}
`;

function table(headers, rows, isMatrix = false) {
  const cells = values => values.map(value => {
    if (!value.lines) return '<td>' + value + '</td>';
    const [main, ...sub] = value.lines;
    return '<td class="' + (value.tone || '') + '"><strong>' + main + '</strong>'
      + sub.map(line => '<small>' + line + '</small>').join('') + '</td>';
  }).join('');
  const markdown = values => '| ' + values.map(value => value.lines?.join(' · ') ?? value).join(' | ') + ' |';
  return {
    html: '<div class="scroll"><table class="' + (isMatrix ? 'matrix' : '') + '"><thead><tr>'
      + headers.map(h => '<th scope="col">' + h + '</th>').join('') + '</tr></thead><tbody>'
      + rows.map(row => '<tr>' + cells(row) + '</tr>').join('') + '</tbody></table></div>',
    md: [markdown(headers), markdown(headers.map(() => '---')), ...rows.map(markdown)].join('\n'),
  };
}

export function writeMatrix(directory, report) {
  const data = sanitize(report);
  const title = 'VPS capacity by project count';
  const intro = [
    data.startedAt + ' → ' + (data.finishedAt ?? 'unfinished') + ' · vps10gb · ' + data.runtime + ' · ' + data.version + ' · Editor ' + data.editor,
    'Cleanup ' + (data.cleanup ? 'confirmed' : 'unconfirmed') + ' · Recovery checks · '
      + (data.recovery.map(r => r.n + (r.n === 1 ? ' project ' : ' projects ') + (r.ok ? 'passed' : 'failed')).join(' / ') || dash),
    'Each cell shows the highest measured rate across all projects combined. Only full steps with zero errors and zero missed starts qualify.',
    '≥ marks a clean run through the configured ceiling. A dash means no qualifying measurement. Targets are scheduled operations per second.',
    'Unstable means the same target missed the table criteria in another step. Quota includes HTTP 429 and rate limits inside rendered pages.',
  ];
  const notes = [
    'OK ops/s and HTTP/s include the time to finish outstanding requests. A verified order takes two HTTP calls. Mixed traffic combines operations with different call counts.',
    'Latency percentiles cover successful operations only. Status counts use one outcome per operation. Window OK/s counts completions during the load window.',
    'Host CPU includes I/O wait. Edge, main thread, workers, native threads and generator CPU use 100% per core. Free MiB is the minimum available host memory.',
  ];
  const groups = new Map(Object.entries(Object.groupBy(data.cells, c => c.id)));
  const html = ['<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>' + title + '</title><style>' + styles + '</style><body><h1>' + title + '</h1>'];
  const md = ['# ' + title];
  function section(tag, text, prefix = '') {
    html.push('<' + tag + '>' + text + '</' + tag + '>');
    md.push(prefix + text);
  }
  const add = pair => { html.push(pair.html); md.push(pair.md); };
  for (const text of intro) section('p', text);
  for (const [key, name] of [['best', 'Highest error-free throughput'], ['fast', 'Error-free throughput below 500 ms at p95']]) {
    section('h2', name, '## ');
    add(table(['Operation', '1 project', '2 projects', '10 projects'], matrix(groups, key), true));
  }
  section('h2', 'Step details', '## ');
  for (const text of notes) section('p', text);
  for (const group of groups.values()) {
    group.sort((a, b) => a.n - b.n);
    const heading = group[0].title + ' · ' + group[0].id;
    html.push('<details><summary>' + heading + '</summary>');
    md.push('### ' + heading);
    section('p', group.map(c => c.n + (c.n === 1 ? ' project' : ' projects') + ' · ' + c.stop).join(' / '));
    for (const [name, headers, rows] of tables(group)) {
      section('h3', name, '#### ');
      add(table(headers, rows));
    }
    html.push('</details>');
  }
  html.push('</body></html>');
  mkdirSync(directory, { recursive: true });
  for (const [extension, content] of Object.entries({ json: JSON.stringify(data, null, 2), md: md.join('\n\n'), html: html.join('\n') })) {
    writeFileSync(join(directory, 'report.' + extension), content + '\n');
  }
  return data;
}
