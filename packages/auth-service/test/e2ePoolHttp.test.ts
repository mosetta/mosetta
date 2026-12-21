import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AccessKeyRepository, AccessPassPolicy, CurrentProjectAccessCache } from '@mosetta/identity';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import { AuthServiceHttp, SqlBrowserSessionStore } from '../src/auth-service';
import { createIdentityRuntime, createInvitationRuntime, createSignInConfig } from '../src/http/runtime';
import { IdentitySignIn } from '../src/http/signIn';

const SECRET = 's'.repeat(64);
const CF = 'https://auth.mosetta.dev';
const VPS = 'https://auth.mosetta.link';
const ACQUIRE = '/e2e/pool/acquire';
const ROTATE = '/e2e/pool/rotate';
const RELEASE = '/e2e/pool/release';
const SIGN_IN = '/e2e/sign-in';

async function fixture({ origin = CF, audience = 'mosetta:stage', secret = SECRET,
  allowlist = 'testowner@mosetta.dev,testeditor@mosetta.dev' } = {}) {
  const raw = migrated();
  onTestFinished(() => raw.close());
  const db = d1Like(raw);
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const config = {
    db,
    binding: { snapshot: () => Promise.resolve({ found: false as const, projectId: '', version: 0, grants: [] }) },
    keys: new AccessKeyRepository({ keys: [{ ...jwk, kid: 'test', alg: 'ES256', use: 'sig' }] }, 'test'),
    policy: new AccessPassPolicy({ issuer: origin, audience }),
    cache: new CurrentProjectAccessCache(null, Date.now, 0),
    ttlMs: 0,
  };
  const runtime = createIdentityRuntime(config);
  const sessions = new SqlBrowserSessionStore(db, () => runtime, () => origin);
  const signInConfig = createSignInConfig(config, runtime, {
    issuer: 'https://idp.example.test', clientId: 'client', clientSecret: 'secret', sessions,
    e2eSignInSecret: secret, e2eSignInAllowlist: allowlist,
  });
  const service = new AuthServiceHttp({
    origin,
    internalSecret: undefined,
    runtime: () => runtime,
    sessions: () => sessions,
    invitations: (token) => createInvitationRuntime(config, token, 60_000),
    signInConfig: () => signInConfig,
  });
  const send = async (path: string, body: unknown = {}, bearer = SECRET) => {
    const response = await service.handle(new Request(new URL(path, origin), {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }));
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('location')).toBeNull();
    if (!response.ok) expect(response.headers.get('set-cookie')).toBeNull();
    return response;
  };
  const leasePair = async () => {
    const rotation = await send(ROTATE);
    expect(rotation.status).toBe(200);
    expect(await rotation.json()).toMatchObject({ active: 0, available: 30 });
    const acquisition = await send(ACQUIRE);
    expect(acquisition.status).toBe(200);
    const { lease } = await acquisition.json();
    expect(lease).toMatch(/^[a-f0-9]{64}$/);
    return lease;
  };
  const access = (cookie: string) => new IdentitySignIn(signInConfig)
    .access(new Request(origin + '/authorize', { headers: { cookie } }));
  return { send, raw, service, pool: signInConfig.e2eSignIn?.pool, leasePair, access };
}

