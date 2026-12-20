// Pure-Node HTTP harness for integration tests: serves any Web Fetch handler over `node:http`
// (streaming SSE/responses chunk-by-chunk with socket-close abort propagation) and boots
// `FactoryGate` + `NodeWorkerLoader` (`@mosetta/dev-runtime`) without `workerd`.
import http from 'node:http';
import { FactoryGate } from '../../../server/src/FactoryGate.ts';
import { parseStoreConnectors } from '../../../stores/src/stores.ts';
import { NodeWorkerLoader } from '../../../dev-runtime/src/dev-runtime.ts';

async function readIncomingBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const merged = Buffer.concat(chunks);
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
}

async function toWebRequest(req, defaultHost, signal) {
  const hostHeader = req.headers.host ?? defaultHost;
  const url = `http://${hostHeader}${req.url ?? '/'}`;
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const one of value) headers.append(name, one);
    } else {
      headers.set(name, value);
    }
  }
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    return new Request(url, { method, headers, signal });
  }
  const body = await readIncomingBody(req);
  const payload = body.byteLength > 0 ? new Uint8Array(body) : undefined;
  return new Request(url, { method, headers, body: payload, signal });
}

function waitDrainOrClose(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      res.off('error', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
    res.once('error', done);
  });
}

async function writeWebResponse(response, res, shutdownSignal) {
  if (res.destroyed || res.writableEnded) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  res.statusCode = response.status;
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [];
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue;
    res.setHeader(key, value);
  }
  if (setCookies.length > 0) {
    res.setHeader('set-cookie', setCookies);
  }

  if (!response.body) {
    res.end();
    return;
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    res.flushHeaders();
  }

  const reader = response.body.getReader();
  const cancelReader = () => {
    void reader.cancel().catch(() => undefined);
  };
  res.once('close', cancelReader);
  shutdownSignal.addEventListener('abort', cancelReader, { once: true });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || res.destroyed || res.writableEnded || shutdownSignal.aborted) break;
      if (value && value.byteLength > 0) {
        const ok = res.write(value);
        if (!ok) await waitDrainOrClose(res);
      }
    }
  } catch {
    // Client disconnected or stream aborted during shutdown.
  } finally {
    res.off('close', cancelReader);
    shutdownSignal.removeEventListener('abort', cancelReader);
    await reader.cancel().catch(() => undefined);
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  }
}

/**
 * Serves a Web Fetch handler `(request: Request) => Promise<Response> | Response` over `node:http`.
 * Propagates client socket disconnects via `request.signal` and streams response bodies chunk-by-chunk.
 */
export async function serveWebFetch(handler, { port = 0, host = '127.0.0.1' } = {}) {
  const shutdownController = new AbortController();
  let boundPort = port;

  const server = http.createServer((req, res) => {
    const reqAbort = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) reqAbort.abort();
    };
    const onShutdown = () => reqAbort.abort();
    req.on('aborted', onDisconnect);
    res.on('close', onDisconnect);
    shutdownController.signal.addEventListener('abort', onShutdown, { once: true });

    const cleanup = () => {
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
      shutdownController.signal.removeEventListener('abort', onShutdown);
    };

    void (async () => {
      try {
        const webReq = await toWebRequest(req, `${host}:${boundPort}`, reqAbort.signal);
        const response = await handler(webReq);
        await writeWebResponse(response, res, shutdownController.signal);
      } catch (error) {
        if (!res.headersSent && !res.destroyed) {
          res.statusCode = 500;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end(error instanceof Error ? error.message : String(error));
        } else if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
      } finally {
        cleanup();
      }
    })();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to determine bound HTTP server port');
  }
  boundPort = address.port;
  const origin = `http://${host}:${boundPort}`;

  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      shutdownController.abort();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    })();
    return closePromise;
  };

  return { server, port: boundPort, origin, close };
}

/**
 * Starts a pure-Node `FactoryGate` + `NodeWorkerLoader` HTTP runner server.
 * Disables SSRF blocking by default so tests can fetch local `127.0.0.1` providers and loopback endpoints.
 */
