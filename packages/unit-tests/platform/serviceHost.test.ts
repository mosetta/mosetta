import { serviceTechnicalWorkflow } from './serviceTechnicalWorkflow';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IIdentityRequestCaller } from '../../identity/src/identity';
import { ProjectAccess } from '../../server-action/src/access/access';
import { HostContextCodec, IDENTITY_HEADER, SITE_HEADER } from '../../server-action/src/core/core';
import type { IExecutionTarget, IRequestExecution } from '../../server/src/FactoryGate';
import { ServiceProtocolCodec, INSTALLATIONS_PATH, SERVICES_PATH } from '../../services/src/protocolEntry';
import type { IInstallation, IInstallations, IServiceConnection, IServiceConnections, IServicesHost } from '../../services/src/protocolEntry';
import { serviceCallFor } from '../../services/src/services';
import type { TServiceRun } from '../../services/src/protocolEntry';
import type { IHostCallbackIdentity } from '../../host-platform/src/host';

afterEach(() => vi.restoreAllMocks());

/** This workflow trusts the private caller port. ES256 and native port transport have separate proofs. */
function participant(): IIdentityRequestCaller {
  const checkedAtMs = Date.now();
  const now = Math.floor(checkedAtMs / 1000);
  return {
    proof: { issuer: 'https://root.test', audience: 'mosetta:workflow', personId: 'reader', sessionId: 'session-reader',
      tokenId: 'token-reader', kind: 'session', via: [], issuedAt: now, expiresAt: now + 600 },
    person: { id: 'reader', via: 'https://oidc.test', login: 'Reader' },
    current: { cacheable: false, personId: 'reader', sessionId: 'session-reader', tokenId: 'token-reader', audience: 'mosetta:workflow',
      kind: 'session', projectId: 'consumer-project', accessRevision: 1, scopeIds: ['common'],
      may: [{ projectId: 'consumer-project', permission: 'content.read', scopeId: 'common' }], checkedAtMs, expiresAtMs: checkedAtMs },
  };
}

function workflow(options: { anonymous?: boolean; declined?: boolean } = {}) {
  const unique = crypto.randomUUID().slice(0, 8);
  const shop = `https://shop-${unique}.test`;
  const publisher = `https://publisher-${unique}.test`;
  const brand = 'workflow-assistant';
  const grant = ['@mosetta/editor/content'];
  const held = new Map<string, IServiceConnection>();
  const declined = new Set(options.declined ? [brand] : []);
  const connected: IServiceConnections = {
    get: (name) => Promise.resolve(held.get(name) ?? null),
    list: () => Promise.resolve([...held.values()]),
    put: (value) => {
      held.set(value.brand, value);
      return Promise.resolve();
    },
    remove: (name) => Promise.resolve(held.delete(name)),
    decline: (name) => {
      declined.add(name);
      return Promise.resolve();
    },
    declined: () => Promise.resolve(new Set(declined)),
  };
  const installed = new Map<string, IInstallation>();
  const installations: IInstallations = {
    create: (value) => {
      installed.set(value.id, value);
      return Promise.resolve();
    },
    byId: (id) => Promise.resolve(installed.get(id) ?? null),
    list: () => Promise.resolve([...installed.values()]),
    setStatus: (id, status) => {
      const value = installed.get(id);
      if (value) installed.set(id, { ...value, status });
      return Promise.resolve();
    },
  };
  const executions: IRequestExecution[] = [];
  const inputs: unknown[] = [];
  const run: TServiceRun = async (request, override) => {
    const action = ServiceProtocolCodec.actionOfPath(new URL(request.url).pathname);
    if (!action || !override) throw new Error('A technical install requires its trusted execution override');
    expect(action).toMatchObject({ brand, tile: 'service', action: 'install' });
    const target: IExecutionTarget = { moduleId: action.fullId, source: { store: 'provider-private', path: 'service.server.js' }, endpoint: null };
    const execution = await override(request, target);
    if (execution instanceof Response) return execution;
    executions.push(execution);
    inputs.push(await execution.request.json());
    return Response.json({ ok: true });
  };
  const routes = new Map<string, (request: Request) => Promise<Response | null>>();
  const outbound: Request[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    outbound.push(request.clone());
    const url = new URL(request.url);
    if (url.origin === publisher && url.pathname === '/api/server-action/') {
      return Response.json({ services: [{ brand, version: '1.0.0', title: 'Default assistant', grant, workbench: { assistant: 'assistant.turn' } }] });
    }
    const route = routes.get(url.origin);
    if (!route) throw new Error('No fixture route for this installation origin');
    const response = await route(request);
    if (!response) throw new Error('The workflow did not handle its technical handshake route');
    return response;
  };
  const delegatedUnexpected = () => Promise.reject(new Error('Default-service management does not mint a human child'));
  const consumerIdentity: IHostCallbackIdentity = { callbackCaller: vi.fn(() => Promise.resolve(options.anonymous ? null : participant())), delegate: delegatedUnexpected };
  const publisherIdentity: IHostCallbackIdentity = { callbackCaller: () => Promise.reject(new Error('A technical installation must not read human identity')), delegate: delegatedUnexpected };
  const consumerServices: IServicesHost = { technical: serviceTechnicalWorkflow(null), secret: 'consumer-technical-confirmation-proof', connections: connected, installations: null,
    fetch: send, runAction: null, defaults: [{ publisher, brand }] };
  const publisherServices: IServicesHost = { technical: serviceTechnicalWorkflow(installations), secret: 'publisher-technical-confirmation-proof', connections: null, installations,
    fetch: send, runAction: null };
  // This fixture checks technical workflow; real SQL authority is exercised by serviceManagementIo.
  const managed: IServicesHost = { ...consumerServices, management: {
    human: () => Promise.resolve({ host: consumerServices, finish: () => Promise.resolve() }),
    defaults: () => Promise.resolve({ host: consumerServices, finish: () => Promise.resolve() }),
  } };
  const consumer = serviceCallFor(consumerIdentity, undefined, { projectId: 'consumer-project', origin: shop, services: managed });
  const publishing = serviceCallFor(publisherIdentity, undefined, { projectId: 'publisher-project', origin: publisher, services: publisherServices });
  routes.set(shop, (request) => consumer(request, run));
  routes.set(publisher, (request) => publishing(request, run));
  const list = () => consumer(new Request(shop + SERVICES_PATH, { headers: { [IDENTITY_HEADER]: '{"id":"forged-owner","may":[{"permission":"*"}]}',
    cookie: '__Host-mosetta-session=forged-owner-cookie' } }), run);
  return { shop, publisher, brand, grant, list, outbound, held, installed, executions, inputs, consumerIdentity };
}

