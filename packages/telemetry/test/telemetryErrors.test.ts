import { AppError, ErrorGate } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import { ClickHouseTelemetryStore } from '../src/clickhouse';
import {
  TelemetryError,
  TelemetryIngestError,
  TelemetryQueryError,
  TelemetryStorageError,
} from '../src/errors';
import { INGEST_SECRET_HEADER, TelemetryIngestController } from '../src/ingest';
import { TelemetryNodeIngestServer, bootIngestFromEnv } from '../src/ingestNode';
import { MemoryTelemetryStore } from '../src/memory';
import { HttpTelemetryReader } from '../src/remoteSink';
import { TelemetrySchemaValidator } from '../src/schema';
import type { ITelemetryStore } from '../src/types';

describe('@mosetta/telemetry error hierarchy', () => {
  it('derives all telemetry errors from TelemetryError -> AppError with AppError.isAppError tags', () => {
    const qErr = new TelemetryQueryError('Bad syntax', 12);
    expect(qErr).toBeInstanceOf(TelemetryError);
    expect(qErr).toBeInstanceOf(AppError);
    expect(qErr.status).toBe(400);
    expect(qErr.exposure).toBe('public');
    expect(qErr.offset).toBe(12);
    expect(qErr.details).toEqual({ offset: 12 });
    expect(AppError.isAppError<TelemetryQueryError>(qErr, 'INVALID_QUERY')).toBe(true);
    expect(AppError.isAnyAppError(qErr)).toBe(true);

    const iErr = TelemetryIngestError.payloadTooLarge();
    expect(iErr).toBeInstanceOf(TelemetryError);
    expect(iErr.status).toBe(413);
    expect(iErr.exposure).toBe('public');
    expect(AppError.isAppError<TelemetryIngestError>(iErr, 'PAYLOAD_TOO_LARGE')).toBe(true);

    const sErr = TelemetryStorageError.clickhouseHttp(503, 'upstream unavailable');
    expect(sErr).toBeInstanceOf(TelemetryError);
    expect(sErr.status).toBe(502);
    expect(sErr.httpStatus).toBe(503);
    expect(sErr.exposure).toBe('internal');
    expect(sErr.retryable).toBe(true);
    expect(AppError.isAppError<TelemetryStorageError>(sErr, 'CLICKHOUSE_HTTP_ERROR')).toBe(true);

    const normalized = ErrorGate.normalize(sErr);
    expect(normalized.payload.status).toBe(502);
    expect(normalized.payload.code).toBe('CLICKHOUSE_HTTP_ERROR');
    expect(normalized.payload.message).toBe('Telemetry storage backend failed');
    expect(normalized.payload.message).not.toContain('upstream unavailable');
  });

  it('throws TelemetryIngestError on invalid schema definitions and missing env secret', async () => {
    let caught: unknown;
    try {
      TelemetrySchemaValidator.defineEvent({ name: '999', fields: {} });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TelemetryIngestError);
    expect(AppError.isAppError(caught, 'INVALID_SCHEMA')).toBe(true);

    let envCaught: unknown;
    try {
      await bootIngestFromEnv({});
    } catch (err) {
      envCaught = err;
    }
    expect(envCaught).toBeInstanceOf(TelemetryIngestError);
    expect(AppError.isAppError(envCaught, 'MISSING_SECRET')).toBe(true);
    await expect(TelemetryNodeIngestServer.bootFromEnv({})).rejects.toBeInstanceOf(TelemetryIngestError);
  });
});

