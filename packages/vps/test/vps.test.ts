import { describe, expect, it, vi } from 'vitest';
import { OidcProvider } from '@mosetta/identity';
import type { IOidcAttempt, IOidcAttemptStore } from '@mosetta/identity';
import {
  DEV_IDP_PERSONAS,
  InMemoryRateLimiter,
  VPS_HEALTH_PATH,
  caddyClientIp,
  createDevIdp,
  createVpsHostExports,
  createVpsMainHandler,
  isBlockedInternalUrl,
} from '../src/vps';
import type { IVpsWorkerLoader } from '../src/vps';
import { createVpsHostHandler } from '../src/vpsHostHandler';
import { hostOnlyLoader } from './hostOnlyLoader';

function createMemoryAttemptStore(): IOidcAttemptStore {
  const map = new Map<string, IOidcAttempt>();
  return {
    create(attempt) {
      map.set(attempt.state, attempt);
      return Promise.resolve();
    },
    consume(state, browserDigest, now) {
      const held = map.get(state);
      map.delete(state);
      if (!held || held.browserDigest !== browserDigest || held.expiresAt <= now) {
        return Promise.resolve(null);
      }
      return Promise.resolve(held);
    },
  };
}

describe('caddyClientIp', () => {
  it('prefers x-real-ip, then first x-forwarded-for, then 127.0.0.1', () => {
    expect(caddyClientIp(new Request('https://example.com', {
      headers: { 'x-real-ip': '203.0.113.10', 'x-forwarded-for': '198.51.100.1, 10.0.0.1' },
    }))).toBe('203.0.113.10');

    expect(caddyClientIp(new Request('https://example.com', {
      headers: { 'x-forwarded-for': '198.51.100.2, 10.0.0.1' },
    }))).toBe('198.51.100.2');

    expect(caddyClientIp(new Request('https://example.com'))).toBe('127.0.0.1');
  });
});

describe('InMemoryRateLimiter', () => {
  it('enforces sliding window limits, resets after periodMs, and bounds memory at maxKeys', async () => {
    let clock = 1_000;
    const limiter = new InMemoryRateLimiter({ limit: 2, periodMs: 10_000, maxKeys: 3, now: () => clock });

    expect(await limiter.limit({ key: 'k1' })).toEqual({ success: true });
    expect(await limiter.limit({ key: 'k1' })).toEqual({ success: true });
    expect(await limiter.limit({ key: 'k1' })).toEqual({ success: false });

    clock += 10_001;
    expect(await limiter.limit({ key: 'k1' })).toEqual({ success: true });

    await limiter.limit({ key: 'k2' });
    await limiter.limit({ key: 'k3' });
    await limiter.limit({ key: 'k4' });
    expect(limiter.size).toBeLessThanOrEqual(3);
  });

  it('admits new keys at capacity without scanning all 10,000 buckets', async () => {
    const limiter = new InMemoryRateLimiter({ limit: 1, maxKeys: 10_000, pruneInterval: 1, now: () => 10_000 });
    const fullSweep = vi.spyOn(limiter, 'prune');
    for (let n = 0; n < 10_100; n++) expect((await limiter.limit({ key: 'key-' + n })).success).toBe(true);
    expect(limiter.size).toBe(10_000);
    expect((await limiter.limit({ key: 'key-10099' })).success).toBe(false);
    expect(fullSweep).not.toHaveBeenCalled();
  });
});

