import { describe, expect, it, vi } from 'vitest';
import { ClientTelemetry } from '@mosetta/telemetry-core/client';
import { HttpTelemetrySink } from '@mosetta/telemetry-core/http';
import { TelemetryTokenService } from '@mosetta/telemetry-core/token';
import { TELEMETRY_BEACON_PATH, hostCapabilitiesOf, hostNeedsEditors, readSourceMap, createProjectMapReader } from '../../host-platform/src/host';
import type { IHostConfig } from '../../host-platform/src/host';
import { tryCommandDoor } from '../../host-platform/src/host/hostDoors';
import { fetchPaletteService, paletteDatabaseId } from '../../host-platform/src/host/paletteService';

const secret = 'fixture-source-map-service-token';
const artifact = '@demo/shop@1.2.3/card/card.component.js.map';
const projectId = 'project-1';

describe('private artifact source maps', () => {
  it('does not probe another package on a shared private origin', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(Response.json({ version: 3 })));
    const read = createProjectMapReader([{
      store: 'private-code', source: 'source', name: 'tenant', palettes: ['@demo/shop'], intent: 'read',
      connector: { transport: 'web', url: 'https://store.test/' },
    }], fetchImpl);
    expect(await read('@demo/shop-extra@1.2.3/orphan.js.map')).toBeNull();
    expect(await read('../private.js.map')).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await read(artifact)).toBe('{"version":3}');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('requires a service credential and resolves exactly one project-relative map', async () => {
    const readProjectMap = vi.fn(() => Promise.resolve('{"version":3}'));
    const get = (key = artifact, token = secret, method = 'GET', configured = secret) => {
      const url = new URL('https://api.test/v1/internal/source-map');
      url.search = new URLSearchParams({ projectId, artifact: key }).toString();
      return readSourceMap(new Request(url, { method, headers: { authorization: 'Bearer ' + token } }), { secret: configured, readProjectMap });
    };
    expect((await get(artifact, 'bad')).status).toBe(403);
    expect((await get(artifact, secret, 'POST')).status).toBe(405);
    expect((await get(artifact, secret, 'GET', '')).status).toBe(404);
    for (const key of ['../' + artifact, 'x/%2e%2e/' + artifact, '/' + artifact, 'sources.zip', 'a//file.js.map']) {
      expect((await get(key)).status).toBe(400);
    }
    expect(readProjectMap).not.toHaveBeenCalled();
    const res = await get();
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.json()).toEqual({ version: 3 });
    expect(readProjectMap).toHaveBeenCalledWith(projectId, artifact);
  });
});

describe('first-party telemetry', () => {
  it('passes a sanitized signed browser batch through an arbitrary HTTP sink without exposing a reader', async () => {
    const transport = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(Response.json({})));
    const sink = new HttpTelemetrySink({ ingestUrl: 'https://collector.test', secret, fetchImpl: transport });
    const config = { projectId, telemetry: { sink, tokenSecret: secret } } as unknown as IHostConfig;
    expect(hostCapabilitiesOf(config)).not.toHaveProperty('telemetry');
    expect(hostNeedsEditors('/__mosetta__/telemetry/query')).toBe(false);
    const token = await TelemetryTokenService.signIngestToken({ projectId, traceId: 'original', exp: Date.now() / 1000 + 60 }, secret);
    const sendBeacon = vi.fn(() => true);
    const client = new ClientTelemetry({ ingestUrl: 'https://other.invalid/', traceId: 'forged', ingestToken: token }, { sendBeacon, autoAttach: false });
    client.record({ name: 'client.test', attrs: { password: 'private' } });
    await client.flush(true);
    const [url, body] = sendBeacon.mock.calls[0] as unknown as [string, string];
    expect(url).toBe(TELEMETRY_BEACON_PATH);
    const request = new Request(new URL(url, 'https://site.test'), { method: 'POST', body });
    const res = await tryCommandDoor(url, request, { config, keepAlive: (work) => work });
    expect(res?.status).toBe(202);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(JSON.parse(transport.mock.calls[0][1]?.body as string)).toMatchObject({
      events: [{ projectId, traceId: 'original', name: 'client.test', host: 'site.test' }],
    });
    expect(JSON.stringify(transport.mock.calls)).not.toContain('private');
  });

  it('keeps the project database and outbound identity isolated across tenants', async () => {
    const binding = { projectId, palette: '@demo/metrics' };
    const service = { palette: binding.palette, alias: 'service', endpoint: 'https://collector.test/api', header: 'x-service-key', secret };
    expect(await paletteDatabaseId(binding)).not.toBe(await paletteDatabaseId({ ...binding, projectId: 'other' }));
    expect(await paletteDatabaseId(binding)).not.toBe(await paletteDatabaseId({ ...binding, palette: 'other' }));
    const request = new Request('https://site.test/__mosetta__/bindings/service/stats', {
      headers: { authorization: 'Bearer forged', 'x-mosetta-project-id': 'other' },
    });
    const fetchImpl = vi.fn(() => Promise.resolve(Response.json({})));
    vi.stubGlobal('fetch', fetchImpl);
    try {
      await expect(fetchPaletteService(request, { ...binding, palette: 'other' }, service)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await fetchPaletteService(request, binding, service);
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(new URL('https://collector.test/api/stats'), expect.objectContaining({
        redirect: 'error', headers: { 'x-mosetta-project-id': projectId, 'x-service-key': secret, 'content-type': 'application/json' },
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
