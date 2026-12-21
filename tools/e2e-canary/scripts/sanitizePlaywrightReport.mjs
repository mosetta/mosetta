#!/usr/bin/env node
/**
 * Sanitizes a Playwright HTML report directory for safe public static hosting:
 * - Removes all `.zip` (traces), `.har`, `.webm`, and trace directories/files.
 * - Scans every remaining text file (`.html`, `.js`, `.json`, `.css`, `.txt`, `.md`)
 *   against secret / credential patterns and fails closed if any leak is detected.
 *
 * Usage:
 *   node scripts/sanitizePlaywrightReport.mjs --in playwright-report --out playwright-report-sanitized
 */
import fs from 'node:fs';
import path from 'node:path';

const FORBIDDEN_EXTENSIONS = new Set(['.zip', '.har', '.webm']);
const TEXT_EXTENSIONS = new Set(['.html', '.htm', '.js', '.mjs', '.json', '.css', '.txt', '.md', '.svg']);
const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._-]{20,}/,
  /__Host-mosetta-session=[A-Za-z0-9._-]{16,}/,
  /E2E_SIGN_IN_SECRET\s*[:=]\s*["']?[A-Za-z0-9._-]{16,}/,
  /(?:MOSETTA_E2E_LEASE|["']lease["'])\s*[:=]\s*["']?[A-Za-z0-9._-]{16,}/,
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /sk-[A-Za-z0-9]{24,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

function parseArgs(argv) {
  let inDir = 'playwright-report';
  let outDir = 'playwright-report-sanitized';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--in' && argv[i + 1]) inDir = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) outDir = argv[++i];
  }
  return { inDir: path.resolve(inDir), outDir: path.resolve(outDir) };
}

function assertNoSecrets(text, label) {
  for (const re of SECRET_PATTERNS) {
    if (re.test(text)) {
      throw new Error(`sanitizePlaywrightReport: secret pattern ${re} matched in ${label}`);
    }
  }
}

function copySanitized(srcDir, dstDir, stats) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.toLowerCase() === 'trace') {
        stats.removed += 1;
        continue;
      }
      copySanitized(srcPath, dstPath, stats);
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (FORBIDDEN_EXTENSIONS.has(ext)) {
      stats.removed += 1;
      continue;
    }
    if (TEXT_EXTENSIONS.has(ext)) {
      const content = fs.readFileSync(srcPath, 'utf8');
      assertNoSecrets(content, srcPath);
      fs.writeFileSync(dstPath, content, 'utf8');
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
    stats.copied += 1;
  }
}

const { inDir, outDir } = parseArgs(process.argv.slice(2));
if (!fs.existsSync(inDir)) {
  console.log(`sanitizePlaywrightReport: ${inDir} does not exist, skipping.`);
  process.exit(0);
}
fs.rmSync(outDir, { recursive: true, force: true });
const stats = { copied: 0, removed: 0 };
copySanitized(inDir, outDir, stats);
console.log(`sanitizePlaywrightReport: copied ${stats.copied} file(s), stripped ${stats.removed} trace/media archive(s) -> ${outDir}`);
