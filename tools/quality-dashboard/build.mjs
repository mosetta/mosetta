#!/usr/bin/env node
// Builds the static Quality Dashboard bundle into dist-pages/ (/quality/ + root redirect).
// Leaves /di/ completely untouched for PM-0027.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOSETTA_ROOT = path.resolve(HERE, '../..');

const ROOT_REDIRECT_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="refresh" content="0; url=./quality/" />
  <title>Mosetta Platform</title>
</head>
<body>
  <p>Redirecting to <a href="./quality/">Mosetta Quality Dashboard</a>…</p>
</body>
</html>
`;

const QUALITY_HTML = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Mosetta Quality Dashboard</title>
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <header class="topbar">
    <div class="topbar__brand">
      <span class="badge badge--accent">MOSETTA</span>
      <h1>Platform Quality Dashboard</h1>
    </div>
    <div class="topbar__meta">
      <span id="meta-sha" class="mono">loading…</span>
      <span id="meta-time" class="muted"></span>
      <button id="theme-toggle" class="btn" type="button">Light theme</button>
    </div>
  </header>

  <main class="grid">
    <section class="card card--full" id="section-overview">
      <h2>1. Overview &amp; Static Gates</h2>
      <div id="overview-kpis" class="kpis"></div>
      <div id="static-gates" class="pills"></div>
    </section>

    <section class="card" id="section-registries">
      <h2>2. UI &amp; ServerAction Registries</h2>
      <div id="registries-body" class="stack"></div>
    </section>

    <section class="card" id="section-integration">
      <h2>3. Integration &amp; workerd Classification</h2>
      <div id="integration-body" class="stack"></div>
    </section>

    <section class="card card--full" id="section-environments">
      <h2>4. Environment Matrix (local / stage-vps / stage-cf / prod)</h2>
      <div id="env-grid" class="env-grid"></div>
      <h3>Recent CI Runs (mosetta/mosetta main)</h3>
      <div class="table-wrap"><table id="runs-table"><thead><tr><th>Workflow</th><th>SHA</th><th>Status</th><th>Started</th><th>Run</th></tr></thead><tbody></tbody></table></div>
    </section>

    <section class="card card--full" id="section-coverage">
      <h2>5. Unit Tests &amp; v8 Code Coverage (per package + ratchet floors)</h2>
      <div id="coverage-summary" class="kpis"></div>
      <div class="table-wrap"><table id="coverage-table"><thead><tr><th>Repo</th><th>Package</th><th>Lines %</th><th>Ratchet Floor</th><th>Branches %</th><th>Funcs %</th><th>Files</th></tr></thead><tbody></tbody></table></div>
    </section>

    <section class="card card--full" id="section-trends">
      <h2>6. Latency &amp; Coverage Trends</h2>
      <div id="trends-chart" class="chart-wrap"></div>
      <div class="table-wrap"><table id="history-table"><thead><tr><th>Timestamp</th><th>SHA</th><th>mosetta v8 %</th><th>UI 0-cases</th><th>Actions %</th><th>stage-vps ms</th><th>stage-cf ms</th><th>prod ms</th></tr></thead><tbody></tbody></table></div>
    </section>
  </main>

  <script type="module" src="./app.js"></script>
</body>
</html>
`;

