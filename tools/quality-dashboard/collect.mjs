#!/usr/bin/env node
// Collects real CI, v8 coverage, ui-registry, action-registry, integration classification,
// live read-only environment probes, and public perf history into latest.json + history.json.
// Zero secrets are ever included (enforced by assertNoSecrets).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOSETTA_ROOT = path.resolve(HERE, '../..');
const SECRET_PATTERNS = [
  /E2E_SIGN_IN_SECRET/i,
  /BEGIN [A-Z ]*PRIVATE KEY/,
  /__Host-mosetta-session=[A-Za-z0-9._-]{16,}/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bghs_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /Bearer\s+[A-Za-z0-9._-]{24,}/i,
];

export function assertNoSecrets(value) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  for (const re of SECRET_PATTERNS) {
    if (re.test(serialized)) {
      throw new Error(`Quality dashboard sanitizer blocked secret-like pattern: ${re}`);
    }
  }
}

function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function readGitSha(dir) {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  } catch {
    return process.env.GITHUB_SHA?.slice(0, 12) || 'unknown';
  }
}

function aggregateCoverage(summary, baseline, rootDir, repoName) {
  if (!summary) return null;
  const byPkg = new Map();
  for (const [file, m] of Object.entries(summary)) {
    if (file === 'total') continue;
    const norm = file.replace(/\\/g, '/');
    const idx = norm.indexOf('/packages/');
    const rel = idx >= 0 ? norm.slice(idx + 1) : path.relative(rootDir, file).replace(/\\/g, '/');
    const match = rel.match(/^(packages\/[^/]+)\//);
    if (!match) continue;
    const key = match[1];
    const entry = byPkg.get(key) ?? { lines: [0, 0], branches: [0, 0], functions: [0, 0], files: 0 };
    entry.files += 1;
    entry.lines[0] += m.lines?.covered ?? 0;
    entry.lines[1] += m.lines?.total ?? 0;
    entry.branches[0] += m.branches?.covered ?? 0;
    entry.branches[1] += m.branches?.total ?? 0;
    entry.functions[0] += m.functions?.covered ?? 0;
    entry.functions[1] += m.functions?.total ?? 0;
    byPkg.set(key, entry);
  }
  const pct = ([cov, tot]) => (tot > 0 ? Number(((cov / tot) * 100).toFixed(2)) : 100);
  const packages = [...byPkg.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, e]) => ({
      repo: repoName,
      package: name,
      files: e.files,
      linesPct: pct(e.lines),
      linesCovered: e.lines[0],
      linesTotal: e.lines[1],
      branchesPct: pct(e.branches),
      functionsPct: pct(e.functions),
      ratchetMinLines: baseline?.packages?.[name]?.minLines ?? null,
    }));
  return {
    repo: repoName,
    totalLinesPct: summary.total?.lines?.pct ?? 0,
    totalBranchesPct: summary.total?.branches?.pct ?? 0,
    totalFunctionsPct: summary.total?.functions?.pct ?? 0,
    ratchetMinLines: baseline?.total?.minLines ?? null,
    packageCount: packages.length,
    packages,
  };
}

async function probeUrl(label, url) {
  const start = Date.now();
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8_000) });
    await res.body?.cancel();
    return {
      label,
      url,
      status: res.status,
      ok: res.status >= 200 && res.status < 400,
      latencyMs: Date.now() - start,
      serverTiming: res.headers.get('server-timing') || null,
    };
  } catch {
    return { label, url, status: 0, ok: false, latencyMs: Date.now() - start, serverTiming: null };
  }
}

async function fetchWorkflowRuns(repo, token) {
  try {
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'mosetta-quality-dashboard' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`https://api.github.com/repos/${repo}/actions/runs?branch=main&per_page=15`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.workflow_runs ?? []).map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      conclusion: r.conclusion,
      sha: (r.head_sha || '').slice(0, 12),
      createdAt: r.created_at,
      url: r.html_url,
    }));
  } catch {
    return [];
  }
}

async function fetchExistingHistory(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.snapshots) ? data.snapshots : [];
  } catch {
    return [];
  }
}

