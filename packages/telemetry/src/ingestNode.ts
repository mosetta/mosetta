import http from 'node:http';
import { ErrorGate } from '@mosetta/core';
import { ClickHouseTelemetryStore } from './clickhouse';
import { TelemetryIngestError } from './errors';
import { TelemetryIngestController } from './ingest';
import type { ITelemetryIngestOptions } from './ingest';
import { MemoryTelemetryStore } from './memory';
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
  const reader = webRes.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) res.write(value);
  }
  res.end();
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
    retentionDays: envPositiveInt(env.TELEMETRY_RETENTION_DAYS, 14),
    rollupRetentionDays: envPositiveInt(env.TELEMETRY_ROLLUP_RETENTION_DAYS, 90),
  });
}

/** Node 22 HTTP server adapter hosting TelemetryIngestController over any ITelemetryStore. */
export class TelemetryNodeIngestServer {
  static async start(options: TNodeIngestServerOptions): Promise<INodeIngestServer> {
    const service = new TelemetryIngestController(options);
    const host = options.host ?? '0.0.0.0';
    const port = options.port ?? 9100;

    const server = http.createServer((req, res) => {
      void TelemetryNodeIngestServer.handleRequest(req, res, { service, port });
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
      async close() {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await service.close();
      },
    };
  }

  private static async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    ctx: { readonly service: TelemetryIngestController; readonly port: number },
  ): Promise<void> {
    const controller = new AbortController();
    req.on('close', () => controller.abort());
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
        signal: controller.signal,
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

    const instance = await TelemetryNodeIngestServer.start({
      store: createStoreFromEnv(env),
      secret,
      host: env.TELEMETRY_INGEST_HOST?.trim() || '0.0.0.0',
      port: envPositiveInt(env.TELEMETRY_INGEST_PORT ?? env.PORT, 9100),
      corsOrigin: env.TELEMETRY_CORS_ORIGIN?.trim() || '*',
      flushIntervalMs: envPositiveInt(env.TELEMETRY_FLUSH_INTERVAL_MS, 1500),
      flushBatchSize: envPositiveInt(env.TELEMETRY_FLUSH_BATCH_SIZE, 500),
      maxBufferSize: envPositiveInt(env.TELEMETRY_MAX_BUFFER_SIZE, 20_000),
    });

    const shutdown = (): void => {
      void instance.close().finally(() => process.exit(0));
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    return instance;
  }
}

/**
 * Start the Node 22 HTTP telemetry ingest server over any ITelemetryStore (ClickHouse or Memory).
 * @deprecated Use TelemetryNodeIngestServer.start(...) instead.
 */
export async function startNodeIngestServer(options: TNodeIngestServerOptions): Promise<INodeIngestServer> {
  return await TelemetryNodeIngestServer.start(options);
}

/**
 * Boot a standalone telemetry-ingest process configured from environment variables.
 * @deprecated Use TelemetryNodeIngestServer.bootFromEnv(...) instead.
 */
export async function bootIngestFromEnv(
  env: Record<string, string | undefined> = process.env,
): Promise<INodeIngestServer> {
  return await TelemetryNodeIngestServer.bootFromEnv(env);
}
