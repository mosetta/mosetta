import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { JWK } from 'jose';
import { OidcProvider } from '../../identity/src/oidc/provider';
import type { IOidcAttempt, IOidcAttemptStore } from '../../identity/src/oidc/model';

const issuer = 'https://provider.test/';
const callback = 'https://auth.test/callback/oidc';
const clientId = 'oidc-client';
let signing: CryptoKey;
let publicKey: JWK;
afterEach(() => vi.restoreAllMocks());

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  signing = pair.privateKey;
  publicKey = { ...await exportJWK(pair.publicKey), kid: 'upstream', alg: 'RS256', use: 'sig' };
});

class Attempts implements IOidcAttemptStore {
  readonly values = new Map<string, IOidcAttempt>();

  create(attempt: IOidcAttempt): Promise<void> {
    this.values.set(attempt.state, { ...attempt });
    return Promise.resolve();
  }

  consume(state: string, browserDigest: string, now: number): Promise<IOidcAttempt | null> {
    const attempt = this.values.get(state);
    if (!attempt || attempt.browserDigest !== browserDigest || attempt.expiresAt <= now) return Promise.resolve(null);
    this.values.delete(state);
    return Promise.resolve({ ...attempt });
  }
}

function fixture(options: { claims?: Record<string, unknown>; metadata?: Record<string, unknown>; missingIdToken?: boolean; badSignature?: boolean;
  fail?: boolean; discoveryTtlSeconds?: number; clientAuthentication?: 'client_secret_post'; redirectMetadata?: boolean; failToken?: boolean; tokenError?: string } = {}) {
  const attempts = new Attempts();
  let now = Math.floor(Date.now() / 1000);
  const calls: string[] = [];
  let sent: URLSearchParams | null = null;
  let authorizedNonce = '';
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (options.fail) throw new Error('upstream network failure with confidential request details');
    expect(init?.redirect).toBe('manual');
    if (options.redirectMetadata) return new Response(null, { status: 302, headers: { location: 'https://attacker.test/' } });
    if (url.endsWith('/.well-known/openid-configuration')) return Response.json({ issuer, authorization_endpoint: `${issuer}authorize`,
      token_endpoint: `${issuer}token`, jwks_uri: `${issuer}jwks`, response_types_supported: ['code'], subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'], ...options.metadata });
    if (url.endsWith('/jwks')) return Response.json({ keys: [publicKey] });
    if (url.endsWith('/token')) {
      if (options.failToken) return new Response(null, { status: 503 });
      if (options.tokenError) return Response.json({ error: options.tokenError }, { status: 400 });
      sent = new URLSearchParams(init?.body as URLSearchParams);
      if (options.clientAuthentication === 'client_secret_post') expect(sent.get('client_secret')).toBe('test-client-secret');
      else expect(new Headers(init?.headers).get('authorization')).toMatch(/^Basic /);
      const pair = options.badSignature ? await generateKeyPair('RS256') : null;
      const claims = { iss: issuer, aud: clientId, sub: 'external-stable-id', iat: now, exp: now + 300,
        nonce: authorizedNonce, name: 'Alice', email: 'alice@example.test', email_verified: true, ...options.claims };
      const idToken = await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'upstream' }).sign(pair?.privateKey ?? signing);
      return Response.json({ access_token: 'upstream-access-must-stay-private', refresh_token: 'upstream-refresh-must-stay-private',
        token_type: 'Bearer', expires_in: 300, ...(options.missingIdToken ? {} : { id_token: idToken }) });
    }
    return new Response(null, { status: 404 });
  };
  const provider = new OidcProvider({ issuer, clientId, clientSecret: 'test-client-secret', redirectUris: [callback],
    discoveryTtlSeconds: options.discoveryTtlSeconds, clientAuthentication: options.clientAuthentication }, attempts, fetchImpl, () => now);
  async function begin() {
    const started = await provider.begin(callback, 'https://platform.test/');
    authorizedNonce = new URL(started.url).searchParams.get('nonce')!;
    return { ...started, query: new URLSearchParams({ code: 'one-use-code', state: started.state }) };
  }
  return { provider, attempts, begin, calls, sent: () => sent, advance: (seconds: number) => {
    now += seconds;
  } };
}

