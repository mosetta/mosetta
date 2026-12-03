// CLI typecheck gate (the typecheck fixture carries a DELIBERATE TS2322 error). Pins:
//  1) `mosetta build` fails on the type error BEFORE emission (exit≠0, TS error in the output, empty dist);
//  2) `--no-typecheck` builds as before (esbuild strips types blindly) — the artifact is emitted;
//  3) the dev companion (startTypecheckWatch, analog of fork-ts-checker): tsc --watch as a child,
//     the error streams into the injected log (section/header comes from sectionLog by default),
//     stop() kills the checker.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { startTypecheckWatch } from '../../cli/src/typecheck.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'typecheck');
const bin = path.join(here, '..', '..', 'cli', 'bin', 'mosetta.mjs');
const ARTIFACT = path.join('@fixture', 'typecheck@0.0.1', 'bad', 'bad.component.js');

describe('typecheck gate', () => {
  let outFail = '';
  let outOk = '';
  let watch = null;

  afterAll(() => {
    watch?.stop();
    if (outFail) fs.rmSync(outFail, { recursive: true, force: true });
    if (outOk) fs.rmSync(outOk, { recursive: true, force: true });
  });

  it('build gate: type error → exit≠0, no emission', () => {
    outFail = fs.mkdtempSync(path.join(os.tmpdir(), 'tcheck-fail-'));
    const fail = spawnSync(process.execPath, [bin, 'build', '--root', root, '--out', outFail], { encoding: 'utf8' });
    expect(fail.status, 'build must fail on a type error').not.toBe(0);
    expect(fail.stdout + fail.stderr, 'the deliberate error surfaces in the output').toMatch(/error TS2322/);
    expect(fs.existsSync(path.join(outFail, 'public')), 'nothing emitted when types fail').toBe(false);
  }, 120_000);

  it('--no-typecheck: types bypassed, artifact emitted', () => {
    outOk = fs.mkdtempSync(path.join(os.tmpdir(), 'tcheck-ok-'));
    const ok = spawnSync(process.execPath, [bin, 'build', '--root', root, '--out', outOk, '--no-typecheck'], { encoding: 'utf8' });
    expect(ok.status, `--no-typecheck build failed:\n${ok.stdout}\n${ok.stderr}`).toBe(0);
    expect(fs.existsSync(path.join(outOk, 'public', ARTIFACT)), 'artifact emitted with --no-typecheck').toBe(true);
  }, 120_000);

  it('dev companion: type errors reach the log AND the status, checker stops', async () => {
    // The error must land in the log AND in the STATUS, stop() ends the child.
    // The status is later read by the overlay: `tsc --watch` has no "run start", but it does have
    // an explicit end — "Found N errors" — which is what splits the output into runs.
    const lines = [];
    const statuses = [];
    watch = startTypecheckWatch({ root, log: (l) => lines.push(l), onResult: (e) => statuses.push(e) });
    expect(watch, 'watch starts when tsconfig + typescript are resolvable').toBeTruthy();
    // the error line comes first, the run's end ("Found N errors") — and with it the status — after it
    const deadline = Date.now() + 30_000;
    while (!lines.some((l) => l.includes('error TS2322')) || !statuses.length) {
      if (Date.now() > deadline) {
        watch.stop();
        throw new Error(`TIMEOUT waiting for the type error line and the run's end; got:\n${lines.join('\n')}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(statuses.length > 0, 'the run finished and its result reached the status').toBe(true);
    expect(statuses[0], 'the status carries the errors THEMSELVES, not watcher noise').toMatch(/error TS2322/);
    watch.stop();
  }, 120_000);
});
