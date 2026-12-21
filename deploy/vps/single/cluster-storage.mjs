import http from 'node:http';
import { isAbsolute } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { FsMediaStore } from '../../../packages/fs-media/src/fsMedia.ts';
import { legacyGaragePublicReader } from '../../../packages/vps/src/garagePublicReader.mjs';
import { isCodePointer, isContentPointer, isReleaseBinding } from '../../../packages/vps/src/mutableObjectKeys.mjs';

function bucketsOf(env) {
  const buckets = {
    projects: env.S3_BUCKET_PROJECTS || 'mosetta-projects',
    code: env.S3_BUCKET_CODE || 'mosetta-code',
    privateCode: env.S3_BUCKET_CODE_PRIVATE || 'mosetta-code-private',
    cdn: env.S3_BUCKET_CDN || 'mosetta-cdn',
  };
  const names = Object.values(buckets);
  if (new Set(names).size !== names.length || names.some(name => !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name))) {
    throw new Error('Provide four distinct storage buckets');
  }
  return buckets;
}

async function publicReader(env) {
  const accessKeyId = env.S3_PUBLIC_READ_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_PUBLIC_READ_SECRET_ACCESS_KEY?.trim();
  if (accessKeyId || secretAccessKey) return { accessKeyId, secretAccessKey };
  const secret = env.PLATFORM_INTERNAL_SECRET?.trim();
  if (secret?.length >= 32) return legacyGaragePublicReader(secret);
  throw new Error('Missing public object reader credentials');
}

// The offline importer and the HTTP host must agree on layout and take turns owning this volume.
export async function openClusterStore(env) {
  const root = env.MOSETTA_STORAGE_ROOT || '/data/storage';
  if (!isAbsolute(root) || root === '/') throw new Error('Expected an absolute object storage directory');
  if (env.S3_REGION && env.S3_REGION !== 'auto') throw new Error('The local storage region must be auto');
  const { code, cdn } = bucketsOf(env);
  return new FsMediaStore({
    root, layout: 'digest',
    credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
    readOnly: { credentials: await publicReader(env), buckets: [code, cdn] },
  });
}

// Reject aliases before constructing a URL. WHATWG URL would otherwise silently consume encoded dot segments.
function targetOf(req) {
  const host = req.headers.host;
  const path = req.url.split('?', 1)[0];
  if (!host || !/^[a-zA-Z0-9._-]+(?::\d{1,5})?$/.test(host)
    || !path.startsWith('/') || path.includes('//') || req.url.includes('#')) return;
  try {
    const url = new URL('http://' + host + req.url);
    const parts = path.slice(1).split('/').map(decodeURIComponent);
    if (parts.some(part => part === '.' || part === '..' || /[\/\\\x00-\x1f\x7f]/.test(part))) return;
    return { url, parts };
  } catch {
    // Invalid host, port or percent encoding.
    return;
  }
}

function status(code) {
  return new Response(null, { status: code });
}

function storageRoutes(env, store) {
  const { code, cdn, projects, privateCode } = bucketsOf(env);
  const buckets = new Set([code, cdn, projects, privateCode]);
  const webDomain = env.GARAGE_WEB_DOMAIN || 'web.garage.internal';
  const webHosts = new Map([
    [code + '.' + webDomain, code], [cdn + '.' + webDomain, cdn],
    ['code.' + env.PLATFORM_DOMAIN, code], ['cdn.' + env.PLATFORM_DOMAIN, cdn],
  ]);
  const publicHosts = new Set(['s3.' + env.PLATFORM_DOMAIN]);
  if (env.S3_PUBLIC_ENDPOINT) publicHosts.add(new URL(env.S3_PUBLIC_ENDPOINT).hostname);
  const sql = env.S3_MUTABLE_OBJECTS_SQL === '1';

  function web(req, { url, parts }) {
    const bucket = webHosts.get(url.hostname);
    if (!bucket || !['HEAD', 'GET'].includes(req.method)) return status(403);
    if (parts.includes('')) return status(404);
    const key = parts.join('/');
    // Caddy sends SQL pointers through the main handler. Never serve a stale shadow via an alternate URL.
    if (sql && bucket === code && (isCodePointer(key) || isReleaseBinding(key))) return status(404);
    return store.get(bucket, key, {
      head: req.method === 'HEAD', range: req.headers.range,
      ifNoneMatch: req.headers['if-none-match'], ifMatch: req.headers['if-match'],
    });
  }

  function api(req, { url, parts }, signal) {
    const [bucket, ...path] = parts;
    if (!buckets.has(bucket)) return status(403);
    const external = publicHosts.has(url.hostname);
    if (external && bucket !== projects) return status(403);
    if (external && sql && isContentPointer(path.join('/'))) return status(404);
    const request = new Request(url, {
      method: req.method, headers: req.headers, signal,
      ...(req.method === 'PUT' ? { body: Readable.toWeb(req, { strategy: { highWaterMark: 1 } }), duplex: 'half' } : {}),
    });
    return external ? store.handlePresigned(request) : store.handle(request);
  }

  return { web, api };
}

async function serve(route, req, res) {
  const signal = new AbortController();
  req.once('error', () => signal.abort());
  res.once('close', () => { if (!res.writableFinished) signal.abort(); });
  let response;
  try {
    const target = targetOf(req);
    response = target ? await route(req, target, signal.signal) : status(400);
    if (res.destroyed) return await response.body?.cancel();
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) await pipeline(Readable.fromWeb(response.body), res, { signal: signal.signal });
    else res.end();
  } catch {
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    if (res.headersSent) res.destroy();
    else if (!res.destroyed) res.writeHead(500).end();
  }
}

export async function startClusterStorage(env, { host = '0.0.0.0', apiPort = 3900, webPort = 3902 } = {}) {
  const store = await openClusterStore(env);
  const servers = [], pending = new Set();
  let closing;
  async function listen(route, port) {
    const server = http.createServer({ keepAliveTimeout: 135_000 }, (req, res) => {
      const task = serve(route, req, res);
      pending.add(task);
      task.then(() => pending.delete(task), () => pending.delete(task));
    });
    servers.push(server);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    return server.address().port;
  }

  function close() {
    return closing ??= (async () => {
      const timer = setTimeout(() => servers.forEach(server => server.closeAllConnections()), 10_000);
      try {
        await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
        await Promise.allSettled([...pending]);
      } finally {
        clearTimeout(timer);
        store.close();
      }
    })();
  }

  try {
    const routes = storageRoutes(env, store);
    return { store, close, apiPort: await listen(routes.api, apiPort), webPort: await listen(routes.web, webPort) };
  } catch (error) {
    await close();
    throw error;
  }
}
