#!/usr/bin/env node
// Guard against orphan arrows (`↗`, `→`, `←`) preceded by a breakable ASCII space and
// breakable ` · ` middle-dot separators in first-party JSX/TSX UI files.
// Use `\u00A0` (non-breaking space) or dedicated nowrap elements.
// Rare justified cases require:
//   // mosetta-allow-typography: <reason>

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', 'build', 'test', 'tests']);
const ARROW_SPACE_RE = /(?<=[^\s{(]) [↗→←]/;
const LOOSE_DOT_RE = /(?<=[^\s{(]) ·/;
const ALLOW_RE = /mosetta-allow-typography:\s*\S+/;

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

function isCommentLine(trimmed) {
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('{/*');
}

export function findTypographyViolations(source, filePath) {
  const violations = [];
  const lines = source.split(/\r?\n/);
  let inBlockComment = false;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*') && !trimmed.includes('*/')) {
      inBlockComment = true;
      continue;
    }
    if (isCommentLine(trimmed)) continue;
    const prevLine = i > 0 ? lines[i - 1] : '';
    if (ALLOW_RE.test(raw) || ALLOW_RE.test(prevLine)) continue;

    // Strip inline // trailing comment before checking UI text
    const code = raw.replace(/(?<!:)\/\/.*$/, '');
    if (ARROW_SPACE_RE.test(code)) {
      violations.push({
        file: filePath,
        line: i + 1,
        snippet: trimmed,
        message: 'Breakable space before arrow (`↗`/`→`/`←`). Use non-breaking space (`\\u00A0`) or nowrap.',
      });
    }
    if (LOOSE_DOT_RE.test(code)) {
      violations.push({
        file: filePath,
        line: i + 1,
        snippet: trimmed,
        message: 'Breakable spaces around `·` separator. Use `\\u00A0·\\u00A0` or a dedicated nowrap separator.',
      });
    }
  }
  return violations;
}

export function checkTypographyDirs(dirs, baseDir = process.cwd()) {
  const violations = [];
  for (const dir of dirs) {
    const absDir = path.resolve(baseDir, dir);
    for (const file of walkTsx(absDir).sort()) {
      const rel = path.relative(baseDir, file).split(path.sep).join('/');
      const source = fs.readFileSync(file, 'utf8');
      violations.push(...findTypographyViolations(source, rel));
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

  const violations = checkTypographyDirs(dirs, process.cwd());
  if (violations.length > 0) {
    process.stderr.write(`checkTypography failed with ${violations.length} violation(s):\n`);
    for (const v of violations) {
      process.stderr.write(`  ${v.file}:${v.line} — ${v.message}\n    ${v.snippet}\n`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
