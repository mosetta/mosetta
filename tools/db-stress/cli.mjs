#!/usr/bin/env node
/**
 * PM-0096 — Reproducible Database Load & Chaos Test Harness for Mosetta (`stage-vps`, `stage-cf`, Docker).
 *
 * Strictly fail-closed against production (`mosetta.org`, `*.mosetta.app`).
 * Always cleans up temporary sites, program tokens, and Docker containers in `try/finally`.
 *
 * Usage:
 *   node tools/db-stress/cli.mjs --target docker --scenarios 3,4,5
 *   node tools/db-stress/cli.mjs --target stage-vps --scenarios 1,2,3 --concurrency 30 --iterations 15
 *   node tools/db-stress/cli.mjs --target stage-cf --scenarios 1,2,6 --concurrency 30 --iterations 15
 *   node tools/db-stress/cli.mjs --target both --scenarios 1,2,3,4,5,6 --out /tmp/db-stress.json --markdown /tmp/db-stress.md
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderMarkdownReport } from './lib/metrics.mjs';
import { assertNonProductionTarget, loadE2eSecret, resolveTargetConfig } from './lib/safety.mjs';
import { runScenario1ConcurrentWrites } from './scenarios/scenario1ConcurrentWrites.mjs';
import { runScenario2ReadAfterWrite } from './scenarios/scenario2ReadAfterWrite.mjs';
import { runScenario3Docker, runScenario3StageVps } from './scenarios/scenario3NamespaceLifecycle.mjs';
import { runScenario4BackupUnderLoad } from './scenarios/scenario4BackupUnderLoad.mjs';
import { runScenario5TwoShardSqld } from './scenarios/scenario5TwoShardSqld.mjs';
import { runScenario6CloudflareLimits } from './scenarios/scenario6CloudflareLimits.mjs';

const USAGE = [
  'Mosetta DB Stress & Chaos Harness (PM-0096)',
  '',
  'Options:',
  '  --target <docker|stage-vps|stage-cf|both|all>   Target environment (prod is strictly forbidden)',
  '  --scenarios <1,2,3,4,5,6>                       Comma-separated scenario numbers',
  '  --concurrency <N>                               Parallel wave size for Scenario 1 & 6 (default: 30)',
  '  --iterations <N>                                Read-after-write cycles for Scenario 2 (default: 15)',
  '  --s3-cycles <N>                                 Live stage-vps lifecycle cycles for Scenario 3 (default: 3)',
  '  --no-vps-ssh                                    Skip read-only SSH sqld inspection on stage-vps',
  '  --secret-file <path>                            Optional path to E2E_SIGN_IN_SECRET file',
  '  --out <path>                                    Write machine-readable JSON report to file',
  '  --markdown <path>                               Write Markdown summary table to file',
  '  --help                                          Show this help',
].join('\n');

export function parseCliArgs(argv) {
  const opts = {
    target: 'docker',
    scenarios: null,
    concurrency: 30,
    iterations: 15,
    s3Cycles: 3,
    vpsSsh: true,
    secretFile: undefined,
    out: undefined,
    markdown: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--no-vps-ssh') {
      opts.vpsSsh = false;
    } else if (arg === '--target' && argv[i + 1]) {
      opts.target = argv[++i];
    } else if (arg.startsWith('--target=')) {
      opts.target = arg.slice('--target='.length);
    } else if (arg === '--scenarios' && argv[i + 1]) {
      opts.scenarios = argv[++i];
    } else if (arg.startsWith('--scenarios=')) {
      opts.scenarios = arg.slice('--scenarios='.length);
    } else if (arg === '--concurrency' && argv[i + 1]) {
      opts.concurrency = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith('--concurrency=')) {
      opts.concurrency = Number.parseInt(arg.slice('--concurrency='.length), 10);
    } else if (arg === '--iterations' && argv[i + 1]) {
      opts.iterations = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith('--iterations=')) {
      opts.iterations = Number.parseInt(arg.slice('--iterations='.length), 10);
    } else if (arg === '--s3-cycles' && argv[i + 1]) {
      opts.s3Cycles = Number.parseInt(argv[++i], 10);
    } else if (arg === '--secret-file' && argv[i + 1]) {
      opts.secretFile = argv[++i];
    } else if (arg === '--out' && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (arg === '--markdown' && argv[i + 1]) {
      opts.markdown = argv[++i];
    } else {
      throw new Error(`Unknown CLI option: ${arg}`);
    }
  }

  return opts;
}

/**
 * Resolves the target selector into validated non-production target IDs.
 * Fails closed immediately on any prod/unknown target.
 */
export function expandTargets(rawTarget) {
  const normalized = String(rawTarget ?? '').trim().toLowerCase();
  if (normalized === 'both') return ['stage-vps', 'stage-cf'];
  if (normalized === 'all') return ['docker', 'stage-vps', 'stage-cf'];
  return [assertNonProductionTarget(rawTarget).id];
}

