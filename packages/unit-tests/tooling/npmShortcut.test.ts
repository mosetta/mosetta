import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SHORTCUT_DIR = path.join(REPO_ROOT, 'tools', 'npm', 'mosetta');
const SHORTCUT = path.join(SHORTCUT_DIR, 'bin', 'mosetta.mjs');

function runShortcut(args: string[], cwd = os.tmpdir()) {
  return spawnSync(process.execPath, [SHORTCUT, ...args], { cwd, encoding: 'utf8' });
}

describe('the mosetta npm shortcut', () => {
  it('hands every command to @mosetta/cli and answers with its exit code', () => {
    const help = runShortcut(['--help']);
    expect(help.error).toBeUndefined();
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('usage: mosetta <command> [options]');
    expect(help.stdout).toContain('add tile <name>');

    // called bare: where the command comes from, then the CLI's own help
    const bare = runShortcut([]);
    expect(bare.status).toBe(0);
    expect(bare.stdout).toMatch(/^mosetta is a shortcut to @mosetta\/cli\. New project: npm create mosetta@latest\n\n\[cli\]\nusage: mosetta <command>/);

    // a refused command is the CLI's own refusal, exit code included
    const refused = runShortcut(['add', 'tile', 'BadName']);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain('BadName');
  });

  it('is a publishable package: a command, and the CLI pinned at the version this repository carries', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(SHORTCUT_DIR, 'package.json'), 'utf8'));
    const cli = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages', 'cli', 'package.json'), 'utf8'));
    expect(pkg.name).toBe('mosetta');
    expect(pkg.bin).toEqual({ mosetta: './bin/mosetta.mjs' });
    expect(pkg.dependencies['@mosetta/cli']).toBe(cli.version);
    expect(pkg.publishConfig).toEqual({ access: 'public' });
  });
});