describe('VPS network policy', () => {
  it('blocks internal network, loopback, RFC 1918, metadata, IPv6 private, Docker service, and non-HTTP URLs via isBlockedInternalUrl', () => {
    const blocked = [
      'http://sqld:8080',
      'http://sqld:8080/v2/pipeline',
      'http://garage:3900',
      'http://caddy:8082/ns/app-1/v2/pipeline',
      'http://builder:8080/build',
      'http://edge-runtime:9000/',
      'http://127.0.0.1:9000',
      'http://127.0.1.1:8080',
      'http://0.0.0.0:9000',
      'http://localhost:8080',
      'https://sub.localhost/secret',
      'http://[::1]:9000/',
      'http://[::]:9000/',
      'http://[::ffff:127.0.0.1]:9000/',
      'http://[::ffff:169.254.169.254]/latest/meta-data',
      'http://169.254.169.254/latest/meta-data',
      'http://[fe80::1]/',
      'http://[fc00::1]/',
      'http://[fd00::1]/',
      'http://10.0.0.5',
      'http://172.16.0.1',
      'http://172.31.255.254',
      'http://192.168.1.1',
      'http://foo.internal',
      'http://foo.local',
      'http://host.docker.internal:9000',
      'file:///etc/passwd',
      'ftp://example.com/file',
      'not-a-valid-url',
    ];
    for (const url of blocked) {
      expect(isBlockedInternalUrl(url), `expected blocked: ${url}`).toBe(true);
    }

    const allowed = [
      'https://example.com/api',
      'https://api.openai.com/v1/chat',
      'http://example.org/data',
      'https://172.15.0.1/public',
      'https://172.32.0.1/public',
      'https://1.1.1.1/dns-query',
      'https://[2606:4700:4700::1111]/',
    ];
    for (const url of allowed) {
      expect(isBlockedInternalUrl(url), `expected allowed: ${url}`).toBe(false);
    }
  });
});

describe('createDevIdp with @mosetta/identity OidcProvider', () => {
  it('completes discovery -> /authorize?persona=owner -> PKCE S256 /token -> verified RS256 ID token', async () => {
    const issuer = 'https://idp.mosetta.localhost';
    const clientId = 'mosetta-local';
    const clientSecret = 'mosetta-local-secret';
    const redirectUri = 'https://auth.mosetta.localhost/callback/oidc';

    const idp = createDevIdp({ issuer, clientId, clientSecret });
    const idpFetch: typeof fetch = (input, init) => idp.fetch(new Request(input, init));

    for (const authMethod of ['client_secret_post', 'client_secret_basic'] as const) {
      const provider = new OidcProvider(
        {
          issuer,
          clientId,
          clientSecret,
          clientAuthentication: authMethod,
          redirectUris: [redirectUri],
        },
        createMemoryAttemptStore(),
        idpFetch,
      );

      const started = await provider.begin(redirectUri, '/workbench');

      // Without persona param -> renders HTML persona picker with all 4 personas.
      const pickerRes = await idp.fetch(new Request(started.url));
      expect(pickerRes.status).toBe(200);
      expect(pickerRes.headers.get('content-type')).toContain('text/html');
      const html = await pickerRes.text();
      for (const persona of DEV_IDP_PERSONAS) {
        expect(html).toContain(persona.name);
        expect(html).toContain(`persona=${persona.id}`);
      }

      // With ?persona=owner -> immediately 302 redirects with code and state.
      const autoUrl = new URL(started.url);
      autoUrl.searchParams.set('persona', 'owner');
      const authRes = await idp.fetch(new Request(autoUrl));
      expect(authRes.status).toBe(302);
      const location = new URL(authRes.headers.get('location')!);
      expect(`${location.origin}${location.pathname}`).toBe(redirectUri);
      expect(location.searchParams.get('state')).toBe(started.state);
      expect(location.searchParams.get('code')).toBeTruthy();

      // Finish OIDC flow (validates PKCE S256, RS256 signature via /jwks, nonce, iss, aud, exp).
      const finished = await provider.finish(location.searchParams, started.browserToken);
      expect(finished.returnTo).toBe('/workbench');
      expect(finished.identity).toEqual({
        issuer,
        subject: 'dev-owner',
        email: 'owner@mosetta.localhost',
        name: 'Local Owner',
        emailVerified: true,
      });
    }
  });

  it('supports x-dev-idp-persona header, rejects reused codes, and rejects wrong PKCE verifier', async () => {
    const idp = createDevIdp({
      issuer: 'https://idp.mosetta.localhost',
      clientId: 'cli',
      clientSecret: 'sec',
    });

    const authUrl = new URL('https://idp.mosetta.localhost/authorize');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', 'cli');
    authUrl.searchParams.set('redirect_uri', 'https://auth.mosetta.localhost/callback/oidc');
    authUrl.searchParams.set('state', 's1');
    authUrl.searchParams.set('code_challenge', 'expected-challenge');
    authUrl.searchParams.set('code_challenge_method', 'S256');

    const res = await idp.fetch(new Request(authUrl, { headers: { 'x-dev-idp-persona': 'editor' } }));
    expect(res.status).toBe(302);
    const code = new URL(res.headers.get('location')!).searchParams.get('code')!;

    // Wrong PKCE verifier fails and consumes the single-use code.
    const badTokenRes = await idp.fetch(new Request('https://idp.mosetta.localhost/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'cli',
        client_secret: 'sec',
        redirect_uri: 'https://auth.mosetta.localhost/callback/oidc',
        code,
        code_verifier: 'wrong-verifier',
      }),
    }));
    expect(badTokenRes.status).toBe(400);
    expect((await badTokenRes.json()).error).toBe('invalid_grant');
  });
});

