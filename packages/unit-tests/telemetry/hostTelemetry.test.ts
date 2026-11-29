import { describe, expect, it } from 'vitest';
import {
  HOST_PROJECT,
  TELEMETRY_BEACON_PATH,
  TELEMETRY_PATH,
  handleHostTelemetry,
  hostCapabilitiesOf,
  hostNeedsEditors,
  hostTelemetryOf,
} from '../../host-platform/src/host';
import type { IHostConfig } from '../../host-platform/src/host';
import { RequestTrace, TraceIdGenerator } from '@mosetta/telemetry';
import { MemoryTelemetryStore } from '@mosetta/telemetry/memory';
import { TelemetryIngestController } from '@mosetta/telemetry/ingest';
import { HttpTelemetryReader, HttpTelemetrySink } from '@mosetta/telemetry/remote';
import { TelemetryNodeIngestServer } from '@mosetta/telemetry/ingest-node';
import { TelemetryTokenService } from '@mosetta/telemetry/token';

describe('host telemetry integration', () => {
  it('declares telemetry capability only when a reader is configured and requires editors on telemetry paths', () => {
    const base = {
      providers: [],
      providerOrigin: '',
      publicOrigin: 'https://shop.mosetta.org',
      sessionSecret: null,
      authOrigin: null,
      people: new Map(),
      editPages: ['/workbench'],
      loader: null,
      translator: null,
      platformDomain: null,
    } satisfies IHostConfig;

    expect(hostCapabilitiesOf(base).telemetry).toBeUndefined();
    expect(hostNeedsEditors(TELEMETRY_PATH)).toBe(true);
    expect(hostNeedsEditors(`${TELEMETRY_PATH}/query`)).toBe(true);
    expect(hostNeedsEditors(`${TELEMETRY_PATH}/pipeline`)).toBe(true);
    expect(hostNeedsEditors(`${TELEMETRY_PATH}/tail`)).toBe(true);
    expect(hostNeedsEditors(TELEMETRY_BEACON_PATH)).toBe(false);

    const configured = hostTelemetryOf({
      TELEMETRY_INGEST_URL: 'http://telemetry-ingest:9100',
      TELEMETRY_INGEST_SECRET: 'host-secret',
    });
    expect(configured).not.toBeNull();
    expect(configured?.browserIngestUrl).toBe(TELEMETRY_BEACON_PATH);
    expect(hostCapabilitiesOf({ ...base, telemetry: configured }).telemetry).toBe(TELEMETRY_PATH);
  });

  it('proxies host telemetry query and pipeline scoped strictly to the site projectId', async () => {
    const secret = 'host-telemetry-integration-secret';
    const store = new MemoryTelemetryStore(1000);
    const server = await TelemetryNodeIngestServer.start({ store, secret, host: '127.0.0.1', port: 0, flushIntervalMs: 0 });
    try {
      const ingestUrl = `http://127.0.0.1:${server.port}`;
      const sink = new HttpTelemetrySink({ ingestUrl, secret });
      const reader = new HttpTelemetryReader({ ingestUrl, secret });

      const tA = TraceIdGenerator.newTraceId();
      const trA = new RequestTrace({ projectId: 'site-a', traceId: tA, route: '/product/:id', pageId: 'product' });
      trA.step('request.start', 'edge');
      trA.step('request.passed', 'gate');
      trA.step('route.matched', 'route', { attrs: { productId: 'sku-77' } });
      trA.finish(sink, 200);

      const trB = new RequestTrace({ projectId: 'site-b', traceId: TraceIdGenerator.newTraceId(), route: '/product/:id', pageId: 'product' });
      trB.step('request.start', 'edge', { attrs: { productId: 'sku-77' } });
      trB.finish(sink, 200);
      await sink.flush();

      // Browser posts a non-fatal client.error under signed token for site-a
      const token = await TelemetryTokenService.signIngestToken({
        projectId: 'site-a',
        traceId: tA,
        route: '/product/:id',
        pageId: 'product',
        exp: Math.floor(Date.now() / 1000) + 600,
      }, secret);
      const beacon = await fetch(`${ingestUrl}/v1/e`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'user-agent': 'Mozilla/5.0 Safari/605' },
        body: JSON.stringify({
          token,
          events: [
            { name: 'client.error', kind: 'error', level: 'error', message: 'Like button failed', attrs: { productId: 'sku-77' } },
            { name: 'lazy.loaded', kind: 'event', level: 'info', attrs: { productId: 'sku-77' } },
          ],
        }),
      });
      expect(beacon.status).toBe(202);

      // Host endpoint ignores any foreign ?projectId=site-b query parameter and scopes to site-a
      const qRes = await handleHostTelemetry(
        new Request('https://shop.mosetta.org/__mosetta__/telemetry/query?projectId=site-b&attr.productId=sku-77'),
        'site-a',
        reader,
      );
      expect(qRes.status).toBe(200);
      const qBody = await qRes.json() as { total: number; events: Array<{ projectId: string; name: string }> };
      expect(qBody.total).toBe(3);
      expect(qBody.events.every((e) => e.projectId === 'site-a')).toBe(true);
      expect(qBody.events.map((e) => e.name).sort()).toEqual(['client.error', 'lazy.loaded', 'route.matched']);

      const pRes = await handleHostTelemetry(
        new Request('https://shop.mosetta.org/__mosetta__/telemetry/pipeline?route=/product/:id'),
        'site-a',
        reader,
      );
      expect(pRes.status).toBe(200);
      const pBody = await pRes.json() as { rootTraces: number; totalErrors: number; nodes: Array<{ name: string }> };
      expect(pBody.rootTraces).toBe(1);
      expect(pBody.totalErrors).toBe(1);
      expect(pBody.nodes.some((n) => n.name === 'client.error')).toBe(true);
      expect(pBody.nodes.some((n) => n.name === 'lazy.loaded')).toBe(true);

      // Unavailable reader returns 503
      const missing = await handleHostTelemetry(
        new Request('https://shop.mosetta.org/__mosetta__/telemetry/query'),
        HOST_PROJECT,
        null,
      );
      expect(missing.status).toBe(503);

      // Direct TelemetryIngestController also handles /__mosetta__/t alias (VPS Caddy path)
      const direct = new TelemetryIngestController({ store, secret, flushIntervalMs: 0, filterBots: false });
      const aliasRes = await direct.handle(new Request('http://telemetry-ingest:9100/__mosetta__/t', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({ token, events: [{ name: 'client.hydrated' }] }),
      }));
      expect(aliasRes.status).toBe(202);
      await direct.close();
    } finally {
      await server.close();
    }
  });
});
