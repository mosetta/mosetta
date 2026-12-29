import { ProjectPermissionCatalogues } from '@mosetta/host-platform/permissions';
import { IdentityError } from '@mosetta/identity';
import { HOST_HELD_SCOPE } from '@mosetta/server/secrets';
import type { ISecretEntry, ISecretsStore } from '@mosetta/server/secrets';
import type { IProjectIoOperation, IProjectRecord, ISqlDatabase, SqlProjectIo } from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import { createPlatformServiceHostRuntime, portableServiceInstallationsOf, portableServiceManagementOf, portableServiceTechnicalOf } from '../src/platformServices';
import type { IInstallation, IServiceConnection, IServicesHost } from '../src/protocolEntry';
import * as management from '../src/serviceManagementIo';
import { GuardedServiceComposition } from '../src/serviceCompositionIo';
import { GuardedServiceInstallations } from '../src/serviceInstallationsIo';
import { GuardedServiceSecrets } from '../src/serviceSecretsIo';
import { RootServiceTechnical } from '../src/serviceTechnicalIo';

function stubSql(overrides: {
  readonly first?: () => Promise<unknown>;
  readonly all?: () => Promise<{ results: unknown[] }>;
  readonly batch?: () => Promise<unknown[]>;
} = {}): ISqlDatabase {
  const statement = {
    bind: () => statement,
    first: () => (overrides.first ? overrides.first() : Promise.resolve(null)),
    all: () => (overrides.all ? overrides.all() : Promise.resolve({ results: [] })),
    run: () => Promise.resolve({ success: true }),
  };
  return {
    prepare: () => statement as ReturnType<ISqlDatabase['prepare']>,
    batch: () => (overrides.batch ? overrides.batch() : Promise.resolve([])) as ReturnType<ISqlDatabase['batch']>,
  };
}

