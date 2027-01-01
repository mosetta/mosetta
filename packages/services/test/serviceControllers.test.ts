import { signToken } from '@mosetta/host-platform/tokens';
import type { ISession } from '@mosetta/host-platform/tokens';
import { BLOCK_HEADER, BLOCK_ORIGIN_HEADER, SERVICE_CALL_HEADER } from '@mosetta/server-action/core';
import { describe, expect, it, vi } from 'vitest';
import {
  INSTALLATIONS_PATH,
  invalidateServiceConnections,
  SERVICES_PATH,
  SealedServiceConnections,
  ServiceConnectionClient,
  ServiceDefaultsCoordinator,
  ServiceHandshakeController,
  ServiceManagementController,
  ServiceProtocolCodec,
  ServiceProxyClient,
  SqlServiceInstallations,
} from '../src/protocolEntry';
import type {
  IHeldValues,
  IInstallation,
  IInstallations,
  IServiceConnection,
  IServiceConnections,
  IServicesHost,
} from '../src/protocolEntry';
import type { IServiceTechnicalPort } from '../src/serviceTechnicalIo';

const SESSION: ISession = {
  sub: 'u_owner',
  via: 'github',
  login: 'alice',
  iat: Math.floor(Date.now() / 1000) - 10,
  exp: Math.floor(Date.now() / 1000) + 600,
};

function memoryHeldValues(): IHeldValues {
  const store = new Map<string, string>();
  const key = (projectId: string, name: string) => `${projectId}:${name}`;
  return {
    hold: (projectId, name, value) => {
      store.set(key(projectId, name), value);
      return Promise.resolve();
    },
    held: (projectId, name) => Promise.resolve(store.get(key(projectId, name)) ?? null),
    heldNames: (projectId) => Promise.resolve(
      [...store.keys()].filter((k) => k.startsWith(`${projectId}:`)).map((k) => k.slice(projectId.length + 1)),
    ),
    release: (projectId, name) => Promise.resolve(store.delete(key(projectId, name))),
  };
}

function memoryInstallations(): IInstallations & { readonly rows: Map<string, IInstallation> } {
  const rows = new Map<string, IInstallation>();
  return {
    rows,
    create: (inst) => {
      rows.set(inst.id, inst);
      return Promise.resolve();
    },
    byId: (id) => Promise.resolve(rows.get(id) ?? null),
    list: () => Promise.resolve([...rows.values()]),
    setStatus: (id, status) => {
      const existing = rows.get(id);
      if (existing) rows.set(id, { ...existing, status });
      return Promise.resolve();
    },
  };
}

function memoryTechnical(installations: IInstallations | null): IServiceTechnicalPort & {
  readonly states: string[];
} {
  const states: string[] = [];
  return {
    states,
    outgoing: () => Promise.resolve({
      finish: () => {
        states.push('outgoing.finish');
        return Promise.resolve();
      },
      uncertain: () => {
        states.push('outgoing.uncertain');
        return Promise.resolve();
      },
    }),
    incoming: () => Promise.resolve({
      create: async (inst) => {
        states.push('incoming.create');
        await installations?.create(inst);
      },
      refuse: () => {
        states.push('incoming.refuse');
        return Promise.resolve();
      },
      uncertain: () => {
        states.push('incoming.uncertain');
        return Promise.resolve();
      },
    }),
    remove: async (inst) => {
      states.push('remove');
      await installations?.setStatus(inst.id, 'removed');
    },
  };
}

