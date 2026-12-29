import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { PlatformBundleBuilder } from '../src/platform/platformBundles';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(THIS_DIR, '..');
const BUILD_SCRIPT = path.join(PKG_ROOT, 'scripts', 'buildPlatformBundles.mjs');
const AUTH_WORKER_ENTRY = path.join(PKG_ROOT, 'src', 'platform', 'workers', 'authWorker.ts');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Of(data: Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function snapshotDir(dir: string): Record<string, { readonly bytes: number; readonly sha256: string }> {
  const out: Record<string, { readonly bytes: number; readonly sha256: string }> = {};
  const names = fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const buf = fs.readFileSync(path.join(dir, name));
    out[name] = { bytes: buf.byteLength, sha256: sha256Of(buf) };
  }
  return out;
}

async function withCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(previous);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('platform bundle build cwd reproducibility (PM-0176)', () => {
  it('buildPlatformBundles.mjs emits byte-identical JS and manifests across different cwds', () => {
    const base = makeTempDir('pm0176-cli-cwd-');
    const cwdA = path.join(base, 'cwd-a');
    const cwdB = path.join(base, 'cwd-b', 'nested', 'deep');
    const outA = path.join(base, 'out-a');
    const outB = path.join(base, 'out-b');
    fs.mkdirSync(cwdA, { recursive: true });
    fs.mkdirSync(cwdB, { recursive: true });

    execFileSync(process.execPath, [BUILD_SCRIPT, '--out', outA, '--quiet'], { cwd: cwdA, stdio: 'pipe' });
    execFileSync(process.execPath, [BUILD_SCRIPT, '--out', outB, '--quiet'], { cwd: cwdB, stdio: 'pipe' });

    const snapA = snapshotDir(outA);
    const snapB = snapshotDir(outB);
    expect(snapB).toEqual(snapA);

    for (const file of ['platform.mjs', 'api.mjs', 'auth.mjs', 'bundles-manifest.json', 'manifest.json']) {
      expect(snapA[file]).toBeDefined();
      const bufA = fs.readFileSync(path.join(outA, file));
      const bufB = fs.readFileSync(path.join(outB, file));
      expect(bufB.equals(bufA)).toBe(true);
    }

    const authJs = fs.readFileSync(path.join(outA, 'auth.mjs'), 'utf8');
    expect(authJs).toContain('// packages/');
    expect(authJs).not.toMatch(/^\/\/ \.\.\//m);
  }, 30_000);

  it('PlatformBundleBuilder.bundleEntry and buildProductionBundles are byte-identical across different cwds', async () => {
    const base = makeTempDir('pm0176-api-cwd-');
    const cwdA = path.join(base, 'cwd-a');
    const cwdB = path.join(base, 'cwd-b', 'nested', 'deep');
    const outA = path.join(base, 'out-a');
    const outB = path.join(base, 'out-b');
    fs.mkdirSync(cwdA, { recursive: true });
    fs.mkdirSync(cwdB, { recursive: true });

    const entryA = await withCwd(cwdA, () => PlatformBundleBuilder.bundleEntry(AUTH_WORKER_ENTRY));
    const entryB = await withCwd(cwdB, () => PlatformBundleBuilder.bundleEntry(AUTH_WORKER_ENTRY));
    expect(sha256Of(entryB)).toBe(sha256Of(entryA));
    expect(entryB).toBe(entryA);
    expect(entryA).toContain('// packages/');
    expect(entryA).not.toMatch(/^\/\/ \.\.\//m);

    const prodA = await withCwd(cwdA, () => PlatformBundleBuilder.buildProductionBundles(outA));
    const prodB = await withCwd(cwdB, () => PlatformBundleBuilder.buildProductionBundles(outB));
    expect(prodB.manifest).toEqual(prodA.manifest);
    expect(snapshotDir(outB)).toEqual(snapshotDir(outA));
  }, 30_000);
});
