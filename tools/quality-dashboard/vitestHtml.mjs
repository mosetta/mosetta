#!/usr/bin/env node
// Static interactive Vitest HTML report generator from Vitest JSON reporter output (--reporter=json).
// Produces a self-contained HTML tree with search, status filters, timings, and dark/light theme.
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  let input = 'reports/unit.json';
  let outDir = 'reports/vitest-html';
  let title = 'Mosetta Unit Tests — Vitest Report';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--in' && argv[i + 1]) input = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) outDir = argv[++i];
    else if (argv[i] === '--title' && argv[i + 1]) title = argv[++i];
  }
  return { input: path.resolve(input), outDir: path.resolve(outDir), title };
}

function normalizePath(filePath) {
  const norm = String(filePath ?? '').replaceAll('\\', '/');
  const idx = norm.indexOf('/packages/');
  if (idx !== -1) return norm.slice(idx + 1);
  const aIdx = norm.indexOf('/apps/');
  if (aIdx !== -1) return norm.slice(aIdx + 1);
  return path.basename(norm);
}

function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function buildVitestHtmlReport({ inputPath, outDir, title = 'Mosetta Unit Tests — Vitest Report' }) {
  if (!fs.existsSync(inputPath)) {
    throw new Error(`vitestHtml: missing input JSON at ${inputPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const files = (raw.testResults ?? []).map((tr) => {
    const durationMs = Math.max(0, Math.round((tr.endTime ?? 0) - (tr.startTime ?? 0)));
    const tests = (tr.assertionResults ?? []).map((a) => ({
      name: a.fullName || a.title || 'unnamed',
      status: a.status || 'passed',
      durationMs: Math.round(a.duration ?? 0),
    }));
    return {
      file: normalizePath(tr.name),
      status: tr.status || (tests.some((t) => t.status === 'failed') ? 'failed' : 'passed'),
      durationMs,
      passed: tests.filter((t) => t.status === 'passed').length,
      failed: tests.filter((t) => t.status === 'failed').length,
      skipped: tests.filter((t) => t.status === 'pending' || t.status === 'skipped').length,
      tests,
    };
  }).sort((a, b) => b.failed - a.failed || b.durationMs - a.durationMs);

  const summary = {
    generatedAt: new Date().toISOString(),
    success: Boolean(raw.success),
    numTotalTestSuites: raw.numTotalTestSuites ?? files.length,
    numPassedTestSuites: raw.numPassedTestSuites ?? files.filter((f) => f.status === 'passed').length,
    numFailedTestSuites: raw.numFailedTestSuites ?? files.filter((f) => f.status === 'failed').length,
    numTotalTests: raw.numTotalTests ?? files.reduce((s, f) => s + f.tests.length, 0),
    numPassedTests: raw.numPassedTests ?? files.reduce((s, f) => s + f.passed, 0),
    numFailedTests: raw.numFailedTests ?? files.reduce((s, f) => s + f.failed, 0),
    totalDurationMs: files.reduce((s, f) => s + f.durationMs, 0),
  };

  const payload = JSON.stringify({ summary, files }).replaceAll('<', '\\u003c');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { --bg:#0d1117; --card:#161b22; --border:#30363d; --fg:#e6edf3; --muted:#8b949e; --ok:#3fb950; --bad:#f85149; --warn:#d29922; --accent:#58a6ff; }
  [data-theme="light"] { --bg:#f6f8fa; --card:#ffffff; --border:#d0d7de; --fg:#1f2328; --muted:#57606a; --ok:#1a7f37; --bad:#cf222e; --warn:#9a6700; --accent:#0969da; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--fg); line-height:1.45; }
  .wrap { max-width:1180px; margin:0 auto; padding:24px 20px 48px; }
  header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; margin-bottom:20px; }
  h1 { margin:0; font-size:20px; }
  .sub { color:var(--muted); font-size:13px; }
  .actions { display:flex; gap:8px; align-items:center; }
  a.btn, button.btn { background:var(--card); color:var(--fg); border:1px solid var(--border); border-radius:8px; padding:6px 12px; font-size:13px; text-decoration:none; cursor:pointer; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:18px; }
  .kpi { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:12px 14px; }
  .kpi .lbl { font-size:12px; color:var(--muted); }
  .kpi .val { font-size:22px; font-weight:700; margin-top:4px; }
  .ok { color:var(--ok); } .bad { color:var(--bad); } .warn { color:var(--warn); }
  .controls { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:14px; }
  input[type="search"] { flex:1; min-width:220px; background:var(--card); color:var(--fg); border:1px solid var(--border); border-radius:8px; padding:8px 12px; font-size:13px; }
  .pill { background:var(--card); color:var(--fg); border:1px solid var(--border); border-radius:999px; padding:6px 12px; font-size:12px; cursor:pointer; }
  .pill.active { border-color:var(--accent); color:var(--accent); font-weight:600; }
  details.suite { background:var(--card); border:1px solid var(--border); border-radius:10px; margin-bottom:8px; overflow:hidden; }
  summary { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 14px; cursor:pointer; list-style:none; font-size:13px; }
  summary::-webkit-details-marker { display:none; }
  .s-name { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12.5px; word-break:break-all; }
  .s-meta { display:flex; gap:10px; align-items:center; flex-shrink:0; font-size:12px; color:var(--muted); }
  .badge { padding:2px 8px; border-radius:999px; font-weight:600; font-size:11px; }
  .badge.ok { background:rgba(63,185,80,.15); color:var(--ok); }
  .badge.bad { background:rgba(248,81,73,.15); color:var(--bad); }
  .tests { border-top:1px solid var(--border); padding:6px 14px 10px; }
  .test { display:flex; justify-content:space-between; gap:12px; padding:5px 0; border-bottom:1px dashed var(--border); font-size:12.5px; }
  .test:last-child { border-bottom:none; }
  .ms { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; color:var(--muted); flex-shrink:0; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>${escapeHtml(title)}</h1>
      <div class="sub">Interactive test file tree &amp; timings &middot; Generated ${escapeHtml(summary.generatedAt)}</div>
    </div>
    <div class="actions">
      <a class="btn" href="../../">&larr; Quality Dashboard</a>
      <button class="btn" id="themeBtn" type="button">Light theme</button>
    </div>
  </header>
  <div class="kpis" id="kpis"></div>
  <div class="controls">
    <input id="q" type="search" placeholder="Filter test files or test names..." />
    <button class="pill active" data-f="all" type="button">All</button>
    <button class="pill" data-f="failed" type="button">Failed</button>
    <button class="pill" data-f="slow" type="button">Slow (&gt;500ms)</button>
  </div>
  <div id="list"></div>
</div>
<script>
const DATA = ${payload};
const s = DATA.summary;
const fmtMs = (ms) => ms >= 1000 ? (ms / 1000).toFixed(2) + 's' : ms + 'ms';
document.getElementById('kpis').innerHTML = [
  ['Test Files', s.numPassedTestSuites + ' / ' + s.numTotalTestSuites, s.numFailedTestSuites ? 'bad' : 'ok'],
  ['Tests Passed', s.numPassedTests + ' / ' + s.numTotalTests, s.numFailedTests ? 'bad' : 'ok'],
  ['Failed', String(s.numFailedTests), s.numFailedTests ? 'bad' : 'ok'],
  ['Total Duration', fmtMs(s.totalDurationMs), ''],
].map(([l, v, c]) => '<div class="kpi"><div class="lbl">' + l + '</div><div class="val ' + c + '">' + v + '</div></div>').join('');

let filter = 'all';
let query = '';
const esc = (x) => String(x).replace(/[&<>"]/g, (m) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[m]));
function render() {
  const ql = query.trim().toLowerCase();
  const rows = DATA.files.filter((f) => {
    if (filter === 'failed' && f.failed === 0) return false;
    if (filter === 'slow' && f.durationMs < 500) return false;
    if (!ql) return true;
    return f.file.toLowerCase().includes(ql) || f.tests.some((t) => t.name.toLowerCase().includes(ql));
  });
  document.getElementById('list').innerHTML = rows.length ? rows.map((f) => {
    const tests = ql ? f.tests.filter((t) => f.file.toLowerCase().includes(ql) || t.name.toLowerCase().includes(ql)) : f.tests;
    return '<details class="suite"' + (f.failed ? ' open' : '') + '>'
      + '<summary><span class="s-name">' + esc(f.file) + '</span>'
      + '<span class="s-meta"><span class="badge ' + (f.failed ? 'bad' : 'ok') + '">' + f.passed + '/' + f.tests.length + '</span>'
      + '<span class="ms">' + fmtMs(f.durationMs) + '</span></span></summary>'
      + '<div class="tests">' + tests.map((t) =>
          '<div class="test"><span><span class="' + (t.status === 'failed' ? 'bad' : 'ok') + '">' + (t.status === 'failed' ? '&#x2717;' : '&#x2713;') + '</span> ' + esc(t.name) + '</span>'
          + '<span class="ms">' + fmtMs(t.durationMs) + '</span></div>'
        ).join('') + '</div></details>';
  }).join('') : '<div class="sub">No matching test files.</div>';
}
document.getElementById('q').addEventListener('input', (e) => { query = e.target.value; render(); });
document.querySelectorAll('.pill').forEach((btn) => btn.addEventListener('click', () => {
  document.querySelectorAll('.pill').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  filter = btn.dataset.f;
  render();
}));
const themeBtn = document.getElementById('themeBtn');
themeBtn.addEventListener('click', () => {
  const light = document.documentElement.getAttribute('data-theme') === 'light';
  document.documentElement.setAttribute('data-theme', light ? 'dark' : 'light');
  themeBtn.textContent = light ? 'Light theme' : 'Dark theme';
});
render();
</script>
</body>
</html>
`;
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf8');
  return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { input, outDir, title } = parseArgs(process.argv.slice(2));
  const summary = buildVitestHtmlReport({ inputPath: input, outDir, title });
  console.log(`vitestHtml: wrote ${path.join(outDir, 'index.html')} (${summary.numPassedTests}/${summary.numTotalTests} tests)`);
}
