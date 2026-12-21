import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import esbuild from 'esbuild';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, IdentityClient, IdentityHttpTransport, RemoteAccessKeys } from '../../identity/src/identity.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeWorkerLoader } from '../../dev-runtime/src/dev-runtime.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('OIDC code flow over HTTP and Node worker isolate', () => {
  const provider = 'https://upstream.oidc.test/';
  const origin = 'https://app.oidc.test';
  let loader = null;
  let entry = null;
  let privateKey;
  let publicKey;
  let badNonce = false;
  let tokenRequests = 0;
  const codes = new Map();
  const exchangeFailures = [];

  async function upstreamFetch(input, init) {
    const request = input instanceof Request
      ? (init ? new Request(input, init) : input)
      : new Request(new URL(String(input), provider), init);
    const url = new URL(request.url, provider);
    if (url.pathname === '/.well-known/openid-configuration') {
      return Response.json({
        issuer: provider,
        authorization_endpoint: `${provider}authorize`,
        token_endpoint: `${provider}token`,
        jwks_uri: `${provider}jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url.pathname === '/jwks') {
      return Response.json({ keys: [publicKey] });
    }
    if (url.pathname === '/authorize') {
      const query = url.searchParams;
      if (query.get('client_id') !== 'local-client' || query.get('redirect_uri') !== `${origin}/callback/oidc`
        || query.get('response_type') !== 'code' || query.get('code_challenge_method') !== 'S256') throw new Error('Invalid authorize request');
      const code = randomUUID();
      codes.set(code, { challenge: query.get('code_challenge'), nonce: query.get('nonce') });
      const target = new URL(query.get('redirect_uri'));
      target.search = new URLSearchParams({ code, state: query.get('state'), iss: provider }).toString();
      return new Response(null, { status: 302, headers: { location: target.href } });
    }
    if (url.pathname === '/token') {
      tokenRequests += 1;
      const body = await request.text();
      const form = new URLSearchParams(body);
      const code = form.get('code');
      const held = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      const basic = /^Basic (.+)$/i.exec(request.headers.get('authorization') ?? '');
      const credentials = basic ? Buffer.from(basic[1], 'base64').toString().split(':').map((value) => decodeURIComponent(value.replace(/\+/g, ' '))) : [];
      const authenticated = credentials[0] === 'local-client' && credentials[1] === 'local-secret';
      if (!held || held.challenge !== challenge || form.get('redirect_uri') !== `${origin}/callback/oidc`
        || !authenticated) {
        exchangeFailures.push({ code: !!held, pkce: held?.challenge === challenge, redirect: form.get('redirect_uri') === `${origin}/callback/oidc`,
          authentication: authenticated });
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({ nonce: badNonce ? 'another-attempt' : held.nonce, name: 'Local OIDC Person' })
        .setProtectedHeader({ alg: 'RS256', kid: 'provider-key' }).setIssuer(provider).setAudience('local-client')
        .setSubject('stable-external-person').setIssuedAt(now).setExpirationTime(now + 300).sign(privateKey);
      return Response.json({ access_token: 'upstream-access', refresh_token: 'upstream-refresh', token_type: 'Bearer', id_token: idToken });
    }
    return Response.json({}, { status: 404 });
  }

  function workerFetch(input, init) {
    const request = input instanceof Request
      ? (init ? new Request(input, init) : input)
      : new Request(new URL(String(input), origin), init);
    return entry.fetch(request);
  }

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    privateKey = pair.privateKey;
    publicKey = { ...await exportJWK(pair.publicKey), kid: 'provider-key', alg: 'RS256', use: 'sig' };
    const installationKey = { ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'installation-key' };
    const source = `import { OidcProvider, IdentityError, AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, IdentitySessionManager, MemoryIdentitySessions, CurrentProjectAccess, CurrentProjectAccessCache, CurrentIdentity, IdentityService, IdentityHttpHandler }
from ${JSON.stringify(path.join(root, 'packages/identity/src/identity.ts'))};
import { AccessPolicy } from ${JSON.stringify(path.join(root, 'packages/identity/src/authorization.ts'))};
const keys = new AccessKeyRepository({ keys: [${JSON.stringify(installationKey)}] }, 'installation-key');
const sessions = new MemoryIdentitySessions();
const policy = new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:local' });
const manager = new IdentitySessionManager(policy, keys, sessions);
const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()));
const projects = {
  async read(personId, projectId) {
    return { projectId, accessRevision: 1, scopeIds: ['common'], operations: [{ name: 'content.read', target: 'resource' }],
      may: personId === 'mosetta-person' ? [{ projectId, permission: 'content.read', scopeId: 'common' }] : [],
      checkedAtMs: Date.now(), expiresAtMs: Number.MAX_SAFE_INTEGER };
  },
};
const capabilities = new CurrentProjectAccessCache(new CurrentProjectAccess(sessions, sessions, projects, Date.now, 0), Date.now, 0);
const identityHttp = new IdentityHttpHandler(new IdentityService(keys, verifier, new CurrentIdentity(sessions, sessions),
  new CurrentProjectAccessCache(new CurrentProjectAccess(sessions, sessions, projects)), manager,
  { async person(id) { return { id, login: 'Local Person', via: ${JSON.stringify(provider)} }; } }));
const attempts = new Map();
const oidc = new OidcProvider({ issuer: ${JSON.stringify(provider)}, clientId: 'local-client', clientSecret: 'local-secret',
  redirectUris: [${JSON.stringify(`${origin}/callback/oidc`)}] }, {
    async create(attempt) { attempts.set(attempt.state, attempt); },
    async consume(state, digest, now) {
      const held = attempts.get(state);
      if (!held || held.browserDigest !== digest || held.expiresAt <= now) return null;
      attempts.delete(state); return held;
    },
  });
export default { async fetch(request) {
  const url = new URL(request.url);
  if (url.pathname === '/__mosetta_ping__') return new Response(null, { status: 204 });
  try {
    const identityResponse = await identityHttp.handle(request);
    if (identityResponse) return identityResponse;
    if (url.pathname === '/start' || url.pathname === '/session/start') {
      const start = await oidc.begin(${JSON.stringify(`${origin}/callback/oidc`)}, url.pathname === '/session/start' ? '/session' : '/workbench');
      return new Response(null, { status: 302, headers: { location: start.url, 'set-cookie': 'attempt=' + start.browserToken + '; HttpOnly; SameSite=Lax; Path=/' } });
    }
    if (url.pathname === '/callback/oidc') {
      const cookie = /(?:^|; *)attempt=([^;]*)/.exec(request.headers.get('cookie') ?? '')?.[1] ?? '';
      const signed = await oidc.finish(url.searchParams, cookie);
      if (signed.returnTo !== '/session') return Response.json(signed);
      // The fixture has one explicit verified identity binding, independent of display claims.
      if (signed.identity.issuer !== ${JSON.stringify(provider)} || signed.identity.subject !== 'stable-external-person') return new Response(null, { status: 403 });
      return Response.json(await manager.open({ personId: 'mosetta-person', kind: 'session', label: 'Browser' }));
    }
    if (url.pathname === '/keys') return Response.json(keys.jwks());
    if (url.pathname === '/refresh') return Response.json(await manager.refresh((await request.json()).refreshToken));
    if (url.pathname === '/protected') {
      const pass = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
      const proof = await verifier.verify(pass);
      const current = await capabilities.read(proof, 'project');
      return new Response(null, { status: new AccessPolicy(current.projectId, current.scopeIds).can(current, 'content.read', 'common') ? 200 : 403 });
    }
    if (url.pathname === '/session-status') {
      const session = await sessions.read(url.searchParams.get('id'));
      return session ? Response.json({ revoked: session.revokedAt !== null }) : new Response(null, { status: 404 });
    }
    return new Response(null, { status: 404 });
  } catch (error) {
    if (error instanceof IdentityError) return Response.json({ code: error.code }, { status: error.status });
    throw error;
  }
}};`;
    const { outputFiles } = await esbuild.build({ stdin: { contents: source, resolveDir: root, sourcefile: 'oidc-worker.ts', loader: 'ts' },
      bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', logLevel: 'silent' });
    loader = new NodeWorkerLoader({ limits: { enforceSsrf: false, maxCpuMs: 5_000 } });
    entry = loader.get('oidc-worker', () => ({
      mainModule: 'index.js',
      modules: { 'index.js': outputFiles[0].text },
      globalOutbound: { fetch: upstreamFetch },
    })).getEntrypoint();
  }, 120_000);
  afterAll(async () => {
    await loader?.dispose();
  });

  // The host keeps stream capacity and per-call grants until EOF or cancellation.
  // Status-only assertions still own the body, including error responses.
  async function statusOf(pending) {
    const response = await pending;
    await response.body?.cancel();
    return response.status;
  }

  async function authorize(startPath = '/start') {
    const start = await workerFetch(startPath, { redirect: 'manual' });
    expect(start.status).toBe(302);
    const cookie = start.headers.get('set-cookie').split(';')[0];
    const authRes = await upstreamFetch(start.headers.get('location'), { redirect: 'manual' });
    expect(authRes.status).toBe(302);
    return { cookie, callback: authRes.headers.get('location') };
  }

  it('completes discovery, PKCE exchange and RS256 validation, then prevents replay', async () => {
    const signed = await authorize();
    const response = await workerFetch(signed.callback, { headers: { cookie: signed.cookie } });
    expect(response.status, JSON.stringify(exchangeFailures)).toBe(200);
    expect(await response.json()).toEqual({ identity: { issuer: provider, subject: 'stable-external-person', name: 'Local OIDC Person', emailVerified: false }, returnTo: '/workbench' });
    const requests = tokenRequests;
    const replay = await workerFetch(signed.callback, { headers: { cookie: signed.cookie } });
    expect(await statusOf(replay)).toBe(401);
    expect(tokenRequests).toBe(requests);
  });

  it('binds the callback to the original browser before exchanging the code', async () => {
    const signed = await authorize();
    const requests = tokenRequests;
    expect(await statusOf(workerFetch(signed.callback))).toBe(401);
    expect(tokenRequests).toBe(requests);
    expect(await statusOf(workerFetch(signed.callback, { headers: { cookie: signed.cookie } }))).toBe(200);
  });

  it('rejects a provider response carrying the nonce of another attempt', async () => {
    const signed = await authorize();
    badNonce = true;
    try {
      const response = await workerFetch(signed.callback, { headers: { cookie: signed.cookie } });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ code: 'INVALID_SIGN_IN' });
    } finally {
      badNonce = false;
    }
  });

  it('turns a verified external identity into Mosetta access and a rotating, revocable session', async () => {
    const signed = await authorize('/session/start');
    const response = await workerFetch(signed.callback, { headers: { cookie: signed.cookie } });
    expect(response.status).toBe(200);
    const first = await response.json();
    const jwks = await (await workerFetch('/keys')).json();
    const verifier = new AccessPassVerifier(new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:local' }), new AccessKeyRepository(jwks));
    expect(await verifier.verify(first.accessToken)).toMatchObject({ personId: 'mosetta-person', sessionId: first.sessionId, kind: 'session' });
    const protectedRequest = (accessToken) => workerFetch('/protected', { headers: { authorization: `Bearer ${accessToken}` } });
    expect(await statusOf(protectedRequest(first.accessToken))).toBe(200);
    const refresh = (refreshToken) => workerFetch('/refresh', { method: 'POST', body: JSON.stringify({ refreshToken }) });
    const refreshed = await refresh(first.refreshToken);
    expect(refreshed.status).toBe(200);
    const next = await refreshed.json();
    expect(next.sessionId).toBe(first.sessionId);
    expect(next.sessionExpiresAt).toBe(first.sessionExpiresAt);
    expect(next.refreshToken).not.toBe(first.refreshToken);
    expect((await verifier.verify(next.accessToken)).personId).toBe('mosetta-person');
    expect(await statusOf(refresh(first.refreshToken))).toBe(401);
    expect(await statusOf(refresh(next.refreshToken))).toBe(401);
    expect((await verifier.verify(next.accessToken)).personId).toBe('mosetta-person');
    expect(await statusOf(protectedRequest(next.accessToken))).toBe(401);
    expect(await (await workerFetch(`/session-status?id=${first.sessionId}`)).json()).toEqual({ revoked: true });
  });

  it('serves public keys and verified capabilities to a Node client without sharing runtime state', async () => {
    const signed = await authorize('/session/start');
    const response = await workerFetch(signed.callback, { headers: { cookie: signed.cookie } });
    expect(response.status).toBe(200);
    const tokens = await response.json();
    const client = new IdentityClient(new AccessPassVerifier(new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:local' }),
      new RemoteAccessKeys({ url: `${origin}/.well-known/jwks.json` }, workerFetch)), new IdentityHttpTransport(origin, workerFetch));
    const first = await client.resolve(tokens.accessToken, 'project');
    expect(first.current.may).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'common' }]);
    expect((await client.resolve(tokens.accessToken, 'project')).current.checkedAtMs).toBe(first.current.checkedAtMs);
    expect(await client.profile(tokens.accessToken)).toEqual({ id: 'mosetta-person', login: 'Local Person', via: provider });
    const refresh = (refreshToken) => workerFetch('/refresh', { method: 'POST', body: JSON.stringify({ refreshToken }) });
    expect(await statusOf(refresh(tokens.refreshToken))).toBe(200);
    expect(await statusOf(refresh(tokens.refreshToken))).toBe(401);
    await expect(client.resolve(tokens.accessToken, 'project', { fresh: true })).rejects.toMatchObject({ status: 401 });
  });
});
