// Node `node:http` adapter for the local dev server (request/response streaming and clean shutdown).
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Errors } from '@mosetta/core';
import { createNodeDevRuntime } from './devServerRuntime';
import type { IDevRuntimeHandle, IDevServerHandle, IDevServerOptions } from './devServerTypes';
import { DevServerConfigError } from './errors';

async function readIncomingBody(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  const merged = Buffer.concat(chunks);
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
}

async function toWebRequest(
  req: IncomingMessage,
  defaultHost: string,
  signal: AbortSignal,
): Promise<Request> {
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

function waitDrainOrClose(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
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

function writeResponseHeaders(response: Response, res: ServerResponse): void {
  res.statusCode = response.status;
  const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue;
    res.setHeader(key, value);
  }
  if (setCookies.length > 0) res.setHeader('set-cookie', setCookies);
}

async function streamWebResponseBody(
  body: ReadableStream<Uint8Array>,
  res: ServerResponse,
  shutdownSignal: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const cancelReader = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  res.once('close', cancelReader);
  shutdownSignal.addEventListener('abort', cancelReader, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || res.destroyed || res.writableEnded || shutdownSignal.aborted) break;
      if (value && value.byteLength > 0 && !res.write(value)) {
        await waitDrainOrClose(res);
      }
    }
  } catch {
    // safe: client disconnected or stream aborted during shutdown.
  } finally {
    res.off('close', cancelReader);
    shutdownSignal.removeEventListener('abort', cancelReader);
    await reader.cancel().catch(() => undefined);
    if (!res.destroyed && !res.writableEnded) res.end();
  }
}

async function writeWebResponse(
  response: Response,
  res: ServerResponse,
  shutdownSignal: AbortSignal,
): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  writeResponseHeaders(response, res);
  if (!response.body) {
    res.end();
    return;
  }
  if ((response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
    res.flushHeaders();
  }
  await streamWebResponseBody(response.body, res, shutdownSignal);
}

function handleNodeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: {
    readonly getHost: () => string;
    readonly getRuntime: () => Promise<IDevRuntimeHandle>;
    readonly shutdownSignal: AbortSignal;
    readonly log?: (line: string) => void;
  },
): void {
  const reqAbort = new AbortController();
  const onDisconnect = (): void => {
    if (!res.writableEnded) reqAbort.abort();
  };
  const onShutdown = (): void => reqAbort.abort();
  req.on('aborted', onDisconnect);
  res.on('close', onDisconnect);
  ctx.shutdownSignal.addEventListener('abort', onShutdown, { once: true });

  void (async () => {
    try {
      const activeRuntime = await ctx.getRuntime();
      const webReq = await toWebRequest(req, ctx.getHost(), reqAbort.signal);
      const response = await activeRuntime.fetch(webReq);
      await writeWebResponse(response, res, ctx.shutdownSignal);
    } catch (error) {
      const cause = Errors.toError(error);
      ctx.log?.(`[dev-server] request error: ${cause.message}`);
      if (!res.headersSent && !res.destroyed) {
        res.statusCode = 500;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end('Internal Server Error');
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } finally {
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
      ctx.shutdownSignal.removeEventListener('abort', onShutdown);
    }
  })();
}

/**
 * Starts the pure-JS Node single-port dev server (`node:http` + `node:sqlite` + `diskFetcher`).
 * Supports `port: 0` (ephemeral port) and clean `close()` without hanging SSE or SQLite handles.
 */
export async function startNodeDevServer(options: IDevServerOptions): Promise<IDevServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const shutdownController = new AbortController();

  let boundPort = options.port;
  let resolveRuntime!: (handle: IDevRuntimeHandle) => void;
  let rejectRuntime!: (error: unknown) => void;
  const runtimeReady = new Promise<IDevRuntimeHandle>((resolve, reject) => {
    resolveRuntime = resolve;
    rejectRuntime = reject;
  });
  let runtime: IDevRuntimeHandle | null = null;

  const server = http.createServer((req, res) => handleNodeRequest(req, res, {
    getHost: () => `${host}:${boundPort}`,
    getRuntime: () => (runtime ? Promise.resolve(runtime) : runtimeReady),
    shutdownSignal: shutdownController.signal,
    log: options.log,
  }));

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address === 'string') {
      throw new DevServerConfigError('PORT_BIND_FAILED', 'Failed to determine bound dev server port');
    }
    boundPort = address.port;
    const origin = `http://${host}:${boundPort}`;

    runtime = await createNodeDevRuntime({
      origin,
      providerOrigin: options.providerOrigin,
      staticDir: options.staticDir,
      buildStore: options.buildStore,
      appRoot: options.appRoot,
      contentRoot: options.contentRoot,
      providersJson: options.providersForOrigin?.(origin) ?? options.providersJson,
      contentProfile: options.contentProfile,
      sandbox: options.sandbox,
      twin: options.twin,
      loader: options.loader,
      publicFetch: options.publicFetch,
      limits: options.limits,
      onLimitViolation: options.onLimitViolation,
      log: options.log,
    });
    resolveRuntime(runtime);

    let closePromise: Promise<void> | null = null;
    const close = (): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        shutdownController.abort();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
        });
        await runtime?.close();
      })();
      return closePromise;
    };

    return { port: boundPort, origin, close };
  } catch (error) {
    rejectRuntime(error);
    void runtimeReady.catch(() => undefined);
    shutdownController.abort();
    server.close();
    await runtime?.close();
    throw error;
  }
}
