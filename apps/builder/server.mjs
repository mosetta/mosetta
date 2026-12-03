// THE BUILD CONTAINER: where the platform builds a distribution (Cloudflare Containers) — a node
// process with the framework's build (@mosetta/build) on its wasm engines: the same code and the
// same engines a local build runs, with the memory a Worker's isolate does not have.
//
//   GET  /ping          → 204: up and ready — `x-mosetta-builder: <version>` says which builder it is
//   POST /build         body: a build archive (sources, lock, packages; its mode is the one it was packed
//                       for) — or a tar of `archive.tar` and `released.json` (the ids the target already
//                       holds: not built again) → a tar: report.json, and every artifact as out/<path>
//   POST /build-sources body: a palette's own files (sources.mjs) — installed by its lock from the package
//                       registry, type checked, built by its own build → the same tar, and the lock the
//                       install wrote (pnpm-lock.yaml) when it moved; a check answers with no artifacts
//
// One container handles one job. A build that fails answers 200 too — its
// report says what went wrong (the log and the error), for whoever wrote the code to read.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildConfigFrom, buildUnpacked, parseTar, prepareConfigRecompose, unpackArchive, writeTar } from '@mosetta/build/archive';
import { buildSources } from './sources.mjs';

const PORT = Number(process.env.PORT ?? 8080);
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

// Native esbuild (same pinned version as esbuild-wasm in browser-forge/isolates — byte-identical).
let engine = null;
function engineOnce() {
  engine ??= (async () => {
    const esbuild = await import('esbuild');
    const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 4;
    return {
      concurrency: Math.min(8, Math.max(2, cpus)),
      transform: (code, options) => esbuild.transform(code, options),
      bundle: (options) => esbuild.build(options),
    };
  })();
  return engine;
}

// The build's `evaluate` — the CLI's too (packages/cli/src/evaluate.mjs): a module the build bundled
// (a block's settings schema, the build's hooks) run in this process. The container is the sandbox.
async function evaluate(jsCode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-evaluate-'));
  const file = path.join(dir, 'module.mjs');
  fs.writeFileSync(file, jsCode);
  try {
    return { ...(await import(pathToFileURL(file).href)) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const bytesOf = (value) => (typeof value === 'string' ? Buffer.from(value) : Buffer.from(value.buffer, value.byteOffset, value.byteLength));

/** the body as a build: the archive, and what the target already holds (null — build everything) */
function requestOf(body) {
  const entries = parseTar(body);
  const archive = entries.find((e) => e.name === 'archive.tar');
  const released = entries.find((e) => e.name === 'released.json');
  if (!archive) return { archive: body, released: null };
  return { archive: archive.data, released: released ? new Set(JSON.parse(Buffer.from(released.data).toString('utf8'))) : null };
}

/** the build of one archive: its artifacts, what it said, how long and how much memory it took */
async function buildOne(body) {
  const log = [];
  const started = Date.now();
  let heapPeak = 0;
  let rssPeak = 0;
  const watch = setInterval(() => {
    const { heapUsed, rss } = process.memoryUsage();
    heapPeak = Math.max(heapPeak, heapUsed);
    rssPeak = Math.max(rssPeak, rss);
  }, 50);
  let mode = null;
  const report = (extra) => ({
    mode,
    ms: Date.now() - started,
    memory: { heapPeakMb: Math.round(heapPeak / 1048576), rssPeakMb: Math.round(rssPeak / 1048576) },
    log,
    ...extra,
  });
  try {
    const eng = await engineOnce();
    const note = (line) => log.push(String(line));
    const { archive, released } = requestOf(body);
    const unpacked = await unpackArchive(archive);
    mode = unpacked.manifest.mode === 'production' ? 'production' : 'development';
    // the build's own hooks (mosetta.build.mjs): bundled by the build, run here — node may run them
    const recompose = await prepareConfigRecompose({ ...unpacked, engine: eng });
    const buildConfig = recompose ? buildConfigFrom(await evaluate(recompose.code)) : null;
    const state = await buildUnpacked(unpacked, { engine: eng, log: note, buildConfig, evaluate, released });
    const files = [...state.fs.files.entries()].map(([name, value]) => ({ name, data: bytesOf(value) }));
    const artifacts = files.map(({ name, data }) => ({ path: name, size: data.byteLength, sha256: sha256(data) }));
    return { report: report({ ok: true, artifacts }), files };
  } catch (e) {
    return { report: report({ ok: false, error: String(e?.stack ?? e?.message ?? e) }), files: [] };
  } finally {
    clearInterval(watch);
  }
}

/** the build of a palette's sources, said as /build says a build */
async function buildFromSources(body) {
  const log = [];
  const started = Date.now();
  try {
    const result = await buildSources(body, { engine: await engineOnce(), evaluate, log: (line) => log.push(String(line)) });
    const files = (result.files ?? []).map(([name, value]) => ({ name, data: bytesOf(value) }));
    const artifacts = files.map(({ name, data }) => ({ path: name, size: data.byteLength, sha256: sha256(data) }));
    const report = { mode: 'production', ms: Date.now() - started, ok: result.ok, ...(result.stage ? { stage: result.stage } : {}), output: result.output ?? '', times: result.times ?? {}, ...(result.ok ? { artifacts } : {}) };
    return { report, files, lock: result.lock ?? null };
  } catch (e) {
    return { report: { ok: false, stage: 'sources', ms: Date.now() - started, output: String(e?.stack ?? e?.message ?? e) }, files: [], lock: null };
  }
}

async function resultOf(pathname, input) {
  const { report, files, lock = null } = pathname === '/build-sources' ? await buildFromSources(input) : await buildOne(input);
  const bytes = writeTar([
    { name: 'report.json', data: Buffer.from(JSON.stringify(report, null, 2)) },
    ...(lock ? [{ name: 'pnpm-lock.yaml', data: Buffer.from(lock) }] : []),
    ...files.map(({ name, data }) => ({ name: `out/${name}`, data })),
  ]);
  return { ok: report.ok, bytes };
}

async function readInput(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) throw new RangeError('Build archive is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

if (process.argv[2] === '--stdio') {
  const pathname = process.argv[3];
  if (!['/build', '/build-sources'].includes(pathname)) throw new Error('Invalid build operation');
  const output = process.stdout.write.bind(process.stdout);
  // Only the framed result goes to the broker; compiler diagnostics use the container's stderr.
  process.stdout.write = process.stderr.write.bind(process.stderr);
  const registry = pathname === '/build-sources' ? await (await import('./registryProxy.mjs')).connectJobRegistry() : null;
  try {
    const { ok, bytes } = await resultOf(pathname, await readInput(process.stdin));
    output(Buffer.from([ok ? 1 : 0]));
    output(bytes);
  } finally {
    registry?.close();
  }
} else {
  let used = false;
  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://builder');
    if (req.method === 'GET' && pathname === '/ping') {
      res.writeHead(204, { 'x-mosetta-builder': VERSION }).end();
      return;
    }
    if (req.method !== 'POST' || !['/build', '/build-sources'].includes(pathname)) {
      res.writeHead(404).end();
      return;
    }
    if (used) {
      res.writeHead(409).end('Build container already used');
      return;
    }
    used = true;
    try {
      const { ok, bytes } = await resultOf(pathname, await readInput(req));
      res.writeHead(200, { 'content-type': 'application/x-tar', 'x-mosetta-build': ok ? 'ok' : 'failed' }).end(bytes);
    } catch (error) {
      res.writeHead(error instanceof RangeError ? 413 : 500).end('Could not complete the build');
    }
  });
  server.listen(PORT);
}
