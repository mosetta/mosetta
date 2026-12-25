import { describe, expect, it, vi } from 'vitest';
import type { ITelemetryEvent } from '@mosetta/telemetry-core';
import { ClientTelemetry } from '@mosetta/telemetry-core/client';
import { HttpTelemetrySink } from '@mosetta/telemetry-core/http';
import { TelemetryTokenService } from '@mosetta/telemetry-core/token';
import { TELEMETRY_BEACON_PATH, hostCapabilitiesOf, hostNeedsEditors, readSourceMap, createProjectMapReader } from '../../host-platform/src/host';
import type { IHostConfig } from '../../host-platform/src/host';
import { tryCommandDoor } from '../../host-platform/src/host/hostDoors';
import { runnerPhases, startHostRequestTrace } from '../../host-platform/src/host/hostTelemetry';
import { finishRunnerResponse } from '../../host-platform/src/host/hostActionTelemetry';
import { applyGateTelemetry } from '../../server/src/factory/gateTelemetry';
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
  it.each(['action', 'ssr'])('keeps %s phase durations distinct from elapsed time and removes arbitrary headers', async (stage) => {
    const events: ITelemetryEvent[] = [];
    const sink = { emit(batch: readonly ITelemetryEvent[]) {
      events.push(...batch);
    } };
    const config = { projectId, telemetry: { sink } } as unknown as IHostConfig;
    const isAction = stage === 'action';
    const path = isAction ? '/api/server-action/@demo/shop@1.0.0/cart/server/read' : '/shop';
    const request = new Request('https://site.test' + path + '?secret=private-query', { method: isAction ? 'POST' : 'GET' });
    const session = await startHostRequestTrace(request, config, { enabled: true, isAction });
    const raw = new Response('ok', { headers: {
      'content-type': isAction ? 'application/json' : 'text/html',
      'server-timing': 'admission;dur=7, render;dur=81;desc="private-detail", render;dur=91, extra;dur=6, cache;dur=-5',
    } });
    const answer = await applyGateTelemetry(request, raw, session.factoryTelemetry);
    const response = finishRunnerResponse(answer, session, { shared: false });
    expect(await response.text()).toBe('ok');
    expect(events.filter(event => event.name === 'runner.phase')).toMatchObject([
      { projectId, stage, traceId: session.trace?.traceId, attrs: { phase: 'admission', offsetMs: expect.any(Number) }, durationMs: 7 },
      { projectId, stage, traceId: session.trace?.traceId, attrs: { phase: 'render', offsetMs: expect.any(Number) }, durationMs: 81 },
    ]);
    for (const name of ['request.end', isAction ? 'action.call' : 'ssr.render']) {
      expect(events.filter(event => event.name === name)).toHaveLength(1);
    }
    expect(events.find(event => event.name === (isAction ? 'action.call' : 'ssr.render'))?.attrs.offsetMs).toBe(0);
    expect(JSON.stringify(events)).not.toMatch(/private-query|private-detail/);
  });

  it('reconstructs runner.phase offsets across parallel, nested route and aligned render stages', () => {
    const ssrResponse = new Response('ok', {
      headers: {
        'server-timing': 'epoch;dur=3, generation;dur=5, icon;dur=1, cache;dur=1, catalog;dur=2, compose;dur=4, route;dur=12, render;dur=65',
      },
    });
    const ssrRecorded: Array<[string, number, number]> = [];
    runnerPhases(ssrResponse, (name, durationMs, offsetMs) => {
      ssrRecorded.push([name, durationMs, offsetMs]);
    }, { runnerStartOffsetMs: 4, runnerEndOffsetMs: 90 });
    expect(ssrRecorded).toEqual([
      ['epoch', 3, 4],
      ['generation', 5, 4],
      ['icon', 1, 9],
      ['cache', 1, 10],
      ['catalog', 2, 11],
      ['compose', 4, 13],
      ['route', 12, 11],
      ['render', 65, 25],
    ]);

    const actionResponse = new Response('ok', {
      headers: { 'server-timing': 'epoch;dur=2, catalog;dur=4, admission;dur=6, render;dur=30' },
    });
    const actionRecorded: Array<[string, number, number]> = [];
    runnerPhases(actionResponse, (name, durationMs, offsetMs) => {
      actionRecorded.push([name, durationMs, offsetMs]);
    }, { runnerStartOffsetMs: 3, runnerEndOffsetMs: 50 });
    expect(actionRecorded).toEqual([
      ['epoch', 2, 3],
      ['catalog', 4, 5],
      ['admission', 6, 9],
      ['render', 30, 20],
    ]);
  });

  it('does not record phases for other content types, oversized timings or absent sinks', async () => {
    const emit = vi.fn();
    const config = { projectId, telemetry: { sink: { emit } } } as unknown as IHostConfig;
    const request = new Request('https://site.test/');
    for (const [type, timing, telemetry] of [
      ['text/plain', 'render;dur=1', config.telemetry],
      ['text/html', 'render;dur=1, ' + 'x'.repeat(4096), config.telemetry],
      ['text/html', 'render;dur=1', null],
    ] as const) {
      const session = await startHostRequestTrace(request, { ...config, telemetry }, { enabled: true });
      const response = new Response('ok', { headers: { 'content-type': type, 'server-timing': timing } });
      finishRunnerResponse(response, session, { shared: false });
      expect(session.trace?.toEvents().some(event => event.name === 'runner.phase')).toBe(false);
    }
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it('keeps both isolate delivery and the response independent of a failed sink', async () => {
    const emit = vi.fn(() => {
      throw new Error('collector unavailable');
    });
    const config = { projectId, telemetry: { sink: { emit } } } as unknown as IHostConfig;
    const session = await startHostRequestTrace(new Request('https://site.test/'), config, { enabled: true });
    await session.factoryTelemetry?.emitEvents?.(session.trace!.toEvents());
    const response = finishRunnerResponse(new Response('ok'), session, { shared: false });
    expect(await response.text()).toBe('ok');
    expect(emit).toHaveBeenCalledTimes(2);
  });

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