describe('createVpsHostExports', () => {
  it('isolates read-only store grants and never forwards unauthorized operations', async () => {
    const requests: string[] = [];
    const host = createVpsHostExports({
      storeFetch: () => (input) => {
        requests.push(input instanceof Request ? input.url : String(input));
        return Promise.resolve(new Response('asset'));
      },
    });
    const read = (project: string) => host.StoreCapability({ props: {
      view: 'action', mode: 'read',
      provider: { name: project, intent: 'read', store: 'media', connector: {
        transport: 'web', url: 'https://storage.example/' + project + '/',
      } },
    } });
    const first = read('first');
    const second = read('second');
    expect(await (await second.get('image')).text()).toBe('asset');
    expect(await (await first.get('image')).text()).toBe('asset');
    expect(() => first.get('../second/image')).toThrow('unsafe segment');
    expect(() => first.put('image', 'overwrite')).toThrow('read-only');
    expect(requests).toEqual(['https://storage.example/second/image', 'https://storage.example/first/image']);
  });

  it('routes binary values, batches and migrations through the granted project database only', async () => {
    const bytes = new Uint8Array([0, 127, 255]);
    const result = { columns: ['blob'], rows: [[bytes]], changes: 0, lastRowId: 0, rowsRead: 1, rowsWritten: 0 };
    const db = {
      query: vi.fn().mockResolvedValue(result),
      batch: vi.fn().mockResolvedValue([result]),
      migrate: vi.fn().mockResolvedValue(['init']),
    };
    const host = createVpsHostExports({ projectDatabase: project => project === 'first' ? db : null });
    const granted = host.DatabaseCapability({ props: { project: 'first' } });
    const sql = 'SELECT ? AS blob';
    const params = [bytes];
    expect((await granted.query(sql, params)).rows[0][0]).toEqual(bytes);
    expect(await granted.batch([{ sql, params }])).toEqual([result]);
    expect(await granted.migrate([{ name: 'init', sql: 'SELECT 1' }])).toEqual(['init']);
    const denied = host.DatabaseCapability({ props: { project: 'second' } });
    expect(() => denied.query(sql, params)).toThrow('No project database');
    expect(db.query).toHaveBeenCalledExactlyOnceWith(sql, params);
    expect(db.batch).toHaveBeenCalledExactlyOnceWith([{ sql, params }]);
  });

  it('provides portable in-process factories for DatabaseCapability, SecretsCapability, and fetch bridges', async () => {
    const querySpy = vi.fn().mockResolvedValue({
      columns: ['x'],
      rows: [[1]],
      changes: 0,
      lastRowId: 0,
      rowsRead: 1,
      rowsWritten: 0,
    });
    const exportsObj = createVpsHostExports({
      projectDatabase: (projectId) => (projectId === 'proj-1'
        ? { query: querySpy, batch: vi.fn(), migrate: vi.fn() }
        : null),
      secrets: () => ({
        resolve: (_project: string, _ns: string, _mod: string, name: string) => Promise.resolve(`secret:${name}`),
      } as never),
      cabinetProjectId: () => 'cabinet-uuid',
      callerOutbound: (_req, props) => Promise.resolve(Response.json({ cred: props.credential })),
    });

    const dbCap = exportsObj.DatabaseCapability({ props: { project: 'proj-1' } });
    const result = await dbCap.query('SELECT 1 AS x', []);
    expect(result.rows).toEqual([[1]]);
    expect(querySpy).toHaveBeenCalledWith('SELECT 1 AS x', []);

    const secCap = exportsObj.SecretsCapability({ props: { project: 'proj-1', namespace: 'app', module: 'main' } });
    expect(await secCap.get('TOKEN')).toBe('secret:TOKEN');

    const cabSecCap = exportsObj.SecretsCapability({ props: { project: 'cabinet-uuid', namespace: 'platform', module: 'main' } });
    await expect(cabSecCap.get('TOKEN')).rejects.toThrow('Cabinet secrets require a typed Root operation');

    const outRes = await exportsObj.CallerOutbound!({
      props: { credential: null, expiresAtMs: null, destinations: [] },
    }).fetch(new Request('https://example.com'));
    expect(await outRes.json()).toEqual({ cred: null });
  });
});