describe('default services at the authenticated services door', () => {
  it.each(['available', 'signed-out', 'membership-removed'])('rechecks expired access after a slow default install: %s', async (state) => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const f = workflow();
    let reads = 0;
    vi.mocked(f.consumerIdentity.callbackCaller).mockImplementation(() => {
      reads++;
      if (reads > 1 && state === 'signed-out') return Promise.resolve(null);
      const caller = participant();
      return Promise.resolve({ ...caller, current: { ...caller.current, cacheable: true, expiresAtMs: now + 1000,
        may: reads > 1 && state === 'membership-removed' ? [] : caller.current.may } });
    });
    const push = f.executions.push.bind(f.executions);
    vi.spyOn(f.executions, 'push').mockImplementation((...items) => {
      now += 2000;
      return push(...items);
    });
    if (state === 'available') {
      expect((await f.list())?.status).toBe(200);
    } else {
      await expect(f.list()).rejects.toMatchObject({ code: state === 'signed-out' ? 'INVALID_PASS' : 'FORBIDDEN' });
    }
    expect(reads).toBe(2);
    expect(f.executions).toHaveLength(1);
    expect(f.held.size).toBe(1);
    expect(f.installed.size).toBe(1);
  });

  it('connects a configured default through confirmation and technical install, then lists it without a key or human install privilege', async () => {
    const f = workflow();
    const response = await f.list();
    if (!response) throw new Error('The services door did not answer');
    expect(response.status).toBe(200);
    const shown = await response.json();
    expect(shown).toMatchObject({ mayChange: false, services: [{ brand: f.brand, publisher: f.publisher, grant: f.grant,
      workbench: { assistant: 'assistant.turn' }, byDefault: true }], defaults: [{ brand: f.brand, connected: true, declined: false }] });
    expect(f.held.size).toBe(1);
    expect(f.installed.size).toBe(1);
    expect(f.executions).toHaveLength(1);
    expect(f.outbound.some((request) => request.method === 'POST' && new URL(request.url).pathname === INSTALLATIONS_PATH)).toBe(true);
    expect(f.outbound.some((request) => request.method === 'GET' && new URL(request.url).origin === f.shop
      && new URL(request.url).pathname.startsWith(INSTALLATIONS_PATH + '/msp_'))).toBe(true);
    const held = [...f.held.values()][0];
    expect(held.key).toMatch(/^msi_/);
    expect(JSON.stringify(shown)).not.toContain(held.key);
    expect(JSON.stringify(shown)).not.toContain('msi_');
    expect(HostContextCodec.parseCaller(f.executions[0].request.headers.get(IDENTITY_HEADER))).toEqual({ via: 'service-install', site: f.shop });
    expect(HostContextCodec.parseSite(f.executions[0].request.headers.get(SITE_HEADER))).toEqual({ origin: f.shop });
    expect(ProjectAccess.read(f.executions[0].request)).toEqual({ projectId: 'publisher-project', scopeIds: [] });
    expect(f.executions[0].callerOutbound).toBeNull();
    expect(f.executions[0].request.headers.has('authorization')).toBe(false);
    expect(f.executions[0].request.headers.has('cookie')).toBe(false);
    expect(f.inputs).toEqual([{ consumer: f.shop, version: '1.0.0', grant: f.grant,
      person: { id: 'reader', via: 'https://oidc.test', login: 'Reader' } }]);
    expect(JSON.stringify(f.inputs)).not.toContain('may');
    expect(JSON.stringify(f.inputs)).not.toContain('forged-owner');
    const repeated = await f.list();
    expect(repeated?.status).toBe(200);
    expect(f.executions).toHaveLength(1);
  });

  it('preserves a declined default without contacting its publisher or reconnecting it', async () => {
    const f = workflow({ declined: true });
    const response = await f.list();
    if (!response) throw new Error('The services door did not answer');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ services: [], defaults: [{ brand: f.brand, connected: false, declined: true }] });
    expect(f.outbound).toHaveLength(0);
    expect(f.held.size).toBe(0);
    expect(f.installed.size).toBe(0);
    expect(f.executions).toHaveLength(0);
  });

  it('rejects an anonymous services GET before discovery or default installation despite forged HTTP claims', async () => {
    const f = workflow({ anonymous: true });
    await expect(f.list()).rejects.toMatchObject({ status: 401, code: 'INVALID_PASS' });
    expect(f.consumerIdentity.callbackCaller).toHaveBeenCalledTimes(1);
    expect(f.outbound).toHaveLength(0);
    expect(f.held.size).toBe(0);
    expect(f.installed.size).toBe(0);
    expect(f.executions).toHaveLength(0);
  });

  it('uses navigation caller only for internal defaultsBootstrap while keeping external services GET first-party', async () => {
    const f = workflow({ anonymous: true });
    const navCaller = vi.fn(() => Promise.resolve(participant()));
    const identityWithNav: IHostCallbackIdentity = {
      caller: navCaller,
      callbackCaller: f.consumerIdentity.callbackCaller,
      delegate: f.consumerIdentity.delegate,
    };
    const connected = new Map<string, IServiceConnection>();
    const consumer = serviceCallFor(identityWithNav, undefined, {
      projectId: 'consumer-project',
      origin: f.shop,
      services: {
        technical: serviceTechnicalWorkflow(null),
        secret: 'secret',
        connections: {
          list: () => Promise.resolve([...connected.values()]),
          get: (brand) => Promise.resolve(connected.get(brand) ?? null),
          put: (connection) => {
            connected.set(connection.brand, connection);
            return Promise.resolve();
          },
          remove: () => Promise.resolve(false),
          declined: () => Promise.resolve(new Set<string>()),
          decline: () => Promise.resolve(),
        },
        installations: null,
        fetch: () => Promise.resolve(new Response('not found', { status: 404 })),
        runAction: null,
        defaults: [],
      },
    });
    const noopRun = () => Promise.resolve(new Response('ok'));
    await expect(consumer(new Request(f.shop + SERVICES_PATH), noopRun)).rejects.toMatchObject({ status: 401, code: 'INVALID_PASS' });
    expect(navCaller).not.toHaveBeenCalled();

    const bootstrapped = await consumer(new Request(f.shop + SERVICES_PATH), noopRun, { defaultsBootstrap: true });
    expect(bootstrapped?.status).toBe(200);
    expect(navCaller).toHaveBeenCalledTimes(1);
  });
});
