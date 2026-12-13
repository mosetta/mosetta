import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildActionReport, formatActionMarkdown } from '../../../tools/action-registry/format.mjs';
import { scanActionWorkspace } from '../../../tools/action-registry/scanner.mjs';

const tempDirs: string[] = [];
const REF = `${'@action'}:`;

function makeFixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-action-registry-'));
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('tools/action-registry', () => {
  it('passes when every declared action has a valid @action-case with all 4 classes and a bound test', () => {
    const root = makeFixture({
      'apps/cabinet/tiles/demo/demo.server.ts': `
        /** @action-case cabinet.demo.ping [auth,validation,happy,error] — Ping demo action */
        @DiServerAction(pingToken, { description: 'Ping' })
        class PingAction {}
      `,
      'packages/unit-tests/demo/ping.test.ts': `
        it('${REF}cabinet.demo.ping verifies auth, validation, happy path, and errors', () => {});
      `,
    });

    const scan = scanActionWorkspace({ mosettaDir: root });
    expect(scan.ok).toBe(true);
    expect(scan.errors).toEqual([]);
    expect(scan.actions.total).toBe(1);
    expect(scan.actions.covered).toBe(1);
    expect(scan.actions.classes).toEqual({ auth: 1, validation: 1, happy: 1, error: 1 });

    const report = buildActionReport(scan, { mode: 'mosetta', sha: 'abc123' });
    expect(report.summary.coveragePct).toBe(100);
    expect(formatActionMarkdown(report)).toContain('cabinet.demo.ping');
  });

  it('checks private palette declarations against their own tests and the shared canary', () => {
    const mosettaDir = makeFixture({
      'tools/e2e-canary/scripts/turn.mjs': `// ${REF}assistant.turn`,
    });
    const paletteDir = makeFixture({
      'package.json': '{"name":"@mosetta/assistant"}',
      'tiles/chat/chat.server.ts': `
        /** @action-case assistant.turn [auth,validation,happy,error,e2e] — Chat */
        @DiServerAction(chatToken, {})
        class Chat {}
      `,
      'test/chat.test.ts': `it('${REF}assistant.turn runs', () => {});`,
    });
    const cloudDir = makeFixture({});
    expect(scanActionWorkspace({ mosettaDir, cloudDir }).ok).toBe(true);
    const scan = scanActionWorkspace({ mosettaDir, paletteDir });
    expect(scan.ok).toBe(true);
    expect(scan.actions.levels).toMatchObject({ unit: 1, e2e: 1, e2eRequiredCovered: 1 });
    fs.writeFileSync(path.join(paletteDir, 'tiles/chat/chat.server.ts'), '');
    expect(scanActionWorkspace({ mosettaDir, paletteDir }).ok).toBe(false);
  });

  it('fails with UNANNOTATED_ACTION when a new @DiServerAction lacks @action-case', () => {
    const root = makeFixture({
      'apps/cabinet/tiles/demo/demo.server.ts': `
        @DiServerAction(secretToken, { description: 'Unannotated' })
        class SecretAction {}
      `,
    });

    const scan = scanActionWorkspace({ mosettaDir: root });
    expect(scan.ok).toBe(false);
    expect(scan.errors.some((e: { code: string }) => e.code === 'UNANNOTATED_ACTION')).toBe(true);
  });

  it('fails with UNCOVERED_ACTION when @action-case has no @action:<id> test reference', () => {
    const root = makeFixture({
      'apps/cabinet/tiles/demo/demo.server.ts': `
        /** @action-case cabinet.demo.orphan [auth,validation,happy,error] — Uncovered action */
        @DiServerAction(orphanToken, { description: 'Orphan' })
        class OrphanAction {}
      `,
    });

    const scan = scanActionWorkspace({ mosettaDir: root });
    expect(scan.ok).toBe(false);
    expect(scan.errors.some((e: { code: string }) => e.code === 'UNCOVERED_ACTION')).toBe(true);
  });

  it('fails with MISSING_SCENARIO_CLASS when required scenario classes are omitted', () => {
    const root = makeFixture({
      'apps/cabinet/tiles/demo/demo.server.ts': `
        /** @action-case cabinet.demo.partial [happy] — Missing auth/validation/error */
        @DiServerAction(partialToken, { description: 'Partial' })
        class PartialAction {}
      `,
      'packages/unit-tests/demo/partial.test.ts': `
        it('${REF}cabinet.demo.partial happy only', () => {});
      `,
    });

    const scan = scanActionWorkspace({ mosettaDir: root });
    expect(scan.ok).toBe(false);
    expect(scan.errors.some((e: { code: string }) => e.code === 'MISSING_SCENARIO_CLASS')).toBe(true);
  });

  it('fails with UNKNOWN_ACTION_REF and DUPLICATE_ACTION_ID on invalid bindings', () => {
    const root = makeFixture({
      'apps/cabinet/tiles/demo/demo.server.ts': `
        /** @action-case cabinet.demo.dup [auth,validation,happy,error] — First */
        @DiServerAction(aToken, {})
        class AAction {}
        /** @action-case cabinet.demo.dup [auth,validation,happy,error] — Second */
        @DiServerAction(bToken, {})
        class BAction {}
      `,
      'packages/unit-tests/demo/dup.test.ts': `
        it('${REF}cabinet.demo.dup ${REF}cabinet.demo.ghost tests bindings', () => {});
      `,
    });

    const scan = scanActionWorkspace({ mosettaDir: root });
    expect(scan.ok).toBe(false);
    expect(scan.errors.some((e: { code: string }) => e.code === 'DUPLICATE_ACTION_ID')).toBe(true);
    expect(scan.errors.some((e: { code: string }) => e.code === 'UNKNOWN_ACTION_REF')).toBe(true);
  });

  it('accepts @action-surface none on operator-only empty server files', () => {
    const root = makeFixture({
      'apps/cabinet/tiles/registry/registry.server.ts': `
        /** @action-surface none — Operator-only schema */
        export default defineServerSide({ services: [] });
      `,
    });

    const scan = scanActionWorkspace({ mosettaDir: root });
    expect(scan.ok).toBe(true);
    expect(scan.serverFiles).toHaveLength(1);
    expect(scan.serverFiles[0]?.ignored).toBe(true);
  });

  it('tracks unit/integration/e2e levels and fails with MISSING_E2E_ACTION_REF when [e2e] action lacks e2e-canary ref', () => {
    const mosettaRoot = makeFixture({
      'apps/cabinet/tiles/demo/demo.server.ts': `
        /** @action-case cabinet.demo.live [auth,validation,happy,error,e2e] — Live E2E action */
        @DiServerAction(liveToken, { description: 'Live' })
        class LiveAction {}
        /** @action-case cabinet.demo.missing [auth,validation,happy,error,e2e] — Missing E2E ref */
        @DiServerAction(missingToken, { description: 'Missing' })
        class MissingAction {}
      `,
      'packages/unit-tests/demo/demo.test.ts': `
        it('${REF}cabinet.demo.live ${REF}cabinet.demo.missing unit contracts', () => {});
      `,
      'packages/integration-tests/test/demo.test.mjs': `
        it('${REF}cabinet.demo.live integration check', () => {});
      `,
      'tools/e2e-canary/scripts/apiSmoke.mjs': `
        // ${REF}cabinet.demo.live exercised against live stage
      `,
    });

    const scan = scanActionWorkspace({ mosettaDir: mosettaRoot });
    expect(scan.ok).toBe(false);
    expect(scan.errors).toEqual([
      expect.objectContaining({ code: 'MISSING_E2E_ACTION_REF' }),
    ]);
    expect(scan.actions.levels).toEqual({
      unit: 2,
      integration: 1,
      e2e: 1,
      e2eRequired: 2,
      e2eRequiredCovered: 1,
    });
  });
});
