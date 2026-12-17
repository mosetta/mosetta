import { describe, expect, it } from 'vitest';
import { IdentitySecrets } from '@mosetta/identity';
import { HranaError, HranaSqlDatabase } from '@mosetta/sqlite-http';
import type { ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { observeAuthDatabase, sanitizeAuthPath } from '../src/vpsAuthDiagnostics';
import { VpsAuthRouter } from '../src/vpsAuthService';
import type { IVpsAuthUnavailableLog } from '../src/vpsAuthService';
import { resolveVpsConfig } from '../src/vpsEnvConfig';

async function createSigningKeysJson(kid = 'vps-test-k1'): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return JSON.stringify({ keys: [{ ...jwk, kid, alg: 'ES256', use: 'sig' }] });
}

function createFailingSqlDatabase(errorToThrow: Error): ISqlDatabase {
  const statement: ISqlStatement = {
    bind: () => statement,
    first: () => Promise.reject(errorToThrow),
    all: () => Promise.reject(errorToThrow),
    run: () => Promise.reject(errorToThrow),
  };
  return {
    prepare: () => statement,
    batch: () => Promise.reject(errorToThrow),
  };
}

function stubNotFoundFetch(): Promise<Response> {
  return Promise.resolve(new Response(null, { status: 404 }));
}

function stubServerErrorFetch(): Promise<Response> {
  return Promise.resolve(new Response(null, { status: 500 }));
}

