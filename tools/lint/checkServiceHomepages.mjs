#!/usr/bin/env node
// Guard against default "New site" / "Your site is ready" placeholder copy on first-party service homepages.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PLACEHOLDER_PATTERNS = [
  { label: '"New site" placeholder heading', re: /\bNew site\b/ },
  { label: '"Your site is ready" placeholder copy', re: /Your site is ready/i },
  { label: 'default workbench stub copy', re: /Open the editor at \/workbench to change this page/i },
];

const DEFAULT_MOSETTA_HOME_FILES = [
  'apps/cabinet/pages/home/versions',
  'apps/playground/pages/home/versions',
];

const DEFAULT_CLOUD_HOME_FILES = [
  'apps/assistant/site-content/home.json',
  'apps/lab/site-content/home.json',
  'apps/landing/system-pages.mjs',
];

function collectJsonFiles(targetPath) {
  if (!fs.existsSync(targetPath)) return [];
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) return [targetPath];
  if (!stat.isDirectory()) return [];
  return fs.readdirSync(targetPath)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => path.join(targetPath, name));
}

export function findHomepagePlaceholderViolations(content, filePath) {
  const violations = [];
  for (const { label, re } of PLACEHOLDER_PATTERNS) {
    if (re.test(content)) {
      violations.push({
        file: filePath,
        message: `First-party service homepage contains forbidden ${label}. Replace it with a meaningful EN service homepage.`,
      });
    }
  }
  return violations;
}

export function checkServiceHomepagePaths(paths, baseDir = process.cwd()) {
  const violations = [];
  for (const relTarget of paths) {
    const absTarget = path.resolve(baseDir, relTarget);
    for (const file of collectJsonFiles(absTarget)) {
      const rel = path.relative(baseDir, file).split(path.sep).join('/');
      const source = fs.readFileSync(file, 'utf8');
      violations.push(...findHomepagePlaceholderViolations(source, rel));
    }
  }
  return violations;
}

function main() {
  const argv = process.argv.slice(2);
  const modeIdx = argv.indexOf('--mode');
  const mode = modeIdx >= 0 ? argv[modeIdx + 1] : 'mosetta';
  const targets = mode === 'cloud' ? DEFAULT_CLOUD_HOME_FILES : DEFAULT_MOSETTA_HOME_FILES;
  const violations = checkServiceHomepagePaths(targets, process.cwd());
  if (violations.length > 0) {
    process.stderr.write(`checkServiceHomepages failed with ${violations.length} violation(s):\n`);
    for (const v of violations) {
      process.stderr.write(`  - ${v.file}: ${v.message}\n`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