describe('SealedServiceConnections & SqlServiceInstallations', () => {
  it.each(['single', 'all'])('discards late name lookups after %s cache invalidation', async scope => {
    const values = memoryHeldValues();
    const projectId = crypto.randomUUID();
    const connections = new SealedServiceConnections({ values, projectId, now: () => 1234 });
    const slow = Promise.withResolvers<string[]>();
    const reads = vi.spyOn(values, 'heldNames').mockReturnValueOnce(slow.promise);
    const stale = connections.declined();
    const key = ServiceProtocolCodec.declinedSecretName('assistant');
    await values.hold(projectId, key, JSON.stringify({ brand: 'assistant' }), 'alice');
    invalidateServiceConnections(scope === 'all' ? undefined : projectId);
    const fresh = connections.declined();
    slow.resolve([]);
    await stale;
    await expect(fresh).resolves.toEqual(new Set(['assistant']));
    await expect(connections.declined()).resolves.toEqual(new Set(['assistant']));
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('caches names within TTL, invalidates on mutations, and clears decline on reconnect', async () => {
    const held = memoryHeldValues();
    let clock = 1_000;
    const heldNamesSpy = vi.spyOn(held, 'heldNames');
    const connections = new SealedServiceConnections({
      values: held,
      projectId: `proj-${crypto.randomUUID()}`,
      now: () => clock,
      cacheMs: 5_000,
    });

    expect(await connections.list()).toEqual([]);
    expect(await connections.get('assistant')).toBeNull();
    expect(heldNamesSpy).toHaveBeenCalledTimes(1);

    await connections.decline('assistant', 'alice');
    expect(await connections.declined()).toEqual(new Set(['assistant']));

    const conn: IServiceConnection = {
      brand: 'assistant',
      publisher: 'https://pub.test',
      installation: 'ins_1',
      key: 'msi_1.secret',
      version: '1.0.0',
      grant: ['@code'],
      at: '2026-01-01T00:00:00Z',
      by: 'alice',
    };
    await connections.put(conn);
    expect(await connections.declined()).toEqual(new Set());
    expect(await connections.get('assistant')).toEqual(conn);
    expect(await connections.list()).toEqual([conn]);

    clock += 10_000;
    expect(await connections.remove('assistant')).toBe(true);
    expect(await connections.get('assistant')).toBeNull();
  });

  it('persists and decodes installations via SqlServiceInstallations', async () => {
    const rows = new Map<string, unknown[]>();
    const columns = ['id', 'key_hash', 'consumer', 'brand', 'version', 'grant_list', 'person', 'status', 'created_at'];
    const db = {
      query: (sql: string, params: unknown[]) => {
        if (sql.startsWith('CREATE TABLE')) return Promise.resolve({ columns: [], rows: [] });
        if (sql.startsWith('INSERT INTO')) {
          rows.set(String(params[0]), [...params]);
          return Promise.resolve({ columns: [], rows: [] });
        }
        if (sql.includes('WHERE id = ?') && sql.startsWith('SELECT')) {
          const found = rows.get(String(params[0]));
          return Promise.resolve({ columns, rows: found ? [found] : [] });
        }
        if (sql.startsWith('SELECT')) {
          return Promise.resolve({ columns, rows: [...rows.values()] });
        }
        if (sql.startsWith('UPDATE')) {
          const found = rows.get(String(params[1]));
          if (found) found[7] = params[0];
          return Promise.resolve({ columns: [], rows: [] });
        }
        return Promise.resolve({ columns: [], rows: [] });
      },
    };
    const store = new SqlServiceInstallations(() => db);
    const inst: IInstallation = {
      id: 'ins_abc',
      keyHash: 'h'.repeat(64),
      consumer: 'https://shop.test',
      brand: 'assistant',
      version: '1.0.0',
      grant: ['@code'],
      person: { id: 'u1', via: 'github', login: 'alice' },
      status: 'active',
      createdAt: '2026-01-01T00:00:00Z',
    };
    await store.create(inst);
    expect(await store.byId('ins_abc')).toEqual(inst);
    expect(await store.list()).toEqual([inst]);
    await store.setStatus('ins_abc', 'revoked');
    expect((await store.byId('ins_abc'))?.status).toBe('revoked');
  });
});

describe('ServiceHandshakeController', () => {
  it('confirms valid consumer proofs and rejects expired, mismatched, or unknown proofs', async () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const host: IServicesHost = {
      secret: 'handshake-secret',
      connections: null,
      installations: null,
      fetch: () => Promise.resolve(new Response(null, { status: 404 })),
      runAction: null,
      now: () => now,
    };
    const controller = new ServiceHandshakeController(host);

    const token = await signToken({
      aud: 'service-proof:shop.test',
      publisher: 'https://pub.test',
      brand: 'assistant',
      version: '1.0.0',
      grant: ['@code'],
      exp: Math.floor(now.getTime() / 1000) + 120,
    }, 'handshake-secret');
    const ok = await controller.handleInstallations(new Request(`https://shop.test${INSTALLATIONS_PATH}/msp_${token}`));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ publisher: 'https://pub.test', brand: 'assistant', version: '1.0.0', grant: ['@code'] });

    const wrongHost = await controller.handleInstallations(new Request(`https://other.test${INSTALLATIONS_PATH}/msp_${token}`));
    expect(wrongHost.status).toBe(404);

    const badPrefix = await controller.handleInstallations(new Request(`https://shop.test${INSTALLATIONS_PATH}/bad_token`));
    expect(badPrefix.status).toBe(404);

    const malformedPercent = await controller.handleInstallations(new Request(`https://shop.test${INSTALLATIONS_PATH}/%ZZ`));
    expect(malformedPercent.status).toBe(404);
    expect(await malformedPercent.json()).toEqual({ error: { code: 'NO_SUCH_PROOF' } });

    const unknownTail = await controller.handleInstallations(new Request(`https://shop.test${INSTALLATIONS_PATH}/extra`, { method: 'POST' }));
    expect(unknownTail.status).toBe(404);

    const badMethod = await controller.handleInstallations(new Request(`https://shop.test${INSTALLATIONS_PATH}`, { method: 'PATCH' }));
    expect(badMethod.status).toBe(405);
  });

  it('handles publisher install happy path, validation refusals, 404, refusal verdict, status, and DELETE', async () => {
    const installations = memoryInstallations();
    const technical = memoryTechnical(installations);
    const now = new Date('2026-06-01T00:00:00Z');
    let actionReply: () => Response = () => Response.json({ ok: true });
    const host: IServicesHost = {
      secret: 'pub-secret',
      technical,
      connections: null,
      installations,
      now: () => now,
      runAction: () => Promise.resolve(actionReply()),
      fetch: () => Promise.resolve(Response.json({
        publisher: 'https://pub.test',
        brand: 'assistant',
        version: '1.0.0',
        grant: ['@code'],
        expiresAtMs: now.getTime() + 60_000,
      })),
    };
    const controller = new ServiceHandshakeController(host);

    const badJson = await controller.handleInstallations(new Request(`https://pub.test${INSTALLATIONS_PATH}`, { method: 'POST', body: 'not-json' }));
    expect(badJson.status).toBe(400);

    const selfOrigin = await controller.handleInstallations(new Request(`https://pub.test${INSTALLATIONS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ consumer: 'https://pub.test', brand: 'assistant', version: '1.0.0', grant: ['@code'], proof: 'msp_x' }),
    }));
    expect(selfOrigin.status).toBe(400);

    const payload = JSON.stringify({
      consumer: 'https://shop.test',
      brand: 'assistant',
      version: '1.0.0',
      grant: ['@code'],
      person: { id: 'u1', via: 'github', login: 'alice' },
      proof: 'msp_valid',
    });

    actionReply = () => new Response('missing', { status: 404 });
    const notOffered = await controller.handleInstallations(new Request(`https://pub.test${INSTALLATIONS_PATH}`, { method: 'POST', body: payload }));
    expect(notOffered.status).toBe(404);
    expect(await notOffered.json()).toMatchObject({ error: { code: 'SERVICE_NOT_OFFERED' } });

    actionReply = () => Response.json({ ok: false, message: 'denied by policy' });
    const refused = await controller.handleInstallations(new Request(`https://pub.test${INSTALLATIONS_PATH}`, { method: 'POST', body: payload }));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: { code: 'INSTALL_REFUSED', message: 'denied by policy' } });

    actionReply = () => Response.json({ ok: true });
    const installed = await controller.handleInstallations(new Request(`https://pub.test${INSTALLATIONS_PATH}`, { method: 'POST', body: payload }));
    expect(installed.status).toBe(200);
    const { installation, key } = await installed.json() as { installation: string; key: string };
    expect(installation).toMatch(/^ins_/);
    expect(key).toMatch(/^msi_ins_/);

    const statusOk = await controller.handleInstallations(new Request(`https://pub.test${INSTALLATIONS_PATH}`, {
      headers: { authorization: `Bearer ${key}` },
    }));
    expect(statusOk.status).toBe(200);
    expect(await statusOk.json()).toMatchObject({ installation, status: 'active' });

    const statusBad = await controller.handleInstallations(new Request(`https://pub.test${INSTALLATIONS_PATH}`, {
      headers: { authorization: 'Bearer msi_invalid' },
    }));
    expect(statusBad.status).toBe(401);

    const removed = await controller.handleInstallations(new Request(`https://pub.test${INSTALLATIONS_PATH}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${key}` },
    }));
    expect(removed.status).toBe(200);
    expect((await installations.byId(installation))?.status).toBe('removed');
  });

  it('blocks SSRF origins, oversized/non-msp proofs, and 3xx redirects without outbound fetch or leaking bodies', async () => {
    const installations = memoryInstallations();
    const technical = memoryTechnical(installations);
    const fetchSpy = vi.fn<typeof fetch>();
    const handshake = new ServiceHandshakeController({
      secret: 'pub-secret',
      technical,
      connections: null,
      installations,
      runAction: () => Promise.resolve(Response.json({ ok: true })),
      fetch: fetchSpy,
    });

    const ssrfInstall = await handshake.handleInstallations(new Request(`https://pub.test${INSTALLATIONS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({
        consumer: 'http://169.254.169.254',
        brand: 'assistant',
        version: '1.0.0',
        grant: [],
        proof: 'a'.repeat(50_000),
      }),
    }));
    expect(ssrfInstall.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();

    const badProof = await handshake.handleInstallations(new Request(`https://pub.test${INSTALLATIONS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({
        consumer: 'https://shop.test',
        brand: 'assistant',
        version: '1.0.0',
        grant: [],
        proof: 'a'.repeat(50_000),
      }),
    }));
    expect(badProof.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();

    const canceledProofBody = vi.fn(() => Promise.resolve());
    fetchSpy.mockResolvedValueOnce({
      ok: false,
      status: 302,
      body: { cancel: canceledProofBody },
    } as unknown as Response);
    const redirectedProof = await handshake.handleInstallations(new Request(`https://pub.test${INSTALLATIONS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({
        consumer: 'https://shop.test',
        brand: 'assistant',
        version: '1.0.0',
        grant: [],
        proof: 'msp_valid_token',
      }),
    }));
    expect(redirectedProof.status).toBe(403);
    expect(canceledProofBody).toHaveBeenCalledTimes(1);

    const mgmtFetch = vi.fn<typeof fetch>();
    const connections = new SealedServiceConnections({
      values: memoryHeldValues(),
      projectId: `ssrf-${crypto.randomUUID()}`,
      cacheMs: 0,
    });
    const mgmt = new ServiceManagementController({
      secret: 'sec',
      connections,
      installations: null,
      runAction: null,
      fetch: mgmtFetch,
    });

    const loopbackProbe = await mgmt.handleServices(
      new Request(`https://shop.test${SERVICES_PATH}?publisher=${encodeURIComponent('http://127.0.0.1:8080')}`),
      { session: SESSION, owner: false },
    );
    expect(loopbackProbe.status).toBe(400);
    expect(mgmtFetch).not.toHaveBeenCalled();

    const canceledOfferBody = vi.fn(() => Promise.resolve());
    mgmtFetch.mockResolvedValueOnce({
      ok: false,
      status: 302,
      body: { cancel: canceledOfferBody },
    } as unknown as Response);
    const redirectOffer = await mgmt.handleServices(
      new Request(`https://shop.test${SERVICES_PATH}?publisher=${encodeURIComponent('https://evil.test')}`),
      { session: SESSION, owner: false },
    );
    expect(redirectOffer.status).toBe(502);
    expect(mgmtFetch).toHaveBeenCalledWith('https://evil.test/api/server-action/', {
      redirect: 'manual',
      headers: { accept: 'application/json' },
    });
    expect(canceledOfferBody).toHaveBeenCalledTimes(1);

    const defaultsFetch = vi.fn<typeof fetch>().mockResolvedValue({
      ok: false,
      status: 302,
      body: { cancel: vi.fn(() => Promise.resolve()) },
    } as unknown as Response);
    const coordinator = new ServiceDefaultsCoordinator({
      secret: 'sec',
      connections,
      installations: null,
      runAction: null,
      fetch: defaultsFetch,
    });
    await coordinator.connectDefaults({
      url: new URL('https://shop-redir.test/__mosetta__/services'),
      session: SESSION,
      defaults: [{ publisher: 'https://redir-pub.test', brand: 'assistant' }],
      now: 10_000,
    });
    expect(defaultsFetch).toHaveBeenCalledWith('https://redir-pub.test/api/server-action/', {
      redirect: 'manual',
      headers: { accept: 'application/json' },
    });
  });
});

