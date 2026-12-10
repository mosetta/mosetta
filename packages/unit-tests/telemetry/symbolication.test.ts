import { describe, expect, it, vi } from 'vitest';
import type { IStoreConnector } from '../../stores/src/stores';
import type { ISymbolicatedStackRecord, ITelemetryEvent } from '@mosetta/telemetry';
import { ClickHouseSqlBuilder } from '../../telemetry/src/clickhouseSql';
import { SYMBOLICATE_SECRET_HEADER, TelemetrySymbolicationWorker } from '../../telemetry/src/ingestSymbolicator';
import { MemoryTelemetryStore } from '../../telemetry/src/memory';
import { computeStackHash, SourceMapSymbolicator } from '../../telemetry/src/symbolicate';
import { handleInternalSymbolicate, symbolicateEventsOnRead } from '../../host-platform/src/host/hostSymbolication';

// Valid Source Map v3 mapping generated line 1 col 0 -> src/checkout.ts line 3 col 4 ("chargeCard")
const SAMPLE_SOURCE = [
  'export function prepare() {',
  '  return 1;',
  '}',
  'export function chargeCard(amount: number) {',
  '  if (amount <= 0) throw new Error("invalid amount");',
  '  return amount;',
  '}',
].join('\n');

const SAMPLE_MAP = JSON.stringify({
  version: 3,
  file: 'component.js',
  sources: ['src/checkout.ts'],
  sourcesContent: [SAMPLE_SOURCE],
  names: ['chargeCard'],
  mappings: 'AAIA,IAAMA',
});

const SAMPLE_STACK = [
  'Error: invalid amount',
  '    at e (https://code.mosetta.link/projects/shop/@acme/shop@1.0.0/checkout/component.js:1:1)',
].join('\n');

function makeErrorEvent(projectId = 'proj_shop'): ITelemetryEvent {
  return {
    ts: new Date().toISOString(),
    projectId,
    traceId: '01950000-0000-7000-8000-000000000099',
    visitorHash: '',
    kind: 'error',
    level: 'error',
    name: 'client.error',
    stage: 'client',
    host: 'shop.mosetta.link',
    route: '/checkout',
    pageId: 'checkout',
    path: '/checkout',
    tileBrand: '@acme/shop',
    tileName: 'checkout',
    tileVersion: '1.0.0',
    tileSide: 'component',
    nodeId: 'n1',
    statusCode: 500,
    durationMs: 12,
    errorFingerprint: 'fp1',
    message: 'invalid amount',
    attrs: { stack: SAMPLE_STACK },
  };
}

