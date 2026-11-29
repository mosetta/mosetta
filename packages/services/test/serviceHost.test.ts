import type { IIdentityConsumerEnv } from '@mosetta/auth-service/consumer';
import type { IHostCallbackIdentity } from '@mosetta/host-platform/host';
import { IdentityError } from '@mosetta/identity';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IProjectRecord } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import { ServiceProtocolError } from '../src/errors';
import type { IInstallations, IServiceConnections, IServicesHost } from '../src/protocolEntry';
import {
  checkServiceInvocationProps,
  serviceCallFor,
  serviceCallbackFetch,
  serviceConsumerOf,
  serviceInstallRun,
  serviceInvocationFetch,
} from '../src/serviceHost';
import type { IServiceHostRuntime, IServiceInvocationProps } from '../src/serviceHost';

const CONSUMER: IProjectRecord = {
  id: 'p_consumer',
  subdomain: 'shop',
  namespace: 'shop',
  status: 'active',
  mode: 'shared',
  ready: true,
  storagePrefix: 'projects/p_consumer/',
  createdAt: '2026-01-01T00:00:00Z',
};

const PUBLISHER: IProjectRecord = {
  id: 'p_publisher',
  subdomain: 'pub',
  namespace: 'pub',
  status: 'active',
  mode: 'shared',
  ready: true,
  storagePrefix: 'projects/p_publisher/',
  createdAt: '2026-01-01T00:00:00Z',
};

