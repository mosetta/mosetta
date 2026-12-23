import { requestWindow } from './request-window.mjs';
import { installProfile } from './host-profile.mjs';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { startEmbeddedSql } from './embedded-sql.mjs';
import { startClusterStorage } from './cluster-storage.mjs';
import { startEmbeddedTelemetry } from './telemetry.mjs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createVpsHostHandler } from '../../../packages/vps/src/vpsHostHandler.ts';
import { isolateLimitsFor, isPublishedProjectWorker, shouldIsolateStream } from '../../../packages/vps/src/isolatePolicy.ts';
import { workerdOptions } from './worker-command.mjs';

const hopByHop = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
];

function endToEnd(input) {
  const headers = new Headers(input);
  const connection = headers.get('connection');
  for (const name of hopByHop) headers.delete(name);
  for (const name of connection?.split(',') ?? []) {
    if (name.trim()) headers.delete(name.trim());
  }
  return headers;
}

function webRequest(req, signal) {
  const host = req.headers.host;
  if (!host || /[\s\\/?#@]/.test(host) || !req.url.startsWith('/')) throw new Error('Invalid request target');
  const headers = endToEnd(req.headers);
  const hasBody = req.method !== 'HEAD' && req.method !== 'GET'
    && (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0);
  return new Request('http://' + host + req.url, {
    method: req.method, headers, signal,
    ...(hasBody ? { body: Readable.toWeb(req, { strategy: { highWaterMark: 1 } }), duplex: 'half' } : {}),
  });
}

function fail(res, status) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  for (const name of res.getHeaderNames()) res.removeHeader(name);
  res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' });
  res.end(status === 400 ? 'Bad Request' : 'Internal Server Error');
}

async function serveRequest(handler, req, res, schedule) {
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  req.once('error', disconnect);
  res.once('close', () => { if (!res.writableFinished) disconnect(); });
  let request;
  try {
    request = webRequest(req, controller.signal);
  } catch {
    return fail(res, 400);
  }
  let response;
  try {
    let waited;
    response = schedule
      ? await schedule(request, handler, ms => { waited = Math.round(ms); })
      : await handler(request);
    if (controller.signal.aborted || res.destroyed) {
      await response.body?.cancel();
      return;
    }
    const headers = endToEnd(response.headers);
    for (const [name, value] of headers) {
      if (name !== 'set-cookie') res.setHeader(name, value);
    }
    if (waited !== undefined) res.appendHeader('server-timing', 'vpsQueue;dur=' + waited);
    const cookies = headers.getSetCookie();
    if (cookies.length) res.setHeader('set-cookie', cookies);
    res.statusCode = response.status;
    if (req.method === 'HEAD' || !response.body) {
      res.end();
      await response.body?.cancel();
      return;
    }
    if (headers.get('content-type')?.startsWith('text/event-stream')) res.flushHeaders();
    // A pending async iterator read can outlive a disconnected SSE client. Destroying
    // the Node adapter cancels the Web reader even while no new chunks are arriving.
    await pipeline(Readable.fromWeb(response.body), res, { signal: controller.signal });
  } catch {
    fail(res, 500);
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
  }
}

export async function startWorkerdHost(env, loader, {
  port = 9000, clusterPort = 9091, publicFetch, createHandler = createVpsHostHandler, drainMs = 10_000,
} = {}) {
  let schedule;
  const previousFetch = globalThis.fetch;
  const pending = new Set();
  const waitUntil = work => {
    const task = Promise.resolve(work);
    pending.add(task);
    task.then(() => pending.delete(task), () => {
      pending.delete(task);
      console.error('Background work failed');
    });
  };
  let handler, storage, collector, cluster, database;
  const bind = env.MOSETTA_WORKER_BIND === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
  // Let Caddy (2-minute idle pool) retire sockets first. A POST on a stale
  // upstream connection can fail with EOF and cannot safely be replayed.
  const server = createServer({ keepAliveTimeout: 135_000 }, (req, res) => {
    waitUntil(serveRequest(handler, req, res, schedule));
  });
  let stopping;
  function close() {
    return stopping ??= (async () => {
      // End persistent peer subscriptions before draining regular application responses.
      if (cluster?.listening) {
        cluster.close();
        cluster.closeAllConnections();
      }
      const drained = async () => {
        if (server.listening) await new Promise(resolve => server.close(resolve));
        while (pending.size) await Promise.allSettled([...pending]);
      };
      let timer;
      try {
        await Promise.race([drained(), new Promise(resolve => {
          timer = setTimeout(() => { server.closeAllConnections(); resolve(); }, drainMs);
        })]);
      } finally {
        clearTimeout(timer);
        if (handler) globalThis.fetch = previousFetch;
        try {
          await collector?.close();
        } finally {
          try {
            if (handler) await handler.dispose();
            else await loader.dispose();
          } finally {
            try { await storage?.close(); } finally { await database?.close(); }
          }
        }
      }
    })();
  }
  try {
    schedule = requestWindow(env);
    if (env.MOSETTA_STORAGE_ROOT) {
      // Refuse to silently initialize a missing or unverified production volume.
      const ready = ['.sealed.json', '.objects.sqlite'].every(name => {
        const file = lstatSync(join(env.MOSETTA_STORAGE_ROOT, name), { throwIfNoEntry: false });
        return file?.isFile() && file.size > 0;
      });
      if (env.MOSETTA_CLUSTER_ROLE !== 'primary' || !ready) {
        throw Error('A sealed primary storage volume is required');
      }
      storage = await startClusterStorage(env, { host: bind });
    }
    if (env.MOSETTA_SQL_DIR !== undefined) {
      database = await startEmbeddedSql(env);
      env = database.env;
    }
    await loader.ready();
    handler = createHandler(env, { ...(database ? { embeddedSql: database.sql } : {}), loader, publicFetch, fetchImpl: previousFetch.bind(globalThis), waitUntil });
    collector = await startEmbeddedTelemetry(env, loader);
    if (env.MOSETTA_CLUSTER_ROLE === 'primary') {
      cluster = createServer({ requestTimeout: 15_000 }, (req, res) => {
        waitUntil(serveRequest(handler.clusterFetch, req, res));
      });
      cluster.listen(clusterPort, bind);
      await once(cluster, 'listening');
    }
    // Install only after the trusted loopback has captured the original network transport.
    globalThis.fetch = handler.internalFetch;
    server.listen(port, bind);
    await once(server, 'listening');
    return { server, cluster, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// Explicit operator ceilings also apply to trusted publishers and long-running assistants.
export function workerPolicy(options, env = {}) {
  const projectCopies = env.MOSETTA_WORKERD_PROJECT_COPIES === '1';
  return (site, name, request) => {
    const limits = isolateLimitsFor(name, options.timeoutMs ?? 60_000);
    // Only the immutable, trusted editor bundle can share copies across projects.
    // All project-specific state is supplied through invocation-scoped bindings.
    if (/^sys:@mosetta\/editor@\d+\.\d+\.\d+:[A-Za-z0-9_-]{22}$/.test(name)) return { warmOverlap: true };
    if (!limits.cpuTimeHardLimitMs) {
      return projectCopies && isPublishedProjectWorker(site, name) ? { warmOverlap: true } : {};
    }
    return {
      group: 'trusted',
      cpuMs: Math.min(options.cpuMs ?? Infinity, limits.cpuTimeHardLimitMs),
      timeoutMs: Math.min(options.timeoutMs ?? Infinity, limits.workerTimeoutMs),
      fresh: shouldIsolateStream(name, request),
    };
  };
}

async function main() {
  const options = workerdOptions(process.env);
  const { WorkerdLoader } = await import('@mosetta/node-host');
  const loader = new WorkerdLoader({ maxSubrequests: 50, ...options, policy: workerPolicy(options, process.env) });
  const starting = startWorkerdHost(process.env, loader);
  let stopProfile;
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), process.env.MOSETTA_SQL_DIR ? 55_000 : 30_000).unref();
    try {
      const host = await starting;
      stopProfile?.();
      await host.close();
      process.exit(0);
    } catch {
      console.error('Workerd host shutdown failed');
      process.exit(1);
    }
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await starting;
  if (!stopping) {
    try {
      const observeMs = process.env.MOSETTA_VPS_LOCAL_PROFILE === 'queues' ? 260_000 : 110_000;
      stopProfile = installProfile(process.env, loader, { observeMs });
    } catch {
      console.error('Local host diagnostics unavailable');
    }
  }
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Workerd host startup failed');
    process.exit(1);
  });
}