describe('ServiceManagementController, ServiceConnectionClient, ServiceDefaultsCoordinator & ServiceProxyClient', () => {
  it('handles listing with ?check, offer discovery, connect/disconnect, and own installations management', async () => {
    const connections: IServiceConnections = new SealedServiceConnections({
      values: memoryHeldValues(),
      projectId: `mgmt-${crypto.randomUUID()}`,
      cacheMs: 0,
    });
    const installations = memoryInstallations();
    const technical = memoryTechnical(null);
    const detached: string[] = [];
    const attached: string[] = [];
    const host: IServicesHost = {
      secret: 'consumer-secret',
      technical,
      connections,
      installations,
      defaults: [{ publisher: 'https://pub.test', brand: 'assistant' }],
      composition: {
        attach: (conn) => {
          attached.push(conn.brand);
          return Promise.resolve(true);
        },
        detach: (brand) => {
          detached.push(brand);
          return Promise.resolve();
        },
      },
      runAction: null,
      fetch: (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (url.pathname === '/api/server-action/') {
          return Promise.resolve(Response.json({
            services: [{ brand: 'assistant', version: '1.0.0', title: 'Assistant', grant: ['@code'], workbench: { assistant: 'assistant.turn' } }],
          }));
        }
        if (url.pathname === INSTALLATIONS_PATH && req.method === 'POST') {
          return Promise.resolve(Response.json({ installation: 'ins_' + 'b'.repeat(32), key: 'msi_ins_' + 'b'.repeat(32) + '.secretsecretsecretsecretsecret12' }));
        }
        if (url.pathname === INSTALLATIONS_PATH && req.method === 'GET') {
          return Promise.resolve(Response.json({ status: 'active' }));
        }
        return Promise.resolve(Response.json({ ok: true }));
      },
    };
    const controller = new ServiceManagementController(host);

    const offered = await controller.handleServices(
      new Request(`https://shop.test${SERVICES_PATH}?publisher=${encodeURIComponent('https://pub.test')}`),
      { session: SESSION, owner: false },
    );
    expect(offered.status).toBe(200);
    expect((await offered.json()).offered).toHaveLength(1);

    const forbiddenPost = await controller.handleServices(
      new Request(`https://shop.test${SERVICES_PATH}`, { method: 'POST', body: '{}' }),
      { session: SESSION, owner: false },
    );
    expect(forbiddenPost.status).toBe(403);

    const selfConnect = await controller.handleServices(
      new Request(`https://shop.test${SERVICES_PATH}`, {
        method: 'POST',
        body: JSON.stringify({ publisher: 'https://shop.test', brand: 'assistant', version: '1.0.0', grant: [] }),
      }),
      { session: SESSION, owner: true },
    );
    expect(selfConnect.status).toBe(400);

    const connected = await controller.handleServices(
      new Request(`https://shop.test${SERVICES_PATH}`, {
        method: 'POST',
        body: JSON.stringify({ publisher: 'https://pub.test', brand: 'assistant', version: '1.0.0', grant: ['@code'] }),
      }),
      { session: SESSION, owner: true },
    );
    expect(connected.status).toBe(200);
    expect(attached).toEqual(['assistant']);

    const checked = await controller.handleServices(
      new Request(`https://shop.test${SERVICES_PATH}?check`),
      { session: SESSION, owner: true },
    );
    expect(checked.status).toBe(200);
    expect(await checked.json()).toMatchObject({
      mayChange: true,
      services: [{ brand: 'assistant', state: 'active', byDefault: true }],
    });

    const disconnected = await controller.handleServices(
      new Request(`https://shop.test${SERVICES_PATH}?brand=assistant`, { method: 'DELETE' }),
      { session: SESSION, owner: true },
    );
    expect(disconnected.status).toBe(200);
    expect(detached).toEqual(['assistant']);
    expect(await connections.declined()).toEqual(new Set(['assistant']));

    // Publisher-side own installations management: revoke -> resume -> conflict on removed
    await installations.create({
      id: 'ins_1',
      keyHash: 'h'.repeat(64),
      consumer: 'https://other.test',
      brand: 'assistant',
      version: '1.0.0',
      grant: [],
      person: null,
      status: 'active',
      createdAt: '2026-01-01T00:00:00Z',
    });
    const rev = await controller.handleServices(
      new Request(`https://shop.test${SERVICES_PATH}?installation=ins_1`, { method: 'DELETE' }),
      { session: SESSION, owner: true },
    );
    expect(rev.status).toBe(200);
    expect((await rev.json()).installation.status).toBe('revoked');

    const resumed = await controller.handleServices(
      new Request(`https://shop.test${SERVICES_PATH}?installation=ins_1`, { method: 'PUT' }),
      { session: SESSION, owner: true },
    );
    expect(resumed.status).toBe(200);
    expect((await resumed.json()).installation.status).toBe('active');

    const conflict = await controller.handleServices(
      new Request(`https://shop.test${SERVICES_PATH}?installation=ins_1`, { method: 'PUT' }),
      { session: SESSION, owner: true },
    );
    expect(conflict.status).toBe(409);
  });

  it('handles missing management adapter gracefully inside ServiceDefaultsCoordinator', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const connections = new SealedServiceConnections({
      values: memoryHeldValues(),
      projectId: `def-${crypto.randomUUID()}`,
      cacheMs: 0,
    });
    const host: IServicesHost = {
      secret: 'secret',
      connections,
      installations: null,
      runAction: null,
      management: null,
      fetch: () => Promise.resolve(Response.json({
        services: [{ brand: 'assistant', version: '1.0.0', grant: ['@code'] }],
      })),
    };
    const coordinator = new ServiceDefaultsCoordinator(host);
    await coordinator.connectDefaults({
      url: new URL('https://site-no-mgmt.test/__mosetta__/services'),
      session: SESSION,
      defaults: [{ publisher: 'https://pub-no-mgmt.test', brand: 'assistant' }],
      now: 10_000,
    });
    expect(warnSpy).toHaveBeenCalled();
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain('ServiceProtocolError');
    warnSpy.mockRestore();
  });

  it('handles network errors in ServiceConnectionClient and forwarding/probing in ServiceProxyClient', async () => {
    const technical = memoryTechnical(null);
    const unreachableHost: IServicesHost = {
      secret: 'secret',
      technical,
      connections: new SealedServiceConnections({ values: memoryHeldValues(), projectId: `c-${crypto.randomUUID()}`, cacheMs: 0 }),
      installations: null,
      runAction: null,
      fetch: () => Promise.reject(new Error('network down')),
    };
    const client = new ServiceConnectionClient(unreachableHost);
    const failed = await client.connectService(
      { publisher: 'https://down.test', brand: 'assistant', version: '1.0.0', grant: [] },
      { url: new URL('https://shop.test/__mosetta__/services'), session: SESSION },
    );
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: { code: 'PUBLISHER_UNREACHABLE', message: 'network down' } });
    expect(technical.states).toContain('outgoing.uncertain');

    const connection: IServiceConnection = {
      brand: 'assistant',
      publisher: 'https://pub.test',
      installation: 'ins_1',
      key: 'msi_1.k',
      version: '1.0.0',
      grant: [],
      at: 'now',
      by: 'alice',
    };
    const proxyNoBridge = new ServiceProxyClient(unreachableHost);
    const mismatch = await proxyNoBridge.forward(
      new Request('https://shop.test/api/server-action/other@1.0.0/x/server/y', { method: 'POST' }),
      connection,
    );
    expect(mismatch.status).toBe(403);

    const noBridge = await proxyNoBridge.forward(
      new Request('https://shop.test/api/server-action/assistant@1.0.0/chat/server/turn', { method: 'POST' }),
      connection,
    );
    expect(noBridge.status).toBe(501);

    let seenBlock: string | null = 'unset';
    const proxyWithBridge = new ServiceProxyClient({
      ...unreachableHost,
      invocation: {
        invoke: (_req, selected) => {
          seenBlock = selected.block;
          return Promise.resolve(new Response('ok', { headers: { 'set-cookie': 'bad=1', 'x-ok': '1' } }));
        },
      },
    });
    const forwarded = await proxyWithBridge.forward(
      new Request('https://shop.test/api/server-action/assistant@1.0.0/chat/server/turn', { method: 'POST' }),
      connection,
      'x'.repeat(60_000),
    );
    expect(forwarded.status).toBe(200);
    expect(forwarded.headers.get('set-cookie')).toBeNull();
    expect(forwarded.headers.get('x-ok')).toBe('1');
    expect(seenBlock).toBeNull();

    // ServiceProxyClient.probeServiceBlock
    expect(await ServiceProxyClient.probeServiceBlock(
      new Request('https://shop.test/action', { method: 'POST' }),
      () => Promise.resolve(new Response()),
    )).toBeNull();

    const probed = await ServiceProxyClient.probeServiceBlock(
      new Request('https://shop.test/action', { method: 'POST', headers: { [BLOCK_ORIGIN_HEADER]: 'page=home&node=1' } }),
      () => Promise.resolve(new Response(null, { headers: { [SERVICE_CALL_HEADER]: '1', [BLOCK_HEADER]: 'encoded-block' } })),
    );
    expect(probed).toBe('encoded-block');
    expect(ServiceProtocolCodec.actionOfPath('/api/server-action/assistant@1.0.0/chat/server/turn')).not.toBeNull();
  });
});
