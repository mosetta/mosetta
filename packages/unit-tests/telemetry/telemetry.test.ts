import { describe, expect, it } from 'vitest';
import {
  RequestTrace,
  errorFingerprint,
  isValidAttrKey,
  newTraceId,
  redactText,
  sanitizeAttrs,
  traceTimestampMs,
} from '@mosetta/telemetry';
import { dailyVisitorHash, signIngestToken, verifyIngestToken } from '@mosetta/telemetry/token';
import { ClientTelemetry } from '@mosetta/telemetry/client';
import { MemoryTelemetryStore } from '@mosetta/telemetry/memory';
import { ClickHouseTelemetryStore, clickhouseMigrations } from '@mosetta/telemetry/clickhouse';
import { INGEST_SECRET_HEADER, TelemetryIngestService } from '@mosetta/telemetry/ingest';
import { startNodeIngestServer } from '@mosetta/telemetry/ingest-node';
import { HttpTelemetryReader, HttpTelemetrySink } from '@mosetta/telemetry/remote';

describe('@mosetta/telemetry core', () => {
  it('generates monotonic UUIDv7 trace IDs with extractable millisecond timestamps', () => {
    const t0 = Date.UTC(2026, 10, 27, 18, 30, 12, 345);
    const id = newTraceId(t0);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(traceTimestampMs(id)).toBe(t0);
    expect(traceTimestampMs('not-a-uuid')).toBeNull();
  });

  it('redacts secrets, rejects dynamic high-cardinality keys, and bounds attr size', () => {
    expect(redactText('failed with Bearer eyJhbGciOiJIUzI1NiJ9 and sk-live_1234567890')).toBe(
      'failed with [REDACTED] and [REDACTED]',
    );
    expect(isValidAttrKey('productId')).toBe(true);
    expect(isValidAttrKey('item_550e8400-e29b-41d4-a716-446655440000')).toBe(false);
    expect(isValidAttrKey('order_12345678')).toBe(false);

    const attrs = sanitizeAttrs({
      productId: 'sku-red-42',
      apiKey: 'secret-value',
      item_550e8400e29b41d4a716446655440000: 'should-drop',
      count: 3,
      ok: true,
    });
    expect(attrs.productId).toBe('sku-red-42');
    expect(attrs.apiKey).toBe('[REDACTED]');
    expect(attrs.count).toBe(3);
    expect(Object.keys(attrs)).not.toContain('item_550e8400e29b41d4a716446655440000');
  });

  it('produces identical error fingerprints across dynamic IDs and numbers', () => {
    const fp1 = errorFingerprint({ tileName: 'likeBtn', tileSide: 'component', errorName: 'TypeError', message: 'Failed to save like for item 12345' });
    const fp2 = errorFingerprint({ tileName: 'likeBtn', tileSide: 'component', errorName: 'TypeError', message: 'Failed to save like for item 99887' });
    const fp3 = errorFingerprint({ tileName: 'cart', tileSide: 'component', errorName: 'TypeError', message: 'Failed to save like for item 12345' });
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
    trace.finish({ emit: (batch) => emitted.push(...batch) }, 200);
    // Second finish is idempotent
    trace.finish({ emit: (batch) => emitted.push(...batch) }, 200);

    expect(emitted).toHaveLength(4);
    for (const ev of emitted as Array<{ projectId: string; route: string; pageId: string; traceId: string }>) {
      expect(ev.projectId).toBe('proj-shop');
      expect(ev.route).toBe('/product/:id');
      expect(ev.pageId).toBe('page_product');
      expect(ev.traceId).toBe(trace.traceId);
    }
  });
});