describe('@mosetta/telemetry ErrorGate HTTP & storage boundaries', () => {
  it('returns safe ErrorGate JSON responses for ingest validation, query errors, rate limits, and internal store failures', async () => {
    const failingStore: ITelemetryStore = {
      writeBatch: () => Promise.resolve(),
      query: () => Promise.reject(TelemetryStorageError.clickhouseHttp(500, 'secret internal stack trace')),
      pipeline: () => Promise.reject(new TelemetryQueryError('Broken filter', 4)),
      aggregate: () => Promise.reject(new Error('raw internal failure should not leak')),
    };

    const service = new TelemetryIngestController({
      store: failingStore,
      secret: 'gate-secret',
      flushIntervalMs: 0,
      browserRateLimitPerMin: 10,
      filterBots: false,
    });

    try {
      // Internal TelemetryStorageError never leaks ClickHouse body text
      const storageRes = await service.handle(new Request('http://localhost/v1/query?projectId=p1', {
        headers: { [INGEST_SECRET_HEADER]: 'gate-secret' },
      }));
      expect(storageRes.status).toBe(502);
      const storageBody = await storageRes.json();
      expect(storageBody.error).toBe('CLICKHOUSE_HTTP_ERROR');
      expect(storageBody.message).not.toContain('secret internal stack trace');

      // TelemetryQueryError preserves 400 INVALID_QUERY wire contract with offset
      const queryRes = await service.handle(new Request('http://localhost/v1/pipeline?projectId=p1', {
        headers: { [INGEST_SECRET_HEADER]: 'gate-secret' },
      }));
      expect(queryRes.status).toBe(400);
      expect(await queryRes.json()).toEqual({
        error: { code: 'INVALID_QUERY', message: 'Broken filter', offset: 4 },
      });

      // Raw Error is normalized to 500 INTERNAL_ERROR without leaking message
      const rawRes = await service.handle(new Request('http://localhost/v1/aggregate?projectId=p1&q=count', {
        headers: { [INGEST_SECRET_HEADER]: 'gate-secret' },
      }));
      expect(rawRes.status).toBe(500);
      const rawBody = await rawRes.json();
      expect(rawBody.error).toBe('INTERNAL_ERROR');
      expect(rawBody.message).not.toContain('raw internal failure');

      // Browser invalid JSON & oversized body return 400 / 413 with CORS headers
      const badJson = await service.handle(new Request('http://localhost/v1/e', {
        method: 'POST',
        body: '{not-json',
      }));
      expect(badJson.status).toBe(400);
      expect(badJson.headers.get('access-control-allow-origin')).toBe('*');
      expect(await badJson.json()).toEqual({ error: 'INVALID_JSON' });

      const tooBig = await service.handle(new Request('http://localhost/v1/e', {
        method: 'POST',
        body: 'x'.repeat(40 * 1024),
      }));
      expect(tooBig.status).toBe(413);
      expect(await tooBig.json()).toEqual({ error: 'PAYLOAD_TOO_LARGE' });

      // OPTIONS preflight + health + 404
      const preflight = await service.handle(new Request('http://localhost/v1/e', { method: 'OPTIONS' }));
      expect(preflight.status).toBe(204);
      const health = await service.handle(new Request('http://localhost/v1/health'));
      expect(health.status).toBe(200);
      expect((await health.json()).ok).toBe(true);
      const notFound = await service.handle(new Request('http://localhost/v1/unknown'));
      expect(notFound.status).toBe(404);
    } finally {
      await service.close();
    }
  });

  it('throws TelemetryStorageError from ClickHouseTelemetryStore and translates 400/503 in HttpTelemetryReader', async () => {
    const ch = new ClickHouseTelemetryStore({
      url: 'http://clickhouse.internal:8123',
      fetchImpl: () => Promise.resolve(new Response('DB::Exception: syntax error', { status: 500 })),
    });
    let chErr: unknown;
    try {
      await ch.query({ projectId: 'p1' });
    } catch (err) {
      chErr = err;
    }
    expect(AppError.isAppError<TelemetryStorageError>(chErr, 'CLICKHOUSE_HTTP_ERROR')).toBe(true);
    expect((chErr as TelemetryStorageError).httpStatus).toBe(500);

    const readerQueryErr = new HttpTelemetryReader({
      ingestUrl: 'http://ingest.internal:9100',
      secret: 's',
      fetchImpl: () => Promise.resolve(new Response(
        JSON.stringify({ error: { code: 'INVALID_QUERY', message: 'Bad op', offset: 7 } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )),
    });
    let readerQErr: unknown;
    try {
      await readerQueryErr.query({ projectId: 'p1', q: 'bad' });
    } catch (err) {
      readerQErr = err;
    }
    expect(AppError.isAppError<TelemetryQueryError>(readerQErr, 'INVALID_QUERY')).toBe(true);
    expect((readerQErr as TelemetryQueryError).offset).toBe(7);

    const readerBackendErr = new HttpTelemetryReader({
      ingestUrl: 'http://ingest.internal:9100',
      secret: 's',
      fetchImpl: () => Promise.resolve(new Response('Service Unavailable', { status: 503 })),
    });
    let readerSErr: unknown;
    try {
      await readerBackendErr.aggregate({ projectId: 'p1', q: 'count' });
    } catch (err) {
      readerSErr = err;
    }
    expect(AppError.isAppError<TelemetryStorageError>(readerSErr, 'REMOTE_READ_ERROR')).toBe(true);
    expect((readerSErr as TelemetryStorageError).httpStatus).toBe(503);

    // Rate limit enforcement
    const rateService = new TelemetryIngestController({
      store: new MemoryTelemetryStore(100),
      secret: 's',
      flushIntervalMs: 0,
      browserRateLimitPerMin: 10,
      filterBots: false,
    });
    let got429 = false;
    for (let i = 0; i < 12; i++) {
      const r = await rateService.handle(new Request('http://localhost/v1/e', {
        method: 'POST',
        headers: { 'x-real-ip': '203.0.113.9' },
        body: '{}',
      }));
      if (r.status === 429) got429 = true;
    }
    expect(got429).toBe(true);
    await rateService.close();
  });
});
