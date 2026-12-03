// A BUILD FROM SOURCES: a tile palette as its author left it — files, `package.json`, its lock —
// built here the way a developer builds it: its dependencies installed by its lock from the package
// registry (integrity from the lock, no install scripts), its types checked by its own TypeScript,
// and the palette built by the build its lock names (@mosetta/build/node) — never by one this
// image carries, so a palette built on a framework version is built on it again until its lock
// moves.
//
//   body: a tar of `sources/<path>` (the palette's files), `released.json` (ids the target already
//         holds: not built again) and `options.json` ({ "mode": "production", "check": false })
//   →     { ok, stage?, output?, files?, lock?, times } — `stage` names where a failed build stopped
//         (install, typecheck, build) and `output` says why; `lock` is the lock the install wrote
//         when it is not the one the sources brought; `times` — how long each stage took. A CHECK
//         builds all the same and gives no files: whether it builds, and why not, is the answer
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseTar } from '@mosetta/build/archive';

const LOCK = 'pnpm-lock.yaml';
/** the most a step's output keeps — what an author reads, not a dump */
const OUTPUT_MAX = 64 * 1024;
/** the pnpm store lives only for the lifetime of this single build container */
const STORE = path.join(os.tmpdir(), 'mosetta-forge-store');

const decoder = new TextDecoder();

/** a path a palette's file may have: relative, inside the palette */
function safePath(name) {
  const rel = name.slice('sources/'.length);
  if (!rel || rel.startsWith('/') || rel.split('/').some((part) => part === '..' || part === '' || part === '.')) return null;
  if (rel.split('/')[0] === 'node_modules') return null;
  return rel;
}

/** a command's exit code and its output (stdout and stderr together, the tail kept) */
function run(command, args, { cwd, env = process.env }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const keep = (chunk) => {
      output += String(chunk);
      if (output.length > OUTPUT_MAX * 2) output = output.slice(-OUTPUT_MAX);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (e) => resolve({ code: -1, output: `${output}${String(e.message)}` }));
    child.on('close', (code) => resolve({ code: code ?? -1, output: output.slice(-OUTPUT_MAX) }));
  });
}

/**
 * The palette's dependencies installed at `dir` by its lock (written anew when `package.json` moved
 * past it), from `registry` (empty — pnpm's own default); scripts never run.
 */
export async function installed(dir, { registry = process.env.MOSETTA_REGISTRY ?? '' } = {}) {
  const args = ['install', '--ignore-scripts', '--no-frozen-lockfile', '--reporter=append-only', '--config.confirmModulesPurge=false', '--store-dir', STORE];
  if (registry) args.push('--registry', registry);
  // the image runs with NODE_ENV=production, which would leave devDependencies out — the build
  // and TypeScript a palette names among them
  const { code, output } = await run('pnpm', args, { cwd: dir, env: { ...process.env, CI: '1', NODE_ENV: 'development' } });
  return { ok: code === 0, output };
}

/**
 * The diagnostics of tsc's plain output that are the palette's own: the framework ships its
 * sources, and the checker walks into them — what it says about a package is no error of the
 * author's. A diagnostic's continuation lines follow it.
 */
export function ownDiagnostics(output) {
  const kept = [];
  let keeping = false;
  for (const line of output.split('\n')) {
    const at = /^(.+?)\(\d+,\d+\): (error|warning) TS\d+/.exec(line);
    if (at) keeping = !at[1].split(/[\\/]/).includes('node_modules');
    else if (/^\S/.test(line)) keeping = false;
    if (keeping) kept.push(line);
  }
  return kept.join('\n');
}

