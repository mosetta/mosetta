import { describe, expect, it, vi } from 'vitest';
import type { IProjectRecord, ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { createVpsMainHandler } from '../src/vpsMainWorker';
import { hostOnlyLoader } from './hostOnlyLoader';
import { VPS_TLS_ASK_PATH, handleVpsTlsAsk } from '../src/vpsTlsAsk';

const BASE_CONFIG = {
  platformDomain: 'mosetta.example',
  projectsDomain: 'apps.mosetta.example',
  cabinetHost: 'platform.mosetta.example',
  authHost: 'auth.mosetta.example',
  apiHost: 'api.mosetta.example',
  idpHost: 'idp.mosetta.example',
} as const;

function makeProject(overrides: Partial<IProjectRecord> = {}): IProjectRecord {
  return {
    id: 'proj-1',
    namespace: 'shop',
    subdomain: 'shop',
    status: 'active',
    ready: true,
    mode: 'shared',
    storage: { bucket: null, prefix: 'projects/proj-1/' },
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

interface IFakeRegistrySeed {
  readonly projects: readonly IProjectRecord[];
  readonly verifiedDomains: Readonly<Record<string, string>>;
}

function asStringParam(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function createFakeRegistrySqlDb(seed: IFakeRegistrySeed): { readonly db: ISqlDatabase; readonly queries: string[] } {
  const queries: string[] = [];

  const toRow = (p: IProjectRecord) => ({
    id: p.id,
    subdomain: p.subdomain,
    status: p.status,
    ready: p.ready === false ? 0 : 1,
    retired: 0,
    mode: p.mode,
    storage_bucket: p.storage.bucket,
    storage_prefix: p.storage.prefix,
    created_at: p.createdAt,
    public_origin: p.publicOrigin ?? null,
    namespace: p.namespace,
    disabled_distributions: null,
    palette: null,
    served_by: null,
    external_tile_hosts_json: '[]',
  });

  const makeStatement = (sql: string, params: unknown[] = []): ISqlStatement => ({
    bind: (...values: unknown[]) => makeStatement(sql, values),
    first: <T = Record<string, unknown>>() => {
      queries.push(sql);
      if (sql.includes('FROM project_domains')) {
        const domain = asStringParam(params[0]).toLowerCase();
        const projectId = seed.verifiedDomains[domain];
        return Promise.resolve((projectId ? { project_id: projectId } : null) as T | null);
      }
      return Promise.resolve(null);
    },
    all: <T = Record<string, unknown>>() => {
      queries.push(sql);
      if (sql.includes('WHERE p.subdomain = ?')) {
        const sub = asStringParam(params[0]);
        const found = seed.projects.find((p) => p.subdomain === sub);
        return Promise.resolve({ results: (found ? [toRow(found)] : []) as T[] });
      }
      if (sql.includes('WHERE p.id = ?')) {
        const id = asStringParam(params[0]);
        const found = seed.projects.find((p) => p.id === id);
        return Promise.resolve({ results: (found ? [toRow(found)] : []) as T[] });
      }
      return Promise.resolve({ results: [] as T[] });
    },
    run: () => Promise.resolve({ meta: { changes: 0 } }),
  });

  const db: ISqlDatabase = {
    prepare: (sql: string) => makeStatement(sql),
    batch: () => Promise.resolve([]),
  };

  return { db, queries };
}

describe('handleVpsTlsAsk', () => {
  it('rejects requests carrying external proxy headers (x-forwarded-for or x-real-ip) with 403', async () => {
    const withXff = await handleVpsTlsAsk(
      new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=mosetta.example`, {
        headers: { 'x-forwarded-for': '203.0.113.10' },
      }),
      { config: BASE_CONFIG, registryDb: null },
    );
    expect(withXff.status).toBe(403);

    const withRealIp = await handleVpsTlsAsk(
      new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=mosetta.example`, {
        headers: { 'x-real-ip': '203.0.113.11' },
      }),
      { config: BASE_CONFIG, registryDb: null },
    );
    expect(withRealIp.status).toBe(403);
  });

  it('returns 400 when the domain query parameter is missing or blank', async () => {
    const missing = await handleVpsTlsAsk(
      new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}`),
      { config: BASE_CONFIG, registryDb: null },
    );
    expect(missing.status).toBe(400);

    const blank = await handleVpsTlsAsk(
      new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=%20%20`),
      { config: BASE_CONFIG, registryDb: null },
    );
    expect(blank.status).toBe(400);
  });

  it('approves all system hosts with 200 regardless of registry state', async () => {
    const systemHosts = [
      'mosetta.example',
      'platform.mosetta.example',
      'auth.mosetta.example',
      'api.mosetta.example',
      'idp.mosetta.example',
      's3.mosetta.example',
      'code.mosetta.example',
      'cdn.mosetta.example',
      'sites.mosetta.example',
      '  API.MOSETTA.EXAMPLE  ',
    ];

    for (const host of systemHosts) {
      const res = await handleVpsTlsAsk(
        new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=${encodeURIComponent(host)}`),
        { config: BASE_CONFIG, registryDb: null },
      );
      expect(res.status, `expected 200 for system host ${host}`).toBe(200);
    }
  });

  it('approves active shared project subdomains and rejects inactive, unready, dedicated, or unknown ones', async () => {
    const bySubdomain = vi.fn((sub: string): Promise<IProjectRecord | null> => {
      if (sub === 'live') return Promise.resolve(makeProject({ subdomain: 'live', status: 'active', ready: true }));
      if (sub === 'implicit-ready') return Promise.resolve(makeProject({ subdomain: 'implicit-ready', status: 'active', ready: undefined }));
      if (sub === 'not-ready') return Promise.resolve(makeProject({ subdomain: 'not-ready', status: 'active', ready: false }));
      if (sub === 'paused') return Promise.resolve(makeProject({ subdomain: 'paused', status: 'suspended', ready: true }));
      if (sub === 'dedicated') return Promise.resolve(makeProject({ subdomain: 'dedicated', status: 'active', ready: true, mode: 'dedicated' }));
      return Promise.resolve(null);
    });
    const byCustomDomain = vi.fn(() => Promise.resolve(null));
    const registry = { bySubdomain, byCustomDomain };

    const ask = (domain: string) => handleVpsTlsAsk(
      new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=${encodeURIComponent(domain)}`),
      { config: BASE_CONFIG, registryDb: null, registry },
    );

    expect((await ask('live.apps.mosetta.example')).status).toBe(200);
    expect((await ask('implicit-ready.apps.mosetta.example')).status).toBe(200);
    expect((await ask('not-ready.apps.mosetta.example')).status).toBe(404);
    expect((await ask('paused.apps.mosetta.example')).status).toBe(404);
    expect((await ask('dedicated.apps.mosetta.example')).status).toBe(404);
    expect((await ask('unknown.apps.mosetta.example')).status).toBe(404);
    expect(byCustomDomain).not.toHaveBeenCalled();
  });

  it('approves verified custom domains for active projects and rejects unverified or inactive ones', async () => {
    const bySubdomain = vi.fn(() => Promise.resolve(null));
    const byCustomDomain = vi.fn((domain: string): Promise<IProjectRecord | null> => {
      if (domain === 'shop.acme.com') return Promise.resolve(makeProject({ id: 'p-shop', status: 'active', ready: true }));
      if (domain === 'staging.acme.com') return Promise.resolve(makeProject({ id: 'p-stg', status: 'active', ready: false }));
      if (domain === 'paused.acme.com') return Promise.resolve(makeProject({ id: 'p-paused', status: 'suspended', ready: true }));
      return Promise.resolve(null);
    });
    const registry = { bySubdomain, byCustomDomain };

    const ask = (domain: string) => handleVpsTlsAsk(
      new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=${encodeURIComponent(domain)}`),
      { config: BASE_CONFIG, registryDb: null, registry },
    );

    expect((await ask('shop.acme.com')).status).toBe(200);
    expect((await ask('SHOP.ACME.COM')).status).toBe(200);
    expect((await ask('staging.acme.com')).status).toBe(404);
    expect((await ask('paused.acme.com')).status).toBe(404);
    expect((await ask('evil.example.org')).status).toBe(404);
    expect(bySubdomain).not.toHaveBeenCalled();
  });

  it('returns 404 for non-system domains when registryDb is null and fails closed on registry errors', async () => {
    const noDbRes = await handleVpsTlsAsk(
      new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=shop.acme.com`),
      { config: BASE_CONFIG, registryDb: null },
    );
    expect(noDbRes.status).toBe(404);

    const errRes = await handleVpsTlsAsk(
      new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=shop.acme.com`),
      {
        config: BASE_CONFIG,
        registryDb: null,
        registry: {
          bySubdomain: () => Promise.resolve(null),
          byCustomDomain: () => Promise.reject(new Error('sqld unreachable')),
        },
      },
    );
    expect(errRes.status).toBe(503);
  });
});

describe('createVpsMainHandler TLS ask & custom domain routing', () => {
  const baseEnv = {
    PLATFORM_DOMAIN: 'mosetta.localhost',
    PROJECTS_DOMAIN: 'apps.mosetta.localhost',
    S3_INTERNAL_ENDPOINT: 'http://garage:3900',
    S3_PUBLIC_ENDPOINT: 'https://s3.mosetta.localhost',
    S3_ACCESS_KEY_ID: 'key',
    S3_SECRET_ACCESS_KEY: 'secret',
    PLATFORM_INTERNAL_SECRET: 'internal-secret',
    IDENTITY_INTERNAL_SECRET: 'internal-secret',
  };

  it('handles /__mosetta_vps_tls_ask__ via SqlRegistry and blocks external forwarded requests', async () => {
    const { db } = createFakeRegistrySqlDb({
      projects: [
        makeProject({ id: 'p-1', subdomain: 'demo', status: 'active', ready: true }),
        makeProject({ id: 'p-2', subdomain: 'custom-site', status: 'active', ready: true }),
        makeProject({ id: 'p-3', subdomain: 'inactive-site', status: 'suspended', ready: true }),
      ],
      verifiedDomains: {
        'shop.acme.com': 'p-2',
        'paused.acme.com': 'p-3',
      },
    });
    const handler = createVpsMainHandler(baseEnv, { loader: hostOnlyLoader(), registryDb: db });

    expect((await handler(new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=mosetta.localhost`))).status).toBe(200);
    expect((await handler(new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=demo.apps.mosetta.localhost`))).status).toBe(200);
    expect((await handler(new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=shop.acme.com`))).status).toBe(200);
    expect((await handler(new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=paused.acme.com`))).status).toBe(404);
    expect((await handler(new Request(`http://edge-runtime:9000${VPS_TLS_ASK_PATH}?domain=unverified.acme.com`))).status).toBe(404);

    // External requests arriving via Caddy carry X-Forwarded-For and must be rejected with 403.
    const external = await handler(
      new Request(`https://shop.acme.com${VPS_TLS_ASK_PATH}?domain=shop.acme.com`, {
        headers: { 'x-forwarded-for': '198.51.100.7' },
      }),
    );
    expect(external.status).toBe(403);

    handler.dispose();
  });

  it('routes non-platform hosts through platformHost.handlePlatformRequest so custom domains resolve and unknown hosts return 404', async () => {
    const { db } = createFakeRegistrySqlDb({
      projects: [
        makeProject({ id: 'p-2', subdomain: 'custom-site', status: 'active', ready: true }),
      ],
      verifiedDomains: {
        'shop.acme.com': 'p-2',
      },
    });
    const handler = createVpsMainHandler(baseEnv, { loader: hostOnlyLoader(), registryDb: db });

    // Custom domain reaches platformHost.handlePlatformRequest -> servePlatformProject (proven by host OAuth discovery).
    const discovery = await handler(new Request('https://shop.acme.com/.well-known/oauth-protected-resource'));
    expect(discovery.status).toBe(200);
    expect((await discovery.json()).authorization_servers).toEqual(['https://auth.mosetta.localhost']);

    // Unrecognized custom host reaches servePlatformProject and cleanly returns 404.
    const unknown = await handler(new Request('https://unknown-tenant.example.org/'));
    expect(unknown.status).toBe(404);

    handler.dispose();
  });
});