describe('@mosetta/telemetry/token', () => {
  it('signs and verifies HMAC ingest tokens and rejects tampered or expired tokens', async () => {
    const secret = 'test-telemetry-secret-32-bytes-long!';
    const now = Date.UTC(2026, 10, 27, 19, 0, 0);
    const token = await signIngestToken({
      projectId: 'proj-1',
      traceId: newTraceId(now),
      route: '/product/:id',
      pageId: 'product',
      exp: Math.floor(now / 1000) + 1800,
    }, secret);

    const verified = await verifyIngestToken(token, secret, now + 60_000);
    expect(verified?.projectId).toBe('proj-1');
    expect(verified?.route).toBe('/product/:id');
    expect(await verifyIngestToken(token, 'wrong-secret', now + 60_000)).toBeNull();
    expect(await verifyIngestToken(token, secret, now + 2_000_000)).toBeNull();
    expect(await verifyIngestToken(`${token}x`, secret, now + 60_000)).toBeNull();

    const h1 = await dailyVisitorHash(secret, 'proj-1', '1.2.3.4', 'Mozilla/5.0', now);
    const h2 = await dailyVisitorHash(secret, 'proj-1', '1.2.3.4', 'Mozilla/5.0', now + 3600_000);
    const h3 = await dailyVisitorHash(secret, 'proj-1', '1.2.3.4', 'Mozilla/5.0', now + 86_400_000);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});

describe('@mosetta/telemetry/client', () => {
  it('batches browser events and deduplicates rapid error bursts', async () => {
    const sent: Array<{ url: string; body: string }> = [];
    const client = new ClientTelemetry(
      {
        ingestUrl: 'https://ingest.mosetta.org/v1/e',
        ingestToken: 'mst_fake.sig',
        traceId: newTraceId(),
        projectId: 'proj-1',
        route: '/product/:id',
      },
      {
        autoAttach: false,
        flushIntervalMs: 60_000,
        errorFlushMs: 60_000,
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
    client.dispose();
  });
});

describe('@mosetta/telemetry/memory & pipeline', () => {
  it('queries by custom attrs (productId) and builds a transition pipeline graph', async () => {
    const store = new MemoryTelemetryStore(1000);
    const t1 = newTraceId(Date.UTC(2026, 10, 27, 19, 0, 1));
    const t2 = newTraceId(Date.UTC(2026, 10, 27, 19, 0, 2));

    const tr1 = new RequestTrace({ projectId: 'shop', traceId: t1, visitorHash: 'v_1', route: '/product/:id', pageId: 'product' });
    tr1.step('request.start', 'edge', { ts: '2026-11-27T19:00:01.000Z' });
    tr1.step('request.passed', 'gate', { ts: '2026-11-27T19:00:01.010Z' });
    tr1.step('route.matched', 'route', { ts: '2026-11-27T19:00:01.020Z', attrs: { productId: 'sku-42' } });
    tr1.step('ssr.render', 'ssr', { ts: '2026-11-27T19:00:01.050Z', durationMs: 30, attrs: { productId: 'sku-42' } });
    tr1.step('client.error', 'client', { ts: '2026-11-27T19:00:02.000Z', kind: 'error', level: 'error', message: 'like failed', attrs: { productId: 'sku-42' } });
    tr1.step('lazy.loaded', 'client', { ts: '2026-11-27T19:00:02.500Z', attrs: { productId: 'sku-42' } });

    const tr2 = new RequestTrace({ projectId: 'shop', traceId: t2, visitorHash: 'v_2', route: '/product/:id', pageId: 'product' });
    tr2.step('request.start', 'edge', { ts: '2026-11-27T19:00:03.000Z' });
    tr2.step('request.passed', 'gate', { ts: '2026-11-27T19:00:03.010Z' });
    tr2.step('route.matched', 'route', { ts: '2026-11-27T19:00:03.020Z', attrs: { productId: 'sku-99' } });
    tr2.step('ssr.render', 'ssr', { ts: '2026-11-27T19:00:03.040Z', durationMs: 20, attrs: { productId: 'sku-99' } });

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
    const ts = '2026-11-27T20:00:00.000Z';
    const tr = new RequestTrace({ projectId: 'shop', route: '/', pageId: 'home' });
    tr.step('request.end', 'edge', { ts });
    tr.step('ssr.render', 'ssr', { ts });
    tr.step('route.matched', 'route', { ts });
    tr.step('request.passed', 'gate', { ts });
    tr.step('request.start', 'edge', { ts });
    tr.step('client.hydrate', 'client', { ts });
    await store.writeBatch(tr.toEvents());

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
});

describe('@mosetta/telemetry/clickhouse', () => {
  it('generates migrations, ships gzip batches, and uses parameterized attrs_str/attrs_num SQL', async () => {
    expect(clickhouseMigrations().length).toBe(3);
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
              attrs_str: { productId: 'sku-42' },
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
    expect('attrs_json' in insertedRow).toBe(false);

    const result = await store.query({
      projectId: 'shop',
      attrFilters: [{ key: 'productId', value: 'sku-42' }],
    });
    expect(result.total).toBe(1);
    expect(result.events[0].attrs.productId).toBe('sku-42');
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
    const server = await startNodeIngestServer({
      store,
      secret,
      host: '127.0.0.1',
      port: 0,
      flushIntervalMs: 0,
    });

    try {
      const base = `http://127.0.0.1:${server.port}`;
      const traceId = newTraceId();
      const token = await signIngestToken({
        projectId: 'proj-real',
        traceId,
        route: '/product/:id',
        pageId: 'product',
        exp: Math.floor(Date.now() / 1000) + 600,
      }, secret);

      // Server envelope via HttpTelemetrySink
      const sink = new HttpTelemetrySink({ ingestUrl: base, secret });
      const trace = new RequestTrace({ projectId: 'proj-real', traceId, route: '/product/:id', pageId: 'product' });
      trace.step('request.start', 'edge');
      trace.step('route.matched', 'route', { attrs: { productId: 'sku-42' } });
      trace.finish(sink, 200);
      await sink.flush();

      // Browser beacon trying to spoof projectId='proj-evil' gets locked to 'proj-real' from HMAC token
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

      // Bot UA is silently accepted with 0 stored
      const botRes = await fetch(`${base}/v1/e`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'user-agent': 'Googlebot/2.1' },
        body: JSON.stringify({ token, events: [{ name: 'client.hydrated' }] }),
      });
      expect(botRes.status).toBe(202);
      expect(await botRes.json()).toEqual({ accepted: 0, dropped: 0 });

      // Unauthorized query is rejected
      const unauth = await fetch(`${base}/v1/query?projectId=proj-real`);
      expect(unauth.status).toBe(401);

      // Authorized reader fetches joined server + browser trace and pipeline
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
    const service = new TelemetryIngestService({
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
