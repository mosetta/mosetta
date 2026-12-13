#!/usr/bin/env node
// CLI for checking and reporting UI scenario registry coverage.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatMarkdownReport } from './format.mjs';
import { buildCoverageReport } from './results.mjs';
import { scanWorkspace } from './scanner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MOSETTA_DIR = path.resolve(HERE, '../..');

function readGitSha(dir) {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const args = {
    command: argv[0] === 'report' || argv[0] === 'check' ? argv[0] : 'check',
    mode: 'mosetta',
    mosettaDir: DEFAULT_MOSETTA_DIR,
    cloudDir: null,
    paletteDir: null,
    vitestReports: [],
    playwrightReports: [],
    jsonOut: null,
    mdOut: null,
    target: 'local',
    sha: null,
    failOnErrors: true,
    printMarkdown: false,
  };

  const start = argv[0] === 'report' || argv[0] === 'check' ? 1 : 0;
  for (let i = start; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--mode' && next) {
      args.mode = next;
      i += 1;
    } else if (flag === '--mosetta' && next) {
      args.mosettaDir = path.resolve(next);
      i += 1;
    } else if (flag === '--palette' && next) {
      args.paletteDir = path.resolve(next);
      i += 1;
    } else if (flag === '--cloud' && next) {
      args.cloudDir = path.resolve(next);
      i += 1;
    } else if (flag === '--vitest-report' && next) {
      args.vitestReports.push(path.resolve(next));
      i += 1;
    } else if (flag === '--playwright-report' && next) {
      args.playwrightReports.push(path.resolve(next));
      i += 1;
    } else if (flag === '--json-out' && next) {
      args.jsonOut = path.resolve(next);
      i += 1;
    } else if (flag === '--md-out' && next) {
      args.mdOut = path.resolve(next);
      i += 1;
    } else if (flag === '--target' && next) {
      args.target = next;
      i += 1;
    } else if (flag === '--sha' && next) {
      args.sha = next;
      i += 1;
    } else if (flag === '--no-fail') {
      args.failOnErrors = false;
    } else if (flag === '--summary') {
      args.printMarkdown = true;
    }
  }

  if (args.mode === 'workspace' && !args.cloudDir) {
    args.cloudDir = path.resolve(args.mosettaDir, '../mosetta-cloud');
  }
  if (args.paletteDir && !fs.statSync(path.join(args.paletteDir, 'tiles')).isDirectory()) {
    throw new Error('Expected a palette with a tiles directory');
  }
  return args;
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeOut(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cloudDir = args.mode === 'workspace' ? args.cloudDir : null;
  const scan = scanWorkspace({
    mosettaDir: args.mosettaDir,
    cloudDir,
    paletteDir: args.paletteDir,
  });

  const vitestReports = args.vitestReports.filter((f) => fs.existsSync(f)).map(readJsonFile);
  const playwrightReports = args.playwrightReports.filter((f) => fs.existsSync(f)).map(readJsonFile);
  const sha = args.sha ?? readGitSha(cloudDir ?? args.mosettaDir);
  const report = buildCoverageReport(scan, {
    vitestReports,
    playwrightReports,
    meta: { sha, target: args.target, mode: args.mode },
  });

  const markdown = formatMarkdownReport(report);
  if (args.jsonOut) writeOut(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`);
  if (args.mdOut) writeOut(args.mdOut, `${markdown}\n`);

  if (args.command === 'report' || args.printMarkdown) {
    process.stdout.write(`${markdown}\n`);
  } else {
    const s = report.surfaces;
    const c = report.cases;
    process.stdout.write(
      `ui-registry (${args.mode}): surfaces ${s.covered}/${s.total} (+${s.ignoredCount} none, ${s.uncovered.length} with 0 cases), `
      + `cases ${c.automated}/${c.total} (jsdom: ${c.jsdomAutomated}/${c.total}, browser: ${c.browserAutomated}/${c.total})\n`,
    );
  }

  if (!scan.ok) {
    process.stderr.write(`\nui-registry check failed with ${scan.errors.length} error(s):\n`);
    for (const err of scan.errors) {
      process.stderr.write(`  [${err.code}] ${err.file}:${err.line} — ${err.message}\n`);
    }
    if (args.failOnErrors) process.exit(1);
  }
}

main();
