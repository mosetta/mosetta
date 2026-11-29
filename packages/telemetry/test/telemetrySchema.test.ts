import { describe, expect, it } from 'vitest';
import { TelemetryHandle, TraceIdGenerator } from '../src/index';
import { INGEST_SECRET_HEADER, TelemetryIngestController } from '../src/ingest';
import { TelemetryNodeIngestServer } from '../src/ingestNode';
import { MemoryTelemetryStore } from '../src/memory';
import { TelemetryQueryCompiler, TelemetryQueryParser } from '../src/query';
import { HttpTelemetryReader } from '../src/remoteSink';
import {
  HOST_TELEMETRY_EVENTS,
  TelemetrySchemaCatalog,
  TelemetrySchemaValidator,
} from '../src/schema';
import { TelemetryTokenService } from '../src/token';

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

describe('@mosetta/telemetry/schema tokens, validator & catalog', () => {
  it('defines granular tokens, assembles arrays, and rejects duplicates or invalid schemas', () => {
    const events = TelemetrySchemaValidator.defineEvents([checkoutStarted, itemAdded]);
    expect(events).toHaveLength(2);
    expect(checkoutStarted.schema.fields.currency.values).toEqual(['USD', 'EUR', 'RUB']);
    expect(checkoutStarted.toJSON()).toEqual(checkoutStarted.schema);

    expect(() => TelemetrySchemaValidator.defineEvents([checkoutStarted, checkoutStarted])).toThrow(/Duplicate/);
    expect(() => TelemetrySchemaValidator.defineEvent({ name: '123-bad', fields: {} })).toThrow(/Invalid telemetry event name/);
    expect(() => TelemetrySchemaValidator.defineEvent({
      name: 'bad.field',
      fields: { '9bad': { type: 'string' } },
    })).toThrow(/Invalid telemetry field name/);
    expect(() => TelemetrySchemaValidator.defineEvent({
      name: 'bad.enum',
      fields: {
        // @ts-expect-error runtime guard for empty enum
        state: { type: 'enum', values: [] },
      },
    })).toThrow(/at least one allowed value/);

    const serialized = TelemetrySchemaValidator.serializeEvents([checkoutStarted, checkoutStarted.schema, { bad: true }]);
    expect(serialized).toHaveLength(1);
    expect(TelemetrySchemaValidator.serializeEvents('not-an-array')).toEqual([]);
  });

  it('validates and coerces all field types via TelemetrySchemaValidator.validateEventAttrs and telemetry.emit()', () => {
    const res = TelemetrySchemaValidator.validateEventAttrs(checkoutStarted.schema, {
      orderId: 'ord-99',
      currency: 'GBP', // invalid enum value
      total: '149.5', // numeric string coerces
      couponApplied: 'true', // boolean string coerces
      scheduledAt: '2026-11-28T10:00:00Z',
      note: 'a'.repeat(40),
      extraHack: 'should-be-stripped',
    });
    expect(res.attrs).toEqual({
      orderId: 'ord-99',
      total: 149.5,
      couponApplied: true,
      scheduledAt: '2026-11-28T10:00:00Z',
      note: 'a'.repeat(32),
    });
    expect(res.droppedKeys).toContain('extraHack');
    expect(res.droppedKeys).toContain('currency');
    expect(res.missingRequired).toContain('currency');

    const badTypes = TelemetrySchemaValidator.validateEventAttrs(checkoutStarted.schema, {
      orderId: {},
      currency: 'USD',
      total: 'nope',
      couponApplied: 'maybe',
      scheduledAt: 'not-a-date',
      note: {},
    });
    expect(badTypes.attrs).toEqual({ currency: 'USD' });
    expect(badTypes.missingRequired).toEqual(['orderId', 'total']);

    const emitted: Array<{ name: string; stage: string; attrs: Record<string, unknown> }> = [];
    const handle = new TelemetryHandle(
      (ev) => emitted.push({ name: ev.name, stage: ev.stage, attrs: ev.attrs }),
      { projectId: 'shop', route: '/checkout', tile: { name: 'checkoutForm', brand: 'shop' } },
    );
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

  it('builds deterministic project telemetry catalogs from host events + palette/tile descriptors', () => {
    const descriptors = [
      {
        reference: { namespace: 'shop', name: 'checkout', version: '1.0.0' },
        telemetryEvents: [checkoutStarted.schema],
      },
      {
        reference: { namespace: 'shop', name: 'shop', version: '1.0.0' },
        paletteTelemetryEvents: [itemAdded.schema],
      },
      // Duplicate palette version is deduplicated
      {
        reference: { namespace: 'shop', name: 'other', version: '1.0.0' },
        paletteTelemetryEvents: [itemAdded.schema],
      },
    ];
    const c1 = TelemetrySchemaCatalog.build('proj-1', descriptors);
    const c2 = TelemetrySchemaCatalog.build('proj-1', descriptors);
    expect(c1.schemaHash).toBe(c2.schemaHash);
    expect(c1.schemaHash).toMatch(/^[0-9a-f]{8}$/);
    expect(c1.events.length).toBe(HOST_TELEMETRY_EVENTS.length + 2);
    expect(c1.groups.filter((g) => g.source === 'palette')).toHaveLength(2);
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

      const unauth = await fetch(`${base}/v1/schema`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: 'shop', events: [checkoutStarted.schema] }),
      });
      expect(unauth.status).toBe(401);

      const reader = new HttpTelemetryReader({ ingestUrl: base, secret });
      await reader.syncSchema('shop', [checkoutStarted.schema], 'hash-v1');

      const traceId = TraceIdGenerator.newTraceId();
      const token = await TelemetryTokenService.signIngestToken({
        projectId: 'shop',
        traceId,
        route: '/checkout',
        exp: Math.floor(Date.now() / 1000) + 600,
      }, secret);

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

  it('rejects missing projectId on PUT /v1/schema directly', async () => {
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

  it('compiles native attrs_num filters and aggregations for ClickHouse', () => {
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