describe('PM-0037 hybrid source map symbolication', () => {
  it('ClickHouse migrations include stack_hash and ReplacingMergeTree telemetry_symbolicated_stacks without sourcesContent', () => {
    const ddl = ClickHouseSqlBuilder.migrations({ retentionDays: 14 }).join('\n');
    expect(ddl).toContain('stack_hash');
    expect(ddl).toContain('cityHash64');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS telemetry_symbolicated_stacks');
    expect(ddl).toContain('ReplacingMergeTree(symbolicated_at)');
    expect(ddl).toContain('ORDER BY (project_id, stack_hash)');
    expect(ddl).toContain('TTL toDateTime(symbolicated_at) + INTERVAL 14 DAY DELETE');
    expect(ddl).not.toContain('sourcesContent');
    expect(ddl).not.toContain('sources_content');
  });

  it('SourceMapSymbolicator resolves frames, caches .map in LRU, gates sourceContext, and degrades safely on missing/invalid maps', async () => {
    const readMap = vi.fn((key: string) => Promise.resolve(
      key === '@acme/shop@1.0.0/checkout/component.js.map' ? SAMPLE_MAP : null,
    ));
    const sym = new SourceMapSymbolicator({ readMap });

    const withoutCtx = await sym.symbolicate({
      rawStack: SAMPLE_STACK,
      stackHash: '12345',
      includeSourceContext: false,
    });
    expect(withoutCtx.status).toBe('ok');
    expect(withoutCtx.topFile).toBe('src/checkout.ts');
    expect(withoutCtx.topLine).toBe(5);
    expect(withoutCtx.resolvedStack).toContain('src/checkout.ts:5:');
    expect(withoutCtx.sourceContext).toBeUndefined();
    expect(readMap).toHaveBeenCalledTimes(1);

    const withCtx = await sym.symbolicate({
      rawStack: SAMPLE_STACK,
      stackHash: '12345',
      includeSourceContext: true,
    });
    expect(readMap).toHaveBeenCalledTimes(1); // LRU hit
    expect(withCtx.sourceContext).toBeDefined();
    expect(withCtx.sourceContext!.length).toBeGreaterThanOrEqual(3);
    expect(withCtx.sourceContext!.length).toBeLessThanOrEqual(5);
    expect(withCtx.sourceContext!.some((l) => l.highlight && l.line === 5 && l.text.includes('invalid amount'))).toBe(true);

    // Missing map degrades safely
    const missing = await sym.symbolicate({
      rawStack: 'Error: x\n    at a (https://code.mosetta.link/projects/shop/@acme/other@1.0.0/x/component.js:1:1)',
      stackHash: '999',
      includeSourceContext: true,
    });
    expect(missing.status).toBe('missing_map');
    expect(missing.resolvedStack).toContain('@acme/other@1.0.0/x/component.js:1:1');
    expect(missing.sourceContext).toBeUndefined();

    // Corrupted map degrades safely
    const corruptSym = new SourceMapSymbolicator({ readMap: () => Promise.resolve('{not valid json') });
    const invalid = await corruptSym.symbolicate({ rawStack: SAMPLE_STACK, stackHash: '888', includeSourceContext: true });
    expect(invalid.status).toBe('invalid_map');
    expect(invalid.resolvedStack).toBe(SAMPLE_STACK);
    expect(invalid.sourceContext).toBeUndefined();
  });

  it('on-read symbolication writes through without sourcesContent and strictly enforces code-read permission', async () => {
    const privateStore: IStoreConnector = {
      name: 'shop-private',
      store: 'private-code',
      intent: 'read',
      connector: { transport: 'web', url: 'https://private.test/projects/shop/' },
    };
    const fetchImpl: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('@acme/shop@1.0.0/checkout/component.js.map')) {
        return Promise.resolve(new Response(SAMPLE_MAP, { status: 200 }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };
    const written: ISymbolicatedStackRecord[] = [];
    const reader = {
      query: vi.fn(),
      pipeline: vi.fn(),
      aggregate: vi.fn(),
      putSymbolicated: vi.fn((recs: readonly ISymbolicatedStackRecord[]) => {
        written.push(...recs);
        return Promise.resolve();
      }),
    };

    // Reader WITHOUT code permission: gets resolved stack, NO sourceContext, write-through has NO sourceContext
    const withoutPerm = await symbolicateEventsOnRead({
      events: [makeErrorEvent()],
      projectId: 'proj_shop',
      providers: [privateStore],
      fetchImpl,
      canReadCode: false,
      reader,
    });
    expect(withoutPerm[0].symbolicated?.status).toBe('ok');
    expect(withoutPerm[0].symbolicated?.sourceContext).toBeUndefined();
    expect(written).toHaveLength(1);
    expect(JSON.stringify(written[0])).not.toContain('chargeCard(amount');

    // Reader WITH code permission: gets 3-5 line sourceContext on-read
    const withPerm = await symbolicateEventsOnRead({
      events: [withoutPerm[0]],
      projectId: 'proj_shop',
      providers: [privateStore],
      fetchImpl,
      canReadCode: true,
      reader,
    });
    expect(withPerm[0].symbolicated?.sourceContext?.length).toBeGreaterThanOrEqual(3);
  });

  it('internal symbolicate endpoint enforces SYMBOLICATE_SECRET, isolates projects, and powers collector background batching', async () => {
    const secret = 's'.repeat(40);
    const readProjectMap = vi.fn((projectId: string, mapKey: string) => Promise.resolve(
      projectId === 'proj_shop' && mapKey === '@acme/shop@1.0.0/checkout/component.js.map' ? SAMPLE_MAP : null,
    ));

    // Unset secret -> 404 fail-closed
    const disabled = await handleInternalSymbolicate(
      new Request('https://api.test/v1/internal/symbolicate', { method: 'POST' }),
      { secret: undefined, readProjectMap },
    );
    expect(disabled.status).toBe(404);

    // Wrong secret -> 403
    const forbidden = await handleInternalSymbolicate(
      new Request('https://api.test/v1/internal/symbolicate', {
        method: 'POST',
        headers: { [SYMBOLICATE_SECRET_HEADER]: 'wrong' },
      }),
      { secret, readProjectMap },
    );
    expect(forbidden.status).toBe(403);

    // Background worker sweep against MemoryTelemetryStore
    const store = new MemoryTelemetryStore();
    await store.writeBatch([makeErrorEvent('proj_shop'), makeErrorEvent('proj_other')]);
    const worker = new TelemetrySymbolicationWorker({
      store,
      endpointUrl: 'https://api.test/v1/internal/symbolicate',
      secret,
      intervalMs: 0,
      fetchImpl: (input, init) => handleInternalSymbolicate(new Request(input, init), { secret, readProjectMap }),
    });
    const processed = await worker.runOnce();
    expect(processed).toBe(2);

    // proj_shop resolved; proj_other isolated (cannot read proj_shop's .map!)
    const shopRes = await store.query({ projectId: 'proj_shop' });
    expect(shopRes.events[0].symbolicated?.status).toBe('ok');
    expect(shopRes.events[0].symbolicated?.topFile).toBe('src/checkout.ts');
    expect(shopRes.events[0].symbolicated?.sourceContext).toBeUndefined();

    const otherRes = await store.query({ projectId: 'proj_other' });
    expect(otherRes.events[0].symbolicated?.status).toBe('missing_map');
    expect(computeStackHash({ tileBrand: 'a', tileName: 'b', tileVersion: '1', tileSide: 'c', rawStack: 'x' })).toMatch(/^\d+$/);
    worker.close();
  });
});
