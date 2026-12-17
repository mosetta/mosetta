import { describe, expect, it } from 'vitest';
import { acceptBeacon, BEACON_MAX_BYTES } from '../src/beacon';
import { ClientTelemetry } from '../src/client';
import type { ITelemetryEvent } from '../src/types';
import { TelemetryTokenService } from '../src/token';
import { TraceIdGenerator } from '../src/uuidv7';

describe('@mosetta/telemetry-core/token', () => {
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

describe('@mosetta/telemetry-core/client', () => {
  it('batches browser events, deduplicates rapid error bursts, and falls back to sendBeacon on unload', async () => {
    const sent: Array<{ url: string; body: string }> = [];
    const beacons: string[] = [];
    const client = new ClientTelemetry(
      {
        ingestUrl: 'https://other.invalid/external',
        ingestToken: 'mst_fake.sig',
        traceId: TraceIdGenerator.newTraceId(),
        projectId: 'proj-1',
        route: '/product/:id',
      },
      {
        autoAttach: false,
        flushIntervalMs: 60_000,
        errorFlushMs: 60_000,
        sendBeacon: (url) => {
          beacons.push(url);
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
    expect(sent[0].url).toBe('/__mosetta__/t');
    expect(beacons).toEqual(['/__mosetta__/t']);
    client.dispose();
  });
});

describe('Signed first-party beacons', () => {
  const tokenSecret = 'test-first-party-signing-key';
  const site = 'https://shop.test';
  const request = (ua = 'node') => new Request(site + '/__mosetta__/t', {
    method: 'POST', headers: { origin: site, 'user-agent': ua },
  });
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

  it('authenticates, scopes and sanitizes the entire batch before delivery', async () => {
    const traceId = TraceIdGenerator.newTraceId();
    const claims = { projectId: 'site-a', traceId, visitorHash: 'visitor', exp: Math.floor(Date.now() / 1000) + 600 };
    const token = await TelemetryTokenService.signIngestToken(claims, tokenSecret);
    const received: ITelemetryEvent[] = [];
    const sink = { emit: (batch: readonly ITelemetryEvent[]) => received.push(...batch) };
    const target = { tokenSecret, projectId: 'site-a', sink };
    const events = [{ name: 'client.error', projectId: 'site-b', stage: 'edge', traceId: 'spoofed', attrs: { password: 'a' } }];
    const body = bytes({ token, events });
    for (const malformed of [bytes(null), bytes({ token, events: [null] }), bytes({ token, events: [...events, {}] }),
      bytes({ token, events: [{ name: 'bad', attrs: [] }] }), bytes({ token, events: [{ name: 'bad', level: 'unknown' }] }),
      bytes({ token, events: [{ name: '  ' }] }), new Uint8Array([0xff]), new TextEncoder().encode('{')]) {
      expect((await acceptBeacon(request(), malformed, target)).status).toBe(400);
    }
    expect((await acceptBeacon(request(), new Uint8Array(BEACON_MAX_BYTES + 1), target)).status).toBe(413);
    expect((await acceptBeacon(request(), bytes({ token: 'bad', events }), target)).status).toBe(403);
    expect((await acceptBeacon(request(), body, { ...target, projectId: 'site-b' })).status).toBe(403);
    const foreign = new Request(site + '/__mosetta__/t', { method: 'POST', headers: { origin: 'https://other.test' } });
    expect((await acceptBeacon(foreign, body, target)).status).toBe(403);
    const bot = await acceptBeacon(request('Googlebot/2.1'), body, target);
    expect(await bot.json()).toEqual({ accepted: 0, dropped: 0 });
    expect(received).toHaveLength(0);
    const result = await acceptBeacon(request(), body, target);
    expect(result.status).toBe(202);
    expect(result.headers.get('X-Mosetta-Trace-Id')).toBe(traceId);
    expect(received).toMatchObject([{
      projectId: 'site-a', traceId, stage: 'client', host: 'shop.test', visitorHash: 'visitor', attrs: { password: '[REDACTED]' },
    }]);
  });

  it('tags browser events with the signed experiment claims, which win over browser values', async () => {
    const traceId = TraceIdGenerator.newTraceId();
    const experiments = '{"@mosetta/experiments:pricing_split":"bold"}';
    const exp = Math.floor(Date.now() / 1000) + 600;
    const token = await TelemetryTokenService.signIngestToken({ projectId: 'site-a', traceId, experiments, experimentsPreview: true, exp }, tokenSecret);
    const received: ITelemetryEvent[] = [];
    const target = { tokenSecret, projectId: 'site-a', sink: { emit: (batch: readonly ITelemetryEvent[]) => received.push(...batch) } };
    const events = [{ name: 'cta.click', attrs: { experiments: '{"forged":"A"}' } }, { name: 'cta.view' }];
    expect((await acceptBeacon(request(), bytes({ token, events }), target)).status).toBe(202);
    expect(received.map(({ name, attrs }) => ({ name, attrs }))).toEqual([
      { name: 'cta.click', attrs: { experiments, experimentsPreview: true } },
      { name: 'cta.view', attrs: { experiments, experimentsPreview: true } },
    ]);
    // A token without the claims leaves what the browser sent.
    const plain = await TelemetryTokenService.signIngestToken({ projectId: 'site-a', traceId, exp }, tokenSecret);
    received.length = 0;
    await acceptBeacon(request(), bytes({ token: plain, events }), target);
    expect(received.map(({ attrs }) => attrs)).toEqual([{ experiments: '{"forged":"A"}' }, {}]);
  });

  it('bounds signed visitor traffic across traces and isolates projects', async () => {
    const sink = { emit: () => undefined };
    const send = async (projectId: string) => {
      const token = await TelemetryTokenService.signIngestToken({
        projectId, traceId: TraceIdGenerator.newTraceId(), visitorHash: 'same-visitor', exp: Math.floor(Date.now() / 1000) + 600,
      }, tokenSecret);
      return acceptBeacon(request(), bytes({ token, events: [{ name: 'probe' }] }), { tokenSecret, projectId, sink });
    };
    for (let i = 0; i < 180; i++) expect((await send('first')).status).toBe(202);
    expect((await send('first')).status).toBe(429);
    expect((await send('second')).status).toBe(202);
  });
});
