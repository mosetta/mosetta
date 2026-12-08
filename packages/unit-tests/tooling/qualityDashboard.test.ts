import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDashboard } from '../../../tools/quality-dashboard/build.mjs';
import { assertNoSecrets, collectDashboardData } from '../../../tools/quality-dashboard/collect.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('tools/quality-dashboard', () => {
  it('blocks secret-like tokens via assertNoSecrets', () => {
    expect(() => assertNoSecrets({ ok: true, sha: 'abc1234' })).not.toThrow();
    expect(() => assertNoSecrets({ leaked: 'E2E_SIGN_IN_SECRET=xyz' })).toThrow(/sanitizer blocked/i);
    expect(() => assertNoSecrets({ auth: `Bearer ${'a'.repeat(40)}` })).toThrow(/sanitizer blocked/i);
    expect(() => assertNoSecrets({ key: '-----BEGIN PRIVATE KEY-----' })).toThrow(/sanitizer blocked/i);
  });

  it('builds /quality/ static assets and root redirect while keeping /di/ free', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-qd-'));
    tempDirs.push(outDir);

    const { latest, history } = await collectDashboardData({
      outDir: path.join(outDir, 'quality/data'),
      skipNetwork: true,
    });
    buildDashboard({ outDir });

    expect(fs.existsSync(path.join(outDir, 'index.html'))).toBe(true);
    expect(fs.readFileSync(path.join(outDir, 'index.html'), 'utf8')).toContain('./quality/');
    expect(fs.existsSync(path.join(outDir, 'di'))).toBe(false);
    expect(fs.existsSync(path.join(outDir, 'quality/index.html'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'quality/styles.css'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'quality/app.js'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'quality/data/latest.json'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'quality/data/history.json'))).toBe(true);
    expect(latest.integration?.totalFiles).toBe(97);
    expect(history.snapshots.length).toBe(1);
  });
});