export function parseScenarioList(rawScenarios, targetIds) {
  if (rawScenarios) {
    const nums = rawScenarios
      .split(',')
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n));
    if (!nums.length || nums.some((n) => n < 1 || n > 6)) {
      throw new Error(`Invalid --scenarios "${rawScenarios}" (expected comma-separated numbers 1..6)`);
    }
    return [...new Set(nums)];
  }
  const defaults = new Set();
  if (targetIds.includes('docker')) {
    defaults.add(3);
    defaults.add(4);
    defaults.add(5);
  }
  if (targetIds.includes('stage-vps')) {
    defaults.add(1);
    defaults.add(2);
    defaults.add(3);
  }
  if (targetIds.includes('stage-cf')) {
    defaults.add(1);
    defaults.add(2);
    defaults.add(6);
  }
  return [...defaults].sort((a, b) => a - b);
}

function logRunResult(run) {
  console.log(`\n--- [${run.status.toUpperCase()}] ${run.scenario} (${run.target}) in ${run.durationMs}ms ---`);
  for (const m of run.metrics ?? []) {
    console.log(
      `  ${m.name}: n=${m.total} p50=${m.latencyMs.p50}ms p95=${m.latencyMs.p95}ms p99=${m.latencyMs.p99}ms `
      + `2xx=${m.ratesPct.ok2xx}% 409=${m.ratesPct.conflict409}% 5xx=${m.ratesPct.error5xx}% flags=${JSON.stringify(m.flagCounts)}`,
    );
  }
  if (run.error) console.error(`  ERROR: ${run.error}`);
  for (const f of run.findings ?? []) {
    console.log(`  FINDING: ${f}`);
  }
}

async function runSuite(opts) {
  const targetIds = expandTargets(opts.target);
  const scenarios = parseScenarioList(opts.scenarios, targetIds);
  const needsLiveSecret = targetIds.some((t) => t === 'stage-vps' || t === 'stage-cf');
  const e2eSecret = needsLiveSecret ? loadE2eSecret({ secretFile: opts.secretFile }) : '';

  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const runs = [];
  const thresholds = [];

  const recordRun = (run) => {
    runs.push(run);
    logRunResult(run);
    for (const f of run.findings ?? []) {
      thresholds.push({ scenario: run.scenario, target: run.target, summary: f });
    }
  };

  console.log(`=== Mosetta DB Stress & Chaos Suite (targets=${targetIds.join(',')}, scenarios=${scenarios.join(',')}) ===`);

  // 1. Local Docker scenarios first (never touch stages)
  if (targetIds.includes('docker')) {
    if (scenarios.includes(3)) {
      recordRun(await runScenario3Docker());
    }
    if (scenarios.includes(4)) {
      recordRun(await runScenario4BackupUnderLoad());
    }
    if (scenarios.includes(5)) {
      recordRun(await runScenario5TwoShardSqld());
    }
  }

  // 2. Live stage scenarios (sequentially, with immediate cleanup after each scenario)
  for (const targetId of targetIds) {
    if (targetId === 'docker') continue;
    const targetConfig = resolveTargetConfig(targetId);

    if (scenarios.includes(1)) {
      recordRun(await runScenario1ConcurrentWrites({
        targetConfig,
        e2eSecret,
        concurrency: opts.concurrency,
      }));
    }
    if (scenarios.includes(2)) {
      recordRun(await runScenario2ReadAfterWrite({
        targetConfig,
        e2eSecret,
        iterations: opts.iterations,
      }));
    }
    if (scenarios.includes(3) && targetId === 'stage-vps') {
      recordRun(await runScenario3StageVps({
        targetConfig,
        e2eSecret,
        cycles: opts.s3Cycles,
        sshInspect: opts.vpsSsh,
      }));
    }
    if (scenarios.includes(6) && targetId === 'stage-cf') {
      recordRun(await runScenario6CloudflareLimits({
        targetConfig,
        e2eSecret,
        concurrency: opts.concurrency,
      }));
    }
  }

  const report = {
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    targets: targetIds,
    scenarios,
    passed: runs.every((r) => r.status !== 'error'),
    runs,
    thresholds,
  };

  const markdown = renderMarkdownReport(report);
  console.log(`\n${markdown}`);

  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`JSON report written to ${opts.out}`);
  }
  if (opts.markdown) {
    fs.mkdirSync(path.dirname(path.resolve(opts.markdown)), { recursive: true });
    fs.writeFileSync(opts.markdown, markdown, 'utf8');
    console.log(`Markdown report written to ${opts.markdown}`);
  }

  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }
  runSuite(opts)
    .then((report) => {
      process.exit(report.passed ? 0 : 1);
    })
    .catch((error) => {
      console.error(`[db-stress] FATAL: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(2);
    });
}
