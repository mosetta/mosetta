// Trusted VPS broker. Only this process holds the Docker socket. It passes archive bytes to
// a fresh container over stdin and accepts a bounded result over stdout.
import { execFile } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { promisify } from 'node:util';
import { serveRegistry } from './registryProxy.mjs';

const docker = promisify(execFile);
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).version;
const maxInput = 64 * 1024 * 1024;
const maxOutput = 64 * 1024 * 1024;
const deadline = 10 * 60_000;
const control = (args) => docker('docker', args, { timeout: 15_000, maxBuffer: 64 * 1024 });

export function containerArgs({ id, label, image, volume, path }) {
  const mounts = path === '/build-sources' ? ['--mount', 'type=volume,src=' + volume + ',dst=/run/mosetta-registry,readonly'] : [];
  return ['create', '--name', id, '--label', label, '--interactive', '--init', '--network', 'none',
    '--read-only', '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--memory', '2g', '--memory-swap', '2g', '--cpus', '1', '--pids-limit', '192', '--log-driver', 'none',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=1g,mode=1777', '--env', 'HOME=/tmp', ...mounts, image,
    'timeout', '--kill-after=3s', '600s', 'node', '--max-old-space-size=1200', 'server.mjs', '--stdio', path];
}

async function runJob(config, path, input, signal) {
  const id = 'mosetta-build-' + randomUUID();
  try {
    await control(containerArgs({ ...config, id, path }));
    signal.throwIfAborted();
    const result = await new Promise((resolve, reject) => {
      const job = execFile('docker', ['start', '--attach', '--interactive', id], {
        encoding: 'buffer', timeout: deadline, maxBuffer: maxOutput, signal, killSignal: 'SIGKILL',
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
      job.stdin.on('error', () => {}); // docker can reject the start before reading the archive
      job.stdin.end(input);
    });
    if (result.length < 2 || result[0] > 1) throw new Error('Invalid build result');
    return result;
  } finally {
    await control(['rm', '--force', id]);
  }
}

async function inputOf(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxInput) throw new RangeError('Archive too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

export function brokerAuthorizer(token) {
  if (token === undefined) return () => true; // Local, unpublished broker.
  if (!/^[!-~]{32,512}$/.test(token)) throw new Error('Invalid builder credential');
  const expected = Buffer.from('Bearer ' + token);
  return value => {
    const supplied = Buffer.from(value ?? '');
    return supplied.length === expected.length && timingSafeEqual(expected, supplied);
  };
}

export async function startBroker() {
  const authorize = brokerAuthorizer(process.env.MOSETTA_BUILDER_TOKEN);
  const own = (await control(['inspect', '--type', 'container', process.env.HOSTNAME])).stdout;
  const [container] = JSON.parse(own);
  const volume = container.Mounts.find((mount) => mount.Type === 'volume' && mount.Destination === '/run/mosetta-registry')?.Name;
  if (!volume || !container.Image) throw new Error('Builder requires its own registry socket volume and image');
  const label = 'mosetta.builder.volume=' + volume;
  const leftovers = (await control(['ps', '-aq', '--filter', 'label=' + label])).stdout.trim().split(/\s+/).filter(Boolean);
  for (const id of leftovers) await control(['rm', '--force', id]);
  const config = { volume, label, image: container.Image };
  await serveRegistry();
  let active = 0;
  let queue = Promise.resolve();
  const server = http.createServer((req, res) => {
    if (!authorize(req.headers.authorization)) {
      res.writeHead(401, { connection: 'close' }).end();
      return;
    }
    if (req.method === 'GET' && req.url === '/ping') {
      res.writeHead(204, { 'x-mosetta-builder': version }).end();
      return;
    }
    if (req.method !== 'POST' || !['/build', '/build-sources'].includes(req.url)) {
      res.writeHead(404).end();
      return;
    }
    if (active >= 3) {
      res.writeHead(503, { 'retry-after': '5' }).end('Builder is busy');
      return;
    }
    active++;
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    queue = queue.then(async () => {
      if (abort.signal.aborted) return;
      const result = await runJob(config, req.url, await inputOf(req), abort.signal);
      res.writeHead(200, { 'content-type': 'application/x-tar', 'x-mosetta-build': result[0] ? 'ok' : 'failed' }).end(result.subarray(1));
    }).catch((error) => {
      if (!res.destroyed && !res.headersSent) res.writeHead(error instanceof RangeError ? 413 : 502).end('Build could not complete');
    }).finally(() => { active--; });
  });
  server.listen(Number(process.env.PORT ?? 8080));
}

if (import.meta.filename === process.argv[1]) await startBroker();
