import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDiPackage } from '../../../packages/di/scripts/build.mjs';
import { buildDiSite } from '../../../tools/di-site/build.mjs';
import { buildDashboard } from '../../../tools/quality-dashboard/build.mjs';

describe('PM-0027 standalone @mosetta/di & GitHub Pages showcase', () => {
  it('builds standalone @mosetta/di with 0 runtime dependencies, zero imports in dist/di.mjs, and NodeNext-ready .d.ts', () => {
    const pkgPath = path.resolve(process.cwd(), 'packages/di/package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
    expect(pkg.type).toBe('module');
    expect(pkg.publishConfig?.exports?.['.']).toEqual({
      types: './dist/di.d.ts',
      import: './dist/di.mjs',
    });

    const stats = buildDiPackage();
    expect(fs.existsSync(stats.outFile)).toBe(true);
    expect(fs.existsSync(stats.dtsFile)).toBe(true);
    expect(stats.gzipBytes).toBeGreaterThan(0);
    expect(stats.gzipBytes).toBeLessThan(20_000);

    const esm = fs.readFileSync(stats.outFile, 'utf8');
    expect(/^\s*import\s+.*?\s+from\s+['"]/m.test(esm)).toBe(false);

    const dts = fs.readFileSync(stats.dtsFile, 'utf8');
    expect(dts).toContain('export * from \'./scope.js\';');
    expect(dts).toContain('export * from \'./container.js\';');
  });

  it('builds /di/ alongside /quality/ into the same Pages directory without overwriting either and with zero internal ADR/doc leaks', () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-pages-test-'));
    try {
      buildDashboard({ outDir: tmpOut });
      buildDiSite({ outDir: path.join(tmpOut, 'di') });

      const qualityIndex = path.join(tmpOut, 'quality', 'index.html');
      const diIndex = path.join(tmpOut, 'di', 'index.html');
      const diCss = path.join(tmpOut, 'di', 'styles.css');
      const diJs = path.join(tmpOut, 'di', 'app.js');
      const diBench = path.join(tmpOut, 'di', 'benchmarks.json');

      expect(fs.existsSync(qualityIndex)).toBe(true);
      expect(fs.existsSync(diIndex)).toBe(true);
      expect(fs.existsSync(diCss)).toBe(true);
      expect(fs.existsSync(diJs)).toBe(true);
      expect(fs.existsSync(diBench)).toBe(true);

      const html = fs.readFileSync(diIndex, 'utf8');
      // All 5 comparison libraries + Built for Mosetta + Quickstart + Benchmarks
      for (const expected of [
        'TSyringe',
        'InversifyJS',
        'Awilix',
        'TypeDI',
        'Effect Context',
        'Built for Mosetta',
        'Reproducible Benchmarks',
        '0 runtime dependencies',
        './styles.css',
        './app.js',
        '../quality/',
      ]) {
        expect(html).toContain(expected);
      }

      // No internal ADR or private mosetta-docs leaks
      expect(html).not.toMatch(/ADR-\d+/);
      expect(html).not.toContain('mosetta-docs');
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
