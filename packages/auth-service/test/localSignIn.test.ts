import { afterEach, describe, expect, it } from 'vitest';
import { AccessKeyRepository, AccessPassPolicy, CurrentProjectAccessCache, IdentitySecrets } from '@mosetta/identity';
import { ProjectPermissionCatalogues } from '@mosetta/host-platform';
import { MaterializedProjectAuthorization } from '@mosetta/host-platform/authorities';
import { SqlProjectResourceCatalogues, SqlRegistry } from '@mosetta/tenancy';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import {
  AuthServiceHttp, BrowserSessionLocator, IdentityReplies, LocalCredentials, SqlBrowserSessionStore,
  createIdentityRuntime, createInvitationRuntime, createLocalSignInConfig, createSignInConfig,
} from '../src/auth-service';
import { IdentityHostAccess } from '../src/consumerEntry';
import { deriveLocalPassword } from '../src/local/nodeScrypt';

const origin = 'https://auth.example.test';
const home = 'https://cabinet.example.test';
const email = 'owner@example.test';
const password = 'local test password 1';
const credentials = { email, password };
const internalSecret = 'only-in-this-test-identity-http-secret';
const databases: ReturnType<typeof migrated>[] = [];
afterEach(() => {
  for (const raw of databases.splice(0)) raw.close();
});

async function setup(derive = deriveLocalPassword) {
  const raw = migrated();
  databases.push(raw);
  const db = d1Like(raw);
  const store = new LocalCredentials(db, derive);
  await store.migrate();
  raw.exec(`INSERT INTO projects (id,subdomain,status,mode,storage_prefix,created_at)
    VALUES ('site','site','active','shared','projects/site/',datetime('now'));
    INSERT INTO project_access_versions (project_id) VALUES ('site');
    INSERT INTO project_scopes (project_id,id,title,title_key,created_at) VALUES ('site','common','Common','common',datetime('now'));
    INSERT INTO project_roles VALUES ('site','owner','Owner','[{"permission":"*","scopeId":"*"}]','[]');
    INSERT INTO project_roles VALUES ('site','reader','Reader','[{"permission":"content.read","scopeId":"common"}]','[]');`);
  const ownerId = await store.createOwner(email, password);
  const catalogues = new SqlProjectResourceCatalogues(db);
  const key = 'b'.repeat(64);
  await catalogues.bindSource('site', (await catalogues.source('site')).sourceGeneration, key);
  const authority = new MaterializedProjectAuthorization(catalogues, new SqlRegistry(db), key, () => [{
    name: 'code', source: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.example.test/' },
  }], new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} }))));
  const snapshot = (personId: string, projectId: string) => authority.read(personId, projectId, true);
  const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateKey = { ...await crypto.subtle.exportKey('jwk', generated.privateKey), kid: 'owner' };
  const config = {
    db, binding: { snapshot, mutationSnapshot: snapshot, consentTemplates: () => Promise.resolve([]), browserOrigin: (url: string) => Promise.resolve(url === home) },
    policy: new AccessPassPolicy({ issuer: origin, audience: 'mosetta:local' }),
    keys: new AccessKeyRepository({ keys: [privateKey] }, 'owner'),
    cache: new CurrentProjectAccessCache(null, Date.now, 0), ttlMs: 10000,
  };
  const runtime = () => createIdentityRuntime(config);
  const sessions = new SqlBrowserSessionStore(db, runtime, () => origin);
  const service = (oidc = false) => new AuthServiceHttp({
    origin, internalSecret, runtime, sessions: () => sessions,
    invitations: (token) => createInvitationRuntime(config, token, 60_000),
    clientIp: () => 'test-ip',
    signInConfig: (current) => oidc ? createSignInConfig(config, current, {
      issuer: 'https://idp.test', clientId: 'test', clientSecret: 'test-only', sessions,
      fetchImpl: () => Promise.resolve(Response.json({
        issuer: 'https://idp.test', authorization_endpoint: 'https://idp.test/auth', token_endpoint: 'https://idp.test/token',
        jwks_uri: 'https://idp.test/keys', response_types_supported: ['code'], subject_types_supported: ['public'],
      })),
    }) : createLocalSignInConfig(config, current, { sessions, derive, cabinetOrigin: home }),
  });
  const auth = service();
  const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) => auth.handle(
    new Request(origin + path, { method: 'POST', headers: { origin, ...headers }, body: new URLSearchParams(form) }),
  );
  const get = (path: string, cookie = '') => auth.handle(new Request(origin + path, { headers: { cookie } }));
  return { raw, store, sessions, auth, service, runtime, post, get, ownerId };
}

