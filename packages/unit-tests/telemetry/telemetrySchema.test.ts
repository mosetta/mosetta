import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TelemetryHandle, TraceIdGenerator } from '@mosetta/telemetry';
import {
  HOST_TELEMETRY_EVENTS,
  TelemetrySchemaValidator,
} from '@mosetta/telemetry/schema';
import type { IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import { MemoryTelemetryStore } from '@mosetta/telemetry/memory';
import { INGEST_SECRET_HEADER, TelemetryIngestController } from '@mosetta/telemetry/ingest';
import { TelemetryNodeIngestServer } from '@mosetta/telemetry/ingest-node';
import { HttpTelemetryReader } from '@mosetta/telemetry/remote';
import { TelemetryQueryCompiler, TelemetryQueryParser } from '@mosetta/telemetry/query';
import { TelemetryTokenService } from '@mosetta/telemetry/token';
import type { IStoreConnector } from '../../stores/src/model';
import { handleHostTelemetry } from '../../host-platform/src/host/hostTelemetry';
import { QueryAutocompleteEngine } from '../../editor/src/telemetry/telemetryAutocomplete';
import { RecentQueriesStore } from '../../editor/src/telemetry/telemetryRecents';
import { discoverModulesIn } from '../../build/src/discovery.mjs';
import { describeTelemetryEvents } from '../../build/src/telemetryEvents.mjs';
import { NodeFileSystem, frameworkDirOf, frameworkResolutions } from '../../build/src/node.mjs';
import { PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { scanCatalog } from '../../build/src/scanner.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';

const checkoutStarted = TelemetrySchemaValidator.defineEvent({
  name: 'checkout.started',
  description: 'Visitor entered checkout.',
  stage: 'client',
  fields: {
    orderId: { type: 'id', required: true },
    currency: { type: 'enum', values: ['USD', 'EUR', 'RUB'] as const, required: true },
    total: { type: 'number', unit: 'USD', required: true },
    couponApplied: { type: 'boolean' },
    scheduledAt: { type: 'date' },
    note: { type: 'string', maxLength: 32 },
  },
});

const itemAdded = TelemetrySchemaValidator.defineEvent({
  name: 'cart.item.added',
  fields: {
    sku: { type: 'id', required: true },
    qty: { type: 'number' },
  },
});

describe('@mosetta/telemetry/schema tokens & typed emit', () => {
  it('defines granular tokens, assembles arrays, and rejects duplicates or invalid enums', () => {
    const events = TelemetrySchemaValidator.defineEvents([checkoutStarted, itemAdded]);
    expect(events).toHaveLength(2);
    expect(checkoutStarted.schema.fields.currency.values).toEqual(['USD', 'EUR', 'RUB']);
    expect(checkoutStarted.toJSON()).toEqual(checkoutStarted.schema);

    expect(() => TelemetrySchemaValidator.defineEvents([checkoutStarted, checkoutStarted])).toThrow(/Duplicate/);
    expect(() => TelemetrySchemaValidator.defineEvent({ name: '123-bad', fields: {} })).toThrow(/Invalid telemetry event name/);
    expect(() => TelemetrySchemaValidator.defineEvent({
      name: 'bad.enum',
      fields: {
        // @ts-expect-error runtime guard for empty enum
        state: { type: 'enum', values: [] },
      },
    })).toThrow(/at least one allowed value/);
  });

  it('validates and strips undeclared or wrong-typed attributes via TelemetrySchemaValidator.validateEventAttrs and telemetry.emit()', () => {
    const res = TelemetrySchemaValidator.validateEventAttrs(checkoutStarted.schema, {
      orderId: 'ord-99',
      currency: 'GBP', // invalid enum value
      total: 149.5,
      couponApplied: true,
      scheduledAt: '2026-11-28T10:00:00Z',
      extraHack: 'should-be-stripped',
    });
    expect(res.attrs).toEqual({
      orderId: 'ord-99',
      total: 149.5,
      couponApplied: true,
      scheduledAt: '2026-11-28T10:00:00Z',
    });
    expect(res.droppedKeys).toContain('extraHack');
    expect(res.droppedKeys).toContain('currency');
    expect(res.missingRequired).toContain('currency');

    const emitted: Array<{ name: string; stage: string; attrs: Record<string, unknown> }> = [];
    const handle = new TelemetryHandle(
      (ev) => emitted.push({ name: ev.name, stage: ev.stage, attrs: ev.attrs }),
      { projectId: 'shop', route: '/checkout', tile: { name: 'checkoutForm', brand: 'shop' } },
    );
    // Runtime cast simulates untrusted/extra fields passed alongside typed payload
    handle.emit(checkoutStarted, {
      orderId: 'ord-100',
      currency: 'USD',
      total: 42.25,
      couponApplied: false,
      ...({ undeclaredSecret: 'drop-me' } as Record<string, unknown>),
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].name).toBe('checkout.started');
    expect(emitted[0].stage).toBe('client');
    expect(emitted[0].attrs).toEqual({
      orderId: 'ord-100',
      currency: 'USD',
      total: 42.25,
      couponApplied: false,
    });
  });
});

describe('@mosetta/telemetry/ingest soft-strict schema validation', () => {
  it('syncs schemas via PUT /v1/schema, strips declared events, and passes through undeclared events', async () => {
    const secret = 'schema-ingest-secret-test';
    const store = new MemoryTelemetryStore(200);
    const server = await TelemetryNodeIngestServer.start({
      store,
      secret,
      host: '127.0.0.1',
      port: 0,
      flushIntervalMs: 0,
    });

    try {
      const base = `http://127.0.0.1:${server.port}`;

      // Unauthorized schema sync is rejected
      const unauth = await fetch(`${base}/v1/schema`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: 'shop', events: [checkoutStarted.schema] }),
      });
      expect(unauth.status).toBe(401);

      // Authorized schema sync via HttpTelemetryReader
      const reader = new HttpTelemetryReader({ ingestUrl: base, secret });
      await reader.syncSchema('shop', [checkoutStarted.schema], 'hash-v1');

      const traceId = TraceIdGenerator.newTraceId();
      const token = await TelemetryTokenService.signIngestToken({
        projectId: 'shop',
        traceId,
        route: '/checkout',
        exp: Math.floor(Date.now() / 1000) + 600,
      }, secret);

      // Browser sends a declared event with noisy undeclared keys + an undeclared legacy event
      const beacon = await fetch(`${base}/v1/e`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'user-agent': 'Mozilla/5.0 Chrome/130' },
        body: JSON.stringify({
          token,
          events: [
            {
              name: 'checkout.started',
              attrs: {
                orderId: 'ord-1',
                currency: 'EUR',
                total: 99.9,
                garbageField: 'strip-me',
              },
            },
            {
              name: 'legacy.custom.event',
              attrs: { freeFormKey: 'keep-me' },
            },
          ],
        }),
      });
      expect(beacon.status).toBe(202);

      const queried = await reader.query({ projectId: 'shop', traceId });
      expect(queried.total).toBe(2);
      const declared = queried.events.find((e) => e.name === 'checkout.started');
      const undeclared = queried.events.find((e) => e.name === 'legacy.custom.event');
      expect(declared?.attrs).toEqual({ orderId: 'ord-1', currency: 'EUR', total: 99.9 });
      expect(undeclared?.attrs).toEqual({ freeFormKey: 'keep-me' });
    } finally {
      await server.close();
    }
  });

  it('rejects bad schema payload on PUT /v1/schema directly', async () => {
    const service = new TelemetryIngestController({
      store: new MemoryTelemetryStore(50),
      secret: 'sec-1',
      flushIntervalMs: 0,
    });
    const bad = await service.handle(new Request('http://localhost/v1/schema', {
      method: 'PUT',
      headers: { [INGEST_SECRET_HEADER]: 'sec-1', 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: '', events: [] }),
    }));
    expect(bad.status).toBe(400);
    await service.close();
  });
});

