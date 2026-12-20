import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function tryResolveWorkerd(req) {
  try {
    const p = req('workerd');
    if (typeof p === 'string') return p;
    if (p && typeof p.default === 'string') return p.default;
  } catch { /* not installed here */ }
  try {
    return req.resolve('workerd/bin/workerd');
  } catch { /* ignore */ }
  return null;
}

// Locate the workerd binary. The `workerd` npm package's default export is the path to the platform
// binary (like esbuild); fall back to its bin shim, then PATH.
export function resolveWorkerdBin() {
  const direct = tryResolveWorkerd(require);
  if (direct) return direct;
  try {
    const cliReq = createRequire(new URL('../../../cli/package.json', import.meta.url));
    const fromCli = tryResolveWorkerd(cliReq);
    if (fromCli) return fromCli;
  } catch { /* ignore */ }
  return 'workerd'; // assume on PATH
}

// Write the bundled worker + a .capnp config into a fresh temp dir. The worker fetches artifacts/pages
// from the static provider over HTTP, so it needs outbound to localhost (private/local) — granted via a
// permissive `internet` network service set as globalOutbound. PROVIDER_ORIGIN comes in as a text binding.
// ctx.exports (loopback RPC bindings) became a default in workerd on this date; before it, the
// flag is required — and naming it on a later date is an error
const CTX_EXPORTS_DEFAULT_SINCE = '2025-11-17';

