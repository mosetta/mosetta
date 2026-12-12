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
    <div class="topbar__inner">
      <div class="topbar__brand">
        <span class="badge badge--accent">MOSETTA</span>
        <h1>Platform Quality Dashboard</h1>
      </div>
      <div class="topbar__meta">
        <span id="meta-sha" class="mono">loading…</span>
        <span id="meta-time" class="muted"></span>
        <button id="theme-toggle" class="btn" type="button">Light theme</button>
      </div>
    </div>
  </header>

  <main class="grid">
    <section class="card card--full" id="section-overview">
      <div class="card__head">
        <div>
          <h2>1. Overview &amp; Static Gates</h2>
          <p class="card__desc">Overall platform health on <code>main</code>: automated static analysis, unit test coverage, UI/API registries, and quick links to interactive HTML reports.</p>
        </div>
        <div class="btn-row" id="overview-report-links"></div>
      </div>
      <div id="overview-kpis" class="kpis"></div>
      <div id="static-gates" class="pills"></div>
    </section>

    <section class="card" id="section-registries">
      <h2>2. UI &amp; Backend Coverage</h2>
      <p class="card__desc">Every user-facing screen and every server action is inventoried and gated. Tracks both fast local checks and real browser / live stage E2E verification.</p>
      <div id="registries-body" class="reg-grid"></div>
    </section>

    <section class="card" id="section-integration">
      <h2>3. Integration &amp; Runtime Suites</h2>
      <p class="card__desc">How integration test suites are split across build tools, SSR/DOM runtime, isolated servers, adapter parity, and full E2E — separated into PR-gate vs live-stage checks.</p>
      <div id="integration-body" class="stack"></div>
    </section>

    <section class="card card--full" id="section-parity">
      <div class="card__head">
        <div>
          <h2>4. 3-Adapter Contract Parity Matrix (dev-runtime &harr; stage-vps &harr; stage-cf)</h2>
          <p class="card__desc">Unified 17-scenario contract suite verifying identical protocol behavior across all three Layer 1 adapters with zero provider-specific skips (<code>push</code>, <code>publish</code>, <code>media</code>, <code>secrets</code>, <code>ServerAction</code>, <code>RBAC</code>, <code>CAS conflict</code>, <code>upgrade/rollback</code>, <code>traceId</code>, <code>GC dry-run</code>).</p>
        </div>
        <div id="parity-overall-badge"></div>
      </div>
      <div id="parity-kpis" class="kpis"></div>
      <div class="table-wrap"><table id="parity-table"><thead><tr><th>Category</th><th>Contract Scenario</th><th>dev-runtime (Node)</th><th>stage-vps (Self-Host)</th><th>stage-cf (Cloudflare)</th></tr></thead><tbody></tbody></table></div>
    </section>

    <section class="card card--full" id="section-environments">
      <h2>5. Environment Matrix (local / stage-vps / stage-cf / prod)</h2>
      <p class="card__desc">Live availability and response speed across all four environments, latest deploy/test commit status, and live E2E canary suite results with direct Playwright HTML report links.</p>
      <div id="env-grid" class="env-grid"></div>
      <h3>Recent CI Runs (mosetta/mosetta main)</h3>
      <div class="table-wrap"><table id="runs-table"><thead><tr><th>Workflow</th><th>SHA</th><th>Status</th><th>Started</th><th>Run</th></tr></thead><tbody></tbody></table></div>
    </section>

    <section class="card card--full" id="section-coverage">
      <div class="card__head">
        <div>
          <h2>6. Unit Tests &amp; v8 Code Coverage</h2>
          <p class="card__desc">Line, branch, and function coverage across packages in <code>mosetta</code> and <code>mosetta-cloud</code>, enforced by per-package ratchet floors that never allow regressions.</p>
        </div>
        <div class="btn-row" id="coverage-report-links"></div>
      </div>
      <div id="coverage-summary" class="kpis"></div>
      <div class="table-wrap"><table id="coverage-table"><thead><tr><th>Repo</th><th>Package</th><th>Lines %</th><th>Ratchet Floor</th><th>Branches %</th><th>Funcs %</th><th>Files</th></tr></thead><tbody></tbody></table></div>
    </section>

    <section class="card card--full" id="section-trends">
      <h2>7. Trends &amp; Performance</h2>
      <p class="card__desc">Historical trend of unit test coverage against its ratchet floor and live Cloudflare performance benchmarks (<code>p50</code> / <code>p95</code> / <code>p99</code>) with automatic regression highlighting.</p>
      <div id="trends-charts" class="charts-grid"></div>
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
  --orange: #f39c12;
  --fail: #ff5c6c;
  --purple: #a78bfa;
  --teal: #2dd4bf;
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
  --orange: #c2410c;
  --fail: #c92a3e;
  --purple: #7c3aed;
  --teal: #0d9488;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.45;
  overflow-x: hidden;
}
.topbar {
  border-bottom: 1px solid var(--border);
  background: var(--surface);
  width: 100%;
}
.topbar__inner {
  max-width: 1320px;
  margin: 0 auto;
  padding: 0.9rem 1.25rem;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem 1rem;
}
.topbar__brand { display: flex; align-items: center; gap: 0.75rem; min-width: 0; }
.topbar__brand h1 { margin: 0; font-size: 1.1rem; }
.topbar__meta {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end;
  gap: 0.6rem 0.75rem; font-size: 0.85rem; max-width: 100%;
}
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.muted { color: var(--muted); }
.btn, a.btn {
  display: inline-flex; align-items: center; gap: 0.35rem;
  background: var(--surface-2); color: var(--text); border: 1px solid var(--border);
  border-radius: 6px; padding: 0.38rem 0.75rem; cursor: pointer; font-size: 0.82rem;
  white-space: nowrap; flex-shrink: 0; text-decoration: none; font-weight: 500;
}
.btn:hover, a.btn:hover { border-color: var(--accent); text-decoration: none; }
.btn--primary { border-color: var(--accent); color: var(--accent); }
.btn-row { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.grid {
  max-width: 1320px; margin: 1.4rem auto; padding: 0 1.25rem 2rem;
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1.25rem;
}
@media (max-width: 960px) { .grid { grid-template-columns: 1fr; } }
.card {
  background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 1.15rem 1.25rem;
  min-width: 0;
}
.card--full { grid-column: 1 / -1; }
.card__head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 0.75rem; margin-bottom: 0.5rem; }
.card h2 { margin: 0 0 0.3rem; font-size: 1.02rem; }
.card__desc { margin: 0 0 0.9rem; font-size: 0.84rem; color: var(--muted); max-width: 78ch; }
.card__desc code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; color: var(--text); background: var(--surface-2); padding: 0.08rem 0.3rem; border-radius: 4px; }
.card h3 { margin: 1.1rem 0 0.5rem; font-size: 0.88rem; color: var(--muted); }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 0.75rem; margin-bottom: 0.75rem; }
.kpi {
  background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 0.75rem;
}
.kpi__label { font-size: 0.73rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.kpi__val { font-size: 1.38rem; font-weight: 700; margin-top: 0.25rem; }
.pills { display: flex; flex-wrap: wrap; gap: 0.45rem; }
.badge {
  display: inline-block; padding: 0.18rem 0.52rem; border-radius: 999px; font-size: 0.73rem; font-weight: 600;
  border: 1px solid var(--border); background: var(--surface-2); white-space: nowrap;
}
.badge--accent { background: var(--accent); color: #fff; border-color: transparent; }
.badge--ok { color: var(--ok); border-color: var(--ok); }
.badge--fail { color: var(--fail); border-color: var(--fail); }
.badge--warn { color: var(--warn); border-color: var(--warn); }
.badge--orange { color: var(--orange); border-color: var(--orange); }
.stack { display: flex; flex-direction: column; gap: 0.7rem; }
.reg-grid { display: grid; grid-template-columns: 1fr; gap: 0.9rem; }
.panel { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem 0.95rem; }
.panel__head { display: flex; justify-content: space-between; align-items: baseline; gap: 0.5rem; margin-bottom: 0.55rem; }
.panel__title { font-weight: 700; font-size: 0.92rem; }
.meter-row { display: grid; grid-template-columns: 145px 1fr 68px; align-items: center; gap: 0.55rem; font-size: 0.8rem; margin: 0.32rem 0; }
.meter { height: 8px; background: var(--surface); border: 1px solid var(--border); border-radius: 999px; overflow: hidden; }
.meter__fill { height: 100%; border-radius: 999px; background: var(--ok); }
.meter__fill--accent { background: var(--accent); }
.meter__fill--purple { background: var(--purple); }
.meter__fill--teal { background: var(--teal); }
.meter__fill--warn { background: var(--warn); }
.stacked-bar { display: flex; width: 100%; height: 18px; border-radius: 8px; overflow: hidden; border: 1px solid var(--border); background: var(--surface-2); }
.stacked-seg { height: 100%; transition: opacity 0.15s; }
.legend { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 0.45rem; }
.legend-item { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px; padding: 0.42rem 0.6rem; font-size: 0.8rem; }
.legend-dot { width: 10px; height: 10px; border-radius: 3px; flex-shrink: 0; display: inline-block; margin-right: 0.4rem; }
.split-banner { display: grid; grid-template-columns: 1fr 1fr; gap: 0.6rem; }
@media (max-width: 600px) { .split-banner { grid-template-columns: 1fr; } }
.env-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 0.9rem; }
.env-card { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 0.9rem; display: flex; flex-direction: column; gap: 0.55rem; }
.env-card__head { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; }
.env-block { border-top: 1px solid var(--border); padding-top: 0.45rem; }
.env-block__title { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin-bottom: 0.3rem; }
.probe-row { display: flex; justify-content: space-between; align-items: center; font-size: 0.8rem; padding: 0.18rem 0; }
.lat-fast { color: var(--ok); font-weight: 600; }
.lat-mid { color: var(--warn); font-weight: 600; }
.lat-slow { color: var(--orange); font-weight: 600; }
.lat-err { color: var(--fail); font-weight: 600; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 0.84rem; }
th, td { text-align: left; padding: 0.45rem 0.6rem; border-bottom: 1px solid var(--border); }
th { color: var(--muted); font-weight: 600; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.bar { display: inline-block; width: 72px; height: 7px; background: var(--surface-2); border-radius: 4px; overflow: hidden; vertical-align: middle; margin-right: 0.4rem; }
.bar__fill { display: block; height: 100%; background: var(--ok); }
.bar__fill--warn { background: var(--warn); }
.charts-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; margin-bottom: 1rem; }
@media (max-width: 960px) { .charts-grid { grid-template-columns: 1fr; } }
.chart-box { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem; }
.chart-box__title { font-weight: 600; font-size: 0.88rem; margin-bottom: 0.35rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.4rem; }
.chart-box__floor { color: var(--warn); white-space: nowrap; }
.chart-box__floor::before { content: ''; display: inline-block; width: 1em; margin-inline-end: 0.35em; border-top: 1px dashed; vertical-align: middle; }
.chart-svg { width: 100%; height: auto; display: block; }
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
const pctOf = (num, den) => (den > 0 ? Math.min(100, Math.round((num / den) * 100)) : 0);
const meterRow = (label, count, total, fillClass = '') => {
  const pct = pctOf(count, total);
  return \`<div class="meter-row"><span>\${esc(label)}</span><div class="meter"><div class="meter__fill \${fillClass}" style="width:\${pct}%"></div></div><span class="mono" style="text-align:right">\${count}/\${total}</span></div>\`;
};

const LAT_CLASS = (p) => {
  if (!p.ok) return 'lat-err';
  if (p.latencyMs < 500) return 'lat-fast';
  if (p.latencyMs <= 1500) return 'lat-mid';
  return 'lat-slow';
};

const SUITE_STATUS_BADGE = (s) => {
  if (s.status === 'passed') return badge(true, \`✓ \${s.suite}\`);
  if (s.status === 'failed') return badge(false, \`✗ \${s.suite}\`);
  return badge(null, \`• \${s.suite}\`);
};

function renderLineChart({ title, legendHtml, points, series, yMin, yMax, yUnit, threshold }) {
  if (!points.length) {
    return \`<div class="chart-box"><div class="chart-box__title"><span>\${esc(title)}</span></div><p class="muted" style="font-size:0.82rem;margin:0.5rem 0">Not enough historical snapshots yet.</p></div>\`;
  }
  const W = 540, H = 200, padL = 46, padR = 16, padT = 16, padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xAt = (i) => padL + (points.length === 1 ? plotW / 2 : (i / (points.length - 1)) * plotW);
  const yAt = (v) => padT + plotH - ((Math.max(yMin, Math.min(yMax, v)) - yMin) / Math.max(1, yMax - yMin)) * plotH;

  const ticks = 4;
  let gridSvg = '';
  for (let i = 0; i <= ticks; i++) {
    const val = yMin + ((yMax - yMin) * i) / ticks;
    const y = yAt(val);
    gridSvg += \`<line x1="\${padL}" y1="\${y}" x2="\${W - padR}" y2="\${y}" stroke="var(--border)" stroke-width="1" />\`;
    gridSvg += \`<text x="\${padL - 6}" y="\${y + 4}" text-anchor="end" fill="var(--muted)" font-size="10">\${Math.round(val)}\${yUnit}</text>\`;
  }

  let thresholdSvg = '';
  let thresholdLegend = '';
  if (threshold != null && threshold >= yMin && threshold <= yMax) {
    const ty = yAt(threshold);
    thresholdSvg = \`<line x1="\${padL}" y1="\${ty}" x2="\${W - padR}" y2="\${ty}" stroke="var(--warn)" stroke-dasharray="4 4" stroke-width="1.5" />\`;
    thresholdLegend = \` &nbsp; <span class="chart-box__floor">floor \${threshold}\${yUnit}</span>\`;
  }

  let seriesSvg = '';
  for (const s of series) {
    const coords = points
      .map((p, i) => (typeof p[s.key] === 'number' ? { x: xAt(i), y: yAt(p[s.key]), v: p[s.key], reg: Boolean(p.regression), label: p.label } : null))
      .filter(Boolean);
    if (!coords.length) continue;
    if (coords.length > 1) {
      const d = coords.map((c, idx) => \`\${idx === 0 ? 'M' : 'L'}\${c.x.toFixed(1)},\${c.y.toFixed(1)}\`).join(' ');
      seriesSvg += \`<path d="\${d}" fill="none" stroke="\${s.color}" stroke-width="2.2" />\`;
    }
    for (const c of coords) {
      const dotColor = c.reg && s.highlightRegression ? 'var(--fail)' : s.color;
      seriesSvg += \`<circle cx="\${c.x.toFixed(1)}" cy="\${c.y.toFixed(1)}" r="\${c.reg && s.highlightRegression ? 4.5 : 3.2}" fill="\${dotColor}"><title>\${esc(c.label)}: \${c.v}\${yUnit}</title></circle>\`;
    }
  }

  const labelCount = Math.min(points.length, 5);
  let xLabelsSvg = '';
  for (let tick = 0; tick < labelCount; tick++) {
    const index = Math.round(tick * (points.length - 1) / Math.max(1, labelCount - 1));
    const anchor = index > 0 && index === points.length - 1 ? 'end' : 'middle';
    xLabelsSvg += \`<text x="\${xAt(index).toFixed(1)}" y="\${H - 10}" text-anchor="\${anchor}" fill="var(--muted)" font-size="10">\${esc(points[index].label)}</text>\`;
  }

  return \`<div class="chart-box">
    <div class="chart-box__title"><span>\${esc(title)}</span><span style="font-size:0.76rem;font-weight:400">\${legendHtml}\${thresholdLegend}</span></div>
    <svg class="chart-svg" viewBox="0 0 \${W} \${H}" role="img" aria-label="\${esc(title)}">
      \${gridSvg}\${thresholdSvg}\${seriesSvg}\${xLabelsSvg}
    </svg>
  </div>\`;
}

async function boot() {
  const [latest, history] = await Promise.all([
    fetch('./data/latest.json').then((r) => r.json()),
    fetch('./data/history.json').then((r) => r.json()).catch(() => ({ snapshots: [] })),
  ]);

  document.getElementById('meta-sha').textContent = \`main@\${latest.sha}\`;
  document.getElementById('meta-time').textContent = new Date(latest.generatedAt).toUTCString();

  const mCov = latest.coverage?.mosetta;
  const cCov = latest.coverage?.cloud;
  const ui = latest.uiRegistry;
  const act = latest.actionRegistry;
  const integ = latest.integration;
  const reps = latest.reports || {};

  const reportLinksHtml = \`
    <a class="btn btn--primary" href="\${esc(reps.vitestHtml || './reports/vitest/')}">Vitest HTML Report &rarr;</a>
    <a class="btn btn--primary" href="\${esc(reps.coverageHtml || './reports/coverage/')}">v8 Coverage HTML Report &rarr;</a>
  \`;
  document.getElementById('overview-report-links').innerHTML = reportLinksHtml;
  document.getElementById('coverage-report-links').innerHTML = reportLinksHtml;

  document.getElementById('overview-kpis').innerHTML = [
    ['v8 Unit Coverage (mosetta)', mCov ? \`\${mCov.totalLinesPct}%\` : 'n/a', mCov?.ratchetMinLines ? \`ratchet floor ≥ \${mCov.ratchetMinLines}%\` : ''],
    ['UI Screens Covered', ui ? \`\${ui.surfacesCovered}/\${ui.surfacesTotal}\` : 'n/a', ui ? \`\${ui.surfacesZeroCases} empty · \${ui.casesAutomated}/\${ui.casesTotal} cases\` : ''],
    ['ServerActions Covered', act ? \`\${act.covered}/\${act.total}\` : 'n/a', act ? \`\${act.coveragePct}% · \${act.levels?.e2e ?? 0} live E2E\` : ''],
    ['Integration Suites', integ ? \`\${integ.totalFiles} files\` : 'n/a', integ ? \`\${integ.workerdFiles} workerd · \${integ.jsdomFiles} jsdom\` : ''],
  ].map(([l, v, sub]) => \`<div class="kpi"><div class="kpi__label">\${esc(l)}</div><div class="kpi__val">\${esc(v)}</div><div class="muted" style="font-size:0.78rem">\${esc(sub)}</div></div>\`).join('');

  const gates = latest.staticGates || {};
  document.getElementById('static-gates').innerHTML = Object.entries(gates)
    .map(([k, v]) => badge(v, \`\${k}: \${v === true ? 'PASS' : v === false ? 'FAIL' : 'N/A'}\`))
    .join('');

  // Card 2: UI & Backend Coverage with visual progress bars
  const uiPanel = ui ? \`
    <div class="panel">
      <div class="panel__head">
        <span class="panel__title">UI Screens (\${ui.surfacesCovered}/\${ui.surfacesTotal})</span>
        \${badge(ui.surfacesZeroCases === 0, ui.surfacesZeroCases === 0 ? '0 empty screens' : \`\${ui.surfacesZeroCases} empty\`)}
      </div>
      \${meterRow('Automated cases', ui.casesAutomated, ui.casesTotal, '')}
      \${meterRow('jsdom (fast local)', ui.jsdomAutomated, ui.casesTotal, 'meter__fill--accent')}
      \${meterRow('Playwright (real browser)', ui.browserAutomated, ui.casesTotal, 'meter__fill--purple')}
    </div>
  \` : '<div class="panel muted">No UI registry report loaded.</div>';

  const lv = act?.levels || { unit: act?.covered || 0, integration: 0, e2e: 0 };
  const cl = act?.classes || {};
  const actPanel = act ? \`
    <div class="panel">
      <div class="panel__head">
        <span class="panel__title">ServerActions (\${act.covered}/\${act.total})</span>
        \${badge(act.coveragePct === 100, \`\${act.coveragePct}% across \${act.serverFiles} entrypoints\`)}
      </div>
      \${meterRow('Unit contracts', lv.unit ?? 0, act.total, '')}
      \${meterRow('Integration (workerd)', lv.integration ?? 0, act.total, 'meter__fill--accent')}
      \${meterRow('Live E2E canary', lv.e2e ?? 0, act.total, 'meter__fill--purple')}
      <div style="border-top:1px solid var(--border);margin:0.5rem 0 0.35rem;padding-top:0.4rem;font-size:0.74rem;color:var(--muted);text-transform:uppercase">Verified contract classes</div>
      \${meterRow('RBAC / auth', cl.auth ?? 0, act.total, 'meter__fill--teal')}
      \${meterRow('Input validation', cl.validation ?? 0, act.total, 'meter__fill--teal')}
      \${meterRow('Happy path', cl.happy ?? 0, act.total, 'meter__fill--teal')}
      \${meterRow('Error handling', cl.error ?? 0, act.total, 'meter__fill--teal')}
    </div>
  \` : '<div class="panel muted">No ServerAction registry report loaded.</div>';
  document.getElementById('registries-body').innerHTML = uiPanel + actPanel;

  // Card 3: Integration & Runtime Suites with human labels + stacked bar + PR vs Stage split
  const GROUP_META = {
    'local-build': { label: 'Build & CLI', color: '#4f9cff' },
    'local-runtime': { label: 'Runtime, SSR & DOM', color: '#2ecc71' },
    'local-server': { label: 'Server & Isolates', color: '#a78bfa' },
    'stage-parity-candidate': { label: 'Adapter Parity', color: '#f1c40f' },
    'exclusive': { label: 'Full E2E (exclusive)', color: '#2dd4bf' },
  };
  if (integ) {
    const entries = Object.entries(integ.summary || {}).filter(([, count]) => count > 0);
    const total = entries.reduce((sum, [, c]) => sum + c, 0) || 1;
    const stackedHtml = entries.map(([k, count]) => {
      const m = GROUP_META[k] || { label: k, color: '#93a4bf' };
      const pct = (count / total) * 100;
      return \`<div class="stacked-seg" style="width:\${pct.toFixed(2)}%;background:\${m.color}" title="\${esc(m.label)}: \${count} suites"></div>\`;
    }).join('');
    const legendHtml = entries.map(([k, count]) => {
      const m = GROUP_META[k] || { label: k, color: '#93a4bf' };
      return \`<div class="legend-item"><span><span class="legend-dot" style="background:\${m.color}"></span>\${esc(m.label)}</span><strong>\${count}</strong></div>\`;
    }).join('');
    document.getElementById('integration-body').innerHTML = \`
      <div class="stacked-bar" aria-label="Integration suite breakdown">\${stackedHtml}</div>
      <div class="legend">\${legendHtml}</div>
      <div class="split-banner">
        <div class="panel">
          <div class="kpi__label">Runs on every PR (local)</div>
          <div class="kpi__val" style="font-size:1.2rem">\${integ.prGateFiles ?? integ.totalFiles} suites</div>
          <div class="muted" style="font-size:0.78rem">\${integ.workerdFiles} workerd isolates · \${integ.jsdomFiles} jsdom UI</div>
        </div>
        <div class="panel">
          <div class="kpi__label">Live Stages &amp; OCI</div>
          <div class="kpi__val" style="font-size:1.2rem">\${integ.stageOnlyFiles ?? 0} OCI + 5 E2E canaries</div>
          <div class="muted" style="font-size:0.78rem">Auto-run after Deploy stages on stage-vps &amp; stage-cf</div>
        </div>
      </div>
    \`;
  } else {
    document.getElementById('integration-body').innerHTML = '<p class="muted">No suite classification loaded.</p>';
  }

  // Card 4: 3-Adapter Contract Parity Matrix
  const parity = latest.adapterParity;
  const parityMeta = [
    { id: 'dev-runtime', label: 'dev-runtime (Node)', sub: 'PR gate · zero Docker' },
    { id: 'stage-vps', label: 'stage-vps (mosetta.link)', sub: 'Self-host Deno + sqld + Garage' },
    { id: 'stage-cf', label: 'stage-cf (mosetta.dev)', sub: 'Cloudflare Workers + D1 + R2' },
  ];
  const parityBadgeEl = document.getElementById('parity-overall-badge');
  if (parityBadgeEl) {
    parityBadgeEl.innerHTML = parity?.allGreen
      ? badge(true, \`ALL 3 ADAPTERS IN PARITY (\${parity.scenarioCount}/\${parity.scenarioCount})\`)
      : badge(parity?.scenarios?.length ? false : null, parity?.scenarios?.length ? 'PARTIAL / DIVERGENCE' : 'AWAITING PARITY RUNS');
  }
  const parityKpisEl = document.getElementById('parity-kpis');
  if (parityKpisEl && parity) {
    parityKpisEl.innerHTML = parityMeta.map((m) => {
      const a = parity.adapters?.[m.id];
      const statusText = !a?.available ? 'NO DATA' : (a.ok ? \`\${a.passed}/\${a.total} PASS\` : \`\${a.passed}/\${a.total} (\${a.failed} FAIL)\`);
      const when = a?.timestamp ? \`\${a.timestamp.slice(0, 19).replace('T', ' ')}Z\` : 'not yet collected';
      return \`<div class="kpi"><div class="kpi__label">\${esc(m.label)}</div><div class="kpi__val" style="font-size:1.15rem">\${badge(a?.available ? a.ok : null, statusText)}</div><div class="muted" style="font-size:0.75rem;margin-top:0.25rem">\${esc(m.sub)} · \${esc(when)}</div></div>\`;
    }).join('');
  }
  const parityCell = (r) => {
    if (!r) return badge(null, 'NO DATA');
    if (r.status === 'passed') {
      const tip = r.detail ? \` title="\${esc(r.detail)}"\` : '';
      return \`<span class="badge badge--ok"\${tip}>✓ PASS\${r.durationMs != null ? \` (\${r.durationMs}ms)\` : ''}</span>\`;
    }
    const tip = r.error ? \` title="\${esc(r.error)}"\` : '';
    return \`<span class="badge badge--fail"\${tip}>✗ FAIL</span>\`;
  };
  const parityTbody = document.querySelector('#parity-table tbody');
  if (parityTbody) {
    parityTbody.innerHTML = (parity?.scenarios || []).map((s) => \`
      <tr>
        <td class="muted">\${esc(s.category)}</td>
        <td><strong>\${esc(s.title)}</strong> <span class="mono muted" style="font-size:0.75rem">(\${esc(s.id)})</span></td>
        <td>\${parityCell(s.results?.['dev-runtime'])}</td>
        <td>\${parityCell(s.results?.['stage-vps'])}</td>
        <td>\${parityCell(s.results?.['stage-cf'])}</td>
      </tr>
    \`).join('') || '<tr><td colspan="5" class="muted">No parity reports collected yet.</td></tr>';
  }

  // Card 5: Environment Matrix with 3 explicit blocks (Availability + Last Deploy + Live E2E Suites + Playwright link)
  document.getElementById('env-grid').innerHTML = (latest.environments || []).map((env) => \`
    <div class="env-card">
      <div class="env-card__head">
        <strong>\${esc(env.label)}</strong>
        \${badge(env.ok, env.ok ? 'HEALTHY' : 'DEGRADED')}
      </div>
      <div class="muted" style="font-size:0.78rem">\${esc(env.mode)}</div>

      <div class="env-block">
        <div class="env-block__title">1. Availability &amp; Speed (&lt;500ms green · 500–1500ms yellow · &gt;1500ms orange)</div>
        \${(env.probes && env.probes.length)
          ? env.probes.map((p) => \`<div class="probe-row"><a href="\${esc(p.url)}" target="_blank" rel="noopener">\${esc(p.label)}</a><span class="mono \${LAT_CLASS(p)}">\${p.status || 'ERR'} · \${p.latencyMs}ms</span></div>\`).join('')
          : '<div class="muted" style="font-size:0.8rem">Runs hermetically on every PR without external network.</div>'}
      </div>

      <div class="env-block">
        <div class="env-block__title">2. Latest Deploy / Verification</div>
        \${env.lastDeploy
          ? \`<div class="probe-row"><span class="mono">\${esc(env.lastDeploy.sha)}</span><span>\${badge(env.lastDeploy.status === 'success', env.lastDeploy.status)} <a href="\${esc(env.lastDeploy.url)}" target="_blank" rel="noopener">CI run</a></span></div>\`
          : '<div class="muted" style="font-size:0.8rem">Managed via manual release gate / cloud workflow.</div>'}
      </div>

      <div class="env-block">
        <div class="env-block__title">3. Live E2E Canary Suites</div>
        <div class="pills" style="margin-bottom:0.45rem">\${(env.e2eSuites || []).map(SUITE_STATUS_BADGE).join('')}</div>
        <div class="btn-row">
          \${env.playwrightReportUrl ? \`<a class="btn btn--primary" href="\${esc(env.playwrightReportUrl)}">Playwright HTML Report &rarr;</a>\` : ''}
          \${env.e2eRunUrl ? \`<a class="btn" href="\${esc(env.e2eRunUrl)}" target="_blank" rel="noopener">E2E CI Runs</a>\` : ''}
        </div>
      </div>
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

  // Card 5: Unit Tests & v8 Coverage
  const pkgs = [...(mCov?.packages || []), ...(cCov?.packages || [])];
  document.getElementById('coverage-summary').innerHTML = [mCov, cCov].filter(Boolean).map((c) => \`
    <div class="kpi"><div class="kpi__label">\${esc(c.repo)} (\${c.packageCount} pkgs)</div><div class="kpi__val">\${c.totalLinesPct}%</div><div class="muted" style="font-size:0.78rem">branches \${c.totalBranchesPct}% · funcs \${c.totalFunctionsPct}% · floor ≥ \${c.ratchetMinLines ?? 'n/a'}%</div></div>
  \`).join('');

  document.querySelector('#coverage-table tbody').innerHTML = pkgs.map((p) => \`
    <tr>
      <td class="mono">\${esc(p.repo)}</td>
      <td class="mono">\${esc(p.package)}</td>
      <td><span class="bar"><span class="bar__fill \${p.linesPct < 85 ? 'bar__fill--warn' : ''}" style="width:\${Math.min(100, p.linesPct)}%"></span></span><strong>\${p.linesPct}%</strong> <span class="muted">(\${p.linesCovered}/\${p.linesTotal})</span></td>
      <td class="mono">\${p.ratchetMinLines != null ? \`≥ \${p.ratchetMinLines}%\` : '—'}</td>
      <td class="mono">\${p.branchesPct}%</td>
      <td class="mono">\${p.functionsPct}%</td>
      <td class="mono">\${p.files}</td>
    </tr>
  \`).join('');

  // Card 6: Trends & Performance SVG charts
  const snaps = history.snapshots || [];
  const covPoints = snaps.map((s) => ({
    label: (s.sha || '').slice(0, 7) || (s.generatedAt || '').slice(5, 10),
    mosetta: s.mosettaLinesPct,
    cloud: s.cloudLinesPct,
  }));
  const covChartHtml = renderLineChart({
    title: 'v8 Unit Coverage Trend (%)',
    legendHtml: '<span style="color:var(--ok)">● mosetta</span> &nbsp; <span style="color:var(--accent)">● mosetta-cloud</span>',
    points: covPoints,
    series: [
      { key: 'mosetta', color: 'var(--ok)' },
      { key: 'cloud', color: 'var(--accent)' },
    ],
    yMin: 70,
    yMax: 100,
    yUnit: '%',
    threshold: mCov?.ratchetMinLines ?? 83.5,
  });

  const perfRuns = latest.perf?.runs || [];
  const perfPoints = perfRuns.map((r) => ({
    label: (r.at || '').slice(5, 10) || (r.sha || '').slice(0, 7),
    p50: r.p50Ms,
    p95: r.p95Ms,
    p99: r.p99Ms,
    regression: r.regression,
  }));
  const perfMax = Math.max(500, ...perfPoints.flatMap((p) => [p.p50 || 0, p.p95 || 0, p.p99 || 0]));
  const perfChartHtml = renderLineChart({
    title: 'Perf Benchmarks (perf-lab.mosetta.dev)',
    legendHtml: '<span style="color:var(--ok)">● p50</span> &nbsp; <span style="color:var(--accent)">● p95</span> &nbsp; <span style="color:var(--purple)">● p99/max</span> &nbsp; <span style="color:var(--fail)">● regression</span>',
    points: perfPoints,
    series: [
      { key: 'p50', color: 'var(--ok)', highlightRegression: true },
      { key: 'p95', color: 'var(--accent)', highlightRegression: false },
      { key: 'p99', color: 'var(--purple)', highlightRegression: false },
    ],
    yMin: 0,
    yMax: Math.ceil(perfMax / 250) * 250,
    yUnit: 'ms',
    threshold: null,
  });
  document.getElementById('trends-charts').innerHTML = covChartHtml + perfChartHtml;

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

function buildPlaywrightPlaceholderHtml(envId, stageUrl) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Playwright E2E Report — ${envId}</title>
  <style>
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:#0b0f17; color:#e6edf7; padding:32px 20px; }
    .box { max-width:720px; margin:0 auto; background:#121826; border:1px solid #26324a; border-radius:10px; padding:24px; }
    h1 { margin:0 0 8px; font-size:20px; }
    p { color:#93a4bf; line-height:1.5; }
    a { color:#4f9cff; text-decoration:none; }
    .btn { display:inline-block; margin-top:12px; margin-right:8px; padding:8px 14px; border:1px solid #26324a; border-radius:6px; background:#182133; color:#e6edf7; }
  </style>
</head>
<body>
  <div class="box">
    <h1>Playwright E2E Canary Report — <code>${envId}</code></h1>
    <p>Sanitized static Playwright reports (with traces, HARs, cookies, and auth headers stripped) are published here when uploaded from the <code>e2e-canary</code> workflow for <strong>${envId}</strong> (${stageUrl}).</p>
    <p>Live E2E suites covered: <code>public-front</code>, <code>api-smoke</code>, <code>workbench-ui</code>, and <code>platform-full</code>.</p>
    <a class="btn" href="../../../">&larr; Back to Quality Dashboard</a>
    <a class="btn" href="https://github.com/mosetta/mosetta/actions/workflows/e2e-canary.yml" target="_blank" rel="noopener">Open e2e-canary CI Runs</a>
  </div>
</body>
</html>
`;
}

export function buildDashboard({ outDir = path.join(MOSETTA_ROOT, 'dist-pages') } = {}) {
  const qualityDir = path.join(outDir, 'quality');
  fs.mkdirSync(qualityDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'index.html'), ROOT_REDIRECT_HTML, 'utf8');
  fs.writeFileSync(path.join(outDir, '.nojekyll'), '', 'utf8');
  fs.writeFileSync(path.join(qualityDir, 'index.html'), QUALITY_HTML, 'utf8');
  fs.writeFileSync(path.join(qualityDir, 'styles.css'), QUALITY_CSS, 'utf8');
  fs.writeFileSync(path.join(qualityDir, 'app.js'), QUALITY_JS, 'utf8');
  for (const [envId, url] of [['stage-vps', 'https://mosetta.link'], ['stage-cf', 'https://mosetta.dev']]) {
    const pwDir = path.join(qualityDir, 'reports', 'playwright', envId);
    if (!fs.existsSync(path.join(pwDir, 'index.html'))) {
      fs.mkdirSync(pwDir, { recursive: true });
      fs.writeFileSync(path.join(pwDir, 'index.html'), buildPlaywrightPlaceholderHtml(envId, url), 'utf8');
    }
  }
  return { outDir, qualityDir };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--out');
  const outDir = idx >= 0 && args[idx + 1] ? path.resolve(args[idx + 1]) : path.join(MOSETTA_ROOT, 'dist-pages');
  buildDashboard({ outDir });
  console.log(`quality-dashboard: built static site in ${outDir} (/quality/ + root redirect)`);
}