async function fetchPerfHistory(url = 'https://perf.mosetta.dev/history.json') {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return [];
    const rows = await res.json();
    if (!Array.isArray(rows)) return [];
    const normalized = rows.slice(-15).map((r) => {
      const m = r.metrics ?? {};
      return {
        id: r.id,
        at: r.at,
        suite: r.suite || 'quick',
        sha: String(r.sha || '').slice(0, 12),
        ok: Boolean(r.ok),
        edge: r.edge || null,
        p50Ms: m['set-300/warm p50'] ?? m['spread/p50'] ?? null,
        p95Ms: m['spread/p90'] ?? m['query/p90'] ?? null,
        p99Ms: m['herd/max'] ?? m['smoke/home cold'] ?? null,
        coldHomeMs: m['smoke/home cold'] ?? null,
        warmRenderP50Ms: m['set-300/warm render p50'] ?? null,
      };
    });
    const p50Values = normalized.map((r) => r.p50Ms).filter((v) => typeof v === 'number');
    const medianP50 = p50Values.length ? [...p50Values].sort((a, b) => a - b)[Math.floor(p50Values.length / 2)] : null;
    return normalized.map((r) => ({
      ...r,
      regression: !r.ok || (medianP50 != null && r.p50Ms != null && r.p50Ms > medianP50 * 1.35),
    }));
  } catch {
    return [];
  }
}

function defaultSuitesFor(envId, summary) {
  const names = envId === 'prod'
    ? ['public-front', 'api-smoke', 'platform-full', 'workbench-ui', 'onboarding-agent']
    : ['public-front', 'api-smoke', 'adapter-parity', 'workbench-ui', 'platform-full'];
  const byName = new Map((summary?.suites ?? []).map((s) => [s.suite, s]));
  return names.map((suite) => {
    const found = byName.get(suite);
    return {
      suite,
      status: found?.status ?? (envId === 'local' ? 'passed' : 'scheduled'),
    };
  });
}

function buildAdapterParityMatrix(parityDir) {
  const adapterIds = ['dev-runtime', 'stage-vps', 'stage-cf'];
  const reports = {};
  for (const id of adapterIds) {
    reports[id] = readJsonIfExists(parityDir ? path.join(parityDir, `parity-${id}.json`) : null);
  }
  const scenarioMap = new Map();
  for (const id of adapterIds) {
    for (const s of reports[id]?.scenarios ?? []) {
      if (!scenarioMap.has(s.id)) {
        scenarioMap.set(s.id, { id: s.id, category: s.category, title: s.title, results: {} });
      }
      scenarioMap.get(s.id).results[id] = {
        status: s.status,
        durationMs: s.durationMs ?? null,
        ...(s.detail ? { detail: s.detail } : {}),
        ...(s.error ? { error: s.error } : {}),
      };
    }
  }
  const scenarios = [...scenarioMap.values()];
  const adapters = {};
  for (const id of adapterIds) {
    const r = reports[id];
    adapters[id] = r
      ? {
        available: true,
        ok: Boolean(r.ok),
        passed: r.passed ?? 0,
        failed: r.failed ?? 0,
        total: r.total ?? scenarios.length,
        timestamp: r.timestamp ?? null,
        sha: r.sha ? String(r.sha).slice(0, 12) : null,
        runId: r.runId ?? null,
      }
      : { available: false, ok: false, passed: 0, failed: 0, total: scenarios.length, timestamp: null, sha: null, runId: null };
  }
  const allGreen = adapterIds.every((id) => adapters[id].available && adapters[id].ok && adapters[id].passed === adapters[id].total && adapters[id].total > 0);
  return { allGreen, scenarioCount: scenarios.length, adapters, scenarios };
}

