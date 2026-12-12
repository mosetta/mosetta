import { describe, expect, it } from 'vitest';
import {
  RequestTrace,
  TelemetryHandle,
  TelemetrySanitizer,
  TraceIdGenerator,
} from '../src/index';
import { ClickHouseSqlBuilder, ClickHouseTelemetryStore } from '../src/clickhouse';
import { ClientTelemetry } from '../src/client';
import { INGEST_SECRET_HEADER, TelemetryIngestController } from '../src/ingest';
import { TelemetryNodeIngestServer } from '../src/ingestNode';
import { MemoryTelemetryStore } from '../src/memory';
import { HttpTelemetryReader, HttpTelemetrySink } from '../src/remoteSink';
import { TelemetryTokenService } from '../src/token';

describe('@mosetta/telemetry core', () => {
  it('generates monotonic UUIDv7 trace IDs with extractable millisecond timestamps and span IDs', () => {
    const t0 = Date.UTC(2026, 10, 27, 18, 30, 12, 345);
    const id = TraceIdGenerator.newTraceId(t0);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(TraceIdGenerator.traceTimestampMs(id)).toBe(t0);
    expect(TraceIdGenerator.traceTimestampMs('not-a-uuid')).toBeNull();
    expect(TraceIdGenerator.newSpanId()).toMatch(/^[0-9a-f]{16}$/);
  });

  it('redacts secrets, rejects dynamic high-cardinality keys, and bounds attr size', () => {
    expect(TelemetrySanitizer.redactText('failed with Bearer eyJhbGciOiJIUzI1NiJ9 and sk-live_1234567890')).toBe(
      'failed with [REDACTED] and [REDACTED]',
    );
    expect(TelemetrySanitizer.isValidAttrKey('productId')).toBe(true);
    expect(TelemetrySanitizer.isValidAttrKey('item_550e8400-e29b-41d4-a716-446655440000')).toBe(false);
    expect(TelemetrySanitizer.isValidAttrKey('order_12345678')).toBe(false);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const attrs = TelemetrySanitizer.sanitizeAttrs({
      productId: 'sku-red-42',
      apiKey: 'secret-value',
      item_550e8400e29b41d4a716446655440000: 'should-drop',
      count: 3,
      ok: true,
      nested: { a: 1 },
      nanVal: Number.NaN,
      circ: circular,
    });
    expect(attrs.productId).toBe('sku-red-42');
    expect(attrs.apiKey).toBe('[REDACTED]');
    expect(attrs.count).toBe(3);
    expect(attrs.nested).toBe('{"a":1}');
    expect(Object.keys(attrs)).not.toContain('item_550e8400e29b41d4a716446655440000');
    expect(Object.keys(attrs)).not.toContain('nanVal');
    expect(Object.keys(attrs)).not.toContain('circ');
    expect(TelemetrySanitizer.sanitizeAttrs(null)).toEqual({});
  });

  it('produces identical error fingerprints across dynamic IDs and numbers', () => {
    const fp1 = TelemetrySanitizer.errorFingerprint({ tileName: 'likeBtn', tileSide: 'component', errorName: 'TypeError', message: 'Failed to save like for item 12345' });
    const fp2 = TelemetrySanitizer.errorFingerprint({ tileName: 'likeBtn', tileSide: 'component', errorName: 'TypeError', message: 'Failed to save like for item 99887' });
    const fp3 = TelemetrySanitizer.errorFingerprint({ tileName: 'cart', tileSide: 'component', errorName: 'TypeError', message: 'Failed to save like for item 12345' });
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fp3);
  });

  it('accumulates server RequestTrace steps into one envelope and backfills resolved route/project', () => {
    const emitted: unknown[] = [];
    const trace = new RequestTrace({ host: 'shop.mosetta.org', path: '/product/42' });
    trace.step('request.start', 'edge');
    trace.enrich({ projectId: 'proj-shop', visitorHash: 'v_abc' });
    trace.step('request.passed', 'gate');
    trace.enrich({ route: '/product/:id', pageId: 'page_product' });
    trace.step('route.matched', 'route', { attrs: { productId: 'sku-42' } });
    trace.error('ssr.error', 'ssr', new Error('boom'), { section: 'hero' }, 500);
    trace.finish({ emit: (batch) => emitted.push(...batch) }, 200);
    // Second finish is idempotent
    trace.finish({ emit: (batch) => emitted.push(...batch) }, 200);

    expect(emitted).toHaveLength(5);
    for (const ev of emitted as Array<{ projectId: string; route: string; pageId: string; traceId: string }>) {
      expect(ev.projectId).toBe('proj-shop');
      expect(ev.route).toBe('/product/:id');
      expect(ev.pageId).toBe('page_product');
      expect(ev.traceId).toBe(trace.traceId);
    }

    const handleEvents: string[] = [];
    const handle = new TelemetryHandle((ev) => handleEvents.push(`${ev.kind}:${ev.name}:${ev.level}`), { projectId: 'p1' });
    handle.log('warn', 'slow query', { ms: 500 }, 'db.warn');
    handle.metric('render.ms', 18.5);
    expect(handleEvents).toEqual(['log:db.warn:warn', 'metric:render.ms:info']);
  });
});

