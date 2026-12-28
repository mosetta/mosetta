// Enforces the pre-open-source code quality ratchet across packages and apps.
// Debt counters in `tools/lint/quality-baseline.json` can only decrease, never grow,
// and no new production file > 300 lines (excluding tests) may be introduced outside
// the baseline list.
//
// Run `node tools/lint/checkQualityBudget.mjs --write-baseline` after a refactoring wave
// to ratchet the baseline downward.
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const baselinePath = path.join(root, 'tools/lint/quality-baseline.json');
const coverageBaselinePath = path.join(root, 'tools/lint/coverage-baseline.json');
const writeBaseline = process.argv.includes('--write-baseline');
const checkCoverageIdx = process.argv.indexOf('--check-coverage');
const writeCoverageBaseline = process.argv.includes('--write-coverage-baseline');
const MAX_PROD_FILE_LINES = 300;

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.wrangler', 'build', 'test', 'tests']);
const SKIP_PACKAGES = new Set(['unit-tests', 'integration-tests']);
const NATIVE_TARGET_DIR = 'packages/runtime-host/native/target';
const ALLOWED_RAW_ERROR_FILES = new Set([
  'packages/core/src/errors/errors.ts',
]);
const ALLOWED_BARE_ERROR_CLASS_FILES = new Set([
  'packages/core/src/errors/appError.ts',
  'packages/di/src/diErrorBase.ts',
]);

function walk(dir, out = [], includeMjs = false) {
  if (!fs.existsSync(dir)) return out;
  const extRe = includeMjs ? /\.(ts|tsx|mjs)$/ : /\.(ts|tsx)$/;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (rel === NATIVE_TARGET_DIR || rel.startsWith(`${NATIVE_TARGET_DIR}/`)) continue;
    if (entry.isDirectory()) {
      walk(full, out, includeMjs);
    } else if (extRe.test(entry.name) && !entry.name.endsWith('.d.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.test.tsx') && !entry.name.endsWith('.test.mjs')) {
      out.push(full);
    }
  }
  return out;
}

function measureRepo() {
  const packages = {};
  const filesOverLimit = {};

  for (const top of ['packages', 'apps']) {
    const base = path.join(root, top);
    if (!fs.existsSync(base)) continue;
    for (const pkg of fs.readdirSync(base).sort()) {
      if (SKIP_PACKAGES.has(pkg)) continue;
      const pkgDir = path.join(base, pkg);
      if (!fs.statSync(pkgDir).isDirectory()) continue;
      const key = `${top}/${pkg}`;
      const files = walk(pkgDir);

      let rawErrors = 0;
      let bareErrorSubclasses = 0;
      let nonStandardTypes = 0;

      for (const file of files) {
        const rel = path.relative(root, file).split(path.sep).join('/');
        const text = fs.readFileSync(file, 'utf8');
        const rawLines = text.split('\n');
        const lines = rawLines.length > 0 && rawLines[rawLines.length - 1] === '' ? rawLines.length - 1 : rawLines.length;

        if (lines > MAX_PROD_FILE_LINES) {
          filesOverLimit[rel] = lines;
        }

        if (!ALLOWED_RAW_ERROR_FILES.has(rel)) {
          rawErrors += (text.match(/\bnew\s+(?:Error|TypeError|RangeError)\s*\(/g) || []).length;
        }

        if (!ALLOWED_BARE_ERROR_CLASS_FILES.has(rel)) {
          bareErrorSubclasses += (text.match(/\bclass\s+\w+\s+extends\s+Error\b/g) || []).length;
        }

        for (const match of text.matchAll(/^export\s+interface\s+([A-Za-z0-9_]+)/gm)) {
          if (!/^I[A-Z]/.test(match[1])) nonStandardTypes += 1;
        }
        for (const match of text.matchAll(/^export\s+type\s+([A-Za-z0-9_]+)/gm)) {
          if (!/^T[A-Z]/.test(match[1])) nonStandardTypes += 1;
        }
      }

      if (rawErrors > 0 || bareErrorSubclasses > 0 || nonStandardTypes > 0) {
        packages[key] = { rawErrors, bareErrorSubclasses, nonStandardTypes };
      }
    }
  }

  return { maxFileLines: MAX_PROD_FILE_LINES, packages, filesOverLimit };
}

function discoverMeasuredPackages() {
  const base = path.join(root, 'packages');
  if (!fs.existsSync(base)) return [];
  const out = [];
  for (const pkg of fs.readdirSync(base).sort()) {
    if (SKIP_PACKAGES.has(pkg)) continue;
    const srcDir = path.join(base, pkg, 'src');
    if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) continue;
    if (walk(srcDir, [], true).length > 0) out.push(`packages/${pkg}`);
  }
  return out;
}

