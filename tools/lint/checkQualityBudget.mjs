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
const writeBaseline = process.argv.includes('--write-baseline');
const MAX_PROD_FILE_LINES = 300;

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.wrangler', 'build', 'test', 'tests']);
const SKIP_PACKAGES = new Set(['unit-tests', 'integration-tests']);
const ALLOWED_RAW_ERROR_FILES = new Set([
  'packages/core/src/errors/errors.ts',
]);
const ALLOWED_BARE_ERROR_CLASS_FILES = new Set([
  'packages/core/src/errors/appError.ts',
]);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.test.tsx')) {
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