describe('configured OIDC identity provider', () => {
  it('uses code flow, browser-bound state, nonce and PKCE without disclosing upstream tokens', async () => {
    const f = fixture();
    const start = await f.begin();
    const authorize = new URL(start.url);
    expect(authorize.origin).toBe('https://provider.test');
    expect(authorize.searchParams.get('response_type')).toBe('code');
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorize.searchParams.get('scope')).toBe('openid profile email');
    expect(start.url).not.toContain('test-client-secret');
    expect(start.url).not.toContain(start.browserToken);
    const attempt = f.attempts.values.get(start.state)!;
    expect(attempt.browserDigest).not.toBe(start.browserToken);
    const result = await f.provider.finish(start.query, start.browserToken);
    expect(result).toEqual({ identity: { issuer, subject: 'external-stable-id', name: 'Alice', email: 'alice@example.test', emailVerified: true }, returnTo: 'https://platform.test/' });
    expect(f.sent()?.get('code_verifier')).toBe(attempt.verifier);
    expect(f.sent()?.get('redirect_uri')).toBe(callback);
    expect(f.sent()?.get('grant_type')).toBe('authorization_code');
    expect(JSON.stringify(result)).not.toContain('must-stay-private');
  });

  it('allows only one completion, including simultaneous callbacks', async () => {
    const f = fixture();
    const start = await f.begin();
    const results = await Promise.allSettled([f.provider.finish(start.query, start.browserToken), f.provider.finish(start.query, start.browserToken)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    await expect(f.provider.finish(start.query, start.browserToken)).rejects.toMatchObject({ code: 'INVALID_SIGN_IN' });
    expect(f.calls.filter((url) => url.endsWith('/token'))).toHaveLength(1);
  });

  it('logs only allowlisted failure metadata and stays silent after a successful completion', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const good = fixture(), first = await good.begin();
    await good.provider.finish(first.query, first.browserToken);
    expect(warn).not.toHaveBeenCalled();
    const bad = fixture({ claims: { nonce: 'private-nonce-value' } }), started = await bad.begin();
    const attempt = bad.attempts.values.get(started.state)!;
    await expect(bad.provider.finish(started.query, started.browserToken)).rejects.toMatchObject({ code: 'INVALID_SIGN_IN' });
    expect(warn).toHaveBeenCalledExactlyOnceWith('OIDC callback rejected', {
      phase: 'claims', code: 'OAUTH_JWT_CLAIM_COMPARISON_FAILED', claim: 'nonce',
    });
    const logged = JSON.stringify(warn.mock.calls);
    for (const secret of ['private-nonce-value', started.state, started.browserToken, attempt.nonce, attempt.verifier,
      'test-client-secret', 'one-use-code', 'upstream-access-must-stay-private', 'upstream-refresh-must-stay-private', 'alice@example.test']) expect(logged).not.toContain(secret);
  });

  it('does not log an unrecognized upstream error value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture({ tokenError: 'private-provider-error-value' }), started = await f.begin();
    await expect(f.provider.finish(started.query, started.browserToken)).rejects.toMatchObject({ code: 'INVALID_SIGN_IN' });
    expect(warn).toHaveBeenCalledExactlyOnceWith('OIDC callback rejected', { phase: 'claims', code: 'OAUTH_RESPONSE_BODY_ERROR' });
  });

  it('supports an explicitly configured client_secret_post method without putting the secret in a URL', async () => {
    const f = fixture({ clientAuthentication: 'client_secret_post' });
    const start = await f.begin();
    expect((await f.provider.finish(start.query, start.browserToken)).identity.subject).toBe('external-stable-id');
    expect(f.sent()?.get('client_id')).toBe(clientId);
    expect(f.calls.some((url) => url.includes('test-client-secret'))).toBe(false);
  });

  it('rejects a callback from a different browser without consuming the original attempt', async () => {
    const f = fixture();
    const start = await f.begin();
    await expect(f.provider.finish(start.query, 'x'.repeat(43))).rejects.toMatchObject({ status: 401 });
    expect(f.calls.filter((url) => url.endsWith('/token'))).toHaveLength(0);
    expect((await f.provider.finish(start.query, start.browserToken)).identity.subject).toBe('external-stable-id');
  });

  it('expires the attempt and refuses callbacks not in the configured allow-list', async () => {
    const f = fixture();
    await expect(f.provider.begin('https://attacker.test/callback/oidc', 'https://platform.test/')).rejects.toMatchObject({ code: 'INVALID_SIGN_IN' });
    expect(f.calls).toHaveLength(0);
    const start = await f.begin();
    f.advance(600);
    await expect(f.provider.finish(start.query, start.browserToken)).rejects.toMatchObject({ status: 401 });
  });

  it.each([
    { nonce: 'different-attempt' }, { aud: 'different-client' }, { iss: 'https://attacker.test/' }, { sub: '' }, { exp: 1 },
  ])('rejects signed ID Token claims outside this attempt: %j', async (claims) => {
    const f = fixture({ claims });
    const start = await f.begin();
    await expect(f.provider.finish(start.query, start.browserToken)).rejects.toMatchObject({ code: 'INVALID_SIGN_IN', status: 401 });
  });

  it.each([{ badSignature: true }, { missingIdToken: true }])('requires a signed ID Token: %j', async (options) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture(options);
    const start = await f.begin();
    await expect(f.provider.finish(start.query, start.browserToken)).rejects.toMatchObject({ code: 'INVALID_SIGN_IN' });
    expect(warn).toHaveBeenCalledWith('OIDC callback rejected', expect.objectContaining({ phase: options.badSignature ? 'signature' : 'claims' }));
  });

  it('pins the discovery issuer and refuses unsafe endpoint metadata', async () => {
    for (const metadata of [{ issuer: 'https://attacker.test/' }, { token_endpoint: 'http://attacker.test/token' }, { code_challenge_methods_supported: ['plain'] }]) {
      const f = fixture({ metadata });
      await expect(f.begin()).rejects.toMatchObject({ status: 503 });
      expect(f.attempts.values.size).toBe(0);
    }
  });

  it('reports an upstream outage as temporary and bounds the discovery cache', async () => {
    await expect(fixture({ fail: true }).begin()).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    const f = fixture();
    await f.begin();
    await f.begin();
    expect(f.calls).toHaveLength(1);
    f.advance(600);
    await f.begin();
    expect(f.calls).toHaveLength(2);
    const uncached = fixture({ discoveryTtlSeconds: 0 });
    await uncached.begin();
    await uncached.begin();
    expect(uncached.calls).toHaveLength(2);
  });

  it('never follows endpoint redirects and preserves temporary token-endpoint failures as 503', async () => {
    await expect(fixture({ redirectMetadata: true }).begin()).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    const f = fixture({ failToken: true });
    const start = await f.begin();
    await expect(f.provider.finish(start.query, start.browserToken)).rejects.toMatchObject({ status: 503 });
  });

  it('rejects ambiguous state and callback errors before sending a token request', async () => {
    for (const parameters of [{ code: 'one-use-code', state: 'duplicate' }, { error: 'access_denied' }]) {
      const f = fixture();
      const start = await f.begin();
      const query = new URLSearchParams({ state: start.state });
      for (const [key, value] of Object.entries(parameters)) query.append(key, value);
      await expect(f.provider.finish(query, start.browserToken)).rejects.toMatchObject({ status: 401 });
      expect(f.calls.filter((url) => url.endsWith('/token'))).toHaveLength(0);
    }
  });

  it('distinguishes provider client configuration failure from a rejected authorization code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const tokenError of ['invalid_client', 'invalid_grant']) {
      const f = fixture({ tokenError });
      const start = await f.begin();
      await expect(f.provider.finish(start.query, start.browserToken)).rejects.toMatchObject({ status: tokenError === 'invalid_client' ? 503 : 401 });
      expect(warn).toHaveBeenLastCalledWith('OIDC callback rejected', { phase: 'claims', code: 'OAUTH_RESPONSE_BODY_ERROR', error: tokenError });
    }
  });
});
