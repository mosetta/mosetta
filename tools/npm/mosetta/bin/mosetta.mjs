#!/usr/bin/env node
// The `mosetta` name on npm is a shortcut: every command goes to the CLI, `@mosetta/cli`. The
// package is there for `npx mosetta …` and `npm i -g mosetta`, typed from habit — the registry's
// old `mosetta@0.0.1` was a placeholder without a command, and the shell answered "command not
// found" with nothing to go on.
import { spawn } from 'node:child_process';
import { existsSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

/** The CLI's entry, as installed beside this package — or in the monorepo this package is kept in. */
function resolveCliBin() {
  try {
    return path.join(path.dirname(require.resolve('@mosetta/cli/package.json')), 'bin', 'mosetta.mjs');
  } catch {
    // fallback: not installed beside it — inside the repository the CLI is a sibling package
    const sibling = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'packages', 'cli', 'bin', 'mosetta.mjs');
    return existsSync(sibling) ? sibling : null;
  }
}

const bin = resolveCliBin();
if (!bin) {
  process.stderr.write([
    'mosetta: the command lives in @mosetta/cli, which is not installed next to this package.',
    'Run: npx @mosetta/cli <command> — or install it again: npm i -g mosetta',
    'New project: npm create mosetta@latest',
    '',
  ].join('\n'));
  process.exit(1);
}

// called bare: say what this is before the CLI's own help says what it can do
const args = process.argv.slice(2);
if (args.length === 0) {
  // synchronous: over a pipe the line must be out before the child writes to the same stream
  writeSync(1, 'mosetta is a shortcut to @mosetta/cli. New project: npm create mosetta@latest\n\n');
}

const child = spawn(process.execPath, [bin, ...args], { stdio: 'inherit' });
child.on('error', (error) => {
  process.stderr.write(`mosetta: could not start @mosetta/cli — ${error.message}\n`);
  process.exitCode = 1;
});
child.on('close', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
