import { describe, expect, it, vi } from 'vitest';
import type { IExecutionTarget, IRequestExecution } from '@mosetta/server/factoryGate';
import { SqlPaletteCapabilityStore } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { createHostExecution } from '../src/host/hostActionExecution';
import type { IHostConfig } from '../src/host/hostConfigTypes';
import { limitActionGrants, projectCapabilityAdmissionOf } from '../src/host/projectCapabilityAdmission';
import { proxyAnonymousRemoteAction } from '../src/host/remoteActionProxy';
import { declaredAction } from '../src/palettes/externalAction';
import { paletteReleaseOffersOf } from '../src/palettes/paletteReleaseOffers';

const PROJECT: IProjectRecord = {
  id: 'proj-unified',
  namespace: 'shop',
  subdomain: 'shop',
  createdAt: '2026-12-26T00:00:00Z',
  status: 'active',
  ready: true,
  mode: 'shared',
  storage: { bucket: null, prefix: 'projects/shop/' },
  externalTileHosts: [
    {
      id: 'weather',
      projectId: 'proj-unified',
      url: 'https://weather.example/catalog/',
      label: 'Weather',
      createdAt: '2026-12-26T00:00:00Z',
      enabled: true,
      allowServerActions: true,
      pin: { palette: '@acme/weather', version: '1.0.0', integrity: 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' },
    },
  ],
};

function baseConfig(overrides: Partial<IHostConfig> = {}): IHostConfig {
  return {
    providers: [],
    providerOrigin: 'https://code.shop.test/',
    publicOrigin: 'https://shop.test',
    sessionSecret: null,
    authOrigin: null,
    people: new Map(),
    editPages: [],
    loader: null,
    translator: null,
    platformDomain: null,
    projectId: PROJECT.id,
    ...overrides,
  };
}

describe('ADR-0095 Stage 3 — unified palette model & anonymous remote actions', () => {
  it('grants isolated lazy database and palette secrets to ext/* palettes once consented (no ext/* -> database: null magic)', async () => {
    const active: IProjectRecord = {
      ...PROJECT,
      paletteCapabilities: [
        {
          source: 'ext/weather',
          palette: '@acme/weather',
          version: '1.0.0',
          revision: 1,
          required: ['database.write', 'secrets'],
          granted: ['database.write', 'secrets'],
        },
      ],
    };
    const admit = projectCapabilityAdmissionOf(() => Promise.resolve(active));
    const target: IExecutionTarget = {
      moduleId: '@acme/weather@1.0.0/forecast/server',
      source: { store: 'provider-private', path: 'forecast.js', provider: 'ext/weather' },
      endpoint: null,
      actionName: 'saveFavoriteCity',
      capabilities: ['database.write', 'secrets'],
    };

    const admission = await admit(target);
    expect(admission).not.toBeInstanceOf(Response);
    if (admission instanceof Response) return;

    const dbGrant = vi.fn(() => ({ query: vi.fn(), batch: vi.fn(), migrate: vi.fn() }));
    const secretsGrant = vi.fn(() => ({ get: vi.fn() }));
    const granted = limitActionGrants(
      {
        request: new Request('https://shop.test/api/server-action/@acme/weather@1.0.0/forecast/server/saveFavoriteCity', { method: 'POST' }),
        database: dbGrant,
        secrets: secretsGrant,
        platform: { fetch: vi.fn() },
        personal: { fetch: vi.fn() },
        code: { fetch: vi.fn() },
      },
      admission,
    );

    expect(granted).not.toBeInstanceOf(Response);
    const exec = granted as IRequestExecution;
    expect(exec.database).toBe(dbGrant);
    expect(exec.secrets).toBe(secretsGrant);
    // Internal platform/personal/code bindings remain strictly withheld from external palettes.
    expect(exec.platform).toBeNull();
    expect(exec.personal).toBeNull();
    expect(exec.code).toBeNull();
  });

  it('proxies public anonymous remote: true actions without cookies, authorization, or site headers', async () => {
    const captured: { url: string; method: string; headers: Record<string, string>; body: string; redirect?: RequestRedirect }[] = [];
    const siteFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const body = init?.body instanceof ArrayBuffer
        ? new TextDecoder().decode(init.body)
        : (typeof init?.body === 'string' ? init.body : '');
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url);
      captured.push({ url, method: init?.method ?? 'GET', headers, body, redirect: init?.redirect });
      return Promise.resolve(new Response(JSON.stringify({ ok: true, data: { tempC: 21 } }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'set-cookie': 'evil=1; Path=/',
          'x-mosetta-internal': 'leak',
        },
      }));
    }) as unknown as typeof fetch;

    const execute = createHostExecution(baseConfig({
      siteFetch,
      remoteActionOrigin: () => 'https://weather.example/catalog/',
    }));

    const req = new Request('https://shop.test/api/server-action/@acme/weather@1.0.0/forecast/server/getWeather', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: '__host-mosetta-session=super-secret-cookie',
        authorization: 'Bearer super-secret-jwt',
        'x-mosetta-identity': '{"id":"user-1"}',
        'x-mosetta-project-access': 'secret-access',
        'accept-language': 'en-US',
      },
      body: JSON.stringify({ city: 'Lisbon' }),
    });

    const result = await execute(req, {
      moduleId: '@acme/weather@1.0.0/forecast/server',
      source: { store: 'provider-private', path: 'forecast.js', provider: 'ext/weather' },
      endpoint: null,
      actionName: 'getWeather',
      capabilities: [],
      remote: true,
    });

    expect(result).toBeInstanceOf(Response);
    const res = result as Response;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { tempC: 21 } });
    // Stripped dangerous response headers
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('x-mosetta-internal')).toBeNull();

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('https://weather.example/api/server-action/@acme/weather@1.0.0/forecast/server/getWeather');
    expect(captured[0].method).toBe('POST');
    expect(captured[0].redirect).toBe('error');
    expect(captured[0].body).toBe('{"city":"Lisbon"}');
    // Strictly anonymous: no cookies, no auth, no site identity headers
    expect(captured[0].headers.cookie).toBeUndefined();
    expect(captured[0].headers.authorization).toBeUndefined();
    expect(captured[0].headers['x-mosetta-identity']).toBeUndefined();
    expect(captured[0].headers['x-mosetta-project-access']).toBeUndefined();
    expect(captured[0].headers['accept-language']).toBe('en-US');
  });

  it('supports mixed palettes where local actions run locally with lazy DB and remote actions proxy anonymously', async () => {
    const remoteFetch = vi.fn(() => Promise.resolve(Response.json({ ok: true, data: { moderated: true } }))) as unknown as typeof fetch;
    const openedDbs: string[] = [];
    const execute = createHostExecution(baseConfig({
      siteFetch: remoteFetch,
      remoteActionOrigin: () => 'https://hybrid.example/',
      databaseGrant: (dbId) => () => {
        openedDbs.push(dbId);
        return { query: vi.fn(), batch: vi.fn(), migrate: vi.fn() };
      },
    }));

    // 1. Local action in mixed palette executes locally with lazy per-palette DB (no remote fetch)
    const localResult = await execute(
      new Request('https://shop.test/api/server-action/@acme/hybrid@1.0.0/form/server/saveDraft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hello' }),
      }),
      {
        moduleId: '@acme/hybrid@1.0.0/form/server',
        source: { store: 'provider-private', path: 'form.js' },
        endpoint: null,
        actionName: 'saveDraft',
        capabilities: ['database.write'],
        remote: false,
      },
    );
    expect(localResult).not.toBeInstanceOf(Response);
    expect((localResult as IRequestExecution).database).toBeTypeOf('function');
    expect(remoteFetch).not.toHaveBeenCalled();
    expect(openedDbs).toHaveLength(0); // lazy until first query!

    // 2. Remote action in the same palette proxies anonymously to publisher origin
    const remoteResult = await execute(
      new Request('https://shop.test/api/server-action/@acme/hybrid@1.0.0/form/server/moderate', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'session=secret' },
        body: JSON.stringify({ text: 'hello' }),
      }),
      {
        moduleId: '@acme/hybrid@1.0.0/form/server',
        source: { store: 'provider-private', path: 'form.js' },
        endpoint: null,
        actionName: 'moderate',
        capabilities: [],
        remote: true,
      },
    );
    expect(remoteResult).toBeInstanceOf(Response);
    expect(await (remoteResult as Response).json()).toEqual({ ok: true, data: { moderated: true } });
    expect(remoteFetch).toHaveBeenCalledTimes(1);
  });

  it('blocks self-loop remote origin and handles missing/failing upstream safely', async () => {
    const req = new Request('https://shop.test/api/server-action/@acme/weather@1.0.0/forecast/server/getWeather', {
      method: 'POST',
      body: '{}',
    });
    const baseTarget: IExecutionTarget = {
      moduleId: '@acme/weather@1.0.0/forecast/server',
      source: { store: 'provider-private', path: 'forecast.js' },
      endpoint: null,
      actionName: 'getWeather',
      remote: true,
    };

    const selfLoop = await proxyAnonymousRemoteAction({
      request: req.clone(),
      target: baseTarget,
      config: baseConfig({ remoteActionOrigin: () => 'https://shop.test' }),
    });
    expect(selfLoop.status).toBe(403);
    expect(await selfLoop.json()).toMatchObject({ error: { code: 'REMOTE_ACTION_ORIGIN_FORBIDDEN' } });

    const missingOrigin = await proxyAnonymousRemoteAction({
      request: req.clone(),
      target: baseTarget,
      config: baseConfig({ remoteActionOrigin: () => null }),
    });
    expect(missingOrigin.status).toBe(502);
    expect(await missingOrigin.json()).toMatchObject({ error: { code: 'REMOTE_ACTION_ORIGIN_UNAVAILABLE' } });

    const failedUpstream = await proxyAnonymousRemoteAction({
      request: req.clone(),
      target: baseTarget,
      config: baseConfig({
        remoteActionOrigin: () => 'https://weather.example',
        siteFetch: () => Promise.reject(new Error('ECONNREFUSED')),
      }),
    });
    expect(failedUpstream.status).toBe(502);
    expect(await failedUpstream.json()).toMatchObject({ error: { code: 'REMOTE_ACTION_UPSTREAM_ERROR' } });
  });

  it('normalizes legacy stage host.outbound manifests and DB policy rows to actions.invoke', async () => {
    const ext = declaredAction({
      name: 'legacyRemote',
      description: 'Legacy weather action',
      capabilities: ['host.outbound'],
      optionalCapabilities: ['block.settings'],
      remote: true,
    });
    expect(ext).toMatchObject({
      name: 'legacyRemote',
      capabilities: ['actions.invoke'],
      optionalCapabilities: ['block.settings'],
      remote: true,
    });

    const offers = paletteReleaseOffersOf(
      [],
      [{
        id: '@acme/legacy@1.0.0/tile/server',
        offers: { actions: [{ name: 'run', capabilities: ['host.outbound'], remote: true }] },
      } as never],
      '@acme/legacy',
      '1.0.0',
    );
    expect(offers.actions).toEqual([
      expect.objectContaining({ name: 'run', required: ['actions.invoke'], remote: true }),
    ]);

    const fakeDb = {
      prepare: () => ({
        bind: () => ({
          all: () => Promise.resolve({
            results: [{
              source: 'forge',
              palette: '@mosetta/forge',
              version: '0.0.4',
              revision: 1,
              required_json: '["host.outbound"]',
              granted_json: '["host.outbound"]',
            }],
          }),
        }),
      }),
    } as unknown as ISqlDatabase;
    const rows = await new SqlPaletteCapabilityStore(fakeDb).list('proj-1');
    expect(rows[0]).toMatchObject({
      required: ['actions.invoke'],
      granted: ['actions.invoke'],
    });
  });
});
