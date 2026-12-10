#!/usr/bin/env node
// Guard that every non-internal named first-party tile palette declares both `icon` and `cover`
// in `package.json#mosetta` and that both referenced files exist on disk.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_ROOTS = ['packages', 'apps'];

export function checkPaletteMedia(roots = DEFAULT_ROOTS, baseDir = process.cwd()) {
  const violations = [];
  for (const root of roots) {
    const absRoot = path.resolve(baseDir, root);
    if (!fs.existsSync(absRoot)) continue;
    for (const entry of fs.readdirSync(absRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.join(absRoot, entry.name);
      const pkgPath = path.join(pkgDir, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const meta = pkg.mosetta;
      if (!meta || typeof meta !== 'object' || meta.internal === true) continue;
      // Named first-party palettes (shared kits and services declaring mosetta.title) must ship icon + cover
      if (typeof meta.title !== 'string' || !meta.title.trim()) continue;
      const relPkg = path.relative(baseDir, pkgPath).split(path.sep).join('/');
      for (const field of ['icon', 'cover']) {
        const val = meta[field];
        if (typeof val !== 'string' || !val.trim()) {
          violations.push({
            file: relPkg,
            message: `Palette "${pkg.name}" (${meta.title}) is missing mosetta.${field}.`,
          });
          continue;
        }
        const assetPath = path.resolve(pkgDir, val);
        if (!fs.existsSync(assetPath)) {
          violations.push({
            file: relPkg,
            message: `Palette "${pkg.name}" mosetta.${field} points to missing file "${val}".`,
          });
        }
      }
    }
  }
  return violations;
}

function main() {
  const violations = checkPaletteMedia(DEFAULT_ROOTS, process.cwd());
  if (violations.length > 0) {
    process.stderr.write(`checkPaletteMedia failed with ${violations.length} violation(s):\n`);
    for (const v of violations) {
      process.stderr.write(`  ${v.file} — ${v.message}\n`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