describe('stage account pool via AuthServiceHttp', () => {
  it.each([
    { origin: CF, audience: 'mosetta:stage' },
    { origin: VPS, audience: 'mosetta:vps' },
    { origin: VPS, audience: 'mosetta:stage' },
  ])('opens distinct bound sessions on $origin ($audience) only during a lease', async (options) => {
    const { send, leasePair, access } = await fixture(options);
    const lease = await leasePair();
    const ids = new Set<string>();
    const cookies = [];
    for (const role of ['owner', 'editor']) {
      const session = await send(SIGN_IN, { lease, role });
      expect(session.status).toBe(200);
      const data = await session.json();
      expect(data.ok).toBe(true);
      expect(JSON.stringify(data)).not.toContain(lease);
      expect(data.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3600);
      ids.add(data.personId);
      const cookie = (session.headers.get('set-cookie') ?? '').split(';')[0];
      cookies.push(cookie);
      expect(await access(cookie)).toEqual(expect.any(String));
    }
    expect(ids.size).toBe(2);
    expect(await (await send(RELEASE, { lease })).json()).toEqual({ ok: true });
    expect((await send(RELEASE, { lease })).status).toBe(403);
    expect((await send(SIGN_IN, { lease, role: 'owner' })).status).toBe(403);
    for (const cookie of cookies) expect(await access(cookie)).toBeNull();
  });

  it.each([
    { audience: 'mosetta:prod' }, { audience: 'mosetta:other' }, { origin: 'https://auth.mosetta.org' },
    { origin: CF, audience: 'mosetta:vps' }, { secret: '' }, { allowlist: 'testowner@mosetta.dev' },
  ])('keeps management unavailable for invalid stage settings %#', async (options) => {
    const { send, raw } = await fixture(options);
    for (const path of [ACQUIRE, RELEASE, ROTATE]) expect((await send(path)).status).toBe(404);
    expect((await send(SIGN_IN, { lease: 'a'.repeat(64), role: 'editor' })).status).toBe(404);
    expect(raw.prepare('SELECT count(*) AS n FROM users').get()?.n).toBe(0);
  });

  it('refuses malformed calls, cross-origin requests and attempts to select a person', async () => {
    const { service, send, raw, leasePair } = await fixture();
    for (const path of [ACQUIRE, RELEASE, ROTATE, SIGN_IN]) {
      expect((await send(path, {}, 'incorrect')).status).toBe(403);
      expect((await send(VPS + path)).status).toBe(404);
      expect((await send(path + '?unexpected')).status).toBe(400);
      expect((await service.handle(new Request(CF + path))).status).toBe(405);
      expect((await send(path, null)).status).toBe(400);
    }
    expect((await send(ACQUIRE, { id: 'foreign' })).status).toBe(400);
    expect((await send(ROTATE, { count: 100 })).status).toBe(400);
    expect((await send(RELEASE, { lease: 'invalid' })).status).toBe(403);
    expect((await send(SIGN_IN, { email: 'testowner@mosetta.dev', subject: 'foreign' })).status).toBe(400);
    expect((await send(SIGN_IN, { email: 'testowner@mosetta.dev', name: 'foreign' })).status).toBe(400);
    expect((await service.handle(new Request(CF + ROTATE, {
      method: 'POST', headers: { authorization: 'Bearer ' + SECRET }, body: '{',
    }))).status).toBe(400);
    expect(raw.prepare('SELECT count(*) AS n FROM users').get()?.n).toBe(0);
    const lease = await leasePair();
    expect((await send(SIGN_IN, { lease, role: 'owner', email: 'testowner@mosetta.dev' })).status).toBe(400);
    expect((await send(SIGN_IN, { lease, role: 'admin' })).status).toBe(400);
    expect((await send(RELEASE, { lease, personId: 'foreign' })).status).toBe(400);
  });

  it('reports an empty pool and sanitizes unexpected storage failures', async () => {
    const { pool, send } = await fixture();
    expect((await send(ACQUIRE)).status).toBe(409);
    vi.spyOn(pool!, 'acquire').mockRejectedValueOnce(new Error('private data'));
    const unavailable = await send(ACQUIRE);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: { code: 'IDENTITY_UNAVAILABLE' } });
  });

  it('bounds late sign-ins to the remaining lease lifetime', async () => {
    const { send, raw, leasePair } = await fixture();
    const lease = await leasePair();
    const deadline = Date.now() + 180_000;
    const shorten = raw.prepare('UPDATE e2e_pairs SET expires_at=? WHERE lease IS NOT NULL');
    shorten.run(deadline);
    const res = await send(SIGN_IN, { lease, role: 'editor' });
    expect(res.status).toBe(200);
    expect((await res.json()).expiresAt * 1000).toBeLessThanOrEqual(deadline);
    shorten.run(Date.now() + 500);
    expect((await send(SIGN_IN, { lease, role: 'owner' })).status).toBe(403);
  });

  it('revokes an in-flight browser session if its lease ends during installation', async () => {
    const { send, pool, leasePair, raw } = await fixture();
    const lease = await leasePair();
    vi.spyOn(pool!, 'person').mockResolvedValueOnce(null);
    expect((await send(SIGN_IN, { lease, role: 'owner' })).status).toBe(403);
    expect(raw.prepare('SELECT count(*) AS n FROM identity_sessions WHERE revoked_at IS NULL').get()?.n).toBe(0);
  });
});