export function writeWorkerdConfig({
  workerCode, port, providerOrigin, compatibilityDate = '2024-11-01',
  staticDir = null, appRoot = null, contentRoot = null, providersJson = null,
  contentProfile = null,
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mosetta-workerd-${process.env.MOSETTA_TEST_WORKERD_RUN ?? 'fixture'}-`));
  fs.writeFileSync(path.join(dir, 'worker.js'), workerCode);
  // where the project's database lives between runs (workerd wants the folder there already)
  const databaseDir = appRoot ? path.join(appRoot, '.mosetta', 'database') : null;
  if (databaseDir) fs.mkdirSync(databaseDir, { recursive: true });
  if (contentProfile && (!staticDir || !appRoot || !/^[a-f0-9]{64}$/.test(contentProfile.root)
    || !/^[a-f0-9]{96}$/.test(contentProfile.bootstrap) || !Number.isSafeInteger(contentProfile.expiresAtMs))) throw new Error('invalid managed local content profile');
  if (contentProfile) fs.mkdirSync(contentProfile.stateDir, { recursive: true, mode: 0o700 });
  const profileBindings = contentProfile ? `
    (name = "DEV_CONTENT_PROFILE", text = "managed-local-v1"),
    (name = "DEV_CONTENT_ROOT", text = ${JSON.stringify(contentProfile.root)}),
    (name = "DEV_CONTENT_BOOTSTRAP", text = ${JSON.stringify(contentProfile.bootstrap)}),
    (name = "DEV_CONTENT_BOOTSTRAP_EXPIRES", text = ${JSON.stringify(String(contentProfile.expiresAtMs))}),` : '';

  // ONE PORT in dev: workerd serves static itself, so a single address is exposed outward
  // (cloudflared/ngrok tunnel). The byte source is a DIRECTORY ON DISK written by node: the
  // `disk` service reads it per request — no separate store or upload protocol is needed.
  // Generations and the lock file live there too.
  // Write boundaries are held by the CONFIG: the worker sees exactly the app's `pages/` and
  // `prefabs/` (writable) and the root (read-only — the runtime `config.json` lives there).
  // Writing into source code is physically impossible for it.
  const devServices = staticDir
    ? `
    (name = "files", disk = (path = ${JSON.stringify(staticDir)}, writable = false)),`
      + (appRoot ? `
    (name = "pages", disk = (path = ${JSON.stringify(`${contentRoot ?? appRoot}/pages`)}, writable = true)),
    (name = "prefabs", disk = (path = ${JSON.stringify(`${contentRoot ?? appRoot}/prefabs`)}, writable = true)),
    (name = "media", disk = (path = ${JSON.stringify(`${contentRoot ?? appRoot}/media`)}, writable = true)),
    (name = "app", disk = (path = ${JSON.stringify(appRoot)}, writable = false)),
    (name = "secrets", disk = (path = ${JSON.stringify(path.join(appRoot, '.mosetta'))}, writable = false)),
    (name = "database", disk = (path = ${JSON.stringify(databaseDir)}, writable = true)),${contentProfile ? `
    (name = "dev-content-state", disk = (path = ${JSON.stringify(contentProfile.stateDir)}, writable = true)),` : ''}` : '')
    : '';
  // the project's database on dev: a SQLite-backed Durable Object, its file in .mosetta/database/
  // (outside git) — the same object class the platform runs, so an action's DATABASE behaves alike
  const devObjects = staticDir && appRoot
    ? `
  durableObjectNamespaces = [
    (className = "${contentProfile ? 'DevProjectDatabase' : 'ProjectDatabase'}", uniqueKey = "mosetta-project-database", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "database"),`
    : '';
  const devBindings = staticDir
    ? `
    (name = "FILES", service = "files"),`
      + (appRoot ? `
    (name = "PAGES", service = "pages"),
    (name = "PREFABS", service = "prefabs"),
    (name = "MEDIA", service = "media"),
    (name = "APP", service = "app"),
    # the project's dev secrets: .mosetta/secrets.json, read by the DevSecrets entrypoint only
    (name = "DEV_SECRETS", service = "secrets"),
    # the project's database: the object the DatabaseCapability entrypoint reaches for an action
    (name = "PROJECT_DATABASE", durableObjectNamespace = "${contentProfile ? 'DevProjectDatabase' : 'ProjectDatabase'}"),` : '')
    : '';
  const contentBinding = contentProfile ? `
    (name = "DEV_CONTENT_PROJECT", durableObjectNamespace = (serviceName = "dev-content", className = "DevContentProject")),` : '';

  const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),${contentProfile ? '\n    (name = "dev-content", worker = .devContentWorker),' : ''}
    (name = "internet", network = (allow = ["public", "private", "local"])),${devServices}
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:${port}", http = (), service = "main"),
  ],
);

const mainWorker :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.js"),
  ],
  compatibilityDate = "${compatibilityDate}",
  # enable_request_signal: a request's signal aborts when its client goes away (as on the platform's
  # Worker) — a streaming action's isolate learns its reader left${compatibilityDate < CTX_EXPORTS_DEFAULT_SINCE ? `
  # ctx.exports: the store capability stubs isolates get instead of keys (default since ${CTX_EXPORTS_DEFAULT_SINCE})
  compatibilityFlags = ["enable_request_signal", "enable_ctx_exports"],` : `
  compatibilityFlags = ["enable_request_signal"],`}
  globalOutbound = "internet",${devObjects}
  bindings = [
    # the app's provider when no trusted-layer headers arrive (dev default)
    (name = "DEFAULT_PROVIDER_ORIGIN", text = ${JSON.stringify(providerOrigin)}),${providersJson ? `
    # EXPLICIT provider registry with credentials: the runner registry + the dev-S3 key table
    (name = "PROVIDERS", text = ${JSON.stringify(providersJson)}),` : ''}
    # Worker Loader: the thin runner composes EVERY isolate with it. Requires --experimental.
    (name = "LOADER", workerLoader = ()),${devBindings}${profileBindings}${contentBinding}
  ],
);
${contentProfile ? `
const devContentWorker :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "${compatibilityDate}",${compatibilityDate < CTX_EXPORTS_DEFAULT_SINCE ? '\n  compatibilityFlags = ["enable_ctx_exports"],' : ''}
  durableObjectNamespaces = [(className = "DevContentProject", uniqueKey = "mosetta-dev-content-profile", enableSql = true)],
  durableObjectStorage = (localDisk = "dev-content-state"),
  bindings = [
    (name = "DEFAULT_PROVIDER_ORIGIN", text = ${JSON.stringify(providerOrigin)}),
    (name = "FILES", service = "files"),
    (name = "PAGES", service = "pages"),
    (name = "PREFABS", service = "prefabs"),
    (name = "APP", service = "app"),${profileBindings}
  ],
);
` : ''}
`;
  const configPath = path.join(dir, 'config.capnp');
  fs.writeFileSync(configPath, capnp);
  return { dir, configPath };
}

/**
 * Is the port free. Before startup this matters more than it seems: a workerd copy that survived
 * a previous run holds the address, the new one silently fails to come up — and a "readiness
 * timed out" message points the wrong way.
 */
export function probePort(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (busy) => {
      socket.destroy();
      resolve(busy);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

/**
 * Kill the workerd child for sure: politely first (SIGTERM), then SIGKILL, and wait for the
 * actual exit. Otherwise a surviving copy occupies the port and the next `mosetta dev` cannot
 * start (workerd does not always die instantly on SIGTERM, and its inherited stdio pipes also
 * keep the parent alive).
 */
export async function killWorkerd(child, { graceMs = 1500, forceMs = 1500 } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  const exited = (ms) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), ms);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  try { child.kill('SIGTERM'); } catch { /* already dead */ }
  if (await exited(graceMs)) return true;
  try { child.kill('SIGKILL'); } catch { /* already dead */ }
  return exited(forceMs);
}

// Spawn `workerd serve config.capnp` and wait until it answers HTTP.
// `log` (optional) wraps workerd output into the section log; without it — inherit as before.
export async function spawnWorkerd({ binPath, configPath, port, timeoutMs = 15000, log = null }) {
  // --experimental enables the Worker Loader binding (server-action isolates).
  const stdio = log ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'];
  const child = spawn(binPath, ['serve', configPath, '--experimental'], { stdio });
  if (log) {
    const forward = (chunk) => {
      const text = String(chunk).replace(/\n+$/, '');
      if (text.trim()) log(text);
    };
    child.stdout.on('data', forward);
    child.stderr.on('data', forward);
  }
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  const deadline = Date.now() + timeoutMs;
  const url = `http://127.0.0.1:${port}/__mosetta_ping__`;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`workerd exited early (code=${exited.code} signal=${exited.signal})`);
    try {
      // Do not leave a readiness socket in Node's pool for the first real command to reuse.
      const response = await fetch(url, { headers: { connection: 'close' } });
      await response.body?.cancel(); // any HTTP response (incl. 404) means the socket is up
      return child;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try { child.kill(); } catch { /* ignore */ }
  throw new Error(`workerd did not become ready on :${port} within ${timeoutMs}ms`);
}