function measureCoverage(summaryPath) {
  if (!fs.existsSync(summaryPath)) {
    console.error(`coverage-ratchet: missing ${summaryPath}. Run pnpm run test:coverage first.`);
    process.exit(1);
  }
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  const byPkg = new Map();
  for (const key of discoverMeasuredPackages()) {
    byPkg.set(key, { covered: 0, total: 0, files: 0 });
  }
  for (const [file, metrics] of Object.entries(summary)) {
    if (file === 'total') continue;
    const rel = path.relative(root, file).split(path.sep).join('/');
    const match = rel.match(/^(packages\/[^/]+)\//);
    if (!match) continue;
    const key = match[1];
    if (!byPkg.has(key)) byPkg.set(key, { covered: 0, total: 0, files: 0 });
    const entry = byPkg.get(key);
    entry.files += 1;
    entry.covered += metrics.lines?.covered ?? 0;
    entry.total += metrics.lines?.total ?? 0;
  }
  const packages = {};
  for (const key of [...byPkg.keys()].sort()) {
    const e = byPkg.get(key);
    const pct = e.total > 0 ? Number(((e.covered / e.total) * 100).toFixed(2)) : 0;
    packages[key] = { lines: pct, covered: e.covered, total: e.total, files: e.files };
  }
  const totalLines = summary.total?.lines?.pct ?? 0;
  return { totalLines, packages };
}

function floorHalf(pct) {
  return Math.floor(pct * 2) / 2;
}

if (checkCoverageIdx !== -1 || writeCoverageBaseline) {
  const argPath = checkCoverageIdx !== -1 && process.argv[checkCoverageIdx + 1] && !process.argv[checkCoverageIdx + 1].startsWith('--')
    ? process.argv[checkCoverageIdx + 1]
    : 'coverage/coverage-summary.json';
  const summaryPath = path.resolve(root, argPath);
  const measured = measureCoverage(summaryPath);

  if (writeCoverageBaseline) {
    const baselineOut = {
      total: { minLines: floorHalf(measured.totalLines) },
      packages: Object.fromEntries(
        Object.entries(measured.packages).map(([k, v]) => [k, { minLines: floorHalf(v.lines) }]),
      ),
    };
    fs.writeFileSync(coverageBaselinePath, `${JSON.stringify(baselineOut, null, 2)}\n`, 'utf8');
    console.log(`coverage-ratchet: wrote baseline (total >= ${baselineOut.total.minLines}%, ${Object.keys(baselineOut.packages).length} packages).`);
    process.exit(0);
  }

  if (!fs.existsSync(coverageBaselinePath)) {
    console.error('coverage-ratchet: missing tools/lint/coverage-baseline.json. Run with --write-coverage-baseline to initialize.');
    process.exit(1);
  }

  const covBaseline = JSON.parse(fs.readFileSync(coverageBaselinePath, 'utf8'));
  const covViolations = [];

  if (measured.totalLines < covBaseline.total.minLines) {
    covViolations.push(`total: lines ${measured.totalLines}% dropped below ratchet floor ${covBaseline.total.minLines}%`);
  }

  for (const [pkg, data] of Object.entries(measured.packages)) {
    const floor = covBaseline.packages?.[pkg];
    if (!floor) {
      covViolations.push(`${pkg}: missing from tools/lint/coverage-baseline.json (100% of packages must be tracked; run --write-coverage-baseline)`);
      continue;
    }
    if (data.files === 0) {
      covViolations.push(`${pkg}: 0 files reported in coverage-summary.json`);
      continue;
    }
    if (data.lines < floor.minLines) {
      covViolations.push(`${pkg}: lines ${data.lines}% (${data.covered}/${data.total}) dropped below ratchet floor ${floor.minLines}%`);
    }
  }

  if (covViolations.length > 0) {
    console.error('Coverage ratchet failed:\n' + covViolations.map((v) => `  - ${v}`).join('\n'));
    process.exit(1);
  }
  console.log(`coverage-ratchet: OK (total ${measured.totalLines}% >= ${covBaseline.total.minLines}%, ${Object.keys(measured.packages).length} packages).`);
  process.exit(0);
}

const current = measureRepo();

if (writeBaseline) {
  fs.writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  console.log(`quality-budget: wrote baseline (${Object.keys(current.filesOverLimit).length} files > ${MAX_PROD_FILE_LINES} LOC, ${Object.keys(current.packages).length} packages with legacy counters).`);
  process.exit(0);
}

if (!fs.existsSync(baselinePath)) {
  console.error('quality-budget: missing tools/lint/quality-baseline.json. Run with --write-baseline to initialize.');
  process.exit(1);
}

const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
const violations = [];

for (const [file, lines] of Object.entries(current.filesOverLimit)) {
  const allowed = baseline.filesOverLimit?.[file];
  if (allowed === undefined) {
    violations.push(`${file}: ${lines} lines (new production file > ${MAX_PROD_FILE_LINES} LOC is disallowed — split into smaller cohesive classes/modules)`);
  } else if (lines > allowed) {
    violations.push(`${file}: grew from ${allowed} to ${lines} lines (ratchet forbids growing files above ${MAX_PROD_FILE_LINES} LOC)`);
  }
}

for (const [pkg, metrics] of Object.entries(current.packages)) {
  const allowed = baseline.packages[pkg] ?? { rawErrors: 0, bareErrorSubclasses: 0, nonStandardTypes: 0 };
  for (const field of ['rawErrors', 'bareErrorSubclasses', 'nonStandardTypes']) {
    if (metrics[field] > allowed[field]) {
      violations.push(`${pkg}: ${field} grew from ${allowed[field]} to ${metrics[field]} (ratchet forbids adding new debt)`);
    }
  }
}

if (violations.length > 0) {
  console.error('Quality budget ratchet failed:\n' + violations.map((v) => `  - ${v}`).join('\n'));
  process.exit(1);
}