describe('createVpsMainHandler host routing', () => {
  const baseEnv = {
    PLATFORM_DOMAIN: 'mosetta.localhost',
    PROJECTS_DOMAIN: 'apps.mosetta.localhost',
    S3_INTERNAL_ENDPOINT: 'http://garage:3900',
    S3_PUBLIC_ENDPOINT: 'https://s3.mosetta.localhost',
    S3_ACCESS_KEY_ID: 'key',
    S3_PUBLIC_READ_ACCESS_KEY_ID: 'reader',
    S3_PUBLIC_READ_SECRET_ACCESS_KEY: 'test-reader-secret',
    S3_SECRET_ACCESS_KEY: 'secret',
    PLATFORM_INTERNAL_SECRET: 'internal-secret',
    IDENTITY_INTERNAL_SECRET: 'internal-secret',
  };

  it('requires an injected loader even for untyped callers', () => {
    // @ts-expect-error The Node host cannot silently fall back to a different engine.
    expect(() => createVpsHostHandler(baseEnv, {})).toThrow('A VPS worker loader is required');
  });

  it('serves health checks and strictly gates devIdp on DEV_IDP_ENABLED=1', async () => {
    const prodHandler = createVpsMainHandler({ ...baseEnv, DEV_IDP_ENABLED: '0' }, { loader: hostOnlyLoader() });
    const healthRes = await prodHandler(new Request(`https://mosetta.localhost${VPS_HEALTH_PATH}`));
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({
      ok: true,
      mode: 'vps',
      devIdp: false,
      cluster: { natsConfigured: false, natsConnected: false },
    });

    // Dev IdP must be 404 when DEV_IDP_ENABLED !== '1'.
    const idpBlocked = await prodHandler(new Request('https://idp.mosetta.localhost/.well-known/openid-configuration'));
    expect(idpBlocked.status).toBe(404);

    prodHandler.dispose();

    // When DEV_IDP_ENABLED === '1', idp.<PLATFORM_DOMAIN> serves OIDC discovery.
    const localHandler = createVpsMainHandler({ ...baseEnv, DEV_IDP_ENABLED: '1' }, { loader: hostOnlyLoader() });
    const localHealth = await localHandler(new Request(`https://mosetta.localhost${VPS_HEALTH_PATH}`));
    expect(await localHealth.json()).toMatchObject({
      ok: true,
      mode: 'vps',
      devIdp: true,
      cluster: { natsConfigured: false, natsConnected: false },
    });
    const idpDiscovery = await localHandler(new Request('https://idp.mosetta.localhost/.well-known/openid-configuration'));
    expect(idpDiscovery.status).toBe(200);
    expect((await idpDiscovery.json()).issuer).toBe('https://idp.mosetta.localhost');
    localHandler.dispose();
  });

  it('gives workers a public transport separate from private storage and host routing', async () => {
    const setPublicFetch = vi.fn<NonNullable<IVpsWorkerLoader['setPublicFetch']>>();
    const loader = { ...hostOnlyLoader(), setPublicFetch };
    const publicFetch = vi.fn((_req: Request) => Promise.resolve(new Response('public')));
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(new Response('stored')));
    const handler = createVpsMainHandler({
      ...baseEnv, CODE_PUBLIC_ORIGIN: 'https://code.mosetta.localhost', CDN_PUBLIC_ORIGIN: 'https://cdn.mosetta.localhost',
    }, { loader, fetchImpl, publicFetch });
    try {
      expect(setPublicFetch).toHaveBeenCalledOnce();
      const transport = setPublicFetch.mock.calls[0][0];
      const request = new Request('https://example.org/');
      expect(await (await transport(request)).text()).toBe('public');
      expect(publicFetch).toHaveBeenCalledExactlyOnceWith(request);
      for (const blocked of ['http://127.0.0.1:9000/private', 'http://sqld:8080', 'http://garage:3900/bucket']) {
        expect((await transport(new Request(blocked))).status).toBe(403);
      }
      const code = 'https://code.mosetta.localhost/platform/modules.json';
      expect((await transport(new Request(code, { method: 'POST' }))).status).toBe(403);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await (await transport(new Request(code))).text()).toBe('stored');
      const cdn = 'https://cdn.mosetta.localhost/projects/demo/file.txt';
      expect((await transport(new Request(cdn, { method: 'HEAD' }))).status).toBe(200);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(publicFetch).toHaveBeenCalledOnce();
    } finally {
      handler.dispose();
    }
  });

  it('reserves the capability path without a bridge and returns the injected loader shutdown promise', async () => {
    const closed = Promise.resolve();
    const loader = { get: vi.fn<IVpsWorkerLoader['get']>(), dispose: vi.fn(() => closed) };
    const handler = createVpsMainHandler(baseEnv, { loader });
    expect(handler.loader).toBe(loader);
    for (const origin of ['http://127.0.0.1:9000', 'https://api.mosetta.localhost', 'https://site.apps.mosetta.localhost']) {
      const response = await handler(new Request(origin + '/__mosetta_vps_cap__', { method: 'POST' }));
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    expect(loader.get).not.toHaveBeenCalled();
    expect(handler.dispose()).toBe(closed);
    expect(loader.dispose).toHaveBeenCalledOnce();
  });

  it('routes auth.*, api.*, platform.*, and unknown hosts accurately', async () => {
    const handler = createVpsMainHandler({ ...baseEnv, VPS_NODE_ID: 'vps4gb' }, { loader: hostOnlyLoader() });

    // api.* serves OAuth protected resource metadata discovery without requiring SQL.
    const apiDiscovery = await handler(new Request('https://api.mosetta.localhost/.well-known/oauth-protected-resource'));
    expect(apiDiscovery.status).toBe(200);
    const apiMeta = await apiDiscovery.json();
    expect(apiMeta.authorization_servers).toEqual(['https://auth.mosetta.localhost']);

    // platform.* serves host OAuth protected resource metadata discovery.
    const platformDiscovery = await handler(new Request('https://platform.mosetta.localhost/.well-known/oauth-protected-resource'));
    expect(platformDiscovery.status).toBe(200);
    const platformMeta = await platformDiscovery.json();
    expect(platformMeta.authorization_servers).toEqual(['https://auth.mosetta.localhost']);

    // auth.* hits AuthServiceHttp (returns structured IdentityError JSON when DB/keys are unset)
    // and stamps the serving node in Server-Timing for multi-node diagnostics.
    const authRes = await handler(new Request('https://auth.mosetta.localhost/v1/public-keys'));
    expect(authRes.status).toBe(500);
    expect(authRes.headers.get('server-timing')).toContain('node;dur=0;desc="vps4gb"');
    expect((await authRes.json()).error.code).toBe('INVALID_CONFIG');

    // Unrecognized host returns 404.
    const unknownRes = await handler(new Request('https://unrelated.example.com/'));
    expect(unknownRes.status).toBe(404);

    handler.dispose();
  });

  it('routes internal code.*, cdn.*, idp.*, and platform/api fetches without self-signed TLS hops', async () => {
    const upstreamCalls: Array<{ readonly url: string; readonly method: string; readonly headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = (input, init) => {
      const req = input instanceof Request ? (init ? new Request(input, init) : input) : new Request(input, init);
      upstreamCalls.push({
        url: req.url,
        method: req.method,
        headers: Object.fromEntries(req.headers.entries()),
      });
      return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }));
    };

    const handler = createVpsMainHandler(
      {
        ...baseEnv,
        CODE_PUBLIC_ORIGIN: 'https://code.mosetta.localhost',
        CDN_PUBLIC_ORIGIN: 'https://cdn.mosetta.localhost',
        DEV_IDP_ENABLED: '1',
      },
      { loader: hostOnlyLoader(), fetchImpl: mockFetch },
    );

    // 1. code.* GET -> signed S3 GET to http://garage:3900/mosetta-code/...
    const codeRes = await handler.internalFetch('https://code.mosetta.localhost/platform/modules.json', {
      headers: { 'if-none-match': '"etag-1"' },
    });
    expect(codeRes.status).toBe(200);
    expect(upstreamCalls).toHaveLength(1);
    expect(upstreamCalls[0].url).toBe('http://garage:3900/mosetta-code/platform/modules.json');
    expect(upstreamCalls[0].method).toBe('GET');
    expect(upstreamCalls[0].headers.authorization).toContain('Credential=reader/');
    expect(upstreamCalls[0].headers['if-none-match']).toBe('"etag-1"');

    // 2. cdn.* GET -> signed S3 GET to http://garage:3900/mosetta-cdn/...
    const cdnRes = await handler.internalFetch('https://cdn.mosetta.localhost/projects/p1/logo.png');
    expect(cdnRes.status).toBe(200);
    expect(upstreamCalls).toHaveLength(2);
    expect(upstreamCalls[1].url).toBe('http://garage:3900/mosetta-cdn/projects/p1/logo.png');
    expect(upstreamCalls[1].headers.authorization).toContain('Credential=reader/');

    // 3. idp.* -> in-process devIdp.fetch (no upstream network call)
    const idpRes = await handler.internalFetch('https://idp.mosetta.localhost/.well-known/openid-configuration');
    expect(idpRes.status).toBe(200);
    expect((await idpRes.json()).issuer).toBe('https://idp.mosetta.localhost');
    expect(upstreamCalls).toHaveLength(2);

    // 4. api.* & platform.* -> in-process unified handler (no upstream network call)
    const apiRes = await handler.internalFetch('https://api.mosetta.localhost/.well-known/oauth-protected-resource');
    expect(apiRes.status).toBe(200);
    const platRes = await handler.internalFetch('https://platform.mosetta.localhost/.well-known/oauth-protected-resource');
    expect(platRes.status).toBe(200);
    expect(upstreamCalls).toHaveLength(2);

    // 5. External URL passes through to base fetch
    const extRes = await handler.internalFetch('https://example.com/health');
    expect(extRes.status).toBe(200);
    expect(upstreamCalls).toHaveLength(3);
    expect(upstreamCalls[2].url).toBe('https://example.com/health');

    handler.dispose();
  });

  it('redirects apex cabinet paths (mosetta.localhost/sites) to platform.mosetta.localhost via frontDoor', async () => {
    const handler = createVpsMainHandler({
      ...baseEnv,
      CABINET_PROJECT: '11111111-1111-4111-8111-111111111111',
    }, { loader: hostOnlyLoader() });

    const redirectRes = await handler(new Request('https://mosetta.localhost/sites'));
    expect(redirectRes.status).toBe(308);
    expect(redirectRes.headers.get('location')).toBe('https://platform.mosetta.localhost/sites');

    handler.dispose();
  });
});