const QUALITY_CSS = `:root[data-theme="dark"] {
  --bg: #0b0f17;
  --surface: #121826;
  --surface-2: #182133;
  --border: #26324a;
  --text: #e6edf7;
  --muted: #93a4bf;
  --accent: #4f9cff;
  --ok: #2ecc71;
  --warn: #f1c40f;
  --fail: #ff5c6c;
}
:root[data-theme="light"] {
  --bg: #f5f7fb;
  --surface: #ffffff;
  --surface-2: #eef2f8;
  --border: #d5dfed;
  --text: #141d2e;
  --muted: #52627d;
  --accent: #1d6fe2;
  --ok: #18864b;
  --warn: #b77900;
  --fail: #c92a3e;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.45;
}
.topbar {
  display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
  gap: 1rem; padding: 1rem 1.5rem; border-bottom: 1px solid var(--border); background: var(--surface);
}
.topbar__brand { display: flex; align-items: center; gap: 0.75rem; }
.topbar__brand h1 { margin: 0; font-size: 1.15rem; }
.topbar__meta { display: flex; align-items: center; gap: 0.75rem; font-size: 0.875rem; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.muted { color: var(--muted); }
.btn {
  background: var(--surface-2); color: var(--text); border: 1px solid var(--border);
  border-radius: 6px; padding: 0.35rem 0.75rem; cursor: pointer; font-size: 0.85rem;
}
.grid {
  max-width: 1320px; margin: 1.5rem auto; padding: 0 1.25rem;
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1.25rem;
}
@media (max-width: 900px) { .grid { grid-template-columns: 1fr; } }
.card {
  background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 1.1rem 1.25rem;
}
.card--full { grid-column: 1 / -1; }
.card h2 { margin: 0 0 0.85rem; font-size: 1rem; }
.card h3 { margin: 1.1rem 0 0.5rem; font-size: 0.9rem; color: var(--muted); }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 0.75rem; margin-bottom: 0.75rem; }
.kpi {
  background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 0.75rem;
}
.kpi__label { font-size: 0.75rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.kpi__val { font-size: 1.4rem; font-weight: 700; margin-top: 0.25rem; }
.pills { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.badge {
  display: inline-block; padding: 0.2rem 0.55rem; border-radius: 999px; font-size: 0.75rem; font-weight: 600;
  border: 1px solid var(--border); background: var(--surface-2);
}
.badge--accent { background: var(--accent); color: #fff; border-color: transparent; }
.badge--ok { color: var(--ok); border-color: var(--ok); }
.badge--fail { color: var(--fail); border-color: var(--fail); }
.badge--warn { color: var(--warn); border-color: var(--warn); }
.stack { display: flex; flex-direction: column; gap: 0.6rem; }
.env-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 0.85rem; }
.env-card { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem; }
.env-card__head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.4rem; }
.probe-row { display: flex; justify-content: space-between; font-size: 0.82rem; padding: 0.2rem 0; border-top: 1px solid var(--border); }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
th, td { text-align: left; padding: 0.45rem 0.6rem; border-bottom: 1px solid var(--border); }
th { color: var(--muted); font-weight: 600; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.bar { display: inline-block; width: 72px; height: 7px; background: var(--surface-2); border-radius: 4px; overflow: hidden; vertical-align: middle; margin-right: 0.4rem; }
.bar__fill { display: block; height: 100%; background: var(--ok); }
.bar__fill--warn { background: var(--warn); }
.chart-wrap { width: 100%; overflow-x: auto; margin-bottom: 0.75rem; }
`;

