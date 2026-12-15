import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { sectionLog } from './log.mjs';

// App-level typecheck: the build pipeline itself never checks types (esbuild strips them
// blindly), so the CLI runs the CONSUMER'S OWN tsc against the app root — @mosetta/core ships
// `typescript` as a dependency, so any mosetta closure has a binary to resolve. Both entry
// points are safe-to-lose: no tsconfig / no typescript / checker crash → one notice line and
// the dev/build flow continues exactly as before the feature existed.

function typecheckTargets(root) {
  const tsconfig = path.join(root, 'tsconfig.json');
  if (!fs.existsSync(tsconfig)) return { tsconfig: null, tscBin: null };
  try {
    const req = createRequire(path.join(root, 'package.json'));
    const pkgPath = req.resolve('typescript/package.json');
    return { tsconfig, tscBin: path.join(path.dirname(pkgPath), 'lib', 'tsc.js') };
  } catch {
    return { tsconfig, tscBin: null };
  }
}

// `zod` is no dependency of a Mosetta project: the SDK exports the schema builder (`z` from
// `@mosetta/settings`), and a tile importing it from `zod` fails with TS2307. The line is followed
// by a tip saying where `z` comes from — once per checker run (`tsc --watch` ends a run with
// "Found N errors"), however many files repeat the mistake.
const ZOD_IN_TILES_RE = /^(?:.*[/\\])?tiles[/\\][^(]*\(\d+,\d+\): error TS2307: Cannot find module 'zod'/;
const ZOD_TIP = "Tip: import { z } from '@mosetta/settings' — the SDK exports the schema builder, a project has no zod of its own";
// how `tsc --watch` ends a run
const DONE_RE = /Found (\d+) errors?/;

// tsc output line-by-line into the section log (headers/coloring live in the logger)
function forwardTo(log) {
  let tipped = false;
  return (chunk) => {
    const lines = String(chunk).replace(/\n+$/, '').split('\n');
    const out = [];
    for (const line of lines) {
      out.push(line);
      if (ZOD_IN_TILES_RE.test(line) && !tipped) {
        out.push(ZOD_TIP);
        tipped = true;
      }
      if (DONE_RE.test(line)) tipped = false;
    }
    if (out.join('\n').trim()) log(out.join('\n'));
  };
}

/** blocking gate for `mosetta build` — resolves false ONLY on real type errors */
export function runTypecheck({ root, log = sectionLog('typescript') } = {}) {
  const { tsconfig, tscBin } = typecheckTargets(root);
  if (!tsconfig) {
    log('no tsconfig.json at the app root — typecheck skipped');
    return Promise.resolve(true);
  }
  if (!tscBin) {
    log('typescript is not resolvable from the app root — typecheck skipped');
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [tscBin, '--noEmit', '-p', root, '--pretty', 'false'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const forward = forwardTo(log);
    child.stdout.on('data', forward);
    child.stderr.on('data', forward);
    child.on('error', () => resolve(true)); // checker failed to run ≠ type errors
    child.on('exit', (code) => resolve(code === 0));
  });
}

/**
 * Dev companion (the fork-ts-checker idea without the plugin bridge): tsc has its own watcher
 * and incremental checker, so a plain `tsc --watch` child next to the dev server is enough —
 * it never blocks or slows rebuilds, its findings go to the dev log under the section header.
 */
export function startTypecheckWatch({ root, log = sectionLog('typescript'), onResult } = {}) {
  const { tsconfig, tscBin } = typecheckTargets(root);
  if (!tsconfig || !tscBin) return null;
  const child = spawn(
    process.execPath,
    [tscBin, '--noEmit', '-p', root, '--watch', '--preserveWatchOutput', '--pretty', 'false'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stopped = false;
  const forward = forwardTo(log);
  // `tsc --watch` has no "run started" marker, it just writes to the stream. But its END is
  // explicit — the "Found N errors" line. So we buffer the stream up to that line and report
  // on it: no errors → the status section clears, errors → the accumulated text goes there.
  let buffer = '';
  const collect = (chunk) => {
    forward(chunk);
    if (!onResult) return;
    buffer += String(chunk);
    const done = DONE_RE.exec(buffer);
    if (!done) {
      if (buffer.length > 200_000) buffer = buffer.slice(-100_000); // in case the stream never emits the marker
      return;
    }
    const errors = Number(done[1]) > 0
      // messages are lines like `file(1,2): error TS…`; watcher noise stays out of status
      ? buffer.split('\n').filter((l) => l.includes('error TS')).join('\n').trim()
      : null;
    onResult(errors || null);
    buffer = '';
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', () => { /* safe-to-lose: dev runs without live typecheck */ });
  child.on('exit', (code) => {
    if (!stopped) log(`checker exited (code=${code}) — dev continues without live typecheck`);
  });
  return {
    child,
    stop() {
      stopped = true;
      try { child.kill(); } catch { /* ignore */ }
    },
  };
}
