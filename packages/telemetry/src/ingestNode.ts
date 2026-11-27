import http from 'node:http';
import { ClickHouseTelemetryStore } from './clickhouse';
import { TelemetryIngestService } from './ingest';
import type { ITelemetryIngestOptions } from './ingest';
import { MemoryTelemetryStore } from './memory';
import type { ITelemetryStore } from './types';

export interface INodeIngestServer {
  readonly server: http.Server;
  readonly service: TelemetryIngestService;
  readonly port: number;
  close(): Promise<void>;
}

async function readIncomingBody(req: http.IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) throw new Error('BODY_TOO_LARGE');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** Start the Node 22 HTTP telemetry ingest server over any ITelemetryStore (ClickHouse or Memory). */
export async function startNodeIngestServer(
  options: ITelemetryIngestOptions & { readonly host?: string; readonly port?: number },
): Promise<INodeIngestServer> {
  const service = new TelemetryIngestService(options);
  const host = options.host ?? '0.0.0.0';
  const port = options.port ?? 9100;

  const server = http.createServer((req, res) => {
    void (async () => {
      const controller = new AbortController();
      req.on('close', () => controller.abort());
      try {
        const method = req.method ?? 'GET';
        const origin = `http://${req.headers.host ?? `127.0.0.1:${port}`}`;
        const url = new URL(req.url ?? '/', origin);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else {
            headers.set(k, v);
          }
        }
        const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
        const body = hasBody ? await readIncomingBody(req, 600 * 1024) : undefined;
        const webReq = new Request(url, {
          method,
          headers,
          ...(body ? { body: body as BodyInit } : {}),
          signal: controller.signal,
        });
        const webRes = await service.handle(webReq);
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
      } catch (err) {
        if (!res.headersSent) {
          const status = err instanceof Error && err.message === 'BODY_TOO_LARGE' ? 413 : 500;
          res.statusCode = status;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ error: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR' }));
        } else {
          res.end();
        }
      }
    })();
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

/** Boot a standalone telemetry-ingest process configured from environment variables. */
export async function bootIngestFromEnv(env: Record<string, string | undefined> = process.env): Promise<INodeIngestServer> {
  const secret = env.TELEMETRY_INGEST_SECRET?.trim() ?? '';
  if (!secret) throw new Error('TELEMETRY_INGEST_SECRET is required');
  const chUrl = env.CLICKHOUSE_URL?.trim();
  const store: ITelemetryStore = chUrl
    ? new ClickHouseTelemetryStore({
      url: chUrl,
      database: env.CLICKHOUSE_DATABASE?.trim() || 'default',
      username: env.CLICKHOUSE_USER?.trim() || undefined,
      password: env.CLICKHOUSE_PASSWORD?.trim() || undefined,
      retentionDays: Number(env.TELEMETRY_RETENTION_DAYS ?? '14') || 14,
      rollupRetentionDays: Number(env.TELEMETRY_ROLLUP_RETENTION_DAYS ?? '90') || 90,
    })
    : new MemoryTelemetryStore(Number(env.TELEMETRY_MEMORY_MAX ?? '50000') || 50_000);

  const port = Number(env.TELEMETRY_INGEST_PORT ?? env.PORT ?? '9100') || 9100;
  const host = env.TELEMETRY_INGEST_HOST?.trim() || '0.0.0.0';
  const instance = await startNodeIngestServer({
    store,
    secret,
    host,
    port,
    corsOrigin: env.TELEMETRY_CORS_ORIGIN?.trim() || '*',
    flushIntervalMs: Number(env.TELEMETRY_FLUSH_INTERVAL_MS ?? '1500') || 1500,
    flushBatchSize: Number(env.TELEMETRY_FLUSH_BATCH_SIZE ?? '500') || 500,
    maxBufferSize: Number(env.TELEMETRY_MAX_BUFFER_SIZE ?? '20000') || 20_000,
  });

  const shutdown = (): void => {
    void instance.close().finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return instance;
}