function cookieOf(reply: Response): string {
  const cookie = reply.headers.get('set-cookie')!;
  expect(cookie).toContain('HttpOnly');
  expect(cookie).toContain('Secure');
  return cookie.split(';')[0];
}

async function connectCabinet(f: Awaited<ReturnType<typeof setup>>, rootCookie: string) {
  const env = {
    IDENTITY_ISSUER: origin, IDENTITY_AUDIENCE: 'mosetta:local', IDENTITY_INTERNAL_SECRET: internalSecret,
    IDENTITY_AUTHORITY: { fetch: (request: Request) => f.auth.handle(request) },
  };
  const host = (request: Request) => new IdentityHostAccess(request, 'site', env);
  const started = (await host(new Request(home + '/__mosetta__/identity/start')).handleBrowser())!;
  expect(started.status).toBe(302);
  const approved = await f.auth.handle(new Request(started.headers.get('location')!, { headers: { cookie: rootCookie } }));
  expect(approved.status).toBe(302);
  const callback = new Request(approved.headers.get('location')!, { headers: { cookie: cookieOf(started) } });
  const reply = (await host(callback).handleBrowser())!;
  expect(reply.status).toBe(302);
  expect(reply.headers.get('location')).toBe('/workbench');
  const headers = { origin: home, cookie: cookieOf(reply) };
  const command = new Request(home + '/__mosetta__/invitations', { headers });
  const access = host(command);
  return { caller: await access.caller(), list: () => access.invitationCommand(command) };
}

async function createInvitation(f: Awaited<ReturnType<typeof setup>>) {
  const owner = await f.post('/login', credentials);
  const browser = await BrowserSessionLocator.open(f.sessions, origin, cookieOf(owner).split('=')[1]);
  const token = IdentityReplies.value(await browser.access());
  const list = await f.auth.handle(new Request(origin + '/v1/invitations?projectId=site', {
    headers: { authorization: 'Bearer ' + token },
  }));
  expect(list.status).toBe(200);
  const { revision } = await list.json() as { revision: number };
  const invitation = await f.auth.handle(new Request(origin + '/v1/invitations?projectId=site', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ do: 'create', revision, roleIds: ['reader'] }),
  }));
  const issued = await invitation.json() as { url: string };
  expect(invitation.status).toBe(200);
  const captured = await f.auth.handle(new Request(issued.url));
  expect(captured.headers.get('location')).toBe(origin + '/invite');
  return cookieOf(captured);
}