const QUALITY_JS = `const root = document.documentElement;
const btn = document.getElementById('theme-toggle');
const saved = localStorage.getItem('mosetta-qd-theme');
if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
const syncBtn = () => { btn.textContent = root.dataset.theme === 'dark' ? 'Light theme' : 'Dark theme'; };
syncBtn();
btn.addEventListener('click', () => {
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('mosetta-qd-theme', root.dataset.theme);
  syncBtn();
});

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const badge = (ok, label) => \`<span class="badge \${ok === true ? 'badge--ok' : ok === false ? 'badge--fail' : 'badge--warn'}">\${esc(label)}</span>\`;

async function boot() {
  const [latest, history] = await Promise.all([
    fetch('./data/latest.json').then((r) => r.json()),
    fetch('./data/history.json').then((r) => r.json()).catch(() => ({ snapshots: [] })),
  ]);

  document.getElementById('meta-sha').textContent = \`main@\${latest.sha}\`;
  document.getElementById('meta-time').textContent = new Date(latest.generatedAt).toUTCString();

  const mCov = latest.coverage?.mosetta;
  const ui = latest.uiRegistry;
  const act = latest.actionRegistry;
  const integ = latest.integration;

  document.getElementById('overview-kpis').innerHTML = [
    ['v8 Unit Coverage (mosetta)', mCov ? \`\${mCov.totalLinesPct}%\` : 'n/a', mCov?.ratchetMinLines ? \`floor ≥ \${mCov.ratchetMinLines}%\` : ''],
    ['UI Surfaces Covered', ui ? \`\${ui.surfacesCovered}/\${ui.surfacesTotal}\` : 'n/a', ui ? \`\${ui.surfacesZeroCases} empty\` : ''],
    ['ServerActions Covered', act ? \`\${act.covered}/\${act.total}\` : 'n/a', act ? \`\${act.coveragePct}%\` : ''],
    ['Integration Suites', integ ? \`\${integ.totalFiles} files\` : 'n/a', integ ? \`\${integ.workerdFiles} workerd · \${integ.jsdomFiles} jsdom\` : ''],
  ].map(([l, v, sub]) => \`<div class="kpi"><div class="kpi__label">\${esc(l)}</div><div class="kpi__val">\${esc(v)}</div><div class="muted" style="font-size:0.78rem">\${esc(sub)}</div></div>\`).join('');

  const gates = latest.staticGates || {};
  document.getElementById('static-gates').innerHTML = Object.entries(gates)
    .map(([k, v]) => badge(v, \`\${k}: \${v === true ? 'PASS' : v === false ? 'FAIL' : 'N/A'}\`))
    .join('');

  document.getElementById('registries-body').innerHTML = \`
    <div><strong>UI Registry:</strong> \${ui ? \`\${ui.surfacesCovered}/\${ui.surfacesTotal} surfaces (\${ui.surfacesZeroCases} with 0 cases), \${ui.casesAutomated}/\${ui.casesTotal} cases (jsdom: \${ui.jsdomAutomated}, browser: \${ui.browserAutomated})\` : 'No report loaded'}</div>
    <div><strong>Action Registry:</strong> \${act ? \`\${act.covered}/\${act.total} (\${act.coveragePct}%) across \${act.serverFiles} server entrypoints — classes: \${Object.entries(act.classes || {}).map(([k, v]) => \`\${k} \${v}/\${act.total}\`).join(', ')}\` : 'No report loaded'}</div>
  \`;

  document.getElementById('integration-body').innerHTML = integ
    ? Object.entries(integ.summary || {}).map(([k, v]) => \`<div class="probe-row"><span class="mono">\${esc(k)}</span><strong>\${esc(v)} files</strong></div>\`).join('')
    : '<p class="muted">No classification loaded</p>';

  document.getElementById('env-grid').innerHTML = (latest.environments || []).map((env) => \`
    <div class="env-card">
      <div class="env-card__head"><strong>\${esc(env.label)}</strong>\${badge(env.ok, env.ok ? 'HEALTHY' : 'DEGRADED')}</div>
      <div class="muted" style="font-size:0.8rem;margin-bottom:0.45rem">\${esc(env.mode)}</div>
      \${(env.probes || []).map((p) => \`<div class="probe-row"><a href="\${esc(p.url)}" target="_blank" rel="noopener">\${esc(p.label)}</a><span class="mono">\${p.status || 'ERR'} · \${p.latencyMs}ms</span></div>\`).join('')}
    </div>
  \`).join('');

  document.querySelector('#runs-table tbody').innerHTML = (latest.recentRuns || []).slice(0, 10).map((r) => \`
    <tr>
      <td>\${esc(r.name)}</td>
      <td class="mono">\${esc(r.sha)}</td>
      <td>\${badge(r.conclusion === 'success' ? true : r.conclusion === 'failure' ? false : null, r.conclusion || r.status)}</td>
      <td class="muted">\${esc(r.createdAt?.slice(0, 19).replace('T', ' '))}Z</td>
      <td><a href="\${esc(r.url)}" target="_blank" rel="noopener">#\${esc(r.id)}</a></td>
    </tr>
  \`).join('');

  const pkgs = [...(mCov?.packages || []), ...(latest.coverage?.cloud?.packages || [])];
  document.getElementById('coverage-summary').innerHTML = [mCov, latest.coverage?.cloud].filter(Boolean).map((c) => \`
    <div class="kpi"><div class="kpi__label">\${esc(c.repo)} (\${c.packageCount} pkgs)</div><div class="kpi__val">\${c.totalLinesPct}%</div><div class="muted" style="font-size:0.78rem">branches \${c.totalBranchesPct}% · funcs \${c.totalFunctionsPct}% · floor ≥ \${c.ratchetMinLines ?? 'n/a'}%</div></div>
  \`).join('');

  document.querySelector('#coverage-table tbody').innerHTML = pkgs.map((p) => \`
    <tr>
      <td class="mono">\${esc(p.repo)}</td>
      <td class="mono">\${esc(p.package)}</td>
      <td><span class="bar"><span class="bar__fill \${p.linesPct < 80 ? 'bar__fill--warn' : ''}" style="width:\${Math.min(100, p.linesPct)}%"></span></span><strong>\${p.linesPct}%</strong> <span class="muted">(\${p.linesCovered}/\${p.linesTotal})</span></td>
      <td class="mono">\${p.ratchetMinLines != null ? \`≥ \${p.ratchetMinLines}%\` : '—'}</td>
      <td class="mono">\${p.branchesPct}%</td>
      <td class="mono">\${p.functionsPct}%</td>
      <td class="mono">\${p.files}</td>
    </tr>
  \`).join('');

  const snaps = history.snapshots || [];
  document.querySelector('#history-table tbody').innerHTML = [...snaps].reverse().slice(0, 15).map((s) => \`
    <tr>
      <td class="muted">\${esc(s.generatedAt?.slice(0, 19).replace('T', ' '))}Z</td>
      <td class="mono">\${esc(s.sha)}</td>
      <td class="mono">\${s.mosettaLinesPct != null ? \`\${s.mosettaLinesPct}%\` : '—'}</td>
      <td class="mono">\${s.uiSurfacesZeroCases ?? '—'}</td>
      <td class="mono">\${s.actionCoveragePct != null ? \`\${s.actionCoveragePct}%\` : '—'}</td>
      <td class="mono">\${s.stageVpsLatencyMs ?? '—'}</td>
      <td class="mono">\${s.stageCfLatencyMs ?? '—'}</td>
      <td class="mono">\${s.prodLatencyMs ?? '—'}</td>
    </tr>
  \`).join('');
}

boot().catch((err) => {
  document.getElementById('meta-sha').textContent = 'Failed to load dashboard data';
  console.error(err);
});
`;

export function buildDashboard({ outDir = path.join(MOSETTA_ROOT, 'dist-pages') } = {}) {
  const qualityDir = path.join(outDir, 'quality');
  fs.mkdirSync(qualityDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'index.html'), ROOT_REDIRECT_HTML, 'utf8');
  fs.writeFileSync(path.join(outDir, '.nojekyll'), '', 'utf8');
  fs.writeFileSync(path.join(qualityDir, 'index.html'), QUALITY_HTML, 'utf8');
  fs.writeFileSync(path.join(qualityDir, 'styles.css'), QUALITY_CSS, 'utf8');
  fs.writeFileSync(path.join(qualityDir, 'app.js'), QUALITY_JS, 'utf8');
  return { outDir, qualityDir };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--out');
  const outDir = idx >= 0 && args[idx + 1] ? path.resolve(args[idx + 1]) : path.join(MOSETTA_ROOT, 'dist-pages');
  buildDashboard({ outDir });
  console.log(`quality-dashboard: built static site in ${outDir} (/quality/ + root redirect)`);
}
