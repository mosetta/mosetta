import { describe, expect, it, vi } from 'vitest';
import { ClickHouseTelemetryStore } from '../src/clickhouseStore';
import { INGEST_SECRET_HEADER, TelemetryIngestController } from '../src/ingest';
import { filterSymbolicatedRecords, TelemetrySymbolicationWorker } from '../src/ingestSymbolicator';
import { MemoryTelemetryStore } from '../src/memory';
import { HttpTelemetryReader } from '../src/remoteSink';
import { StackFrameParser } from '../src/symbolicateParser';
import type { ISymbolicatedStackRecord } from '../src/types';

function makeRecord(overrides: Partial<ISymbolicatedStackRecord> = {}): ISymbolicatedStackRecord {
  return {
    projectId: 'proj_1',
    stackHash: '123456789',
    tileBrand: '@acme/shop',
    tileName: 'checkout',
    tileVersion: '1.0.0',
    tileSide: 'component',
    resolvedStack: 'Error: boom\n    at pay (src/pay.ts:10:4)',
    topFile: 'src/pay.ts',
    topLine: 10,
    topCol: 4,
    topFunction: 'pay',
    status: 'ok',
    symbolicatedAt: '2026-12-10T12:00:00.000Z',
    ...overrides,
  };
}

describe('ClickHouse, IngestController, and HttpTelemetryReader symbolication paths', () => {
  it('ClickHouseTelemetryStore writes, reads joined symbolicated stacks, and lists unsymbolicated stacks', async () => {
    const queries: string[] = [];
    const fetchImpl: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const sqlParam = new URL(url).searchParams.get('query') ?? '';
      const body = typeof init?.body === 'string' ? init.body : '';
      const full = `${sqlParam}\n${body}`;
      queries.push(full);
      if (full.includes('LEFT ANTI JOIN')) {
        return Promise.resolve(new Response(JSON.stringify({
          project_id: 'proj_1',
          stack_hash: '999',
          tile_brand: '@acme/shop',
          tile_name: 'checkout',
          tile_version: '1.0.0',
          tile_side: 'component',
          raw_stack: 'Error: x\n    at a (file:///opt/app.js:1:1)',
        }), { status: 200 }));
      }
      if (full.includes('FROM telemetry_symbolicated_stacks FINAL')) {
        return Promise.resolve(new Response(JSON.stringify({
          stack_hash: '123456789',
          resolved_stack: 'Error: boom\n    at pay (src/pay.ts:10:4)',
          top_file: 'src/pay.ts',
          top_line: 10,
          top_col: 4,
          top_function: 'pay',
          status: 'ok',
          symbolicated_at: '2026-12-10 12:00:01.000',
        }), { status: 200 }));
      }
      if (full.includes('SELECT ts, project_id,')) {
        return Promise.resolve(new Response(JSON.stringify({
          ts: '2026-12-10 12:00:00.000',
          project_id: 'proj_1',
          trace_id: 'tr-1',
          span_id: 'sp-1',
          parent_span_id: '',
          visitor_hash: '',
          kind: 'error',
          level: 'error',
          name: 'action.error',
          stage: 'action',
          host: 'shop.test',
          route: '/',
          page_id: 'home',
          path: '/',
          tile_brand: '@acme/shop',
          tile_name: 'checkout',
          tile_version: '1.0.0',
          tile_side: 'component',
          node_id: '',
          status_code: 500,
          duration_ms: 12,
          error_fingerprint: 'fp1',
          message: 'boom',
          attrs_str: { stack: 'Error: boom\n    at a (https://code.test/@acme/shop@1.0.0/checkout/component.js:1:1)' },
          attrs_num: {},
          stack_hash: '123456789',
        }), { status: 200 }));
      }
      if (full.includes('count() AS c')) {
        return Promise.resolve(new Response(JSON.stringify({ c: '1' }), { status: 200 }));
      }
      return Promise.resolve(new Response('', { status: 200 }));
    };

    const store = new ClickHouseTelemetryStore({
      url: 'http://clickhouse.test:8123',
      gzip: false,
      fetchImpl,
    });
    await store.writeSymbolicatedStacks([]);
    await store.writeSymbolicatedStacks([makeRecord()]);
    const queried = await store.query({ projectId: 'proj_1', limit: 10 });
    expect(queried.events).toHaveLength(1);
    expect(queried.events[0].stackHash).toBe('123456789');
    expect(queried.events[0].symbolicated?.topFile).toBe('src/pay.ts');

    const unsym = await store.listUnsymbolicatedStacks(10);
    expect(unsym).toHaveLength(1);
    expect(unsym[0].stackHash).toBe('999');
    expect(queries.some((q) => q.includes('INSERT INTO telemetry_symbolicated_stacks'))).toBe(true);
  });

  it('IngestController /v1/symbolicated and HttpTelemetryReader.putSymbolicated persist records and observeEvents triggers worker', async () => {
    const store = new MemoryTelemetryStore();
    const symFetch = vi.fn(() => Promise.resolve(Response.json({ results: [] }, { status: 200 })));
    const controller = new TelemetryIngestController({
      store,
      secret: 'test-secret-0123456789abcdef',
      flushIntervalMs: 0,
      symbolicateEndpointUrl: 'https://api.test/v1/internal/symbolicate',
      symbolicateSecret: 'sym-secret-0123456789abcdef',
      symbolicateIntervalMs: 0,
      symbolicateBatchThreshold: 1,
      fetchImpl: symFetch,
    });

    const reader = new HttpTelemetryReader({
      ingestUrl: 'http://ingest.test:9100',
      secret: 'test-secret-0123456789abcdef',
      fetchImpl: (input, init) => controller.handle(new Request(input, init)),
    });
    await reader.putSymbolicated([]);
    await reader.putSymbolicated([makeRecord()]);

    // Unauthorized request to /v1/symbolicated -> 401
    const unauth = await controller.handle(new Request('http://ingest.test:9100/v1/symbolicated', {
      method: 'POST',
      headers: { [INGEST_SECRET_HEADER]: 'wrong' },
      body: JSON.stringify({ records: [] }),
    }));
    expect(unauth.status).toBe(401);

    // Invalid JSON -> 400
    const badJson = await controller.handle(new Request('http://ingest.test:9100/v1/symbolicated', {
      method: 'POST',
      headers: { [INGEST_SECRET_HEADER]: 'test-secret-0123456789abcdef' },
      body: '{not-json',
    }));
    expect(badJson.status).toBe(400);

    // Server ingest observes error stacks and triggers background worker
    const serverRes = await controller.handle(new Request('http://ingest.test:9100/v1/server', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [INGEST_SECRET_HEADER]: 'test-secret-0123456789abcdef',
      },
      body: JSON.stringify({
        events: [{
          ts: '2026-12-10T12:00:00.000Z',
          projectId: 'proj_1',
          traceId: 'tr-observe',
          spanId: 'sp-1',
          parentSpanId: '',
          visitorHash: '',
          kind: 'error',
          level: 'error',
          name: 'action.error',
          stage: 'action',
          host: 'shop.test',
          route: '/',
          pageId: '',
          path: '/',
          tileBrand: '@acme/shop',
          tileName: 'checkout',
          tileVersion: '1.0.0',
          tileSide: 'server',
          nodeId: '',
          statusCode: 500,
          durationMs: 1,
          errorFingerprint: '',
          message: 'fail',
          attrs: { stack: 'Error: fail\n    at x (index.mjs:1:1)' },
        }],
      }),
    }));
    expect(serverRes.status).toBe(202);
    await controller.close();
  });

  it('covers filterSymbolicatedRecords, worker failure resilience, and Gecko/file stack frame parsing', async () => {
    expect(filterSymbolicatedRecords(null)).toEqual([]);
    expect(filterSymbolicatedRecords([{ projectId: 'p', stackHash: '1' }, { bad: true }])).toHaveLength(1);

    const store = new MemoryTelemetryStore();
    const worker = new TelemetrySymbolicationWorker({
      store,
      endpointUrl: 'https://api.test/v1/internal/symbolicate',
      secret: 's'.repeat(32),
      intervalMs: 60_000,
      batchThreshold: 1,
      fetchImpl: () => Promise.reject(new Error('network down')),
    });
    worker.observeEvents([{
      ts: '2026-12-10T12:00:00.000Z',
      projectId: 'proj_1',
      traceId: 'tr-1',
      spanId: 'sp-1',
      parentSpanId: '',
      visitorHash: '',
      kind: 'error',
      level: 'error',
      name: 'action.error',
      stage: 'action',
      host: 'h',
      route: '/',
      pageId: '',
      path: '/',
      tileBrand: '@acme/shop',
      tileName: 'checkout',
      tileVersion: '1.0.0',
      tileSide: 'server',
      nodeId: '',
      statusCode: 500,
      durationMs: 0,
      errorFingerprint: '',
      message: 'm',
      attrs: { stack: 'Error: m\n    at fn (index.mjs:1:2)' },
    }]);
    expect(await worker.runOnce()).toBe(0);
    worker.close();

    // Gecko & file:// frames
    const gecko = StackFrameParser.parseLine('doWork@https://code.test/projects/p1/public/@acme/shop@1.0.0/c/component.js?v=1:2:15');
    expect(gecko?.fn).toBe('doWork');
    expect(StackFrameParser.resolveMapKey(gecko!.source)).toBe('@acme/shop@1.0.0/c/component.js.map');
    const bare = StackFrameParser.parseLine('    at file:///private/@acme/shop@1.0.0/c/server.mjs:3:4');
    expect(StackFrameParser.resolveMapKey(bare!.source)).toBe('@acme/shop@1.0.0/c/server.mjs.map');
    expect(StackFrameParser.resolveMapKey('entry.mjs', {
      tileBrand: '@acme/shop',
      tileName: 'c',
      tileVersion: '1.0.0',
      tileSide: 'ssr',
    })).toBe('@acme/shop@1.0.0/c/ssr.mjs.map');
  });
});