describe('ClickHouse attrs_str + attrs_num SQL compilation', () => {
  it('uses native attrs_num for numeric filters/aggregations and checks both maps for has:', () => {
    const parsed = TelemetryQueryParser.parse('event=checkout.started currency=USD total>100 has:total | p95(total), sum(total) by currency');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const filter = TelemetryQueryCompiler.compileFilterToClickHouse(parsed.query.filter, 'qf');
    expect(filter.sql).toContain('attrs_str[');
    expect(filter.sql).toContain('mapContains(attrs_num,');
    expect(filter.sql).toContain('attrs_num[');

    const agg = TelemetryQueryCompiler.compileAggregateToClickHouse(parsed.query, 'WHERE project_id = {project_id:String}', { project_id: 'shop' });
    expect(agg.kind).toBe('table');
    expect(agg.sql).toContain('quantileTDigest(0.95)(if(mapContains(attrs_num,');
    expect(agg.sql).toContain('sum(if(mapContains(attrs_num,');
  });
});

describe('Host /__mosetta__/telemetry/schema & query autocomplete', () => {
  it('loads modules.json from providers, respects disabledDistributions, syncs schema once, and powers autocomplete', async () => {
    const syncCalls: Array<{ projectId: string; count: number; hash?: string }> = [];
    const fakeReader: HttpTelemetryReader = Object.assign(
      new HttpTelemetryReader({ ingestUrl: 'http://unused.invalid', secret: 's' }),
      {
        syncSchema: (projectId: string, events: readonly unknown[], schemaHash?: string) => {
          syncCalls.push({ projectId, count: events.length, hash: schemaHash });
          return Promise.resolve();
        },
      },
    );

    const modulesJson = [
      {
        id: 'shop@1.0.0/checkout/component',
        reference: { namespace: 'shop', name: 'checkout', type: 'component', version: '1.0.0' },
        telemetryEvents: [checkoutStarted.schema],
      },
      {
        id: 'shop@1.0.0/__palette__/distribution',
        reference: { namespace: 'shop', name: 'shop', type: 'distribution', version: '1.0.0' },
        paletteTelemetryEvents: [itemAdded.schema],
      },
      {
        id: 'disabled-kit@1.0.0/banner/component',
        reference: { namespace: 'disabled-kit', name: 'banner', type: 'component', version: '1.0.0' },
        telemetryEvents: [TelemetrySchemaValidator.defineEvent({ name: 'banner.hidden', fields: {} }).schema],
      },
    ];

    const providers: IStoreConnector[] = [
      {
        name: 'shop-cdn',
        store: 'public-code',
        intent: 'read',
        connector: { transport: 'web', url: 'https://cdn.shop.invalid/' },
      },
    ];
    const mockFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('modules.json')) {
        return Promise.resolve(new Response(JSON.stringify(modulesJson), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };

    const res1 = await handleHostTelemetry(
      new Request('https://shop.mosetta.org/__mosetta__/telemetry/schema'),
      'proj-catalog-1',
      fakeReader,
      { providers, disabledDistributions: ['disabled-kit'], fetchImpl: mockFetch },
    );
    expect(res1.status).toBe(200);
    const catalog = await res1.json() as IProjectTelemetryCatalog;
    expect(catalog.projectId).toBe('proj-catalog-1');
    expect(catalog.events.some((e) => e.name === 'checkout.started')).toBe(true);
    expect(catalog.events.some((e) => e.name === 'cart.item.added')).toBe(true);
    expect(catalog.events.some((e) => e.name === 'banner.hidden')).toBe(false);
    expect(catalog.events.length).toBe(HOST_TELEMETRY_EVENTS.length + 2);
    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0].count).toBe(2);

    // Second request uses cache & same schemaHash → does not re-sync
    const res2 = await handleHostTelemetry(
      new Request('https://shop.mosetta.org/__mosetta__/telemetry/schema'),
      'proj-catalog-1',
      fakeReader,
      { providers, disabledDistributions: ['disabled-kit'], fetchImpl: mockFetch },
    );
    expect(res2.status).toBe(200);
    expect(syncCalls).toHaveLength(1);

    // Autocomplete lists ALL events (palette events first, not cut off at 8) even with spaces around '='
    const autocomplete = new QueryAutocompleteEngine();
    const allEvSuggestions = autocomplete.suggest('event=', catalog);
    expect(allEvSuggestions.length).toBe(HOST_TELEMETRY_EVENTS.length + 2);
    expect(allEvSuggestions[0]?.label).toBe('checkout.started');
    expect(allEvSuggestions[1]?.label).toBe('cart.item.added');

    const spacedEvSuggestions = autocomplete.suggest('event = ', catalog);
    expect(spacedEvSuggestions.length).toBe(HOST_TELEMETRY_EVENTS.length + 2);
    expect(spacedEvSuggestions[0]?.insert).toBe('event=checkout.started ');

    const evSuggestions = autocomplete.suggest('event=check', catalog);
    expect(evSuggestions.some((s) => s.label === 'checkout.started')).toBe(true);

    const enumSuggestions = autocomplete.suggest('event=checkout.started currency=', catalog);
    expect(enumSuggestions.map((s) => s.label)).toEqual(['currency=USD', 'currency=EUR', 'currency=RUB']);

    const fieldSuggestions = autocomplete.suggest('event=checkout.started tot', catalog);
    expect(fieldSuggestions[0]?.label).toBe('total>');

    const pipeSuggestions = autocomplete.suggest('event=checkout.started | p95(t', catalog);
    expect(pipeSuggestions.some((s) => s.label === 'p95(total) by route')).toBe(true);

    // Mid-token detection drives Enter-to-accept vs Enter-to-run
    expect(QueryAutocompleteEngine.isMidToken('ev')).toBe(true);
    expect(QueryAutocompleteEngine.isMidToken('event=')).toBe(true);
    expect(QueryAutocompleteEngine.isMidToken('event = ')).toBe(true);
    expect(QueryAutocompleteEngine.isMidToken('event=check')).toBe(true);
    expect(QueryAutocompleteEngine.isMidToken('event=checkout.started ')).toBe(false);
    expect(QueryAutocompleteEngine.isMidToken('')).toBe(false);

    // POST /__mosetta__/telemetry/emit validates against declared schema and flushes to sink
    const emittedBatches: Array<readonly { name: string; attrs: Record<string, unknown>; tileName: string }[]> = [];
    let flushedCount = 0;
    const emitRes = await handleHostTelemetry(
      new Request('https://shop.mosetta.org/__mosetta__/telemetry/emit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'checkout.started',
          tileBrand: 'shop',
          tileName: 'checkout',
          route: '/workbench/telemetry',
          attrs: { orderId: 'ord-5', currency: 'USD', total: 19.5, extraNoise: 'strip-me' },
        }),
      }),
      'proj-catalog-1',
      fakeReader,
      {
        providers,
        disabledDistributions: ['disabled-kit'],
        fetchImpl: mockFetch,
        sink: {
          emit: (batch) => emittedBatches.push(batch),
          flush: () => {
            flushedCount += 1;
            return Promise.resolve();
          },
        },
      },
    );
    expect(emitRes.status).toBe(202);
    expect(flushedCount).toBe(1);
    expect(emittedBatches).toHaveLength(1);
    expect(emittedBatches[0][0].name).toBe('checkout.started');
    expect(emittedBatches[0][0].attrs).toEqual({ orderId: 'ord-5', currency: 'USD', total: 19.5 });
    expect(emittedBatches[0][0].tileName).toBe('checkout');
  });
});

