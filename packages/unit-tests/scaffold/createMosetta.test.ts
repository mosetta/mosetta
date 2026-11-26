import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildInitArgv,
  CREATE_MOSETTA_HELP,
  resolveMosettaBin,
  runCreateMosetta,
} from '../../create-mosetta/src/createMosetta.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CREATE_MOSETTA_BIN = path.resolve(__dirname, '../../create-mosetta/bin/create-mosetta.mjs');

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-create-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('create-mosetta', () => {
  it('builds init argv, strips accidental leading init, and recognizes help flags', () => {
    expect(buildInitArgv([])).toEqual({ help: false, args: ['init'] });
    expect(buildInitArgv(['my-app', '--template', 'blog', '--yes'])).toEqual({
      help: false,
      args: ['init', 'my-app', '--template', 'blog', '--yes'],
    });
    expect(buildInitArgv(['init', 'my-app', '--brand', 'demo-app'])).toEqual({
      help: false,
      args: ['init', 'my-app', '--brand', 'demo-app'],
    });
    expect(buildInitArgv(['--help'])).toEqual({ help: true, args: [] });
    expect(buildInitArgv(['-h'])).toEqual({ help: true, args: [] });
  });

  it('resolves the @mosetta/cli bin entry to an existing file', () => {
    const binPath = resolveMosettaBin();
    expect(binPath.endsWith(path.join('cli', 'bin', 'mosetta.mjs'))).toBe(true);
    expect(fs.existsSync(binPath)).toBe(true);
  });

  it('prints usage help and exits 0 for --help and -h', async () => {
    for (const flag of ['--help', '-h']) {
      let output = '';
      const stdout = {
        write(chunk: string) {
          output += chunk;
          return true;
        },
      };
      const code = await runCreateMosetta([flag], { stdout });
      expect(code).toBe(0);
      expect(output).toBe(`${CREATE_MOSETTA_HELP}\n`);
      expect(output).toContain('npm create mosetta@latest');
      expect(output).toContain('--template starter|blank|blog');
    }
  });

  it('executes bin/create-mosetta.mjs --help and prints usage', () => {
    const result = spawnSync(process.execPath, [CREATE_MOSETTA_BIN, '--help'], {
      encoding: 'utf8',
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('npm create mosetta@latest');
  });

  it('executes bin/create-mosetta.mjs into a temp directory and scaffolds a full project', () => {
    const parentDir = makeTempDir();
    const targetDir = path.join(parentDir, 'demo-app');

    const result = spawnSync(
      process.execPath,
      [CREATE_MOSETTA_BIN, targetDir, '--template', 'blank', '--brand', 'demo-app', '--yes'],
      {
        cwd: parentDir,
        encoding: 'utf8',
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);

    const pkgPath = path.join(targetDir, 'package.json');
    const mosettaJsonPath = path.join(targetDir, 'mosetta.json');
    const readmePath = path.join(targetDir, 'README.md');
    const agentsPath = path.join(targetDir, 'AGENTS.md');

    expect(fs.existsSync(pkgPath)).toBe(true);
    expect(fs.existsSync(mosettaJsonPath)).toBe(true);
    expect(fs.existsSync(readmePath)).toBe(true);
    expect(fs.existsSync(agentsPath)).toBe(true);

    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    expect(pkg.name).toBe('demo-app');
    expect(pkg.scripts.dev).toBe('mosetta dev');

    const mosettaJson = JSON.parse(fs.readFileSync(mosettaJsonPath, 'utf8'));
    expect(mosettaJson.id).toMatch(/^pal_[0-9a-f]{32}$/);
    expect(mosettaJson).toEqual({
      id: mosettaJson.id,
      type: 'library',
      brand: 'demo-app',
      devLibraries: ['@mosetta/editor'],
    });

    const readme = fs.readFileSync(readmePath, 'utf8');
    expect(readme).toContain('# demo-app');
    expect(readme).toContain('`blank`');
    expect(readme).toContain('npx mosetta doctor');

    const agentsMd = fs.readFileSync(agentsPath, 'utf8');
    expect(agentsMd).toContain('# demo-app — Mosetta Project Guide');
    expect(agentsMd).toContain('supabase/edge-runtime');
    expect(agentsMd).not.toContain('workerd');
  });
});