describe('@mosetta/telemetry/token', () => {
  it('signs and verifies HMAC ingest tokens and rejects tampered, malformed, or expired tokens', async () => {
    const secret = 'test-telemetry-secret-32-bytes-long!';
    const now = Date.UTC(2026, 10, 27, 19, 0, 0);
    const token = await TelemetryTokenService.signIngestToken({
      projectId: 'proj-1',
      traceId: TraceIdGenerator.newTraceId(now),
      route: '/product/:id',
      pageId: 'product',
      exp: Math.floor(now / 1000) + 1800,
    }, secret);

    const verified = await TelemetryTokenService.verifyIngestToken(token, secret, now + 60_000);
    expect(verified?.projectId).toBe('proj-1');
    expect(verified?.route).toBe('/product/:id');
    expect(await TelemetryTokenService.verifyIngestToken(token, 'wrong-secret', now + 60_000)).toBeNull();
    expect(await TelemetryTokenService.verifyIngestToken(token, secret, now + 2_000_000)).toBeNull();
    expect(await TelemetryTokenService.verifyIngestToken(`${token}x`, secret, now + 60_000)).toBeNull();
    expect(await TelemetryTokenService.verifyIngestToken('bad_prefix', secret, now)).toBeNull();

    const h1 = await TelemetryTokenService.dailyVisitorHash({
      secret,
      projectId: 'proj-1',
      ip: '1.2.3.4',
      userAgent: 'Mozilla/5.0',
      nowMs: now,
    });
    const h2 = await TelemetryTokenService.dailyVisitorHash({
      secret,
      projectId: 'proj-1',
      ip: '1.2.3.4',
      userAgent: 'Mozilla/5.0',
      nowMs: now + 3600_000,
    });
    const h3 = await TelemetryTokenService.dailyVisitorHash({
      secret,
      projectId: 'proj-1',
      ip: '1.2.3.4',
      userAgent: 'Mozilla/5.0',
      nowMs: now + 86_400_000,
    });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});

describe('@mosetta/telemetry/client', () => {
  it('batches browser events, deduplicates rapid error bursts, and falls back to sendBeacon on unload', async () => {
    const sent: Array<{ url: string; body: string }> = [];
    const beacons: string[] = [];
    const client = new ClientTelemetry(
      {
        ingestUrl: 'https://ingest.mosetta.org/v1/e',
        ingestToken: 'mst_fake.sig',
        traceId: TraceIdGenerator.newTraceId(),
        projectId: 'proj-1',
        route: '/product/:id',
      },
      {
        autoAttach: false,
        flushIntervalMs: 60_000,
        errorFlushMs: 60_000,
        sendBeacon: (_url, body) => {
          beacons.push(body);
          return true;
        },
        fetchImpl: (url, init) => {
          const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
          const b = typeof init?.body === 'string' ? init.body : '';
          sent.push({ url: u, body: b });
          return Promise.resolve(new Response(JSON.stringify({ accepted: 1, dropped: 0 }), { status: 202 }));
        },
      },
    );

    const tile = client.forTile({ brand: 'shop', name: 'likeButton', version: '1.0.0', side: 'component', nodeId: 'node-7' });
    tile.event('lazy.loaded', { productId: 'sku-42' });
    tile.error(new Error('Like API returned 503'), { productId: 'sku-42' }, 'client.error');
    // Immediate duplicate error within 2s is suppressed
    tile.error(new Error('Like API returned 503'), { productId: 'sku-42' }, 'client.error');
    expect(client.pendingCount).toBe(2);

    await client.flush();
    expect(client.pendingCount).toBe(0);
    expect(sent).toHaveLength(1);
    const body = JSON.parse(sent[0].body);
    expect(body.token).toBe('mst_fake.sig');
    expect(body.events).toHaveLength(2);
    expect(body.events[0].tileName).toBe('likeButton');
    expect(body.events[1].kind).toBe('error');

    client.record({ name: 'page.leave' });
    await client.flush(true);
    expect(beacons).toHaveLength(1);
    client.dispose();
  });
});

// Anchor fixture timestamps to the previous whole UTC hour so they stay inside sanitize.ts's 24h clock-skew window forever.
const BASE_HOUR_MS = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
const isoAt = (offsetMs: number): string => new Date(BASE_HOUR_MS + offsetMs).toISOString();

describe('@mosetta/telemetry/memory & pipeline', () => {
  it('queries by custom attrs (productId) and builds a transition pipeline graph', async () => {
    const store = new MemoryTelemetryStore(1000);
    const t1 = TraceIdGenerator.newTraceId(BASE_HOUR_MS + 1_000);
    const t2 = TraceIdGenerator.newTraceId(BASE_HOUR_MS + 3_000);

    const tr1 = new RequestTrace({ projectId: 'shop', traceId: t1, visitorHash: 'v_1', route: '/product/:id', pageId: 'product' });
    tr1.step('request.start', 'edge', { ts: isoAt(1_000) });
    tr1.step('request.passed', 'gate', { ts: isoAt(1_010) });
    tr1.step('route.matched', 'route', { ts: isoAt(1_020), attrs: { productId: 'sku-42' } });
    tr1.step('ssr.render', 'ssr', { ts: isoAt(1_050), durationMs: 30, attrs: { productId: 'sku-42' } });
    tr1.step('client.error', 'client', { ts: isoAt(2_000), kind: 'error', level: 'error', message: 'like failed', attrs: { productId: 'sku-42' } });
    tr1.step('lazy.loaded', 'client', { ts: isoAt(2_500), attrs: { productId: 'sku-42' } });

    const tr2 = new RequestTrace({ projectId: 'shop', traceId: t2, visitorHash: 'v_2', route: '/product/:id', pageId: 'product' });
    tr2.step('request.start', 'edge', { ts: isoAt(3_000) });
    tr2.step('request.passed', 'gate', { ts: isoAt(3_010) });
    tr2.step('route.matched', 'route', { ts: isoAt(3_020), attrs: { productId: 'sku-99' } });
    tr2.step('ssr.render', 'ssr', { ts: isoAt(3_040), durationMs: 20, attrs: { productId: 'sku-99' } });

    await store.writeBatch([...tr1.toEvents(), ...tr2.toEvents()]);

    const byProduct = await store.query({
      projectId: 'shop',
      attrFilters: [{ key: 'productId', value: 'sku-42' }],
    });
    expect(byProduct.total).toBe(4);
    expect(byProduct.events.every((e) => e.attrs.productId === 'sku-42')).toBe(true);

    const pipe = await store.pipeline({ projectId: 'shop', route: '/product/:id' });
    expect(pipe.rootTraces).toBe(2);
    expect(pipe.rootVisitors).toBe(2);
    expect(pipe.totalErrors).toBe(1);
    expect(pipe.nodes.find((n) => n.name === 'request.start')?.traces).toBe(2);
    expect(pipe.nodes.find((n) => n.name === 'client.error')?.errors).toBe(1);
    expect(pipe.edges.some((e) => e.from === 'request.start' && e.to === 'request.passed' && e.traces === 2)).toBe(true);
    expect(pipe.edges.some((e) => e.from === 'client.error' && e.to === 'lazy.loaded' && e.traces === 1)).toBe(true);
  });

  it('orders same-millisecond request.end after server stages and before browser events', async () => {
    const store = new MemoryTelemetryStore(100);
    const ts = isoAt(10_000);
    const tr = new RequestTrace({ projectId: 'shop', route: '/', pageId: 'home' });
    tr.step('request.end', 'edge', { ts });
    tr.step('ssr.render', 'ssr', { ts });
    tr.step('route.matched', 'route', { ts });
    tr.step('request.passed', 'gate', { ts });
    tr.step('request.start', 'edge', { ts });
    tr.step('client.hydrate', 'client', { ts });
    const events = tr.toEvents();
    expect(events.every((e) => e.ts === ts)).toBe(true);
    await store.writeBatch(events);

    const pipe = await store.pipeline({ projectId: 'shop' });
    expect(pipe.nodes.map((n) => n.name)).toEqual([
      'request.start',
      'request.passed',
      'route.matched',
      'ssr.render',
      'request.end',
      'client.hydrate',
    ]);
    expect(pipe.edges.map((e) => `${e.from}->${e.to}`)).toEqual([
      'request.start->request.passed',
      'request.passed->route.matched',
      'route.matched->ssr.render',
      'ssr.render->request.end',
      'request.end->client.hydrate',
    ]);
  });

  it('evicts oldest events on ring-buffer overflow and notifies project + wildcard subscribers', async () => {
    const store = new MemoryTelemetryStore(100);
    const seenProject: number[] = [];
    const seenWildcard: number[] = [];
    const unsub1 = store.subscribe('p1', (evs) => seenProject.push(evs.length));
    const unsub2 = store.subscribe('*', (evs) => seenWildcard.push(evs.length));

    const tr = new RequestTrace({ projectId: 'p1', route: '/' });
    for (let i = 0; i < 120; i++) tr.step(`ev.${i}`, 'worker');
    await store.writeBatch(tr.toEvents());
    expect(store.size).toBe(100);
    expect(seenProject).toEqual([120]);
    expect(seenWildcard).toEqual([120]);

    unsub1();
    unsub2();
  });
});

describe('@mosetta/telemetry/clickhouse', () => {
  it('generates migrations, ships batches, and uses parameterized attrs_str/attrs_num SQL', async () => {
    expect(ClickHouseSqlBuilder.migrations()).toEqual(expect.arrayContaining([
      expect.stringContaining('ADD INDEX IF NOT EXISTS idx_visitor visitor_hash TYPE bloom_filter(0.01) GRANULARITY 4'),
      expect.stringContaining('MODIFY TTL bucket + INTERVAL 180 DAY DELETE'),
    ]));
    expect(ClickHouseSqlBuilder.migrations({ retentionDays: 7, rollupRetentionDays: 30 })[0]).toContain('INTERVAL 7 DAY');
    const calls: Array<{ url: string; body: unknown; headers: Record<string, string> }> = [];
    const store = new ClickHouseTelemetryStore({
      url: 'http://clickhouse.internal:8123',
      username: 'mosetta',
      password: 'pw',
      gzip: false,
      fetchImpl: (url, init) => {
        const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        const bodyText = typeof init?.body === 'string' ? init.body : '';
        const h = (init?.headers ?? {}) as Record<string, string>;
        calls.push({ url: u, body: init?.body, headers: h });
        if (bodyText.includes('SELECT count()')) {
          return Promise.resolve(new Response('{"c":1}\n', { status: 200 }));
        }
        if (bodyText.includes('FROM telemetry_events')) {
          return Promise.resolve(new Response(
            `${JSON.stringify({
              ts: '2026-11-27 19:00:01.000',
              project_id: 'shop',
              trace_id: 't-1',
              span_id: '',
              parent_span_id: '',
              visitor_hash: 'v_1',
              kind: 'event',
              level: 'info',
              name: 'route.matched',
              stage: 'route',
              host: 'shop.mosetta.org',
              route: '/product/:id',
              page_id: 'product',
              path: '/product/42',
              tile_brand: '',
              tile_name: '',
              tile_version: '',
              tile_side: '',
              node_id: '',
              status_code: 200,
              duration_ms: 12,
              error_fingerprint: '',
              message: '',
              attrs_str: { productId: 'sku-42', active: 'true' },
              attrs_num: { price: 149.5 },
            })}\n`,
            { status: 200 },
          ));
        }
        return Promise.resolve(new Response('', { status: 200 }));
      },
    });

    const tr = new RequestTrace({ projectId: 'shop', route: '/product/:id' });
    tr.step('route.matched', 'route', { attrs: { productId: 'sku-42', price: 149.5 } });
    await store.writeBatch(tr.toEvents());

    const insertCall = calls.find((c) => c.url.includes('INSERT+INTO+telemetry_events') || c.url.includes('INSERT%20INTO%20telemetry_events'));
    expect(insertCall).toBeDefined();
    const insertedRow = JSON.parse(String(insertCall!.body).trim());
    expect(insertedRow.attrs_str).toEqual({ productId: 'sku-42' });
    expect(insertedRow.attrs_num).toEqual({ price: 149.5 });

    const result = await store.query({
      projectId: 'shop',
      attrFilters: [{ key: 'productId', value: 'sku-42' }],
    });
    expect(result.total).toBe(1);
    expect(result.events[0].attrs.productId).toBe('sku-42');
    expect(result.events[0].attrs.active).toBe(true);
    expect(result.events[0].attrs.price).toBe(149.5);

    const queryCall = calls.find((c) => c.url.includes('param_ak_0=productId'));
    expect(queryCall).toBeDefined();
    expect(queryCall!.url).toContain('param_av_0=sku-42');
    expect(queryCall!.headers['X-ClickHouse-User']).toBe('mosetta');
  });
});

describe('@mosetta/telemetry/ingest & node server', () => {
  it('enforces HMAC tokens, blocks spoofed projectId, filters bots, and serves query/pipeline over HTTP', async () => {
    const secret = 'ingest-shared-secret-test-value-99';
    const store = new MemoryTelemetryStore(500);
    const server = await TelemetryNodeIngestServer.start({
      store,
      secret,
      host: '127.0.0.1',
      port: 0,
      flushIntervalMs: 0,
    });

    try {
      const base = `http://127.0.0.1:${server.port}`;
      const traceId = TraceIdGenerator.newTraceId();
      const token = await TelemetryTokenService.signIngestToken({
        projectId: 'proj-real',
        traceId,
        route: '/product/:id',
        pageId: 'product',
        exp: Math.floor(Date.now() / 1000) + 600,
      }, secret);

      const sink = new HttpTelemetrySink({ ingestUrl: base, secret });
      const trace = new RequestTrace({ projectId: 'proj-real', traceId, route: '/product/:id', pageId: 'product' });
      trace.step('request.start', 'edge');
      trace.step('route.matched', 'route', { attrs: { productId: 'sku-42' } });
      trace.finish(sink, 200);
      await sink.flush();

      const browserRes = await fetch(`${base}/v1/e`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'user-agent': 'Mozilla/5.0 Chrome/130' },
        body: JSON.stringify({
          token,
          events: [
            { projectId: 'proj-evil', traceId: 'spoofed', name: 'client.error', kind: 'error', level: 'error', message: 'like button failed', attrs: { productId: 'sku-42' } },
          ],
        }),
      });
      expect(browserRes.status).toBe(202);

      const botRes = await fetch(`${base}/v1/e`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'user-agent': 'Googlebot/2.1' },
        body: JSON.stringify({ token, events: [{ name: 'client.hydrated' }] }),
      });
      expect(botRes.status).toBe(202);
      expect(await botRes.json()).toEqual({ accepted: 0, dropped: 0 });

      const unauth = await fetch(`${base}/v1/query?projectId=proj-real`);
      expect(unauth.status).toBe(401);

      const reader = new HttpTelemetryReader({ ingestUrl: base, secret });
      const queried = await reader.query({
        projectId: 'proj-real',
        traceId,
        attrFilters: [{ key: 'productId', value: 'sku-42' }],
      });
      expect(queried.total).toBe(2);
      expect(queried.events.map((e) => e.name).sort()).toEqual(['client.error', 'route.matched']);
      expect(queried.events.every((e) => e.projectId === 'proj-real')).toBe(true);

      const pipe = await reader.pipeline({ projectId: 'proj-real', route: '/product/:id' });
      expect(pipe.rootTraces).toBe(1);
      expect(pipe.totalErrors).toBe(1);
      expect(pipe.nodes.some((n) => n.name === 'client.error')).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('drops incoming events cleanly under overload instead of throwing', async () => {
    const store = new MemoryTelemetryStore(10);
    const service = new TelemetryIngestController({
      store,
      secret: 'sec-overload',
      flushIntervalMs: 0,
      flushBatchSize: 1000,
      maxBufferSize: 3,
    });
    const res = await service.handle(new Request('http://localhost/v1/server', {
      method: 'POST',
      headers: { [INGEST_SECRET_HEADER]: 'sec-overload' },
      body: JSON.stringify({
        events: [1, 2, 3, 4, 5].map((n) => ({ projectId: 'p', traceId: 't', name: `ev.${n}` })),
      }),
    }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: 3, dropped: 2 });
    expect(service.stats.dropped).toBe(2);
    await service.close();
  });
});
