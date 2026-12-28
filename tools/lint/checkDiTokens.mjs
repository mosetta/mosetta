#!/usr/bin/env node
// Enforces package-scoped DI token naming (`<packageName>/<tokenPath>`) where `<packageName>`
// matches the nearest `package.json`'s `"name"` field.
// Deliberate test fixtures (e.g. invalid-name tests) may opt out with:
//   // mosetta-allow-di-token: <reason>

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', 'build', '.wrangler']);
const NATIVE_TARGET_DIR = 'packages/runtime-host/native/target';
const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|js|mjs)$/;
const ALLOW_RE = /mosetta-allow-di-token:\s*\S+/;
const SCOPED_TOKEN_RE = /^(@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*)\/([a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*)$/;
const UNSCOPED_TOKEN_RE = /^([a-z0-9][a-z0-9._-]*)\/([a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*)$/;
const TOKEN_CTOR_RE = /\bnew\s+(SingleDiToken|MultiDiToken)\b/g;

function parseTokenName(tokenName) {
  const match = tokenName.startsWith('@')
    ? SCOPED_TOKEN_RE.exec(tokenName)
    : UNSCOPED_TOKEN_RE.exec(tokenName);
  if (!match) return null;
  const [, packageName, tokenPath] = match;
  if (packageName.includes('..') || tokenPath.split('/').some((seg) => seg === '.' || seg === '..')) {
    return null;
  }
  return { packageName, tokenPath };
}

function skipWhitespace(source, idx) {
  let i = idx;
  while (i < source.length && /\s/.test(source[i])) i += 1;
  return i;
}

function skipGenericArgs(source, idx) {
  let i = skipWhitespace(source, idx);
  if (source[i] !== '<') return i;
  let depth = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i += 1;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === '\\') i += 1;
        i += 1;
      }
    } else if (ch === '<') {
      depth += 1;
    } else if (ch === '>') {
      if (source[i - 1] !== '=') {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
    i += 1;
  }
  return i;
}

function readFirstArgLiteral(source, openParenIdx) {
  const start = skipWhitespace(source, openParenIdx + 1);
  const quote = source[start];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;

  let i = start + 1;
  let raw = '';
  let hasInterpolation = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      raw += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (quote === '`' && ch === '$' && source[i + 1] === '{') {
      hasInterpolation = true;
      break;
    }
    if (ch === quote) {
      return { value: raw, hasInterpolation: false };
    }
    raw += ch;
    i += 1;
  }

  return hasInterpolation ? { value: raw, hasInterpolation: true } : null;
}

function lineNumberAt(source, offset) {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function findNearestPackageName(filePath, stopDir, cache) {
  let dir = path.dirname(filePath);
  const resolvedStop = path.resolve(stopDir);
  while (true) {
    if (cache.has(dir)) return cache.get(dir);
    const candidate = path.join(dir, 'package.json');
    if (fs.existsSync(candidate)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        const name = typeof pkg.name === 'string' ? pkg.name : null;
        cache.set(dir, name);
        return name;
      } catch {
        // fallback: unreadable manifest is checked by checkPackages
      }
    }
    if (dir === resolvedStop || path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  return null;
}

function walkSourceFiles(dir, baseDir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(baseDir, full).split(path.sep).join('/');
    if (rel.startsWith('packages/integration-tests/test/fixtures')) continue;
    if (rel === NATIVE_TARGET_DIR || rel.startsWith(`${NATIVE_TARGET_DIR}/`)) continue;
    if (entry.isDirectory()) {
      walkSourceFiles(full, baseDir, out);
    } else if (entry.isFile() && SOURCE_EXT_RE.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

export function findDiTokenViolations(source, filePath, expectedPkg) {
  const violations = [];
  const lines = source.split(/\r?\n/);
  TOKEN_CTOR_RE.lastIndex = 0;

  let match;
  while ((match = TOKEN_CTOR_RE.exec(source)) !== null) {
    const afterCtor = skipGenericArgs(source, match.index + match[0].length);
    const parenIdx = skipWhitespace(source, afterCtor);
    if (source[parenIdx] !== '(') continue;

    const arg = readFirstArgLiteral(source, parenIdx);
    if (!arg) continue;

    const line = lineNumberAt(source, match.index);
    const lineText = lines[line - 1] ?? '';
    const prevLineText = line > 1 ? (lines[line - 2] ?? '') : '';
    if (ALLOW_RE.test(lineText) || ALLOW_RE.test(prevLineText)) continue;

    if (arg.hasInterpolation) {
      if (expectedPkg && !arg.value.startsWith(`${expectedPkg}/`)) {
        violations.push({
          file: filePath,
          line,
          snippet: lineText.trim(),
          message: `DI token template "${arg.value}..." must start with nearest package prefix "${expectedPkg}/".`,
        });
      }
      continue;
    }

    const parsed = parseTokenName(arg.value);
    if (!parsed) {
      violations.push({
        file: filePath,
        line,
        snippet: lineText.trim(),
        message: `Invalid DI token name "${arg.value}". Expected "<packageName>/<tokenPath>" (matching nearest package "${expectedPkg ?? '<unknown>'}").`,
      });
      continue;
    }

    if (expectedPkg && parsed.packageName !== expectedPkg) {
      violations.push({
        file: filePath,
        line,
        snippet: lineText.trim(),
        message: `DI token "${arg.value}" uses package prefix "${parsed.packageName}", expected nearest package "${expectedPkg}" (or annotate with "// mosetta-allow-di-token: <reason>").`,
      });
    }
  }

  return violations;
}

export function checkDiTokenDirs(dirs, baseDir = process.cwd()) {
  const violations = [];
  const pkgCache = new Map();
  for (const dir of dirs) {
    const absDir = path.resolve(baseDir, dir);
    for (const file of walkSourceFiles(absDir, baseDir).sort()) {
      const rel = path.relative(baseDir, file).split(path.sep).join('/');
      const expectedPkg = findNearestPackageName(file, baseDir, pkgCache);
      const source = fs.readFileSync(file, 'utf8');
      violations.push(...findDiTokenViolations(source, rel, expectedPkg));
    }
  }
  return violations;
}

function main() {
  const argv = process.argv.slice(2);
  let dirs = ['packages', 'apps'];
  const dirsFlagIdx = argv.indexOf('--dirs');
  if (dirsFlagIdx >= 0) {
    dirs = argv.slice(dirsFlagIdx + 1).filter((arg) => !arg.startsWith('--'));
  }

  const violations = checkDiTokenDirs(dirs, process.cwd());
  if (violations.length > 0) {
    process.stderr.write(`checkDiTokens failed with ${violations.length} violation(s):\n`);
    for (const v of violations) {
      process.stderr.write(`  ${v.file}:${v.line} — ${v.message}\n    ${v.snippet}\n`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
