import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatMarkdownReport } from '../../../tools/ui-registry/format.mjs';
import { buildCoverageReport } from '../../../tools/ui-registry/results.mjs';
import { scanUiRegistry, scanWorkspace } from '../../../tools/ui-registry/scanner.mjs';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-ui-registry-'));
  tempDirs.push(dir);
  return dir;
}

function writeFixture(root: string, rel: string, content: string): string {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

const UI_REF = '@ui:';
const UI_SURFACE = '@ui-surface';
const UI_CASE = '@ui-case';

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('tools/ui-registry', () => {
  it('checks standalone palette surfaces using their local tests and the shared browser suite', () => {
    const mosettaDir = makeTempDir();
    const paletteDir = makeTempDir();
    writeFixture(mosettaDir, 'tools/e2e-canary/tests/landing.spec.mjs', `// ${UI_REF}landing.workshop.open`);
    writeFixture(paletteDir, 'package.json', '{"name":"@mosetta/landing"}');
    writeFixture(paletteDir, 'tiles/workshop/workshop.component.tsx', `
      /** ${UI_SURFACE} landing.workshop — Workshop */
      /** ${UI_CASE} landing.workshop.open [browser] — Open the workshop */
      /** ${UI_CASE} landing.workshop.close — Close the workshop */
    `);
    expect(scanWorkspace({ mosettaDir, cloudDir: makeTempDir() }).ok).toBe(true);
    expect(scanWorkspace({ mosettaDir, paletteDir }).ok).toBe(false);
    writeFixture(paletteDir, 'test/workshop.test.ts', `// ${UI_REF}landing.workshop.close`);
    expect(scanWorkspace({ mosettaDir, paletteDir }).ok).toBe(true);
  });

  it('fails gate when a first-party UI tile is missing @ui-surface', () => {
    const dir = makeTempDir();
    const tile = writeFixture(dir, 'tiles/panel/panel.component.tsx', 'export function Panel() { return null; }\n');

    const result = scanUiRegistry({
      requiredSurfaceFiles: [tile],
      uiFiles: [tile],
      testFiles: [],
      baseDir: dir,
    });

    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.code)).toContain('MISSING_SURFACE');
  });

  it('fails gate when a @ui-case has no bound automated test', () => {
    const dir = makeTempDir();
    const tile = writeFixture(
      dir,
      'tiles/shell/shell.component.tsx',
      `/** ${UI_SURFACE} workbench.shell — Shell navigation */\n/** ${UI_CASE} workbench.shell.pin — Pinning sidebar keeps it open */\nexport const x = 1;\n`,
    );

    const result = scanUiRegistry({
      requiredSurfaceFiles: [tile],
      uiFiles: [tile],
      testFiles: [],
      baseDir: dir,
    });

    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.code)).toContain('UNCOVERED_CASE');
  });

  it('fails gate when a [browser] @ui-case is only covered by a jsdom test in combined workspace mode', () => {
    const dir = makeTempDir();
    const tile = writeFixture(
      dir,
      'tiles/workshop/workshop.component.tsx',
      `/** ${UI_SURFACE} landing.workshop — Embedded workshop */\n/** ${UI_CASE} landing.workshop.edit [browser] — Edit in embedded editor and reset */\nexport const x = 1;\n`,
    );
    const jsdomTest = writeFixture(
      dir,
      'tests/workshop.test.mjs',
      `it('${UI_REF}landing.workshop.edit runs in jsdom', () => {});\n`,
    );

    const combined = scanUiRegistry({
      requiredSurfaceFiles: [tile],
      uiFiles: [tile],
      testFiles: [{ file: jsdomTest, kind: 'jsdom' }],
      requireBrowserCoverage: true,
      baseDir: dir,
    });
    expect(combined.ok).toBe(false);
    expect(combined.errors.map((e) => e.code)).toContain('MISSING_BROWSER_TEST');

    const mosettaOnly = scanUiRegistry({
      requiredSurfaceFiles: [tile],
      uiFiles: [tile],
      testFiles: [{ file: jsdomTest, kind: 'jsdom' }],
      requireBrowserCoverage: false,
      baseDir: dir,
    });
    expect(mosettaOnly.ok).toBe(true);
  });

  it('fails gate on broken @ui:<unknown> reference in a test', () => {
    const dir = makeTempDir();
    const tile = writeFixture(
      dir,
      'tiles/pages/pages.component.tsx',
      `/** ${UI_SURFACE} workbench.pages — Pages panel */\nexport const x = 1;\n`,
    );
    const testFile = writeFixture(
      dir,
      'tests/pages.test.mjs',
      `it('${UI_REF}workbench.pages.deleted-case stale reference', () => {});\n`,
    );

    const result = scanUiRegistry({
      requiredSurfaceFiles: [tile],
      uiFiles: [tile],
      testFiles: [{ file: testFile, kind: 'jsdom' }],
      baseDir: dir,
    });

    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.code)).toContain('BROKEN_TEST_REF');
  });

  it('fails gate on duplicate @ui-surface and duplicate @ui-case IDs', () => {
    const dir = makeTempDir();
    const a = writeFixture(
      dir,
      'tiles/a/a.component.tsx',
      `/** ${UI_SURFACE} workbench.canvas — Canvas A */\n/** ${UI_CASE} workbench.canvas.edit — Edit A */\nexport const a = 1;\n`,
    );
    const b = writeFixture(
      dir,
      'tiles/b/b.component.tsx',
      `/** ${UI_SURFACE} workbench.canvas — Canvas B */\n/** ${UI_CASE} workbench.canvas.edit — Edit B */\nexport const b = 2;\n`,
    );
    const testFile = writeFixture(
      dir,
      'tests/canvas.test.mjs',
      `it('${UI_REF}workbench.canvas.edit edits canvas', () => {});\n`,
    );

    const result = scanUiRegistry({
      requiredSurfaceFiles: [a, b],
      uiFiles: [a, b],
      testFiles: [{ file: testFile, kind: 'jsdom' }],
      baseDir: dir,
    });

    expect(result.ok).toBe(false);
    const codes = result.errors.map((e) => e.code);
    expect(codes).toContain('DUPLICATE_SURFACE');
    expect(codes).toContain('DUPLICATE_CASE');
  });

  it('rejects @ui-case pointing to a non-existent surface and allows explicit @ui-surface none', () => {
    const dir = makeTempDir();
    const wrapper = writeFixture(
      dir,
      'tiles/wrap/wrap.component.tsx',
      `/** ${UI_SURFACE} none — layout wrapper without user interaction */\nexport const w = 1;\n`,
    );
    const orphan = writeFixture(
      dir,
      'tiles/orphan/orphan.component.tsx',
      `/** ${UI_SURFACE} cabinet.main — Cabinet shell */\n/** ${UI_CASE} ghost.panel.click — Orphan case */\nexport const o = 1;\n`,
    );
    const testFile = writeFixture(
      dir,
      'tests/orphan.test.mjs',
      `it('${UI_REF}ghost.panel.click clicks ghost', () => {});\n`,
    );

    const result = scanUiRegistry({
      requiredSurfaceFiles: [wrapper, orphan],
      uiFiles: [wrapper, orphan],
      testFiles: [{ file: testFile, kind: 'jsdom' }],
      baseDir: dir,
    });

    expect(result.ok).toBe(false);
    expect(result.noneSurfaces).toHaveLength(1);
    expect(result.errors.map((e) => e.code)).toContain('UNKNOWN_SURFACE_FOR_CASE');
  });

  it('computes honest S/M, A/N, jsdom/browser split, and B/N without ever counting skipped tests as passed', () => {
    const dir = makeTempDir();
    const shell = writeFixture(
      dir,
      'tiles/shell/shell.component.tsx',
      [
        `/** ${UI_SURFACE} workbench.shell — Workbench shell */`,
        `/** ${UI_CASE} workbench.shell.pin — Pin sidebar */`,
        `/** ${UI_CASE} workbench.shell.nav — Switch views */`,
        `/** ${UI_CASE} workbench.shell.theme [browser] — Theme switches cleanly */`,
        `/** ${UI_CASE} workbench.shell.profile — Profile menu opens */`,
      ].join('\n'),
    );
    const emptySurface = writeFixture(
      dir,
      'tiles/telemetry/telemetry.component.tsx',
      `/** ${UI_SURFACE} workbench.telemetry — Telemetry view */\nexport const t = 1;\n`,
    );
    const wrapper = writeFixture(
      dir,
      'tiles/wrapper/wrapper.component.tsx',
      `/** ${UI_SURFACE} none — pure layout wrapper */\nexport const w = 1;\n`,
    );
    const jsdomTest = writeFixture(
      dir,
      'tests/shell.test.mjs',
      [
        `it('${UI_REF}workbench.shell.pin pins sidebar', () => {});`,
        `it('${UI_REF}workbench.shell.nav switches views', () => {});`,
        `it('${UI_REF}workbench.shell.profile opens profile', () => {});`,
      ].join('\n'),
    );
    const browserTest = writeFixture(
      dir,
      'e2e/shell.spec.mjs',
      [
        `test('${UI_REF}workbench.shell.theme switches theme', async () => {});`,
        `test('${UI_REF}workbench.shell.pin pins sidebar in real browser', async () => {});`,
      ].join('\n'),
    );

    const scan = scanUiRegistry({
      requiredSurfaceFiles: [shell, emptySurface, wrapper],
      uiFiles: [shell, emptySurface, wrapper],
      testFiles: [
        { file: jsdomTest, kind: 'jsdom' },
        { file: browserTest, kind: 'browser' },
      ],
      requireBrowserCoverage: true,
      baseDir: dir,
    });
    expect(scan.ok).toBe(true);

    const vitestJson = {
      testResults: [
        {
          name: 'tests/shell.test.mjs',
          assertionResults: [
            { fullName: `${UI_REF}workbench.shell.pin pins sidebar`, title: `${UI_REF}workbench.shell.pin pins sidebar`, status: 'passed' },
            { fullName: `${UI_REF}workbench.shell.nav switches views`, title: `${UI_REF}workbench.shell.nav switches views`, status: 'skipped' },
            { fullName: `${UI_REF}workbench.shell.profile opens profile`, title: `${UI_REF}workbench.shell.profile opens profile`, status: 'failed' },
          ],
        },
      ],
    };

    const playwrightJson = {
      suites: [
        {
          file: 'e2e/shell.spec.mjs',
          specs: [
            {
              title: 'shell flow',
              tags: [],
              tests: [
                {
                  status: 'expected',
                  results: [
                    {
                      status: 'passed',
                      steps: [
                        { title: `${UI_REF}workbench.shell.pin pins sidebar in real browser` },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              title: `${UI_REF}workbench.shell.theme switches theme`,
              tags: [],
              tests: [
                {
                  status: 'skipped',
                  results: [{ status: 'skipped', steps: [] }],
                },
              ],
            },
          ],
        },
      ],
    };

    const report = buildCoverageReport(scan, {
      vitestReports: [vitestJson],
      playwrightReports: [playwrightJson],
      meta: { sha: 'abc1234', target: 'stage-vps', mode: 'workspace' },
    });

    expect(report.surfaces.total).toBe(2);
    expect(report.surfaces.covered).toBe(1);
    expect(report.surfaces.ignoredCount).toBe(1);
    expect(report.surfaces.uncovered.map((s: { id: string }) => s.id)).toEqual(['workbench.telemetry']);

    expect(report.cases.total).toBe(4);
    expect(report.cases.automated).toBe(4);
    expect(report.cases.jsdomAutomated).toBe(3);
    expect(report.cases.browserAutomated).toBe(2);

    // Only workbench.shell.pin passed; skipped cases (nav, theme) must NEVER enter passed (B/N).
    expect(report.execution.passed.total).toBe(1);
    expect(report.execution.passed.ids).toEqual(['workbench.shell.pin']);
    expect(report.execution.passed.jsdom).toBe(1);
    expect(report.execution.passed.browser).toBe(1);

    expect(report.execution.failed.total).toBe(1);
    expect(report.execution.failed.ids).toEqual(['workbench.shell.profile']);

    expect(report.execution.skipped.total).toBe(2);
    expect(report.execution.skipped.ids).toEqual(['workbench.shell.nav', 'workbench.shell.theme']);

    expect(report.execution.notRun.total).toBe(0);

    const md = formatMarkdownReport(report);
    expect(md).toContain('**1/2**');
    expect(md).toContain('`workbench.telemetry`');
    expect(md).toContain('**4/4**');
    expect(md).toContain('**1/4**');
    expect(md).toContain('`workbench.shell.nav`');
    expect(md).toContain('`workbench.shell.theme`');
  });
});