describe('password login over the portable authority HTTP surface with the real registry', () => {
  it('issues a normal browser session and invalidates it on password reset', async () => {
    const f = await setup();
    const start = await f.get('/start?return=%2Faccount');
    expect(start.headers.get('cache-control')).toBe('no-store');
    expect(await start.text()).toContain('action="/login"');
    const signed = await f.post('/login', { ...credentials, return: '/account' });
    expect(signed.status).toBe(303);
    expect(signed.headers.get('location')).toBe(origin + '/account');
    const cookie = cookieOf(signed);
    const browser = await BrowserSessionLocator.open(f.sessions, origin, cookie.split('=')[1]);
    const proof = await f.runtime().verifier.verify(IdentityReplies.value(await browser.access()));
    expect(proof.personId).toBe(f.ownerId);
    const cabinet = await connectCabinet(f, cookie);
    expect(cabinet.caller?.person.id).toBe(f.ownerId);
    expect((await cabinet.list()).status).toBe(200);
    expect(await f.runtime().identity.read(proof)).toMatchObject({ session: { kind: 'session' } });
    expect(f.raw.prepare('SELECT user_id,role_id FROM grants').all()).toEqual([{ user_id: f.ownerId, role_id: 'owner' }]);
    await f.store.resetPassword(email, password + ' new');
    await expect(f.runtime().identity.read(proof)).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect((await f.post('/login', credentials)).status).toBe(401);
    const changed = await f.post('/login', { email, password: password + ' new', return: 'https://elsewhere.test/' });
    expect(changed.headers.get('location')).toBe(home + '/');
  });

  it('enforces POST, origin, bounded forms and SQL limits before hashing', async () => {
    let calls = 0;
    const f = await setup((value, salt) => {
      calls++;
      return IdentitySecrets.hash(value + salt);
    });
    expect((await f.get('/login')).status).toBe(405);
    expect((await f.post('/start', credentials)).status).toBe(405);
    expect((await f.post('/login', credentials, { origin: 'https://elsewhere.test' })).status).toBe(403);
    expect((await f.post('/login', { ...credentials, extra: 'unexpected' })).status).toBe(400);
    expect((await f.post('/login', { email, password: 'a'.repeat(16384) })).status).toBe(400);
    expect((await f.get('/callback/oidc')).status).toBe(404);
    expect(calls).toBe(1);
    const wrong = await f.post('/login', { email, password: 'wrong' });
    const unknown = await f.post('/login', { email: 'unknown@example.test', password: 'wrong' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(calls).toBe(3);
    for (let i = 0; i < 7; i++) expect((await f.post('/login', { email, password: 'wrong' })).status).toBe(401);
    const blocked = await f.post('/login', credentials);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('300');
    expect(calls).toBe(10);
  });

  it('disables password sign-in when switched to external OIDC', async () => {
    const f = await setup();
    const external = f.service(true);
    const start = await external.handle(new Request(origin + '/start'));
    expect(start.status).toBe(302);
    expect(new URL(start.headers.get('location')!).origin).toBe('https://idp.test');
    const refused = await external.handle(new Request(origin + '/login', {
      method: 'POST', headers: { origin }, body: new URLSearchParams(credentials),
    }));
    expect(refused.status).toBe(404);
    expect(f.raw.prepare('SELECT * FROM identity_sessions').all()).toEqual([]);
  });

  it('registers once through a pending invitation and grants only the confirmed role', async () => {
    const f = await setup();
    const invitation = await createInvitation(f);
    const form = await f.get('/invite', invitation);
    const html = await form.text();
    expect(html).toContain('autocomplete="new-password"');
    expect(html).not.toContain(invitation.split('=')[1]);
    const invited = { email: 'reader@example.test', password: 'local invite password' };
    expect((await f.post('/invite', invited, { cookie: invitation, origin: 'https://elsewhere.test' })).status).toBe(403);
    expect((await f.post('/invite', credentials, { cookie: invitation })).status).toBe(403);
    const registered = await f.post('/invite', invited, { cookie: invitation });
    expect(registered.status).toBe(303);
    expect(registered.headers.get('location')).toBe(origin + '/invite');
    expect((await f.post('/invite', { ...invited, email: 'other@test' }, { cookie: invitation })).status).toBe(403);
    expect(f.raw.prepare('SELECT count(*) AS n FROM users').get()?.n).toBe(2);
    const cookie = invitation + '; ' + cookieOf(registered);
    const roles = await f.get('/invite', cookie);
    const body = await roles.text();
    expect(roles.status).toBe(200);
    expect(body).toContain('Reader');
    const fields = Object.fromEntries([...body.matchAll(/name="(\w+)" value="([^"]+)"/g)].map(([, key, value]) => [key, value]));
    expect(f.raw.prepare('SELECT * FROM grants WHERE user_id = ?').all(fields.receiverId)).toEqual([]);
    const accepted = await f.post('/invite', fields, { cookie });
    expect(accepted.status).toBe(200);
    const cabinet = await connectCabinet(f, cookieOf(registered));
    expect(cabinet.caller?.current.may).toEqual([{ projectId: 'site', permission: 'content.read', scopeId: 'common' }]);
    await expect(cabinet.list()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.raw.prepare('SELECT role_id FROM grants WHERE user_id = ?').all(fields.receiverId)).toEqual([{ role_id: 'reader' }]);
    expect(f.raw.prepare('SELECT state,accepted_by FROM project_invitations').get()).toEqual({ state: 'accepted', accepted_by: fields.receiverId });
  });

  it('refuses registration after the issuing family was revoked', async () => {
    const f = await setup();
    const cookie = await createInvitation(f);
    await f.store.resetPassword(email, password + ' new');
    expect((await f.get('/invite', cookie)).status).toBe(303);
    expect((await f.post('/invite', { email: 'reader@test', password }, { cookie })).status).toBe(403);
    expect(f.raw.prepare('SELECT count(*) AS n FROM users').get()?.n).toBe(1);
  });
});
