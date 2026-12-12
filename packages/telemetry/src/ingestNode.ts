import http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { ErrorGate } from '@mosetta/core/internal';
import { ClickHouseTelemetryStore } from './clickhouse';
import { TelemetryIngestError, TelemetryStorageError } from './errors';
import { TelemetryIngestController } from './ingest';
import type { ITelemetryIngestOptions } from './ingest';
import { MemoryTelemetryStore } from './memory';
import { TELEMETRY_QUERY_RETENTION } from './queryRetention';
import type { ITelemetryStore } from './types';

export interface INodeIngestServer {
  readonly server: http.Server;
  readonly service: TelemetryIngestController;
  readonly port: number;
  close(): Promise<void>;
}

export type TNodeIngestServerOptions = ITelemetryIngestOptions & {
  readonly host?: string;
  readonly port?: number;
  readonly shutdownTimeoutMs?: number;
};

const MAX_NODE_BODY_BYTES = 600 * 1024;

async function readIncomingBody(req: http.IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) throw TelemetryIngestError.payloadTooLarge();
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function buildWebHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }
  return headers;
}

async function writeWebResponse(webRes: Response, res: http.ServerResponse): Promise<void> {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (!webRes.body) {
    res.end();
    return;
  }
  await pipeline(Readable.fromWeb(webRes.body as NodeReadableStream<Uint8Array>), res);
}

function envPositiveInt(value: string | undefined, fallback: number): number {
  return Number(value ?? String(fallback)) || fallback;
}

function createStoreFromEnv(env: Record<string, string | undefined>): ITelemetryStore {
  const chUrl = env.CLICKHOUSE_URL?.trim();
  if (!chUrl) {
    return new MemoryTelemetryStore(envPositiveInt(env.TELEMETRY_MEMORY_MAX, 50_000));
  }
  return new ClickHouseTelemetryStore({
    url: chUrl,
    database: env.CLICKHOUSE_DATABASE?.trim() || 'default',
    username: env.CLICKHOUSE_USER?.trim() || undefined,
    password: env.CLICKHOUSE_PASSWORD?.trim() || undefined,
    retentionDays: envPositiveInt(env.TELEMETRY_RETENTION_DAYS, TELEMETRY_QUERY_RETENTION.rawDays),
    rollupRetentionDays: envPositiveInt(env.TELEMETRY_ROLLUP_RETENTION_DAYS, TELEMETRY_QUERY_RETENTION.rollupDays),
  });
}

/** Node 22 HTTP server adapter hosting TelemetryIngestController over any ITelemetryStore. */
export class TelemetryNodeIngestServer {
  static async start(options: TNodeIngestServerOptions): Promise<INodeIngestServer> {
    const service = new TelemetryIngestController(options);
    const host = options.host ?? '0.0.0.0';
    const port = options.port ?? 9100;

    const stop = new AbortController();
    let closing: Promise<void> | undefined;
    const server = http.createServer((req, res) => {
      void TelemetryNodeIngestServer.handleRequest(req, res, { service, port, stop: stop.signal });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    return {
      server,
      service,
      port: actualPort,
      close() {
        if (closing) return closing;
        const disconnected = new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
        stop.abort();
        const finished = disconnected.then(() => service.close());
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            server.closeAllConnections();
            reject(new TelemetryStorageError('Timed out draining telemetry at shutdown'));
          }, options.shutdownTimeoutMs ?? 10_000);
        });
        closing = Promise.race([finished, timeout]).finally(() => clearTimeout(timer));
        return closing;
      },
    };
  }

  private static async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    ctx: { readonly service: TelemetryIngestController; readonly port: number; readonly stop: AbortSignal },
  ): Promise<void> {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const method = req.method ?? 'GET';
      const origin = `http://${req.headers.host ?? `127.0.0.1:${ctx.port}`}`;
      const url = new URL(req.url ?? '/', origin);
      const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
      const body = hasBody ? await readIncomingBody(req, MAX_NODE_BODY_BYTES) : undefined;
      const webReq = new Request(url, {
        method,
        headers: buildWebHeaders(req.headers),
        ...(body ? { body: body as BodyInit } : {}),
        signal: AbortSignal.any([controller.signal, ctx.stop]),
      });
      const webRes = await ctx.service.handle(webReq);
      await writeWebResponse(webRes, res);
    } catch (err) {
      const normalized = ErrorGate.normalize(err);
      if (!res.headersSent) {
        res.statusCode = normalized.payload.status;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: normalized.payload.code }));
      } else {
        res.end();
      }
    }
  }

  static async bootFromEnv(env: Record<string, string | undefined> = process.env): Promise<INodeIngestServer> {
    const secret = env.TELEMETRY_INGEST_SECRET?.trim() ?? '';
    if (!secret) throw TelemetryIngestError.missingSecret();

    const store = createStoreFromEnv(env);
    if (store instanceof ClickHouseTelemetryStore) await store.migrate();
    const instance = await TelemetryNodeIngestServer.start({
      store,
      secret,
      host: env.TELEMETRY_INGEST_HOST?.trim() || '0.0.0.0',
      port: envPositiveInt(env.TELEMETRY_INGEST_PORT ?? env.PORT, 9100),
      corsOrigin: env.TELEMETRY_CORS_ORIGIN?.trim() || '*',
      flushIntervalMs: envPositiveInt(env.TELEMETRY_FLUSH_INTERVAL_MS, 1500),
      flushBatchSize: envPositiveInt(env.TELEMETRY_FLUSH_BATCH_SIZE, 500),
      maxBufferSize: envPositiveInt(env.TELEMETRY_MAX_BUFFER_SIZE, 20_000),
      symbolicateEndpointUrl: env.SYMBOLICATE_ENDPOINT_URL?.trim() || undefined,
      symbolicateSecret: env.SYMBOLICATE_SECRET?.trim() || undefined,
      symbolicateIntervalMs: envPositiveInt(env.SYMBOLICATE_INTERVAL_MS, 60_000),
      symbolicateBatchThreshold: envPositiveInt(env.SYMBOLICATE_BATCH_THRESHOLD, 20),
    });

    const shutdown = (): void => {
      void instance.close().then(() => process.exit(0), (error: unknown) => {
        console.error('[mosetta telemetry-ingest] shutdown failed', error);
        process.exit(1);
      });
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    return instance;
  }
}
