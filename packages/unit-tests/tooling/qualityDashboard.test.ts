import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDashboard } from '../../../tools/quality-dashboard/build.mjs';
import { assertNoSecrets, collectDashboardData } from '../../../tools/quality-dashboard/collect.mjs';
import { buildVitestHtmlReport } from '../../../tools/quality-dashboard/vitestHtml.mjs';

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
    expect(fs.existsSync(path.join(outDir, 'quality/reports/playwright/stage-vps/index.html'))).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'quality/reports/playwright/stage-cf/index.html'))).toBe(true);
    const root = new URL('../../integration-tests/', import.meta.url);
    const suites = ['test', 'test/exclusive'].flatMap((dir) => {
      return fs.readdirSync(new URL(dir, root)).filter((file) => file.endsWith('.test.mjs')).map((file) => dir + '/' + file);
    });
    const inventory = JSON.parse(fs.readFileSync(new URL('suite-classification.json', root), 'utf8'));
    expect(inventory.files.map(({ file }: { file: string }) => file).sort()).toEqual(suites.sort());
    expect(latest.integration?.totalFiles).toBe(suites.length);
    expect(history.snapshots.length).toBe(1);
  });

  it('builds a self-contained interactive Vitest HTML report from JSON output', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-vhtml-'));
    tempDirs.push(tmp);
    const jsonPath = path.join(tmp, 'unit.json');
    fs.writeFileSync(jsonPath, JSON.stringify({
      success: true,
      numTotalTestSuites: 1,
      numPassedTestSuites: 1,
      numFailedTestSuites: 0,
      numTotalTests: 1,
      numPassedTests: 1,
      numFailedTests: 0,
      testResults: [{
        name: '/repo/packages/core/test/sample.test.ts',
        status: 'passed',
        startTime: 100,
        endTime: 142,
        assertionResults: [{ fullName: 'sample works', status: 'passed', duration: 42 }],
      }],
    }), 'utf8');
    const out = path.join(tmp, 'vitest-html');
    const summary = buildVitestHtmlReport({ inputPath: jsonPath, outDir: out });
    expect(summary.numPassedTests).toBe(1);
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    expect(html).toContain('packages/core/test/sample.test.ts');
    expect(html).toContain('sample works');
  });
});