describe('VpsAuthRouter 503 IDENTITY_UNAVAILABLE diagnostics', () => {
  it('redacts query strings, tokens, UUIDs, and high-entropy segments from logged paths', () => {
    expect(sanitizeAuthPath('https://auth.mosetta.link/authorize?request=secret-req&token=eyJhbGciOiJIUzI1NiJ9')).toBe('/authorize');
    expect(sanitizeAuthPath('https://auth.mosetta.link/callback/oidc?code=secret-code&state=secret-state')).toBe('/callback/oidc');
    expect(sanitizeAuthPath('https://auth.mosetta.link/invite/tok-12345?email=user@example.com')).toBe('/invite/[redacted]');
    expect(sanitizeAuthPath('https://auth.mosetta.link/internal/verify-access?secret=topsecret')).toBe('/internal/verify-access');
    expect(sanitizeAuthPath('https://auth.mosetta.link/projects/550e8400-e29b-41d4-a716-446655440000/access')).toBe('/projects/[redacted]/access');
    expect(sanitizeAuthPath('https://auth.mosetta.link/user/alice@example.com')).toBe('/user/[redacted]');
  });

  it('logs structured cause metadata without secrets or query params when registry DB fails inside AuthServiceHttp', async () => {
    const signingKeys = await createSigningKeysJson();
    const logs: IVpsAuthUnavailableLog[] = [];
    const internalSecret = 'internal-secret-must-not-leak-999';
    const rootCause = new TypeError('connect ECONNREFUSED 10.10.0.1:8088 bearer=super-secret-token alice@example.com');
    const hranaError = new HranaError(
      'Hrana HTTP 500: RpcQueryExecutionError FailedPrecondition token=leaked-jwt-value',
      { status: 500, code: 'SQLITE_BUSY', retryable: true, parentError: rootCause },
    );

    const config = resolveVpsConfig({
      PLATFORM_DOMAIN: 'mosetta.link',
      PROJECTS_DOMAIN: 'mosetta.link',
      VPS_NODE_ID: 'vps4gb',
      IDENTITY_SIGNING_KEYS: signingKeys,
      IDENTITY_ACTIVE_KID: 'vps-test-k1',
      IDENTITY_INTERNAL_SECRET: internalSecret,
      OIDC_ISSUER: 'https://idp.mosetta.link',
      OIDC_CLIENT_ID: 'client-id',
      OIDC_CLIENT_SECRET: 'client-secret-must-not-leak',
    });

    const router = new VpsAuthRouter({
      config,
      devIdp: null,
      registryDb: createFailingSqlDatabase(hranaError),
      platformFetcher: { fetch: stubNotFoundFetch },
      fetchImpl: stubServerErrorFetch,
      onUnavailable: (entry) => {
        logs.push(entry);
      },
    });

    const response = await router.handle(new Request(
      'https://auth.mosetta.link/internal/refresh?token=query-secret-token&email=owner@example.com',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-mosetta-internal-secret': internalSecret,
        },
        body: JSON.stringify({
          token: IdentitySecrets.random(),
        }),
      },
    ));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'IDENTITY_UNAVAILABLE' } });
    expect(response.headers.get('server-timing')).toContain('node;dur=0;desc="vps4gb"');

    expect(logs).toHaveLength(1);
    expect(logs[0]).toEqual({
      event: 'vps.auth.unavailable',
      status: 503,
      code: 'IDENTITY_UNAVAILABLE',
      method: 'POST',
      path: '/internal/refresh',
      nodeId: 'vps4gb',
      errorName: 'HranaError',
      errorCode: 'SQLITE_BUSY',
      errorStatus: 500,
      causeName: 'TypeError',
    });

    const serialized = JSON.stringify(logs[0]);
    expect(serialized).not.toContain('query-secret-token');
    expect(serialized).not.toContain('owner@example.com');
    expect(serialized).not.toContain('alice@example.com');
    expect(serialized).not.toContain('leaked-jwt-value');
    expect(serialized).not.toContain('super-secret-token');
    expect(serialized).not.toContain(internalSecret);
    expect(serialized).not.toContain('client-secret-must-not-leak');
  });

  it('logs unexpected exceptions caught directly by VpsAuthRouter.handle without leaking messages or query tokens', async () => {
    const logs: IVpsAuthUnavailableLog[] = [];
    const config = resolveVpsConfig({
      PLATFORM_DOMAIN: 'mosetta.link',
      PROJECTS_DOMAIN: 'mosetta.link',
      VPS_NODE_ID: 'vps10gb',
      IDENTITY_SIGNING_KEYS: await createSigningKeysJson(),
      IDENTITY_ACTIVE_KID: 'vps-test-k1',
      IDENTITY_INTERNAL_SECRET: 'secret-123',
    });

    const router = new VpsAuthRouter({
      config,
      devIdp: null,
      registryDb: createFailingSqlDatabase(new HranaError('unused', { status: 500 })),
      platformFetcher: { fetch: stubNotFoundFetch },
      fetchImpl: stubServerErrorFetch,
      onUnavailable: (entry) => {
        logs.push(entry);
      },
    });

    // Trigger an unexpected non-IdentityError directly inside VpsAuthRouter.handle's try block
    // (after identityConfigOf completes its two reads of IDENTITY_INTERNAL_SECRET).
    let secretReads = 0;
    Object.defineProperty(
      (router as unknown as { authEnv: Record<string, unknown> }).authEnv,
      'IDENTITY_INTERNAL_SECRET',
      {
        get() {
          secretReads += 1;
          if (secretReads > 2) {
            throw new RangeError('unexpected secret=secret-consent-token-xyz victim@example.com');
          }
          return 'secret-123';
        },
      },
    );

    const response = await router.handle(new Request(
      'https://auth.mosetta.link/authorize?request=secret-consent-token-xyz&login_hint=victim@example.com',
      { method: 'GET' },
    ));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'IDENTITY_UNAVAILABLE' } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toEqual({
      event: 'vps.auth.unavailable',
      status: 503,
      code: 'IDENTITY_UNAVAILABLE',
      method: 'GET',
      path: '/authorize',
      nodeId: 'vps10gb',
      errorName: 'RangeError',
    });
    const serialized = JSON.stringify(logs[0]);
    expect(serialized).not.toContain('secret-consent-token-xyz');
    expect(serialized).not.toContain('victim@example.com');
  });

  it('does not log on non-503 auth errors such as 401 unauthorized internal calls', async () => {
    const logs: IVpsAuthUnavailableLog[] = [];
    const config = resolveVpsConfig({
      PLATFORM_DOMAIN: 'mosetta.link',
      PROJECTS_DOMAIN: 'mosetta.link',
      VPS_NODE_ID: 'vps10gb',
      IDENTITY_SIGNING_KEYS: await createSigningKeysJson(),
      IDENTITY_ACTIVE_KID: 'vps-test-k1',
      IDENTITY_INTERNAL_SECRET: 'expected-secret',
    });

    const router = new VpsAuthRouter({
      config,
      devIdp: null,
      registryDb: createFailingSqlDatabase(new HranaError('should not be reached', { status: 500 })),
      platformFetcher: { fetch: stubNotFoundFetch },
      fetchImpl: stubServerErrorFetch,
      onUnavailable: (entry) => {
        logs.push(entry);
      },
    });

    const response = await router.handle(new Request('https://auth.mosetta.link/internal/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mosetta-internal-secret': 'wrong-secret' },
      body: '{}',
    }));

    expect(response.status).toBe(401);
    expect(logs).toHaveLength(0);
  });

  it('preserves HranaSqlDatabase.batch statement ownership through observeAuthDatabase', async () => {
    const observed: Error[] = [];
    const executedSql: string[] = [];
    const hranaDb = new HranaSqlDatabase({
      url: 'http://sqld.internal:8080',
      fetchImpl: (_input, init) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as {
          requests: Array<{ type: string; batch?: { steps: Array<{ stmt: { sql: string } }> } }>;
        };
        const emptyResult = { cols: [], rows: [], affected_row_count: 1, last_insert_rowid: null };
        return Promise.resolve(Response.json({
          results: body.requests.map((entry) => {
            if (entry.type === 'batch' && entry.batch) {
              for (const step of entry.batch.steps) executedSql.push(step.stmt.sql);
              return {
                type: 'ok',
                response: {
                  type: 'batch',
                  result: {
                    step_results: entry.batch.steps.map(() => emptyResult),
                    step_errors: entry.batch.steps.map(() => null),
                  },
                },
              };
            }
            return { type: 'ok', response: { type: entry.type, result: emptyResult } };
          }),
        }));
      },
    });

    const wrapped = observeAuthDatabase(hranaDb, (error) => {
      observed.push(error);
    });
    const results = await wrapped.batch([
      wrapped.prepare('INSERT INTO t VALUES (?)').bind('a'),
      wrapped.prepare('UPDATE t SET v = ?').bind('b'),
    ]);

    expect(results).toHaveLength(2);
    expect(observed).toHaveLength(0);
    expect(executedSql).toContain('INSERT INTO t VALUES (?)');
    expect(executedSql).toContain('UPDATE t SET v = ?');
  });
});
