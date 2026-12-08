import { afterEach, describe, expect, it } from 'vitest';
import { AccessKeyRepository, AccessPassPolicy, CurrentProjectAccessCache } from '@mosetta/identity';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import { SqlBrowserSessionStore } from '../src/auth-service';
import { createIdentityRuntime, createSignInConfig } from '../src/http/runtime';
import { IdentitySignIn, resolveE2eSignInConfig } from '../src/http/signIn';

const E2E_SECRET = 'a'.repeat(64);
const ORIGIN = 'https://auth.mosetta.dev';
const OIDC_ISSUER = 'https://idp.example.test';
const dbs: ReturnType<typeof migrated>[] = [];

afterEach(() => {
  for (const raw of dbs.splice(0)) raw.close();
});

async function buildFixture(options: {
  audience?: string;
  e2eSignInSecret?: string;
  e2eSignInAllowlist?: string;
}) {
  const raw = migrated();
  dbs.push(raw);
  const db = d1Like(raw);
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const keys = new AccessKeyRepository({ keys: [{ ...jwk, kid: 'k1', alg: 'ES256', use: 'sig' }] }, 'k1');
  const audience = options.audience ?? 'mosetta:stage';
  const policy = new AccessPassPolicy({ issuer: ORIGIN, audience });
  const cache = new CurrentProjectAccessCache(null, Date.now, 10_000);
  const config = {
    db,
    binding: { snapshot: () => Promise.resolve({ found: false as const, projectId: '', version: 0, grants: [] }) },
    keys,
    policy,
    cache,
    ttlMs: 10_000,
  };
  const runtime = createIdentityRuntime(config);
  const sessions = new SqlBrowserSessionStore(db, () => runtime, () => ORIGIN);
  const signInConfig = createSignInConfig(config, runtime, {
    issuer: OIDC_ISSUER,
    clientId: 'cid',
    clientSecret: 'csecret',
    cabinetOrigin: 'https://platform.mosetta.dev',
    sessions,
    e2eSignInSecret: options.e2eSignInSecret,
    e2eSignInAllowlist: options.e2eSignInAllowlist,
  });
  return { signIn: new IdentitySignIn(signInConfig), runtime };
}

describe('POST /e2e/sign-in (stage-only seam)', () => {
  it('returns 404 when E2E_SIGN_IN_SECRET is not configured', async () => {
    const { signIn } = await buildFixture({ e2eSignInAllowlist: 'testowner@mosetta.dev' });
    const res = await signIn.handle(new Request(`${ORIGIN}/e2e/sign-in`, {
      method: 'POST',
      headers: { authorization: `Bearer ${E2E_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'testowner@mosetta.dev' }),
    }));
    expect(res?.status).toBe(404);
  });

  it('returns 404 on mosetta:prod even when E2E_SIGN_IN_SECRET and allowlist are present', async () => {
    expect(resolveE2eSignInConfig({ secret: E2E_SECRET, allowlist: 'testowner@mosetta.dev', audience: 'mosetta:prod', issuer: OIDC_ISSUER })).toBeUndefined();
    const { signIn } = await buildFixture({
      audience: 'mosetta:prod',
      e2eSignInSecret: E2E_SECRET,
      e2eSignInAllowlist: 'testowner@mosetta.dev',
    });
    const res = await signIn.handle(new Request(`${ORIGIN}/e2e/sign-in`, {
      method: 'POST',
      headers: { authorization: `Bearer ${E2E_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'testowner@mosetta.dev' }),
    }));
    expect(res?.status).toBe(404);
  });

  it('returns 403 on wrong Bearer secret or email outside allowlist', async () => {
    const { signIn } = await buildFixture({
      e2eSignInSecret: E2E_SECRET,
      e2eSignInAllowlist: 'testowner@mosetta.dev,testeditor@mosetta.dev',
    });

    const badSecret = await signIn.handle(new Request(`${ORIGIN}/e2e/sign-in`, {
      method: 'POST',
      headers: { authorization: `Bearer ${'b'.repeat(64)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'testowner@mosetta.dev' }),
    }));
    expect(badSecret?.status).toBe(403);

    const notAllowed = await signIn.handle(new Request(`${ORIGIN}/e2e/sign-in`, {
      method: 'POST',
      headers: { authorization: `Bearer ${E2E_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'realuser@example.com' }),
    }));
    expect(notAllowed?.status).toBe(403);
  });

  it('issues a 1-hour real browser session cookie, passes signIn.access(), and revokes on /logout', async () => {
    const { signIn } = await buildFixture({
      e2eSignInSecret: E2E_SECRET,
      e2eSignInAllowlist: 'testowner@mosetta.dev',
    });
    const beforeSec = Math.floor(Date.now() / 1000);
    const res = await signIn.handle(new Request(`${ORIGIN}/e2e/sign-in`, {
      method: 'POST',
      headers: { authorization: `Bearer ${E2E_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'TestOwner@Mosetta.dev' }),
    }));
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as { ok: boolean; personId: string; email: string; expiresAt: number };
    expect(body.ok).toBe(true);
    expect(body.email).toBe('testowner@mosetta.dev');
    expect(body.expiresAt - beforeSec).toBeLessThanOrEqual(3605);
    expect(body.expiresAt - beforeSec).toBeGreaterThanOrEqual(3590);

    const setCookie = res!.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('__Host-mosetta-session=');
    const cookiePair = setCookie.split(';')[0] ?? '';

    // The issued browser cookie yields a valid verified access pass for real /authorize and /account flows.
    const access = await signIn.access(new Request(`${ORIGIN}/authorize`, { headers: { cookie: cookiePair } }));
    expect(typeof access).toBe('string');
    expect(access!.length).toBeGreaterThan(20);

    // /logout revokes the browser session cleanly.
    const out = await signIn.handle(new Request(`${ORIGIN}/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie: cookiePair },
    }));
    expect(out?.status).toBe(302);
    const afterLogout = await signIn.access(new Request(`${ORIGIN}/authorize`, { headers: { cookie: cookiePair } }));
    expect(afterLogout).toBeNull();
  });
});