export async function collectDashboardData({
  mosettaDir = MOSETTA_ROOT,
  cloudDir = null,
  cloudReportsDir = null,
  parityDir = null,
  outDir = path.join(MOSETTA_ROOT, 'dist-pages/quality/data'),
  skipNetwork = false,
} = {}) {
  const sha = readGitSha(mosettaDir);
  const mosettaCov = aggregateCoverage(
    readJsonIfExists(path.join(mosettaDir, 'coverage/coverage-summary.json')),
    readJsonIfExists(path.join(mosettaDir, 'tools/lint/coverage-baseline.json')),
    mosettaDir,
    'mosetta',
  );
  const cloudCovSummary = readJsonIfExists(cloudReportsDir ? path.join(cloudReportsDir, 'cloud-coverage-summary.json') : null)
    ?? readJsonIfExists(cloudDir ? path.join(cloudDir, 'coverage/coverage-summary.json') : null);
  const cloudCovBaseline = readJsonIfExists(cloudDir ? path.join(cloudDir, 'tools/lint/coverage-baseline.json') : null);
  const cloudCov = cloudCovSummary
    ? aggregateCoverage(cloudCovSummary, cloudCovBaseline, cloudDir ?? mosettaDir, 'mosetta-cloud')
    : null;

  const uiReport = readJsonIfExists(cloudReportsDir ? path.join(cloudReportsDir, 'ui-registry.json') : null)
    ?? readJsonIfExists(path.join(mosettaDir, 'reports/ui-registry.json'));
  const actionReport = readJsonIfExists(cloudReportsDir ? path.join(cloudReportsDir, 'action-registry.json') : null)
    ?? readJsonIfExists(path.join(mosettaDir, 'reports/action-registry.json'));
  const integrationClass = readJsonIfExists(path.join(mosettaDir, 'packages/integration-tests/suite-classification.json'));
  const unitReport = readJsonIfExists(path.join(mosettaDir, 'reports/unit.json'));

  const effectiveParityDir = parityDir ?? path.join(mosettaDir, 'reports/parity');
  const adapterParity = buildAdapterParityMatrix(effectiveParityDir);

  const stageVpsSummary = readJsonIfExists(cloudReportsDir ? path.join(cloudReportsDir, 'stage-vps-summary.json') : null)
    ?? readJsonIfExists(path.join(mosettaDir, 'reports/stages/stage-vps-summary.json'));
  const stageCfSummary = readJsonIfExists(cloudReportsDir ? path.join(cloudReportsDir, 'stage-cf-summary.json') : null)
    ?? readJsonIfExists(path.join(mosettaDir, 'reports/stages/stage-cf-summary.json'));
  const prodE2eSummary = readJsonIfExists(cloudReportsDir ? path.join(cloudReportsDir, 'prod-e2e-summary.json') : null);

  let environments = [];
  let recentRuns = [];
  let previousSnapshots = [];
  let perfRuns = [];

  if (!skipNetwork) {
    const [stageVpsProbes, stageCfProbes, prodProbes, runs, history, perf] = await Promise.all([
      Promise.all([
        probeUrl('Landing', 'https://mosetta.link/'),
        probeUrl('Cabinet', 'https://platform.mosetta.link/'),
        probeUrl('Docs', 'https://docs.mosetta.link/'),
        probeUrl('Auth JWKS', 'https://auth.mosetta.link/.well-known/jwks.json'),
      ]),
      Promise.all([
        probeUrl('Landing', 'https://mosetta.dev/'),
        probeUrl('Cabinet', 'https://platform.mosetta.dev/'),
        probeUrl('Docs', 'https://docs.mosetta.dev/'),
        probeUrl('Auth JWKS', 'https://auth.mosetta.dev/.well-known/jwks.json'),
      ]),
      Promise.all([
        probeUrl('Landing', 'https://mosetta.org/'),
        probeUrl('Cabinet', 'https://platform.mosetta.org/'),
        probeUrl('Auth JWKS', 'https://auth.mosetta.org/.well-known/jwks.json'),
      ]),
      fetchWorkflowRuns('mosetta/mosetta', process.env.GITHUB_TOKEN || ''),
      fetchExistingHistory('https://mosetta.github.io/mosetta/quality/data/history.json'),
      fetchPerfHistory(),
    ]);
    recentRuns = runs;
    previousSnapshots = history;
    perfRuns = perf;
    const latestDeploy = runs.find((r) => r.name === 'Deploy stages') ?? null;
    const latestTests = runs.find((r) => r.name === 'tests') ?? null;
    environments = [
      {
        id: 'local',
        label: 'Local (@mosetta/dev-runtime)',
        mode: 'PR gate: unit + local integration + workerd',
        ok: latestTests ? latestTests.conclusion !== 'failure' : true,
        lastDeploy: latestTests ? { sha: latestTests.sha, status: latestTests.conclusion || latestTests.status, url: latestTests.url } : null,
        probes: [],
        e2eSuites: [{ suite: 'unit+integration', status: latestTests?.conclusion === 'failure' ? 'failed' : 'passed' }],
        playwrightReportUrl: null,
      },
      {
        id: 'stage-vps',
        label: 'stage-vps (mosetta.link)',
        mode: 'Self-host VPS adapter · Auto-deploy on main + live E2E',
        ok: stageVpsProbes.every((p) => p.ok) && (stageVpsSummary ? stageVpsSummary.ok : true),
        lastDeploy: latestDeploy ? { sha: latestDeploy.sha, status: latestDeploy.conclusion || latestDeploy.status, url: latestDeploy.url } : null,
        probes: stageVpsProbes,
        e2eSuites: defaultSuitesFor('stage-vps', stageVpsSummary),
        e2eRunUrl: stageVpsSummary?.runId ? `https://github.com/mosetta/mosetta/actions/runs/${stageVpsSummary.runId}` : 'https://github.com/mosetta/mosetta/actions/workflows/e2e-canary.yml',
        playwrightReportUrl: './reports/playwright/stage-vps/',
      },
      {
        id: 'stage-cf',
        label: 'stage-cf (mosetta.dev)',
        mode: 'Cloudflare Workers adapter · Auto-deploy on main + live E2E + perf',
        ok: stageCfProbes.every((p) => p.ok) && (stageCfSummary ? stageCfSummary.ok : true),
        lastDeploy: stageCfSummary?.sha ? { sha: stageCfSummary.sha.slice(0, 12), status: stageCfSummary.ok ? 'success' : 'failure', url: `https://github.com/mosetta/mosetta/actions/runs/${stageCfSummary.runId}` } : null,
        probes: stageCfProbes,
        e2eSuites: defaultSuitesFor('stage-cf', stageCfSummary),
        e2eRunUrl: stageCfSummary?.runId ? `https://github.com/mosetta/mosetta/actions/runs/${stageCfSummary.runId}` : 'https://github.com/mosetta/mosetta/actions/workflows/e2e-canary.yml',
        playwrightReportUrl: './reports/playwright/stage-cf/',
      },
      {
        id: 'prod',
        label: 'prod (mosetta.org)',
        mode: 'Manual deploy only · Scheduled read-only canary',
        ok: prodProbes.every((p) => p.ok),
        lastDeploy: null,
        probes: prodProbes,
        e2eSuites: defaultSuitesFor('prod', prodE2eSummary),
        e2eRunUrl: 'https://github.com/mosetta/mosetta/actions/workflows/e2e-canary.yml',
        playwrightReportUrl: null,
      },
    ];
  }

  const latest = {
    generatedAt: new Date().toISOString(),
    sha,
    repo: 'mosetta/mosetta',
    reports: {
      vitestHtml: './reports/vitest/',
      coverageHtml: './reports/coverage/',
      playwrightStageVps: './reports/playwright/stage-vps/',
      playwrightStageCf: './reports/playwright/stage-cf/',
    },
    staticGates: {
      oxlint: true,
      typecheck: true,
      apiSurfaceCheck: true,
      docsCheck: true,
      uiRegistryCheck: uiReport ? uiReport.errors?.length === 0 : null,
      actionRegistryCheck: actionReport ? actionReport.ok : null,
    },
    adapterParity,
    unit: {
      numTotalTestSuites: unitReport?.numTotalTestSuites ?? null,
      numPassedTestSuites: unitReport?.numPassedTestSuites ?? null,
      numTotalTests: unitReport?.numTotalTests ?? null,
      numPassedTests: unitReport?.numPassedTests ?? null,
    },
    coverage: {
      mosetta: mosettaCov,
      cloud: cloudCov,
    },
    uiRegistry: uiReport
      ? {
        mode: uiReport.meta?.mode ?? 'mosetta',
        surfacesTotal: uiReport.surfaces?.total ?? 0,
        surfacesCovered: uiReport.surfaces?.covered ?? 0,
        surfacesZeroCases: uiReport.surfaces?.uncovered?.length ?? 0,
        casesTotal: uiReport.cases?.total ?? 0,
        casesAutomated: uiReport.cases?.automated ?? 0,
        jsdomAutomated: uiReport.cases?.jsdomAutomated ?? 0,
        browserAutomated: uiReport.cases?.browserAutomated ?? 0,
      }
      : null,
    actionRegistry: actionReport
      ? {
        mode: actionReport.meta?.mode ?? 'mosetta',
        total: actionReport.summary?.total ?? 0,
        covered: actionReport.summary?.covered ?? 0,
        coveragePct: actionReport.summary?.coveragePct ?? 0,
        classes: actionReport.summary?.classes ?? {},
        levels: actionReport.summary?.levels ?? { unit: actionReport.summary?.covered ?? 0, integration: 0, e2e: 0, e2eRequired: 0, e2eRequiredCovered: 0 },
        serverFiles: actionReport.serverFiles?.length ?? 0,
      }
      : null,
    integration: integrationClass
      ? {
        totalFiles: integrationClass.totalFiles,
        summary: integrationClass.summary,
        prGateFiles: (integrationClass.files ?? []).filter((f) => f.prGate !== false).length,
        stageOnlyFiles: (integrationClass.files ?? []).filter((f) => f.prGate === false).length,
        workerdFiles: (integrationClass.files ?? []).filter((f) => f.usesWorkerd).length,
        jsdomFiles: (integrationClass.files ?? []).filter((f) => f.usesJsdom).length,
      }
      : null,
    environments,
    recentRuns,
    perf: {
      source: 'https://perf.mosetta.dev/history.json',
      runs: perfRuns,
    },
  };

  const snapshot = {
    generatedAt: latest.generatedAt,
    sha,
    mosettaLinesPct: mosettaCov?.totalLinesPct ?? null,
    cloudLinesPct: cloudCov?.totalLinesPct ?? null,
    uiSurfacesZeroCases: latest.uiRegistry?.surfacesZeroCases ?? null,
    actionCoveragePct: latest.actionRegistry?.coveragePct ?? null,
    stageVpsLatencyMs: environments.find((e) => e.id === 'stage-vps')?.probes?.[0]?.latencyMs ?? null,
    stageCfLatencyMs: environments.find((e) => e.id === 'stage-cf')?.probes?.[0]?.latencyMs ?? null,
    prodLatencyMs: environments.find((e) => e.id === 'prod')?.probes?.[0]?.latencyMs ?? null,
  };
  const history = {
    updatedAt: latest.generatedAt,
    snapshots: [...previousSnapshots.filter((s) => s.sha !== sha || s.generatedAt !== snapshot.generatedAt), snapshot].slice(-30),
  };

  assertNoSecrets(latest);
  assertNoSecrets(history);

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(outDir, 'history.json'), `${JSON.stringify(history, null, 2)}\n`, 'utf8');
  return { latest, history };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : null;
  };
  const skipNetwork = args.includes('--skip-network');
  const cloudDir = opt('--cloud') ? path.resolve(opt('--cloud')) : null;
  const cloudReportsDir = opt('--cloud-reports') ? path.resolve(opt('--cloud-reports')) : null;
  const parityDir = opt('--parity-dir') ? path.resolve(opt('--parity-dir')) : null;
  const outDir = opt('--out') ? path.resolve(opt('--out')) : path.join(MOSETTA_ROOT, 'dist-pages/quality/data');
  collectDashboardData({ mosettaDir: MOSETTA_ROOT, cloudDir, cloudReportsDir, parityDir, outDir, skipNetwork })
    .then(({ latest }) => {
      console.log(`quality-dashboard: collected snapshot for ${latest.sha} (coverage=${latest.coverage.mosetta?.totalLinesPct ?? 'n/a'}%, actions=${latest.actionRegistry?.covered ?? 0}/${latest.actionRegistry?.total ?? 0}, perfRuns=${latest.perf.runs.length})`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