function makeProps(overrides: Partial<IServiceInvocationProps> = {}): IServiceInvocationProps {
  return {
    plan: {
      consumerOrigin: 'https://shop.test',
      consumerProjectId: 'p_consumer',
      publisherOrigin: 'https://pub.test',
      brand: 'assistant',
      version: '1.0.0',
      installation: 'ins_1234',
      grant: ['@code'],
      block: null,
    },
    credential: 'aaa.bbb.ccc',
    expiresAtMs: Date.now() + 60_000,
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<IServiceHostRuntime> = {}): IServiceHostRuntime {
  const emptyConnections: IServiceConnections = {
    list: () => Promise.resolve([]),
    get: () => Promise.resolve(null),
    put: () => Promise.resolve(),
    remove: () => Promise.resolve(false),
    decline: () => Promise.resolve(),
    declined: () => Promise.resolve(new Set()),
  };
  const emptyInstallations: IInstallations = {
    create: () => Promise.resolve(),
    byId: () => Promise.resolve(null),
    list: () => Promise.resolve([]),
    setStatus: () => Promise.resolve(),
  };
  return {
    registry: {
      byId: (id) => Promise.resolve(id === CONSUMER.id ? CONSUMER : id === PUBLISHER.id ? PUBLISHER : null),
      byNamespace: () => Promise.resolve(CONSUMER),
      palette: () => Promise.resolve(null),
    },
    apiOrigin: null,
    project: (origin) => Promise.resolve(origin === 'https://pub.test' ? PUBLISHER : null),
    origin: (project) => `https://${project.subdomain}.test`,
    connections: () => emptyConnections,
    installations: () => emptyInstallations,
    publisher: () => Promise.resolve(new Response('ok')),
    forward: () => Promise.resolve(new Response('ok')),
    ...overrides,
  };
}

const DUMMY_ENV = {} as IIdentityConsumerEnv;
const DUMMY_CTX = {} as IHostContext;

describe('checkServiceInvocationProps', () => {
  it('accepts valid props and rejects malformed credentials, expired timestamps, and bad clientAddress', () => {
    expect(() => checkServiceInvocationProps(makeProps({ clientAddress: '203.0.113.5' }))).not.toThrow();
    expect(() => checkServiceInvocationProps(makeProps({ credential: 'not-a-jwt' }))).toThrowError(IdentityError);
    expect(() => checkServiceInvocationProps(makeProps({ expiresAtMs: Date.now() - 1 }))).toThrowError(IdentityError);
    expect(() => checkServiceInvocationProps(makeProps({ clientAddress: '' }))).toThrowError(IdentityError);
    expect(() => checkServiceInvocationProps(makeProps({ clientAddress: '1.2.3.4\r\nX-Injected: 1' }))).toThrowError(IdentityError);
    expect(() => checkServiceInvocationProps(makeProps({ clientAddress: 'a'.repeat(129) }))).toThrowError(IdentityError);
  });
});

describe('serviceInvocationFetch & serviceCallbackFetch error boundary', () => {
  it('returns 501 PRIVATE_SERVICE_UNAVAILABLE with cache-control: no-store when publisher is external', async () => {
    const runtime = makeRuntime({ project: () => Promise.resolve(null) });
    const response = await serviceInvocationFetch(
      new Request('https://pub.test/api/server-action/_ns_assistant_t_server_n_chat_v_1_0_0/turn', { method: 'POST' }),
      { env: DUMMY_ENV, ctx: DUMMY_CTX, props: makeProps(), runtime },
    );
    expect(response.status).toBe(501);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: {
        code: 'PRIVATE_SERVICE_UNAVAILABLE',
        message: 'Human service calls require a trusted same-installation publisher.',
      },
    });
  });

  it('returns matching IdentityError status/code for expired props and FORBIDDEN consumer', async () => {
    const expired = await serviceInvocationFetch(
      new Request('https://pub.test/action', { method: 'POST' }),
      { env: DUMMY_ENV, ctx: DUMMY_CTX, props: makeProps({ expiresAtMs: Date.now() - 10 }), runtime: makeRuntime() },
    );
    expect(expired.status).toBe(401);
    expect(expired.headers.get('cache-control')).toBe('no-store');
    expect(await expired.json()).toMatchObject({ error: { code: 'INVALID_PASS' } });

    const forbidden = await serviceCallbackFetch(
      new Request('https://shop.test/__mosetta__/project'),
      { env: DUMMY_ENV, ctx: DUMMY_CTX, props: makeProps(), runtime: makeRuntime({ project: () => Promise.resolve(null) }) },
    );
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('translates public ServiceError via ErrorGate and hides internal/unknown error messages as 503', async () => {
    const publicErrRuntime = makeRuntime({
      project: () => Promise.reject(new ServiceProtocolError({
        appErrorType: 'SERVICE_MAINTENANCE',
        message: 'Temporarily paused',
        status: 503,
        exposure: 'public',
      })),
    });
    const publicResp = await serviceInvocationFetch(
      new Request('https://pub.test/action', { method: 'POST' }),
      { env: DUMMY_ENV, ctx: DUMMY_CTX, props: makeProps(), runtime: publicErrRuntime },
    );
    expect(publicResp.status).toBe(503);
    expect(await publicResp.json()).toEqual({ error: { code: 'SERVICE_MAINTENANCE', message: 'Temporarily paused' } });

    const leakedRuntime = makeRuntime({
      project: () => Promise.reject(new Error('postgres://secret-password@internal-host')),
    });
    const safeResp = await serviceInvocationFetch(
      new Request('https://pub.test/action', { method: 'POST' }),
      { env: DUMMY_ENV, ctx: DUMMY_CTX, props: makeProps(), runtime: leakedRuntime },
    );
    expect(safeResp.status).toBe(503);
    expect(safeResp.headers.get('cache-control')).toBe('no-store');
    const body = await safeResp.json();
    expect(body).toEqual({
      error: {
        code: 'IDENTITY_UNAVAILABLE',
        message: 'The identity service is unavailable',
      },
    });
    expect(JSON.stringify(body)).not.toContain('secret-password');
  });
});

describe('serviceConsumerOf, serviceInstallRun & serviceCallFor', () => {
  it('returns null from serviceConsumerOf when ServiceInvocation export is absent', () => {
    const emptyConnections: IServiceConnections = {
      list: () => Promise.resolve([]),
      get: () => Promise.resolve(null),
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(false),
      decline: () => Promise.resolve(),
      declined: () => Promise.resolve(new Set()),
    };
    expect(serviceConsumerOf({
      identity: { delegate: vi.fn() },
      ctx: undefined,
      origin: 'https://shop.test',
      projectId: 'p_consumer',
      connections: emptyConnections,
    })).toBeNull();
  });

  it('rejects non-install routes in serviceInstallRun and routes unknown paths to null in serviceCallFor', async () => {
    const run = vi.fn(() => Promise.resolve(new Response('ok')));
    const install = serviceInstallRun({ run, publisherOrigin: 'https://pub.test', publisherId: 'p_publisher' });
    await expect(install(new Request('https://evil.test/api/server-action/_ns_a_t_server_n_service_v_1_0_0/install', { method: 'POST' })))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(install(new Request('https://pub.test/api/server-action/_ns_a_t_server_n_other_v_1_0_0/install', { method: 'POST' })))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });

    const identity: IHostCallbackIdentity = {
      callbackCaller: () => Promise.resolve(null),
      delegate: () => Promise.reject(new IdentityError('FORBIDDEN')),
    };
    const services: IServicesHost = {
      secret: 'sec',
      connections: null,
      installations: null,
      fetch: () => Promise.resolve(new Response()),
      runAction: null,
    };
    const call = serviceCallFor(identity, undefined, { projectId: 'p_consumer', origin: 'https://shop.test', services });
    await expect(call(new Request('https://evil.test/'), run)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await call(new Request('https://shop.test/normal-page'), run)).toBeNull();
  });
});
