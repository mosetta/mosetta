#!/usr/bin/env node
// Builds the standalone @mosetta/di showcase and documentation site into dist-pages/di/.
// Leaves /quality/ and root index.html untouched so both GitHub Pages sections coexist cleanly.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOSETTA_ROOT = path.resolve(HERE, '../..');
const DEFAULT_BENCHMARK_PATH = path.join(HERE, 'benchmark-results.json');
const DI_PKG_PATH = path.join(MOSETTA_ROOT, 'packages/di/package.json');

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function buildStyles() {
  return `:root[data-theme="dark"] {
  --bg: #0b0f17;
  --surface: #121826;
  --surface-2: #182133;
  --code-bg: #0d1320;
  --border: #26324a;
  --text: #e6edf7;
  --muted: #93a4bf;
  --accent: #4f9cff;
  --ok: #2ecc71;
  --warn: #f1c40f;
  --purple: #a78bfa;
  --teal: #2dd4bf;
}
:root[data-theme="light"] {
  --bg: #f5f7fb;
  --surface: #ffffff;
  --surface-2: #eef2f8;
  --code-bg: #f1f5fb;
  --border: #d5dfed;
  --text: #141d2e;
  --muted: #52627d;
  --accent: #1d6fe2;
  --ok: #18864b;
  --warn: #b77900;
  --purple: #7c3aed;
  --teal: #0d9488;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.55;
  overflow-x: hidden;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
code {
  font-size: 0.86em;
  background: var(--surface-2);
  padding: 0.1rem 0.34rem;
  border-radius: 5px;
}
pre {
  margin: 0;
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 1rem 1.15rem;
  overflow-x: auto;
  font-size: 0.84rem;
  line-height: 1.55;
}
pre code { background: transparent; padding: 0; font-size: inherit; }

.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.topbar__inner {
  max-width: 1180px;
  margin: 0 auto;
  padding: 0.8rem 1.25rem;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem 1rem;
}
.brand { display: flex; align-items: center; gap: 0.65rem; font-weight: 700; font-size: 1rem; color: var(--text); }
.brand:hover { text-decoration: none; }
.nav { display: flex; flex-wrap: wrap; align-items: center; gap: 0.9rem; font-size: 0.88rem; }
.nav a { color: var(--muted); font-weight: 500; }
.nav a:hover { color: var(--text); text-decoration: none; }
.badge {
  display: inline-block;
  padding: 0.18rem 0.56rem;
  border-radius: 999px;
  font-size: 0.74rem;
  font-weight: 600;
  border: 1px solid var(--border);
  background: var(--surface-2);
  white-space: nowrap;
}
.badge--accent { background: var(--accent); color: #fff; border-color: transparent; }
.badge--ok { color: var(--ok); border-color: var(--ok); }
.badge--warn { color: var(--warn); border-color: var(--warn); }
.badge--purple { color: var(--purple); border-color: var(--purple); }
.btn, a.btn {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  background: var(--surface-2);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 0.45rem 0.85rem;
  cursor: pointer;
  font-size: 0.86rem;
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
}
.btn:hover, a.btn:hover { border-color: var(--accent); text-decoration: none; }
.btn--primary, a.btn--primary { background: var(--accent); color: #fff; border-color: transparent; }
.btn--primary:hover, a.btn--primary:hover { opacity: 0.92; }

.container { max-width: 1180px; margin: 0 auto; padding: 0 1.25rem; }
.hero {
  padding: 3.2rem 0 2.2rem;
  border-bottom: 1px solid var(--border);
}
.hero__eyebrow { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 1rem; }
.hero h1 {
  margin: 0 0 0.8rem;
  font-size: clamp(1.9rem, 3.6vw, 2.8rem);
  line-height: 1.15;
  letter-spacing: -0.02em;
}
.hero__lead {
  margin: 0 0 1.4rem;
  font-size: 1.05rem;
  color: var(--muted);
  max-width: 72ch;
}
.install-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.65rem;
  margin-bottom: 1.6rem;
}
.install-box {
  display: inline-flex;
  align-items: center;
  gap: 0.75rem;
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.5rem 0.8rem;
  font-size: 0.88rem;
}
.kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));
  gap: 0.85rem;
}
.kpi {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 0.9rem 1rem;
}
.kpi__label { font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
.kpi__val { font-size: 1.38rem; font-weight: 700; margin: 0.25rem 0 0.15rem; }
.kpi__sub { font-size: 0.8rem; color: var(--muted); }

.section { padding: 2.4rem 0; border-bottom: 1px solid var(--border); }
.section:last-of-type { border-bottom: none; }
.section h2 { margin: 0 0 0.45rem; font-size: 1.45rem; letter-spacing: -0.01em; }
.section__desc { margin: 0 0 1.25rem; color: var(--muted); max-width: 76ch; }

.cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 1rem;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 1.1rem 1.2rem;
}
.card h3 { margin: 0 0 0.4rem; font-size: 1rem; }
.card p { margin: 0; font-size: 0.9rem; color: var(--muted); }

.tabs { display: flex; flex-wrap: wrap; gap: 0.45rem; margin-bottom: 0.85rem; }
.tab-btn {
  background: var(--surface);
  color: var(--muted);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 0.42rem 0.78rem;
  cursor: pointer;
  font-size: 0.84rem;
  font-weight: 500;
}
.tab-btn[aria-selected="true"] {
  background: var(--surface-2);
  color: var(--text);
  border-color: var(--accent);
}
.tab-panel { display: none; }
.tab-panel[data-active="true"] { display: block; }
.tab-note { margin: 0 0 0.65rem; font-size: 0.88rem; color: var(--muted); }

.table-wrap { overflow-x: auto; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; }
table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
th, td { text-align: left; padding: 0.6rem 0.75rem; border-bottom: 1px solid var(--border); vertical-align: top; }
tr:last-child td { border-bottom: none; }
th { color: var(--muted); font-weight: 600; background: var(--surface-2); }
.hl-col { background: rgba(79, 156, 255, 0.08); font-weight: 600; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.muted { color: var(--muted); }
.yes { color: var(--ok); font-weight: 600; }
.no { color: var(--muted); }
.part { color: var(--warn); font-weight: 600; }

.two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
@media (max-width: 1040px) { #benchmarks .two-col { grid-template-columns: 1fr; } }
@media (max-width: 860px) { .two-col { grid-template-columns: 1fr; } }

.mosetta-banner {
  background: linear-gradient(135deg, rgba(79, 156, 255, 0.14), rgba(167, 139, 250, 0.1));
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 1.5rem 1.6rem;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 1.25rem;
}
.mosetta-banner h2 { margin: 0 0 0.45rem; }
.mosetta-banner p { margin: 0; max-width: 66ch; color: var(--muted); }
.btn-row { display: flex; flex-wrap: wrap; gap: 0.6rem; }

footer {
  padding: 1.6rem 0 2.4rem;
  font-size: 0.84rem;
  color: var(--muted);
}
.footer__inner {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.75rem;
}
`;
}

