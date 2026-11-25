import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import esbuild from 'esbuild';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, IdentityClient, IdentityHttpTransport, RemoteAccessKeys } from '../../identity/src/identity.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeWorkerLoader } from '../../dev-runtime/src/dev-runtime.ts';
import { serveWebFetch } from './harness/nodeRunner.mjs';
import { freePort } from './harness/freePort.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('OIDC code flow over HTTP and Node worker isolate', () => {
  let upstream;
  let loader = null;
  let server = null;
  let origin = '';
  let provider = '';
  let privateKey;
  let publicKey;
  let badNonce = false;
  let tokenRequests = 0;
  const codes = new Map();
  const exchangeFailures = [];

  async function upstreamRequest(request, response) {
    const url = new URL(request.url, provider);
    response.setHeader('content-type', 'application/json');
    if (url.pathname === '/.well-known/openid-configuration') {
      response.end(JSON.stringify({ issuer: provider, authorization_endpoint: `${provider}authorize`, token_endpoint: `${provider}token`, jwks_uri: `${provider}jwks`,
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'] }));
    } else if (url.pathname === '/jwks') {
      response.end(JSON.stringify({ keys: [publicKey] }));
    } else if (url.pathname === '/authorize') {
      const query = url.searchParams;
      if (query.get('client_id') !== 'local-client' || query.get('redirect_uri') !== `${origin}/callback/oidc`
        || query.get('response_type') !== 'code' || query.get('code_challenge_method') !== 'S256') throw new Error('Invalid authorize request');
      const code = randomUUID();
      codes.set(code, { challenge: query.get('code_challenge'), nonce: query.get('nonce') });
      const target = new URL(query.get('redirect_uri'));
      target.search = new URLSearchParams({ code, state: query.get('state'), iss: provider }).toString();
      response.writeHead(302, { location: target.href });
      response.end();
    } else if (url.pathname === '/token') {
      tokenRequests += 1;
      let body = '';
      for await (const chunk of request) body += chunk;
      const form = new URLSearchParams(body);
      const code = form.get('code');
      const held = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      const basic = /^Basic (.+)$/i.exec(request.headers.authorization ?? '');
      const credentials = basic ? Buffer.from(basic[1], 'base64').toString().split(':').map((value) => decodeURIComponent(value.replace(/\+/g, ' '))) : [];
      const authenticated = credentials[0] === 'local-client' && credentials[1] === 'local-secret';
      if (!held || held.challenge !== challenge || form.get('redirect_uri') !== `${origin}/callback/oidc`
        || !authenticated) {
        exchangeFailures.push({ code: !!held, pkce: held?.challenge === challenge, redirect: form.get('redirect_uri') === `${origin}/callback/oidc`,
          authentication: authenticated });
        response.writeHead(400);
        response.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({ nonce: badNonce ? 'another-attempt' : held.nonce, name: 'Local OIDC Person' })
        .setProtectedHeader({ alg: 'RS256', kid: 'provider-key' }).setIssuer(provider).setAudience('local-client')
        .setSubject('stable-external-person').setIssuedAt(now).setExpirationTime(now + 300).sign(privateKey);
      response.end(JSON.stringify({ access_token: 'upstream-access', refresh_token: 'upstream-refresh', token_type: 'Bearer', id_token: idToken }));
    } else {
      response.writeHead(404);
      response.end('{}');
    }
  }

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    privateKey = pair.privateKey;
    publicKey = { ...await exportJWK(pair.publicKey), kid: 'provider-key', alg: 'RS256', use: 'sig' };
    upstream = http.createServer((request, response) => {
      upstreamRequest(request, response).catch(() => {
        response.writeHead(500);
        response.end('{}');
      });
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    provider = `http://127.0.0.1:${upstream.address().port}/`;
    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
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
    const entry = loader.get('oidc-worker', () => ({
      mainModule: 'index.js',
      modules: { 'index.js': outputFiles[0].text },
    })).getEntrypoint();
    server = await serveWebFetch((request) => entry.fetch(request), { port });
  }, 120_000);
  afterAll(async () => {
    await server?.close();
    await loader?.dispose();
    upstream?.closeAllConnections();
    if (upstream) await new Promise((resolve) => upstream.close(resolve));
  });

  async function authorize(startPath = '/start') {
    const start = await fetch(`${origin}${startPath}`, { redirect: 'manual' });
    expect(start.status).toBe(302);
    const cookie = start.headers.get('set-cookie').split(';')[0];
    const authorize = await fetch(start.headers.get('location'), { redirect: 'manual' });
    expect(authorize.status).toBe(302);
    return { cookie, callback: authorize.headers.get('location') };
  }

  it('completes discovery, PKCE exchange and RS256 validation, then prevents replay', async () => {
    const signed = await authorize();
    const response = await fetch(signed.callback, { headers: { cookie: signed.cookie } });
    expect(response.status, JSON.stringify(exchangeFailures)).toBe(200);
    expect(await response.json()).toEqual({ identity: { issuer: provider, subject: 'stable-external-person', name: 'Local OIDC Person', emailVerified: false }, returnTo: '/workbench' });
    const requests = tokenRequests;
    const replay = await fetch(signed.callback, { headers: { cookie: signed.cookie } });
    expect(replay.status).toBe(401);
    expect(tokenRequests).toBe(requests);
  });

  it('binds the callback to the original browser before exchanging the code', async () => {
    const signed = await authorize();
    const requests = tokenRequests;
    expect((await fetch(signed.callback)).status).toBe(401);
    expect(tokenRequests).toBe(requests);
    expect((await fetch(signed.callback, { headers: { cookie: signed.cookie } })).status).toBe(200);
  });

  it('rejects a provider response carrying the nonce of another attempt', async () => {
    const signed = await authorize();
    badNonce = true;
    try {
      const response = await fetch(signed.callback, { headers: { cookie: signed.cookie } });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ code: 'INVALID_SIGN_IN' });
    } finally {
      badNonce = false;
    }
  });

  it('turns a verified external identity into Mosetta access and a rotating, revocable session', async () => {
    const signed = await authorize('/session/start');
    const response = await fetch(signed.callback, { headers: { cookie: signed.cookie } });
    expect(response.status).toBe(200);
    const first = await response.json();
    const jwks = await (await fetch(`${origin}/keys`)).json();
    const verifier = new AccessPassVerifier(new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:local' }), new AccessKeyRepository(jwks));
    expect(await verifier.verify(first.accessToken)).toMatchObject({ personId: 'mosetta-person', sessionId: first.sessionId, kind: 'session' });
    const protectedRequest = (accessToken) => fetch(`${origin}/protected`, { headers: { authorization: `Bearer ${accessToken}` } });
    expect((await protectedRequest(first.accessToken)).status).toBe(200);
    const refresh = (refreshToken) => fetch(`${origin}/refresh`, { method: 'POST', body: JSON.stringify({ refreshToken }) });
    const refreshed = await refresh(first.refreshToken);
    expect(refreshed.status).toBe(200);
    const next = await refreshed.json();
    expect(next.sessionId).toBe(first.sessionId);
    expect(next.sessionExpiresAt).toBe(first.sessionExpiresAt);
    expect(next.refreshToken).not.toBe(first.refreshToken);
    expect((await verifier.verify(next.accessToken)).personId).toBe('mosetta-person');
    expect((await refresh(first.refreshToken)).status).toBe(401);
    expect((await refresh(next.refreshToken)).status).toBe(401);
    expect((await verifier.verify(next.accessToken)).personId).toBe('mosetta-person');
    expect((await protectedRequest(next.accessToken)).status).toBe(401);
    expect(await (await fetch(`${origin}/session-status?id=${first.sessionId}`)).json()).toEqual({ revoked: true });
  });

  it('serves public keys and verified capabilities to a Node client without sharing runtime state', async () => {
    const signed = await authorize('/session/start');
    const response = await fetch(signed.callback, { headers: { cookie: signed.cookie } });
    expect(response.status).toBe(200);
    const tokens = await response.json();
    const client = new IdentityClient(new AccessPassVerifier(new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:local' }),
      new RemoteAccessKeys({ url: `${origin}/.well-known/jwks.json` })), new IdentityHttpTransport(origin));
    const first = await client.resolve(tokens.accessToken, 'project');
    expect(first.current.may).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'common' }]);
    expect((await client.resolve(tokens.accessToken, 'project')).current.checkedAtMs).toBe(first.current.checkedAtMs);
    expect(await client.profile(tokens.accessToken)).toEqual({ id: 'mosetta-person', login: 'Local Person', via: provider });
    const refresh = (refreshToken) => fetch(`${origin}/refresh`, { method: 'POST', body: JSON.stringify({ refreshToken }) });
    expect((await refresh(tokens.refreshToken)).status).toBe(200);
    expect((await refresh(tokens.refreshToken)).status).toBe(401);
    await expect(client.resolve(tokens.accessToken, 'project', { fresh: true })).rejects.toMatchObject({ status: 401 });
  });
});