describe('@mosetta/build telemetry .events.ts extraction', () => {
  it('skips .events.ts in client discovery and extracts schemas via describeTelemetryEvents', async () => {
    const fileSystem = new NodeFileSystem();
    const editorDir = path.resolve(import.meta.dirname, '../../editor');
    const editorVersion = (JSON.parse(fs.readFileSync(path.join(editorDir, 'package.json'), 'utf8')) as { version: string }).version;
    const clientMods = discoverModulesIn(fileSystem, { dir: editorDir, namespace: '@mosetta/editor', version: editorVersion });
    expect(clientMods.some((m: { type: string }) => m.type === 'events')).toBe(false);
    expect(clientMods.some((m: { name: string }) => m.name === 'telemetryCatalog')).toBe(true);

    const frameworkDir = frameworkDirOf(fileSystem);
    const resolver = new PackagesResolver({
      fileSystem,
      catalog: { ...scanCatalog({ fileSystem, root: editorDir, frameworkDir, includeDev: false, log: () => {} }), framework: frameworkResolutions() },
    });
    const engine = await createEsbuildEngine();
    const evaluate = async (code: string) => {
      const tmp = path.join(os.tmpdir(), `mosetta-events-eval-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
      fs.writeFileSync(tmp, code, 'utf8');
      try {
        return await import(tmp);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    };

    const eventsFile = path.join(editorDir, 'tiles/telemetryQueryBar/telemetryQueryBar.events.ts');
    const described = await describeTelemetryEvents(fileSystem, eventsFile, {
      resolver,
      engine,
      evaluate,
      frameworkDir,
      sourceBase: editorDir,
    });
    expect(described.events).toHaveLength(1);
    expect(described.events[0].name).toBe('telemetry.query.run');
    expect(described.events[0].fields.tab.values).toEqual(['pipeline', 'events', 'metrics', 'catalog']);
    expect(described.events[0].fields.hasPipe.type).toBe('boolean');
  });
});

describe('telemetryRecents localStorage history', () => {
  it('deduplicates queries, updates usedAt on re-run, bounds list to 30, and supports remove/clear', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };

    const recents = new RecentQueriesStore(storage);
    recents.record('level=error', Date.UTC(2026, 10, 28, 20, 0, 0));
    recents.record('event=telemetry.query.run', Date.UTC(2026, 10, 28, 20, 5, 0));
    // Re-running with extra whitespace deduplicates and moves to top with fresh timestamp
    const afterDedup = recents.record('  level=error  ', Date.UTC(2026, 10, 28, 20, 10, 0));
    expect(afterDedup).toEqual([
      { query: 'level=error', usedAt: '2026-11-28T20:10:00.000Z' },
      { query: 'event=telemetry.query.run', usedAt: '2026-11-28T20:05:00.000Z' },
    ]);

    expect(recents.remove('level=error')).toHaveLength(1);
    expect(recents.clear()).toEqual([]);
    expect(recents.load()).toEqual([]);

    // Cap at 30 entries
    for (let i = 0; i < 40; i++) {
      recents.record(`event=ev.${i}`, Date.UTC(2026, 10, 28, 20, 0, i));
    }
    const capped = recents.load();
    expect(capped).toHaveLength(30);
    expect(capped[0].query).toBe('event=ev.39');
  });
});