export async function startNodeRunnerServer({
  providerOrigin,
  providersJson,
  loader,
  limits,
  port = 0,
  host = '127.0.0.1',
} = {}) {
  const ownsLoader = !loader;
  const activeLoader = loader ?? new NodeWorkerLoader({
    limits: {
      enforceSsrf: false,
      ...limits,
    },
  });

  const env = {
    DEFAULT_PROVIDER_ORIGIN: providerOrigin,
    ...(providersJson !== undefined ? { PROVIDERS: providersJson } : {}),
    LOADER: activeLoader,
  };
  const gate = FactoryGate.fromEnv(env);

  try {
    const httpHandle = await serveWebFetch((request) => gate.fetch(request, env), { port, host });
    return {
      server: httpHandle.server,
      port: httpHandle.port,
      origin: httpHandle.origin,
      loader: activeLoader,
      async close() {
        await httpHandle.close();
        if (ownsLoader && typeof activeLoader.dispose === 'function') {
          await activeLoader.dispose();
        }
      },
    };
  } catch (error) {
    if (ownsLoader && typeof activeLoader.dispose === 'function') {
      await activeLoader.dispose();
    }
    throw error;
  }
}

/**
 * Wraps an `IWorkerLoader` so every isolate without an explicit `globalOutbound` gets
 * `{ fetch: defaultGlobalOutbound }`, routing isolate `fetch()` calls in-memory over
 * MessagePort without opening any TCP socket.
 */
export function createPortlessLoader(baseLoader, defaultGlobalOutbound) {
  const outbound = typeof defaultGlobalOutbound === 'function'
    ? { fetch: defaultGlobalOutbound }
    : defaultGlobalOutbound;
  const patchCode = (code) => (code.globalOutbound === undefined ? { ...code, globalOutbound: outbound } : code);
  const wrapped = {
    get(name, getCode) {
      return baseLoader.get(name, async () => patchCode(await getCode()));
    },
  };
  if (typeof baseLoader.load === 'function') {
    wrapped.load = (code) => baseLoader.load(patchCode(code));
  }
  if (typeof baseLoader.dispose === 'function') {
    wrapped.dispose = () => baseLoader.dispose();
  }
  return wrapped;
}

/**
 * Creates a completely portless in-memory `FactoryGate` + `NodeWorkerLoader` runner
 * (zero TCP ports: provider reads and SSR loopback fetches are routed in-memory).
 */
export async function createNodeRunner({
  providerOrigin,
  providersJson,
  providerFetch,
  origin = 'http://app.mosetta.local',
  loader,
  limits,
} = {}) {
  const normalizedOrigin = new URL(origin).origin;
  const normalizedProviderOrigin = providerOrigin ? new URL(providerOrigin).origin : null;
  const ownsLoader = !loader;
  const baseLoader = loader ?? new NodeWorkerLoader({
    limits: {
      enforceSsrf: false,
      ...limits,
    },
  });

  const toRequest = (input, init) => (
    input instanceof Request
      ? (init ? new Request(input, init) : input)
      : new Request(new URL(String(input), normalizedOrigin), init)
  );

  let runnerFetch = null;
  const inMemoryFetch = async (input, init) => {
    const req = toRequest(input, init);
    const reqOrigin = new URL(req.url).origin;
    if (providerFetch && normalizedProviderOrigin && reqOrigin === normalizedProviderOrigin) {
      return providerFetch(req);
    }
    if (reqOrigin === normalizedOrigin && runnerFetch) {
      return runnerFetch(req);
    }
    return globalThis.fetch(req);
  };

  const wrappedLoader = createPortlessLoader(baseLoader, inMemoryFetch);

  let explicitRegistry = null;
  if (providersJson) {
    try {
      const parsed = parseStoreConnectors(JSON.parse(providersJson));
      if (parsed.length > 0) explicitRegistry = parsed;
    } catch {
      // Malformed PROVIDERS JSON — fall back to single-origin derivation like FactoryGate.fromEnv.
    }
  }

  const env = {
    DEFAULT_PROVIDER_ORIGIN: providerOrigin,
    ...(providersJson !== undefined ? { PROVIDERS: providersJson } : {}),
    LOADER: wrappedLoader,
  };
  const gate = new FactoryGate(wrappedLoader, providerOrigin ?? '', inMemoryFetch, explicitRegistry);
  runnerFetch = (input, init) => gate.fetch(toRequest(input, init), env);

  return {
    origin: normalizedOrigin,
    loader: wrappedLoader,
    fetch: runnerFetch,
    async close() {
      if (ownsLoader && typeof baseLoader.dispose === 'function') {
        await baseLoader.dispose();
      }
    },
  };
}
