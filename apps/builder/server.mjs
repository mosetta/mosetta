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
// One build at a time: a second waits for the first. A build that fails answers 200 too — its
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
const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

// The engine — exactly the CLI's (packages/cli/src/wasmEngine.mjs): `@rollup/browser` pulls its wasm
// through fetch from a file:// URL, which node's fetch does not serve — read from disk instead.
let engine = null;
function engineOnce() {
  engine ??= (async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input?.url ?? input);
      if (url.startsWith('file://') && url.endsWith('.wasm')) {
        return new Response(fs.readFileSync(new URL(url)), { headers: { 'content-type': 'application/wasm' } });
      }
      return original(input, init);
    };
    const [{ rollup }, esbuild] = await Promise.all([import('@rollup/browser'), import('esbuild-wasm')]);
    await esbuild.initialize({ worker: false });
    return { rollup, transform: (code, options) => esbuild.transform(code, options), bundle: (options) => esbuild.build(options) };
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

let queue = Promise.resolve();

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://builder');
  if (req.method === 'GET' && url.pathname === '/ping') {
    res.writeHead(204, { 'x-mosetta-builder': VERSION }).end();
    return;
  }
  const fromSources = url.pathname === '/build-sources';
  if (req.method !== 'POST' || (url.pathname !== '/build' && !fromSources)) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('GET /ping, POST /build, POST /build-sources');
    return;
  }
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const archive = new Uint8Array(Buffer.concat(chunks));
    queue = queue.then(async () => {
      const { report, files, lock = null } = fromSources ? await buildFromSources(archive) : await buildOne(archive);
      console.log(`build ${report.ok ? 'ok' : `failed${report.stage ? ` (${report.stage})` : ''}`}: ${report.ms} ms, ${files.length} artifact(s)`);
      const body = writeTar([
        { name: 'report.json', data: Buffer.from(JSON.stringify(report, null, 2)) },
        ...(lock ? [{ name: 'pnpm-lock.yaml', data: Buffer.from(lock) }] : []),
        ...files.map(({ name, data }) => ({ name: `out/${name}`, data })),
      ]);
      res.writeHead(200, { 'content-type': 'application/x-tar', 'x-mosetta-build': report.ok ? 'ok' : 'failed' }).end(Buffer.from(body));
    });
  });
});

server.listen(PORT, () => console.log(`mosetta builder ${VERSION} on :${PORT}`));