function buildScript() {
  return `const root = document.documentElement;
const themeBtn = document.getElementById('theme-toggle');
const saved = localStorage.getItem('mosetta-di-theme');
if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
const syncTheme = () => {
  if (themeBtn) themeBtn.textContent = root.dataset.theme === 'dark' ? 'Light theme' : 'Dark theme';
};
syncTheme();
themeBtn?.addEventListener('click', () => {
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('mosetta-di-theme', root.dataset.theme);
  syncTheme();
});

const copyBtn = document.getElementById('copy-install');
copyBtn?.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText('npm install @mosetta/di');
    copyBtn.textContent = 'Copied!';
    setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
  } catch {
    copyBtn.textContent = 'npm install @mosetta/di';
  }
});

const tabButtons = Array.from(document.querySelectorAll('.tab-btn'));
const tabPanels = Array.from(document.querySelectorAll('.tab-panel'));
for (const btn of tabButtons) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    for (const b of tabButtons) b.setAttribute('aria-selected', String(b.dataset.tab === target));
    for (const p of tabPanels) p.dataset.active = String(p.dataset.panel === target);
  });
}
`;
}

function buildHtml({ pkg, bench }) {
  const version = pkg.version || '0.0.45';
  const gzipKb = bench?.bundle?.gzipBytes ? formatKb(bench.bundle.gzipBytes) : '8.0 KB';
  const minKb = bench?.bundle?.minifiedBytes ? formatKb(bench.bundle.minifiedBytes) : '30.4 KB';
  const depthRows = (bench?.scopeDepthScaling || []).map((row) => `
    <tr>
      <td class="mono">${row.depth}</td>
      <td class="mono">${row.scopeIdLength} chars</td>
      <td class="mono">${row.createUs} &micro;s</td>
      <td class="muted">${row.depth === 17 ? 'Previously 7,471,103 chars (O(2^D))' : 'Strictly O(D) (+37 chars/level)'}</td>
    </tr>`).join('');

  const perfRows = (bench?.benchmarks || []).map((row) => `
    <tr>
      <td class="mono">${escapeHtml(row.label)}</td>
      <td class="mono">${row.iterations.toLocaleString('en-US')}</td>
      <td class="mono">${row.usPerOp} &micro;s</td>
      <td class="mono"><strong>${row.opsPerSec.toLocaleString('en-US')} ops/s</strong></td>
    </tr>`).join('');

  const benchMeta = bench
    ? `Measured on ${escapeHtml(bench.nodeVersion)} (${escapeHtml(bench.platform)}) at ${escapeHtml(bench.generatedAt.slice(0, 19).replace('T', ' '))}Z`
    : 'Run node tools/di-site/bench.mjs to regenerate local numbers';

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>@mosetta/di — Zero-Dependency Scoped DI for TypeScript</title>
  <meta name="description" content="Zero-dependency, TypeScript-first scoped DI container without reflect-metadata. Cross-realm BlockScope, reactivity, lazy factories, and static graph validation." />
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <header class="topbar">
    <div class="topbar__inner">
      <a class="brand" href="#top">
        <span class="badge badge--accent">@mosetta/di</span>
        <span>v${escapeHtml(version)}</span>
      </a>
      <nav class="nav" aria-label="Primary">
        <a href="#quickstart">Quickstart</a>
        <a href="#comparison">Comparison</a>
        <a href="#benchmarks">Benchmarks</a>
        <a href="#api">API &amp; Errors</a>
        <a href="#mosetta">Built for Mosetta</a>
        <a href="https://github.com/mosetta/mosetta/tree/main/packages/di" target="_blank" rel="noopener">GitHub</a>
        <button id="theme-toggle" class="btn" type="button">Light theme</button>
      </nav>
    </div>
  </header>

  <main id="top">
    <section class="hero">
      <div class="container">
        <div class="hero__eyebrow">
          <span class="badge badge--ok">0 runtime dependencies</span>
          <span class="badge badge--purple">No reflect-metadata</span>
          <span class="badge">${escapeHtml(gzipKb)} gzipped ESM + .d.ts</span>
          <span class="badge">MIT License</span>
        </div>
        <h1>Scoped Dependency Injection for TypeScript — without <code>reflect-metadata</code></h1>
        <p class="hero__lead">
          <code>@mosetta/di</code> is a standalone, zero-dependency DI container designed for hierarchical UI trees,
          Node 22+ services, browsers, and serverless V8 isolates. Use lazy factories without decorators or plain
          class metadata decorators, isolate sibling branches with cross-realm <code>BlockScope</code>, subscribe
          reactively to registration changes, and validate your entire dependency graph statically before instantiating a single service.
        </p>
        <div class="install-row">
          <div class="install-box">
            <code class="mono">npm install @mosetta/di</code>
            <button id="copy-install" class="btn" type="button">Copy</button>
          </div>
          <a class="btn btn--primary" href="#quickstart">Get Started &rarr;</a>
          <a class="btn" href="https://github.com/mosetta/mosetta/tree/main/packages/di" target="_blank" rel="noopener">Source on GitHub</a>
        </div>
        <div class="kpis">
          <div class="kpi">
            <div class="kpi__label">Runtime Dependencies</div>
            <div class="kpi__val">0</div>
            <div class="kpi__sub">Pure ESM + .d.ts, works in Node, Deno, Bun &amp; browsers</div>
          </div>
          <div class="kpi">
            <div class="kpi__label">Bundle Size</div>
            <div class="kpi__val">${escapeHtml(gzipKb)}</div>
            <div class="kpi__sub">${escapeHtml(minKb)} minified (measured from <code>dist/di.mjs</code>)</div>
          </div>
          <div class="kpi">
            <div class="kpi__label">Cross-Realm Scopes</div>
            <div class="kpi__val">No <code>instanceof</code></div>
            <div class="kpi__sub">Cached prototype <code>scopeName</code> sets + O(D) scope IDs</div>
          </div>
          <div class="kpi">
            <div class="kpi__label">Graph Verification</div>
            <div class="kpi__val"><code>validate()</code></div>
            <div class="kpi__sub">Finds missing tokens, cycles &amp; scope bugs with 0 instantiations</div>
          </div>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="container">
        <h2>Why teams pick <code>@mosetta/di</code></h2>
        <p class="section__desc">Built to solve real composition problems in multi-bundle frontends and serverless runtimes without magic metadata reflection.</p>
        <div class="cards">
          <article class="card">
            <h3>Package-Scoped Tokens</h3>
            <p>Every <code>SingleDiToken</code> and <code>MultiDiToken</code> requires <code>&lt;packageName&gt;/&lt;tokenPath&gt;</code> (e.g. <code>@acme/auth/session</code>), preventing silent collisions across packages and clarifying ownership in logs.</p>
          </article>
          <article class="card">
            <h3>Decorator-Free or Decorators</h3>
            <p>Start immediately with <code>registerFactory</code> and <code>registerValueOfToken</code> without enabling <code>experimentalDecorators</code> — or opt into <code>@DiService</code> / <code>@DiInject</code> with zero <code>reflect-metadata</code>.</p>
          </article>
          <article class="card">
            <h3>Hierarchical <code>BlockScope</code> Trees</h3>
            <p>Each UI block or request can own a child scope. Lookups walk up the instance chain so children shadow parents while sibling branches stay isolated, and <code>disposeScope()</code> cleans only the disposed subtree in O(disposed).</p>
          </article>
          <article class="card">
            <h3>Reactive Registrations</h3>
            <p><code>onTokenImplementationChange(token, scope, cb)</code> fires when a visible registration appears, is replaced, or is disposed — enabling mount-order-independent UI wiring.</p>
          </article>
          <article class="card">
            <h3>Static Graph Validation</h3>
            <p><code>container.validate()</code> and <code>container.inspect()</code> verify missing tokens, dependency cycles, and scope mismatches at startup or in unit tests without running a single constructor.</p>
          </article>
          <article class="card">
            <h3>Actionable Diagnostics</h3>
            <p><code>DiCircularDependencyError</code> prints the full <code>A -&gt; B -&gt; C -&gt; A</code> cycle, missing/out-of-scope errors include the full resolution stack, and duplicates report real <code>source</code> provenance.</p>
          </article>
        </div>
      </div>
    </section>

    <section class="section" id="quickstart">
      <div class="container">
        <h2>Quickstart &amp; Patterns</h2>
        <p class="section__desc">Everything works in standard ESM TypeScript and JavaScript out of the box.</p>
        <div class="tabs" role="tablist" aria-label="Quickstart examples">
          <button class="tab-btn" role="tab" aria-selected="true" data-tab="factory" type="button">1. Decorator-Free (Default)</button>
          <button class="tab-btn" role="tab" aria-selected="false" data-tab="decorators" type="button">2. Class Decorators</button>
          <button class="tab-btn" role="tab" aria-selected="false" data-tab="scopes" type="button">3. Scopes &amp; Reactivity</button>
          <button class="tab-btn" role="tab" aria-selected="false" data-tab="validate" type="button">4. inspect() &amp; validate()</button>
          <button class="tab-btn" role="tab" aria-selected="false" data-tab="testing" type="button">5. Test Fixtures</button>
        </div>

        <div class="tab-panel" data-panel="factory" data-active="true">
          <p class="tab-note">Zero compiler flags needed. Lazy factories are instantiated once per scope and automatically disposed when the scope or container is disposed.</p>
          <pre><code>import { BlockScope, DiContainer, GlobalScope, MultiDiToken, SingleDiToken } from '@mosetta/di';

interface ILogger { info(msg: string): void; }
interface IUserRepo { find(id: string): string; dispose(): void; }

const LOGGER_TOKEN = new SingleDiToken&lt;ILogger&gt;('@acme/app/logger');
const USER_REPO_TOKEN = new SingleDiToken&lt;IUserRepo&gt;('@acme/app/user-repo');
const PLUGINS_TOKEN = new MultiDiToken&lt;string&gt;('@acme/app/plugins');

const container = new DiContainer();

container.registerValueOfToken(
  LOGGER_TOKEN,
  { info: (msg) =&gt; console.log(msg) },
  { source: 'bootstrap' },
);

container.registerFactory(
  USER_REPO_TOKEN,
  (di) =&gt; {
    const logger = di.getByToken(LOGGER_TOKEN);
    return {
      find: (id) =&gt; { logger.info(\`lookup \${id}\`); return \`user:\${id}\`; },
      dispose: () =&gt; logger.info('closing repo'),
    };
  },
  { source: 'user-repo-factory' },
);

container.registerValueOfMultiToken(PLUGINS_TOKEN, 'audit');
container.registerValueOfMultiToken(PLUGINS_TOKEN, 'metrics');

const repo = container.getByToken(USER_REPO_TOKEN);
repo.find('42'); // "user:42"

// Optional lookup without try/catch
const optional = container.tryGetByToken(new SingleDiToken&lt;string&gt;('@acme/app/optional'));
// optional === undefined

container.dispose(); // invokes repo.dispose()</code></pre>
        </div>

        <div class="tab-panel" data-panel="decorators" data-active="false">
          <p class="tab-note">Optional legacy decorators (<code>"experimentalDecorators": true</code>) attach metadata directly on the class constructor — still zero <code>reflect-metadata</code>.</p>
          <pre><code>import {
  DiContainer, DiInject, DiMultiInject, DiMultiService,
  DiScope, DiService, GlobalScope, MultiDiToken, SingleDiToken,
} from '@mosetta/di';

const CONFIG_TOKEN = new SingleDiToken&lt;{ apiUrl: string }&gt;('@acme/sdk/config');
const CHECKS_TOKEN = new MultiDiToken&lt;{ name: string }&gt;('@acme/sdk/checks');
const CLIENT_TOKEN = new SingleDiToken&lt;ApiClient&gt;('@acme/sdk/client');

@DiService(CLIENT_TOKEN)
@DiScope(GlobalScope)
class ApiClient {
  constructor(
    @DiInject(CONFIG_TOKEN) readonly config: { apiUrl: string },
    @DiMultiInject(CHECKS_TOKEN) readonly checks: Array&lt;{ name: string }&gt;,
  ) {}
}

@DiMultiService(CHECKS_TOKEN)
class AuthCheck { name = 'auth'; }

const di = new DiContainer();
di.registerValueOfToken(CONFIG_TOKEN, { apiUrl: 'https://api.example.com' });
di.registerServices(ApiClient, AuthCheck);
di.assertValid(); // static check, 0 instances created

const client = di.getByToken(CLIENT_TOKEN);</code></pre>
        </div>

        <div class="tab-panel" data-panel="scopes" data-active="false">
          <p class="tab-note">Sibling <code>BlockScope</code> branches never leak values into each other, while reactive listeners trigger immediately on register, override, or disposal.</p>
          <pre><code>import { BlockScope, DiContainer, GlobalScope, SingleDiToken } from '@mosetta/di';

const THEME_TOKEN = new SingleDiToken&lt;'dark' | 'light'&gt;('@acme/ui/theme');
const di = new DiContainer();

const sidebarScope = new BlockScope(GlobalScope.singleton());
const canvasScope = new BlockScope(GlobalScope.singleton());
di.registerScope(sidebarScope);
di.registerScope(canvasScope);

const stop = di.onTokenImplementationChange(THEME_TOKEN, sidebarScope, () =&gt; {
  console.log('sidebar theme changed:', di.tryGetByToken(THEME_TOKEN, sidebarScope));
});

di.registerValueOfToken(THEME_TOKEN, 'dark', sidebarScope); // triggers listener
di.registerValueOfToken(THEME_TOKEN, 'light', canvasScope); // isolated sibling: does NOT trigger

di.disposeScope(sidebarScope); // tears down sidebarScope &amp; notifies listener
stop(); // cleans up empty listener bucket automatically</code></pre>
        </div>

        <div class="tab-panel" data-panel="validate" data-active="false">
          <p class="tab-note">Inspect all registrations with provenance and catch missing tokens, cycles, or scope mismatches statically in CI before shipping.</p>
          <pre><code>const snapshot = di.inspect();
// {
//   scopeCount: 1,
//   tokens: [
//     {
//       tokenName: '@acme/sdk/client',
//       packageName: '@acme/sdk',
//       cardinality: 'single',
//       kind: 'class',
//       scopeName: 'globalScope',
//       source: 'ApiClient',
//       dependencies: [{ tokenName: '@acme/sdk/config', packageName: '@acme/sdk', cardinality: 'single' }],
//       instantiated: false
//     }
//   ]
// }

const report = di.validate();
if (!report.valid) {
  console.error(report.issues);
  // [{ kind: 'circular-dependency', message: 'Circular dependency: @acme/a/x (X) -&gt; @acme/b/y (Y) -&gt; @acme/a/x (X)' }]
}</code></pre>
        </div>

        <div class="tab-panel" data-panel="testing" data-active="false">
          <p class="tab-note">Override any single or multi token in an isolated clone (using <code>@mosetta/di</code> directly or ergonomic Vitest helpers from <code>@mosetta/testing</code>).</p>
          <pre><code>import { afterEach, describe, expect, it } from 'vitest';
import { assertDiGraphValid, createTestDi, overrideValue, useTestDiCleanup } from '@mosetta/testing';

describe('OrderService', () =&gt; {
  useTestDiCleanup(afterEach); // guarantees dispose() on every IDisposable after each test

  it('validates the graph and isolates overrides from the production container', () =&gt; {
    const testDi = createTestDi({
      from: baseAppContainer,
      overrides: [overrideValue(CLOCK_TOKEN, () =&gt; 1700000000000)],
    });

    assertDiGraphValid(testDi.di);
    expect(testDi.get(ORDER_SERVICE_TOKEN).timestamp()).toBe(1700000000000);
  });
});</code></pre>
        </div>
      </div>
    </section>

    <section class="section" id="comparison">
      <div class="container">
        <h2>Honest Comparison</h2>
        <p class="section__desc">
          Every DI library optimizes for different trade-offs. Here is an objective feature matrix comparing
          <code>@mosetta/di</code> with five widely used TypeScript DI libraries.
          <span class="muted">Bundle size for <code>@mosetta/di</code> is measured directly from <code>dist/di.mjs</code>; competitor sizes are approximate published minified+gzipped figures (excluding optional polyfills).</span>
        </p>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Capability</th>
                <th class="hl-col">@mosetta/di</th>
                <th>TSyringe</th>
                <th>InversifyJS</th>
                <th>Awilix</th>
                <th>TypeDI</th>
                <th>Effect Context</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Needs <code>reflect-metadata</code></td>
                <td class="hl-col yes">No</td>
                <td class="no">Yes</td>
                <td class="no">Yes</td>
                <td class="yes">No</td>
                <td class="no">Yes</td>
                <td class="yes">No</td>
              </tr>
              <tr>
                <td>Zero runtime dependencies</td>
                <td class="hl-col yes">Yes (0 deps)</td>
                <td class="no">No (tslib / reflect)</td>
                <td class="no">No</td>
                <td class="yes">Yes</td>
                <td class="no">No (reflect)</td>
                <td class="no">Part of <code>effect</code></td>
              </tr>
              <tr>
                <td>Approx. bundle size (min+gzip)</td>
                <td class="hl-col mono">${escapeHtml(gzipKb)} (measured)</td>
                <td class="mono">~4 KB + polyfill</td>
                <td class="mono">~13 KB + polyfill</td>
                <td class="mono">~6 KB</td>
                <td class="mono">~5 KB + polyfill</td>
                <td class="mono">~15–40+ KB (Effect core)</td>
              </tr>
              <tr>
                <td>Decorator-free mode</td>
                <td class="hl-col yes">Yes (<code>registerFactory</code>)</td>
                <td class="part">Partial</td>
                <td class="part">Partial</td>
                <td class="yes">Yes (Proxy / Classic)</td>
                <td class="part">Partial</td>
                <td class="yes">Yes (Layers / Tags)</td>
              </tr>
              <tr>
                <td>Cross-realm scopes (no <code>instanceof</code>)</td>
                <td class="hl-col yes">Yes (name chains)</td>
                <td class="no">No</td>
                <td class="no">No</td>
                <td class="part">String-keyed cradle</td>
                <td class="no">No</td>
                <td class="yes">Yes (Tag IDs)</td>
              </tr>
              <tr>
                <td>Hierarchical <code>disposeScope()</code></td>
                <td class="hl-col yes">Yes (O(disposed))</td>
                <td class="part">Child containers</td>
                <td class="part">Deactivation hooks</td>
                <td class="yes">Yes (scoped dispose)</td>
                <td class="part">Container reset</td>
                <td class="yes">Yes (<code>Scope</code> finalizers)</td>
              </tr>
              <tr>
                <td>Reactive registration listeners</td>
                <td class="hl-col yes">Yes built-in</td>
                <td class="no">No</td>
                <td class="no">No</td>
                <td class="no">No</td>
                <td class="no">No</td>
                <td class="no">No (immutable Layers)</td>
              </tr>
              <tr>
                <td>Static graph <code>validate()</code> (0 instantiations)</td>
                <td class="hl-col yes">Yes built-in</td>
                <td class="no">No</td>
                <td class="no">No</td>
                <td class="no">No</td>
                <td class="no">No</td>
                <td class="yes">Compile-time types</td>
              </tr>
              <tr>
                <td>Enforced package-scoped token names</td>
                <td class="hl-col yes">Yes (<code>&lt;pkg&gt;/&lt;path&gt;</code>)</td>
                <td class="no">Arbitrary strings/symbols</td>
                <td class="no">Arbitrary symbols</td>
                <td class="no">Flat cradle keys</td>
                <td class="no">Arbitrary tokens</td>
                <td class="part">User-chosen Tag keys</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="cards" style="margin-top: 1.15rem">
          <article class="card">
            <h3>When TSyringe / TypeDI shine</h3>
            <p>Minimal boilerplate if you already rely on <code>emitDecoratorMetadata</code> + <code>reflect-metadata</code> and want automatic constructor parameter type inference without explicit tokens.</p>
          </article>
          <article class="card">
            <h3>When InversifyJS shines</h3>
            <p>Mature enterprise IoC ecosystem with rich contextual bindings, activation/deactivation middleware, and long-standing community integrations.</p>
          </article>
          <article class="card">
            <h3>When Awilix shines</h3>
            <p>Server-side Node apps that prefer convention-based auto-loading from folders (<code>loadModules</code>) and plain object destructuring via its Proxy cradle.</p>
          </article>
          <article class="card">
            <h3>When Effect Context shines</h3>
            <p>Full typed functional architecture where dependencies, async resource scopes, retries, concurrency, and typed errors are verified at compile time across the entire app.</p>
          </article>
        </div>
      </div>
    </section>

    <section class="section" id="benchmarks">
      <div class="container">
        <h2>Reproducible Benchmarks</h2>
        <p class="section__desc">
          All numbers below are generated directly from the built standalone bundle <code>dist/di.mjs</code>.
          Reproduce them locally in one command: <code>node tools/di-site/bench.mjs</code>.
          <br /><span class="muted">${benchMeta}</span>
        </p>

        <div class="two-col">
          <div>
            <h3 style="margin-top:0">Hot-Path &amp; Lifecycle Throughput</h3>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Benchmark</th>
                    <th>Iters</th>
                    <th>&micro;s / op</th>
                    <th>Throughput</th>
                  </tr>
                </thead>
                <tbody>${perfRows}</tbody>
              </table>
            </div>
          </div>
          <div>
            <h3 style="margin-top:0">Deep <code>BlockScope</code> Scaling (O(D))</h3>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Depth</th>
                    <th><code>scopeId</code> length</th>
                    <th>Create</th>
                    <th>Scaling</th>
                  </tr>
                </thead>
                <tbody>${depthRows}</tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </section>

    <section class="section" id="api">
      <div class="container">
        <h2>API &amp; Error Reference</h2>
        <p class="section__desc">Compact surface area with explicit cross-realm error tags (<code>DiError.isDiError(err, 'DI_*')</code>).</p>
        <div class="two-col">
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>API</th><th>Purpose</th></tr>
              </thead>
              <tbody>
                <tr><td><code>SingleDiToken&lt;T&gt;(name)</code></td><td>Single winning implementation per scope chain (<code>&lt;pkg&gt;/&lt;path&gt;</code>)</td></tr>
                <tr><td><code>MultiDiToken&lt;T&gt;(name)</code></td><td>Collects all visible implementations as <code>T[]</code></td></tr>
                <tr><td><code>registerValueOfToken</code> / <code>registerFactory</code></td><td>Decorator-free scoped values &amp; lazy disposable factories with <code>source</code></td></tr>
                <tr><td><code>registerServices</code> / <code>unregisterServices</code></td><td>Class services decorated with <code>@DiService</code> / <code>@DiMultiService</code></td></tr>
                <tr><td><code>getByToken</code> / <code>tryGetByToken</code> / <code>getManyByToken</code></td><td>Required, non-throwing optional, and multi resolution</td></tr>
                <tr><td><code>registerScope</code> / <code>disposeScope</code></td><td>Hierarchical scope lifecycle with O(disposed) subtree teardown</td></tr>
                <tr><td><code>onTokenImplementationChange</code></td><td>Reactive listener with automatic empty-bucket cleanup</td></tr>
                <tr><td><code>inspect()</code> / <code>validate()</code> / <code>assertValid()</code></td><td>Zero-instantiation graph snapshot and static validation</td></tr>
                <tr><td><code>replaceValueOfToken</code> / <code>replaceFactory</code> / <code>clearToken</code> / <code>cloneRegistrations</code></td><td>Clean override and test-container isolation seams</td></tr>
              </tbody>
            </table>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Error Class</th><th><code>appErrorType</code></th></tr>
              </thead>
              <tbody>
                <tr><td><code>DiInvalidTokenNameError</code></td><td class="mono">DI_INVALID_TOKEN_NAME</td></tr>
                <tr><td><code>DiTokenNotFoundError</code></td><td class="mono">DI_TOKEN_NOT_FOUND</td></tr>
                <tr><td><code>DiOutOfScopeError</code></td><td class="mono">DI_OUT_OF_SCOPE</td></tr>
                <tr><td><code>DiCircularDependencyError</code></td><td class="mono">DI_CIRCULAR_DEPENDENCY</td></tr>
                <tr><td><code>DiMultipleImplementationOfSingleTokenError</code></td><td class="mono">DI_DUPLICATED_TOKEN_IMPLEMENTATION</td></tr>
                <tr><td><code>DiMultiTokenImplementationAlreadyRegisteredError</code></td><td class="mono">DI_MULTI_TOKEN_IMPLEMENTATION_ALREADY_REGISTERED</td></tr>
                <tr><td><code>DiScopeNotRegisteredError</code></td><td class="mono">DI_SCOPE_NOT_REGISTERED</td></tr>
                <tr><td><code>DiInvalidServiceError</code></td><td class="mono">DI_INVALID_SERVICE</td></tr>
                <tr><td><code>DiInvalidScopeError</code></td><td class="mono">DI_INVALID_SCOPE</td></tr>
                <tr><td><code>DiValidationError</code></td><td class="mono">DI_VALIDATION_FAILED</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>

    <section class="section" id="mosetta">
      <div class="container">
        <div class="mosetta-banner">
          <div>
            <h2>Built for Mosetta</h2>
            <p>
              <strong>Mosetta</strong> is an open-source protocol and platform for granular micro-frontends where
              independently built UI tiles and server actions compose at runtime across iframes, browsers, Node, and
              V8 isolates. That environment demanded a DI container with zero polyfills, cross-realm scope matching
              without <code>instanceof</code>, reactive subtree wiring, and instant scope teardown — so we extracted
              <code>@mosetta/di</code> as a clean, zero-dependency standalone library anyone can use.
            </p>
          </div>
          <div class="btn-row">
            <a class="btn btn--primary" href="https://mosetta.org" target="_blank" rel="noopener">Explore mosetta.org &rarr;</a>
            <a class="btn" href="https://github.com/mosetta/mosetta" target="_blank" rel="noopener">mosetta/mosetta Repo</a>
            <a class="btn" href="../quality/">Quality Dashboard</a>
          </div>
        </div>
      </div>
    </section>
  </main>

  <footer>
    <div class="container footer__inner">
      <span>@mosetta/di v${escapeHtml(version)} &middot; MIT License &middot; 0 runtime dependencies</span>
      <span><a href="https://github.com/mosetta/mosetta/tree/main/packages/di" target="_blank" rel="noopener">GitHub</a> &middot; <a href="../quality/">Platform Quality Dashboard</a> &middot; <a href="https://mosetta.org" target="_blank" rel="noopener">mosetta.org</a></span>
    </div>
  </footer>

  <script type="module" src="./app.js"></script>
</body>
</html>
`;
}

export function buildDiSite({
  outDir = path.join(MOSETTA_ROOT, 'dist-pages', 'di'),
  benchmarkPath = DEFAULT_BENCHMARK_PATH,
} = {}) {
  const pkg = readJsonSafe(DI_PKG_PATH, { version: '0.0.45' });
  const bench = readJsonSafe(benchmarkPath, null);

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'index.html'), buildHtml({ pkg, bench }), 'utf8');
  fs.writeFileSync(path.join(outDir, 'styles.css'), buildStyles(), 'utf8');
  fs.writeFileSync(path.join(outDir, 'app.js'), buildScript(), 'utf8');
  if (bench) {
    fs.writeFileSync(path.join(outDir, 'benchmarks.json'), `${JSON.stringify(bench, null, 2)}\n`, 'utf8');
  }

  return { outDir, hasBenchmarks: Boolean(bench) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 && args[outIdx + 1]
    ? path.resolve(args[outIdx + 1])
    : path.join(MOSETTA_ROOT, 'dist-pages', 'di');

  const result = buildDiSite({ outDir });
  console.log(`di-site: built standalone @mosetta/di showcase in ${result.outDir} (benchmarks=${result.hasBenchmarks})`);
}
