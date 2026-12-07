#!/usr/bin/env node
// Guard against native <select> elements in first-party platform UI directories.
// Use @mosetta/ui Select instead. Rare justified cases require:
//   // mosetta-allow-native-select: <reason>

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', 'build', 'test', 'tests']);
const NATIVE_SELECT_RE = /<select(?:\s|>|\/|$)/;
const ALLOW_RE = /mosetta-allow-native-select:\s*\S+/;

const DEFAULT_MOSETTA_DIRS = ['packages/editor', 'packages/ui', 'apps/cabinet', 'apps/docs'];

function walkTsx(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsx(full, out);
    } else if (entry.isFile() && /\.(?:tsx|jsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function findNativeSelectViolations(source, filePath) {
  const violations = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!NATIVE_SELECT_RE.test(line)) continue;
    const prevLine = i > 0 ? lines[i - 1] : '';
    if (ALLOW_RE.test(line) || ALLOW_RE.test(prevLine)) continue;
    violations.push({
      file: filePath,
      line: i + 1,
      snippet: line.trim(),
      message: 'Use @mosetta/ui Select instead of native <select> in first-party UI (or annotate with "// mosetta-allow-native-select: <reason>").',
    });
  }
  return violations;
}

export function checkNativeSelectDirs(dirs, baseDir = process.cwd()) {
  const violations = [];
  for (const dir of dirs) {
    const absDir = path.resolve(baseDir, dir);
    for (const file of walkTsx(absDir).sort()) {
      const rel = path.relative(baseDir, file).split(path.sep).join('/');
      const source = fs.readFileSync(file, 'utf8');
      violations.push(...findNativeSelectViolations(source, rel));
    }
  }
  return violations;
}

function main() {
  const argv = process.argv.slice(2);
  let dirs = DEFAULT_MOSETTA_DIRS;
  const dirsFlagIdx = argv.indexOf('--dirs');
  if (dirsFlagIdx >= 0) {
    dirs = argv.slice(dirsFlagIdx + 1).filter((arg) => !arg.startsWith('--'));
  }

  const violations = checkNativeSelectDirs(dirs, process.cwd());
  if (violations.length > 0) {
    process.stderr.write(`checkNoNativeSelect failed with ${violations.length} violation(s):\n`);
    for (const v of violations) {
      process.stderr.write(`  ${v.file}:${v.line} — ${v.message}\n    ${v.snippet}\n`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
