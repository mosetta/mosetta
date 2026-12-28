// Validates every monorepo package manifest (`packages/**/package.json`, excluding integration
// fixtures and Rust build artifacts under `packages/runtime-host/native/target`) against
// Mosetta's package manifest invariants.
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const packagesDir = path.join(root, 'packages');
const NATIVE_TARGET_DIR = 'packages/runtime-host/native/target';
const NAME_RE = /^@mosetta\/[^/]+$/;
const errors = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.wrangler') continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (rel.startsWith('packages/integration-tests/test/fixtures')) continue;
    if (rel === NATIVE_TARGET_DIR || rel.startsWith(`${NATIVE_TARGET_DIR}/`)) continue;
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.name === 'package.json') {
      let pkg;
      try {
        pkg = JSON.parse(fs.readFileSync(full, 'utf8'));
      } catch (e) {
        errors.push(`${rel}: invalid JSON (${e.message})`);
        continue;
      }
      if ('main' in pkg) errors.push(`${rel}: "main" is disallowed (use "exports")`);
      const isCreateMosetta = rel === 'packages/create-mosetta/package.json' && pkg.name === 'create-mosetta';
      if (!isCreateMosetta && (typeof pkg.name !== 'string' || !NAME_RE.test(pkg.name))) {
        errors.push(`${rel}: "name" must match ^@mosetta\\/[^/]+$ (got ${JSON.stringify(pkg.name)})`);
      }
      if (typeof pkg.description !== 'string' || !pkg.description.length) {
        errors.push(`${rel}: "description" must be a non-empty string`);
      }
      if (pkg.type !== undefined && pkg.type !== 'module' && pkg.type !== 'commonjs') {
        errors.push(`${rel}: "type" must be "module" or "commonjs"`);
      }
      if (pkg.exports !== undefined && (typeof pkg.exports !== 'object' || pkg.exports === null || Array.isArray(pkg.exports))) {
        errors.push(`${rel}: "exports" must be an object`);
      } else if (pkg.exports && '.' in pkg.exports && typeof pkg.exports['.'] !== 'string') {
        errors.push(`${rel}: "exports['.']" must be a string`);
      }
      const pkgDir = path.dirname(full);
      const hasLocalTests = fs.existsSync(path.join(pkgDir, 'test'));
      if (hasLocalTests && !pkg.private) {
        if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
          errors.push(`${rel}: public package with a "test/" directory must declare an explicit "files" array`);
        } else if (pkg.files.some((entry) => typeof entry === 'string' && /(^|\/)test(\/|$)|\.test\./.test(entry))) {
          errors.push(`${rel}: "files" must not publish package test files (${JSON.stringify(pkg.files)})`);
        }
      }
      const isCloudflareAllowed = rel === 'packages/cloudflare/package.json'
        || rel === 'packages/unit-tests/package.json'
        || rel === 'packages/integration-tests/package.json';
      if (!isCloudflareAllowed) {
        for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
          if (pkg[section] && '@mosetta/cloudflare' in pkg[section]) {
            errors.push(`${rel}: non-Layer-1 package must not depend on "@mosetta/cloudflare" in "${section}"`);
          }
        }
      }
      const isWorkerdAllowed = rel === 'packages/workerd/package.json'
        || rel === 'packages/cloudflare/package.json'
        || rel === 'packages/unit-tests/package.json'
        || rel === 'packages/integration-tests/package.json';
      if (!isWorkerdAllowed) {
        for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
          if (pkg[section] && '@mosetta/workerd' in pkg[section]) {
            errors.push(`${rel}: non-Layer-1 package must not depend on "@mosetta/workerd" in "${section}"`);
          }
        }
      }
      const isDevRuntimeAllowed = rel === 'packages/dev-runtime/package.json'
        || rel === 'packages/cli/package.json'
        || rel === 'packages/unit-tests/package.json'
        || rel === 'packages/integration-tests/package.json';
      if (!isDevRuntimeAllowed) {
        for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
          if (pkg[section] && '@mosetta/dev-runtime' in pkg[section]) {
            errors.push(`${rel}: only @mosetta/cli and test packages may depend on "@mosetta/dev-runtime" in "${section}"`);
          }
        }
      }
      if (rel === 'packages/di/package.json') {
        const depKeys = Object.keys(pkg.dependencies ?? {});
        if (depKeys.length > 0) {
          errors.push(`${rel}: standalone @mosetta/di must have 0 runtime dependencies (found ${depKeys.join(', ')})`);
        }
        if (pkg.type !== 'module') {
          errors.push(`${rel}: standalone @mosetta/di must declare "type": "module"`);
        }
        const pubDot = pkg.publishConfig?.exports?.['.'];
        if (!pubDot || pubDot.import !== './dist/di.mjs' || pubDot.types !== './dist/di.d.ts') {
          errors.push(`${rel}: standalone @mosetta/di must declare publishConfig.exports['.'] with "./dist/di.mjs" and "./dist/di.d.ts"`);
        }
        if (!Array.isArray(pkg.files) || !pkg.files.includes('dist')) {
          errors.push(`${rel}: standalone @mosetta/di must include "dist" in "files"`);
        }
      }
      const isVpsAllowed = rel === 'packages/vps/package.json'
        || rel === 'packages/unit-tests/package.json'
        || rel === 'packages/integration-tests/package.json';
      if (!isVpsAllowed) {
        for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
          if (pkg[section] && '@mosetta/vps' in pkg[section]) {
            errors.push(`${rel}: non-Layer-1 package must not depend on "@mosetta/vps" in "${section}"`);
          }
        }
      }
    }
  }
}

walk(packagesDir);
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