/** the palette's types checked by its own TypeScript; a palette without a tsconfig or TypeScript is not checked */
export async function typechecked(dir) {
  if (!fs.existsSync(path.join(dir, 'tsconfig.json'))) return { ok: true, output: 'no tsconfig.json — types not checked' };
  let tsc;
  try {
    tsc = createRequire(path.join(dir, 'package.json')).resolve('typescript/lib/tsc.js');
  } catch {
    return { ok: true, output: 'no typescript among the palette\'s dependencies — types not checked' };
  }
  const { code, output } = await run(process.execPath, [tsc, '--noEmit', '--pretty', 'false', '-p', 'tsconfig.json'], { cwd: dir });
  if (code === 0) return { ok: true, output: '' };
  const own = ownDiagnostics(output);
  // a checker that failed without a diagnostic (a broken tsconfig) is said whole
  if (!own && !/\): (error|warning) TS\d+/.test(output)) return { ok: false, output };
  return { ok: !/\): error TS\d+/.test(own), output: own };
}

/** what a body carries: the palette's files, what the target holds, the mode */
function requestOf(body) {
  const files = [];
  let released = null;
  let options = {};
  for (const entry of parseTar(body)) {
    if (entry.name === 'released.json') released = new Set(JSON.parse(decoder.decode(entry.data)));
    else if (entry.name === 'options.json') options = JSON.parse(decoder.decode(entry.data));
    else if (entry.name.startsWith('sources/')) {
      const rel = safePath(entry.name);
      if (!rel) throw new Error(`${entry.name}: not a path inside the palette`);
      files.push({ rel, data: entry.data });
    }
  }
  return { files, released, mode: options.mode === 'development' ? 'development' : 'production', check: options.check === true };
}

/**
 * The build of a palette's sources. `engine` and `evaluate` are the host's (this image's wasm
 * engines, its way to run a bundled module); `install`, `typecheck` and the folder the palette is
 * laid out in (`workdir`) stand in for the real ones in tests. The palette's folder goes when the
 * build is over.
 */
export async function buildSources(body, { engine, evaluate, log = () => {}, install = installed, typecheck = typechecked, workdir = os.tmpdir() }) {
  const { files, released, mode, check } = requestOf(body);
  if (!files.some((f) => f.rel === 'package.json')) return { ok: false, stage: 'sources', output: 'the sources have no package.json' };
  const times = {};
  const timed = async (stage, work) => {
    const started = Date.now();
    try {
      return await work();
    } finally {
      times[stage] = Date.now() - started;
    }
  };
  const dir = fs.mkdtempSync(path.join(workdir, 'mosetta-forge-'));
  try {
    for (const { rel, data } of files) {
      const file = path.join(dir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    }
    const lockOf = () => (fs.existsSync(path.join(dir, LOCK)) ? fs.readFileSync(path.join(dir, LOCK), 'utf8') : null);
    const brought = lockOf();
    const install1 = await timed('install', () => install(dir));
    if (!install1.ok) return { ok: false, stage: 'install', output: install1.output, times };
    const lock = lockOf();
    const moved = lock !== brought ? lock : null;
    const types = await timed('typecheck', () => typecheck(dir));
    if (!types.ok) return { ok: false, stage: 'typecheck', output: types.output, lock: moved, times };
    let host;
    try {
      host = await import(pathToFileURL(createRequire(path.join(dir, 'package.json')).resolve('@mosetta/build/node')).href);
    } catch (e) {
      return { ok: false, stage: 'build', output: `the palette's @mosetta/build has no node host to build with (@mosetta/build/node, 0.0.10 or later, among its devDependencies): ${String(e?.message ?? e).split('\n')[0]}`, lock: moved, times };
    }
    const lines = [];
    let state;
    try {
      state = await timed('build', () => host.buildDirectory(dir, { mode, engine, evaluate, released, log: (line) => { lines.push(String(line)); log(line); } }));
    } catch (e) {
      return { ok: false, stage: 'build', output: `${lines.join('\n')}\n${String(e?.stack ?? e?.message ?? e)}`.trim(), lock: moved, times };
    }
    // what a release takes: the build's files, not the page collection a site's own build ships;
    // a check takes none
    const out = check ? [] : [...state.fs.files.entries()].filter(([name]) => !name.startsWith('public/pages/'));
    return { ok: true, output: [types.output, ...lines].filter(Boolean).join('\n'), files: out, lock: moved, times };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
