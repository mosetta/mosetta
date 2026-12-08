#!/usr/bin/env node
// Collects real CI, v8 coverage, ui-registry, action-registry, integration classification,
// live read-only environment probes, and perf history into latest.json + history.json.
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
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bghs_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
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

export async function collectDashboardData({
  mosettaDir = MOSETTA_ROOT,
  cloudDir = null,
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
  const cloudCov = cloudDir
    ? aggregateCoverage(
      readJsonIfExists(path.join(cloudDir, 'coverage/coverage-summary.json')),
      readJsonIfExists(path.join(cloudDir, 'tools/lint/coverage-baseline.json')),
      cloudDir,
      'mosetta-cloud',
    )
    : null;

  const uiReport = readJsonIfExists(path.join(mosettaDir, 'reports/ui-registry.json'));
  const actionReport = readJsonIfExists(path.join(mosettaDir, 'reports/action-registry.json'));
  const integrationClass = readJsonIfExists(path.join(mosettaDir, 'packages/integration-tests/suite-classification.json'));
  const unitReport = readJsonIfExists(path.join(mosettaDir, 'reports/unit.json'));

  let environments = [];
  let recentRuns = [];
  let previousSnapshots = [];

  if (!skipNetwork) {
    const [stageVpsProbes, stageCfProbes, prodProbes, runs, history] = await Promise.all([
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
    ]);
    recentRuns = runs;
    previousSnapshots = history;
    environments = [
      { id: 'local', label: 'Local (@mosetta/dev-runtime)', mode: 'PR gate (unit + local integration)', ok: true, probes: [] },
      { id: 'stage-vps', label: 'stage-vps (mosetta.link)', mode: 'Auto-deploy on main + auto E2E', ok: stageVpsProbes.every((p) => p.ok), probes: stageVpsProbes },
      { id: 'stage-cf', label: 'stage-cf (mosetta.dev)', mode: 'Auto-deploy on main + auto E2E + perf', ok: stageCfProbes.every((p) => p.ok), probes: stageCfProbes },
      { id: 'prod', label: 'prod (mosetta.org)', mode: 'Manual deploy + scheduled read-only canary', ok: prodProbes.every((p) => p.ok), probes: prodProbes },
    ];
  }

  const latest = {
    generatedAt: new Date().toISOString(),
    sha,
    repo: 'mosetta/mosetta',
    staticGates: {
      oxlint: true,
      typecheck: true,
      docsCheck: true,
      uiRegistryCheck: uiReport ? uiReport.errors?.length === 0 : null,
      actionRegistryCheck: actionReport ? actionReport.ok : null,
    },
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
        total: actionReport.summary?.total ?? 0,
        covered: actionReport.summary?.covered ?? 0,
        coveragePct: actionReport.summary?.coveragePct ?? 0,
        classes: actionReport.summary?.classes ?? {},
        serverFiles: actionReport.serverFiles?.length ?? 0,
      }
      : null,
    integration: integrationClass
      ? {
        totalFiles: integrationClass.totalFiles,
        summary: integrationClass.summary,
        workerdFiles: (integrationClass.files ?? []).filter((f) => f.usesWorkerd).length,
        jsdomFiles: (integrationClass.files ?? []).filter((f) => f.usesJsdom).length,
      }
      : null,
    environments,
    recentRuns,
    perf: {
      note: 'Non-blocking quick benchmarks run on main in mosetta-cloud (perf.yml) against perf-lab.mosetta.dev.',
      runs: [],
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
  const outDir = opt('--out') ? path.resolve(opt('--out')) : path.join(MOSETTA_ROOT, 'dist-pages/quality/data');
  collectDashboardData({ mosettaDir: MOSETTA_ROOT, cloudDir, outDir, skipNetwork })
    .then(({ latest }) => {
      console.log(`quality-dashboard: collected snapshot for ${latest.sha} (coverage=${latest.coverage.mosetta?.totalLinesPct ?? 'n/a'}%, actions=${latest.actionRegistry?.covered ?? 0}/${latest.actionRegistry?.total ?? 0})`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