const OPERATION: IProjectIoOperation = {
  id: 'op-1',
  nonce: 'n-1',
  capability: 'cap-1',
  permission: 'services.manage',
  payloadDigest: 'd'.repeat(64),
  credentialKey: 'k'.repeat(64),
  originalProof: {
    issuer: 'https://root.test',
    audience: 'mosetta:test',
    personId: 'u_1',
    sessionId: 's_1',
    tokenId: 't_1',
    kind: 'session',
    via: [],
    issuedAt: 1000,
    expiresAt: 2000,
  },
  target: {
    projectId: 'p_consumer',
    name: 'services',
    sourceKey: 'sk-1',
    sourceGeneration: 1,
    providerGeneration: 'pg-1',
  },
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

const CONNECTION: IServiceConnection = {
  brand: 'assistant',
  publisher: 'https://pub.test',
  installation: 'ins_1',
  key: 'msi_1.secret',
  version: '1.0.0',
  grant: ['@code'],
  at: '2026-01-01T00:00:00Z',
  by: 'alice',
};

describe('GuardedServiceComposition', () => {
  it('enforces defaults allowlist, publisher readiness, and generation transition receipts', async () => {
    const commits: string[] = [];
    const transitions: [number, number][] = [];
    const executor = {
      commit: (_handle: object, step: string, _digest: string, build: () => unknown[]) => {
        commits.push(step);
        build();
        return Promise.resolve();
      },
    } as unknown as SqlProjectIo;
    const db = stubSql({ first: () => Promise.resolve({ previous_generation: 1, next_generation: 2 }) });

    const defaultsOnly = new GuardedServiceComposition({
      db,
      operation: OPERATION,
      executor,
      handle: {},
      publisher: () => Promise.resolve(PUBLISHER),
      transitioned: (prev, next) => transitions.push([prev, next]),
      defaults: new Set(['other\nhttps://pub.test']),
    });
    await expect(defaultsOnly.attach(CONNECTION)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(defaultsOnly.detach('assistant')).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const inactive = new GuardedServiceComposition({
      db,
      operation: OPERATION,
      executor,
      handle: {},
      publisher: () => Promise.resolve({ ...PUBLISHER, ready: false }),
      transitioned: (prev, next) => transitions.push([prev, next]),
    });
    await expect(inactive.attach(CONNECTION)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const allowed = new GuardedServiceComposition({
      db,
      operation: OPERATION,
      executor,
      handle: {},
      publisher: () => Promise.resolve(PUBLISHER),
      transitioned: (prev, next) => transitions.push([prev, next]),
    });
    expect(await allowed.attach(CONNECTION)).toBe(true);
    await allowed.detach('assistant');
    expect(commits).toHaveLength(2);
    expect(transitions).toEqual([[1, 2], [1, 2]]);
  });
});

describe('GuardedServiceSecrets & GuardedServiceInstallations', () => {
  it('enforces host-held scope, sealed value format, and defaults restriction on secrets', async () => {
    const entries: ISecretEntry[] = [];
    const underlying: ISecretsStore = {
      list: () => Promise.resolve(entries),
      lookup: () => Promise.resolve([]),
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(false),
    };
    const executor = {
      commit: (_handle: object, _step: string, _digest: string, build: () => unknown[]) => {
        build();
        return Promise.resolve();
      },
    } as unknown as SqlProjectIo;
    const secrets = new GuardedServiceSecrets({
      db: stubSql(),
      underlying,
      operation: OPERATION,
      executor,
      handle: {},
      defaults: new Set(['SERVICE_ASSISTANT']),
    });

    await expect(secrets.list('other_project')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(secrets.lookup('p_consumer', 'API_KEY', [HOST_HELD_SCOPE])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(secrets.lookup('p_consumer', 'SERVICE_ASSISTANT', ['/'])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(secrets.put('p_consumer', {
      scope: HOST_HELD_SCOPE,
      name: 'SERVICE_OTHER',
      value: 'v1.abc.def',
      secret: true,
      keyVersion: 1,
      updatedAt: 'now',
      updatedBy: 'alice',
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(secrets.put('p_consumer', {
      scope: HOST_HELD_SCOPE,
      name: 'SERVICE_ASSISTANT',
      value: 'plaintext-not-sealed',
      secret: true,
      keyVersion: 1,
      updatedAt: 'now',
      updatedBy: 'alice',
    })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(secrets.remove('p_consumer', HOST_HELD_SCOPE, 'SERVICE_ASSISTANT')).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await secrets.put('p_consumer', {
      scope: HOST_HELD_SCOPE,
      name: 'SERVICE_ASSISTANT',
      value: 'v1.abc123.def456',
      secret: true,
      keyVersion: 1,
      updatedAt: 'now',
      updatedBy: 'alice',
    });
    expect(await secrets.list('p_consumer')).toEqual([]);
  });

  it('rejects unknown status values and missing rows in GuardedServiceInstallations', async () => {
    const installations = new GuardedServiceInstallations(stubSql(), {
      step: (_digest, send) => send({ checkpoint: () => undefined, deadlineMs: Date.now() + 10_000 }),
    });
    expect(await installations.byId('ins_missing')).toBeNull();
    expect(await installations.list()).toEqual([]);
    await expect(installations.setStatus('ins_missing', 'revoked')).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const row: IInstallation = {
      id: 'ins_1',
      keyHash: 'h'.repeat(64),
      consumer: 'https://shop.test',
      brand: 'assistant',
      version: '1.0.0',
      grant: ['@code'],
      person: null,
      status: 'active',
      createdAt: '2026-01-01T00:00:00Z',
    };
    await installations.create(row);
    await expect(installations.setStatus('ins_1', 'bogus-status')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('RootServiceTechnical & portable platform builders', () => {
  it('enforces origin, proof, and secret guards in RootServiceTechnical', async () => {
    const tech = new RootServiceTechnical({
      primary: stubSql(),
      internal: stubSql(),
      origin: 'https://shop.test',
      projectId: 'p_consumer',
      secret: null,
      project: () => Promise.resolve(null),
      now: () => 1_000_000,
    });
    await expect(tech.outgoing({
      consumer: 'https://shop.test',
      publisher: 'https://pub.test',
      brand: 'assistant',
      version: '1.0.0',
      grant: [],
      proof: 'msp_test',
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(tech.incoming({
      consumer: 'https://other.test',
      publisher: 'https://not-this-origin.test',
      brand: 'assistant',
      version: '1.0.0',
      grant: [],
      proof: 'msp_test',
      expiresAtMs: 1_060_000,
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(tech.remove({
      id: 'ins_1',
      keyHash: 'h'.repeat(64),
      consumer: 'https://other.test',
      brand: 'assistant',
      version: '1.0.0',
      grant: [],
      person: null,
      status: 'active',
      createdAt: 'now',
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('uses host permission catalogues for default service installation', async () => {
    const permissionCatalogues = new ProjectPermissionCatalogues(vi.fn());
    const defaults = vi.fn().mockRejectedValue(new IdentityError('FORBIDDEN'));
    const factory = vi.spyOn(management, 'serviceManagementOf').mockReturnValue({ defaults, human: vi.fn() });
    try {
      const service = portableServiceManagementOf({
        identity: { bindInvocation: vi.fn() },
        projectId: 'p_1',
        host: {} as IServicesHost,
        platform: () => ({
          permissionCatalogues, secrets: {} as never, storeTemplate: [], projectsDomain: 'sites.test', registry: {} as never,
        }),
        database: () => stubSql({}),
        internal: () => ({} as never),
        verifier: () => ({} as never),
        ttlMs: () => 5000,
      });
      const wanted = { brand: '@example/chat', publisher: 'https://chat.sites.test' };
      await expect(service.defaults(wanted)).rejects.toThrow(IdentityError);
      expect(defaults).toHaveBeenCalledWith(wanted);
      expect(factory.mock.calls[0]?.[1].permissions).toBe(permissionCatalogues);
    } finally {
      factory.mockRestore();
    }
  });

  it('guards missing bindings in portable builders and routes platform runtime requests', async () => {
    const readOnly = portableServiceInstallationsOf(() => null, 'p_1');
    expect(() => readOnly.byId('ins_1')).toThrowError(IdentityError);
    await expect(readOnly.create({
      id: 'ins_1',
      keyHash: 'h'.repeat(64),
      consumer: 'https://shop.test',
      brand: 'assistant',
      version: '1.0.0',
      grant: [],
      person: null,
      status: 'active',
      createdAt: 'now',
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(readOnly.setStatus('ins_1', 'revoked')).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const lazyTech = portableServiceTechnicalOf({
      projectId: 'p_1',
      origin: 'https://shop.test',
      platform: () => ({ sessionSecret: 's', projectsDomain: 'sites.test' }),
      primary: () => null,
      internal: () => null,
    });
    expect(() => lazyTech.outgoing({
      consumer: 'https://shop.test',
      publisher: 'https://pub.test',
      brand: 'assistant',
      version: '1.0.0',
      grant: [],
      proof: 'msp_1',
    })).toThrowError(IdentityError);

    const lazyMgmt = portableServiceManagementOf({
      identity: { bindInvocation: vi.fn() },
      projectId: 'p_1',
      host: {} as IServicesHost,
      platform: () => ({ secrets: null, storeTemplate: '', projectsDomain: 'sites.test', registry: {} as never }),
      database: () => null,
      internal: () => null,
      verifier: () => ({} as never),
      ttlMs: () => 5000,
    });
    expect(() => lazyMgmt.human(new Request('https://shop.test/'))).toThrowError(IdentityError);

    const apiFetch = vi.fn(() => Promise.resolve(new Response('api-ok')));
    const serveReentry = vi.fn(() => Promise.resolve(new Response('reentry-ok')));
    const runtime = createPlatformServiceHostRuntime({
      platform: {
        projectsDomain: 'sites.test',
        platformDomain: 'mosetta.test',
        sessionSecret: 'sec',
        storeTemplate: '',
        secrets: null,
        api: { fetch: apiFetch },
        registry: {
          bySubdomain: (sub) => Promise.resolve(sub === 'pub' ? { ...PUBLISHER, subdomain: 'pub' } : null),
          byId: () => Promise.resolve(null),
          byNamespace: () => Promise.resolve(null),
          palette: () => Promise.resolve(null),
        } as never,
      } as never,
      internalSecret: 'internal-sec',
      internalDatabase: () => null,
      serveService: () => Promise.resolve(new Response('svc')),
      serveReentry,
    });

    expect(runtime.origin(PUBLISHER)).toBe('https://pub.sites.test');
    expect(await runtime.project('https://pub.sites.test')).toMatchObject({ id: PUBLISHER.id });
    expect(await runtime.project('http://pub.sites.test')).toBeNull();
    expect(() => runtime.connections(PUBLISHER)).toThrowError(IdentityError);
    expect(() => runtime.installations(PUBLISHER)).toThrowError(IdentityError);

    const apiResp = await runtime.forward(new Request('https://api.mosetta.test/v1/palettes/shop/sources'));
    expect(await apiResp.text()).toBe('api-ok');
    expect(apiFetch).toHaveBeenCalledTimes(1);

    const reentryResp = await runtime.forward(new Request('https://shop.sites.test/__mosetta__/project'));
    expect(await reentryResp.text()).toBe('reentry-ok');
    expect(serveReentry).toHaveBeenCalledTimes(1);

    await expect(runtime.forward(new Request('https://evil.example/'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
