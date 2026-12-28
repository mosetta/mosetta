import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentitySignIn } from '../src/auth-service';
import type { IIdentitySignInConfig } from '../src/auth-service';
import { parseOidcSignInAllowlist } from '../src/http/signInPolicy';

const origin = 'https://auth.mosetta.dev';
const state = 'A'.repeat(43);
const browserToken = 'B'.repeat(43);

afterEach(() => vi.restoreAllMocks());

function makeSignIn(options: { email?: string; emailVerified?: boolean; allowlist?: string }) {
  const tokens = {
    accessToken: 'access-tok',
    refreshToken: 'refresh-tok',
    sessionId: 'sess-1',
    expiresAt: Math.floor(Date.now() / 1000) + 60,
    sessionExpiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
  const finish = vi.fn(() => Promise.resolve({
    identity: {
      issuer: 'https://provider.test',
      subject: 'sub-1',
      ...('emailVerified' in options ? (options.emailVerified !== undefined ? { emailVerified: options.emailVerified } : {}) : { emailVerified: true }),
      ...(options.email !== undefined ? { email: options.email } : {}),
    },
    returnTo: '/account',
  }));
  const signIn = vi.fn(() => Promise.resolve({ id: 'u_person1' }));
  const open = vi.fn(() => Promise.resolve(tokens));
  const revoke = vi.fn(() => Promise.resolve(true));
  const install = vi.fn(() => Promise.resolve({ ok: true, value: undefined }));
  const oidcSignInAllowlist = parseOidcSignInAllowlist(options.allowlist);
  const config = {
    origin,
    home: origin + '/',
    provider: { finish },
    people: { signIn },
    runtime: { manager: { open, revoke } },
    sessions: { open: () => ({ install }) },
    ...(oidcSignInAllowlist ? { oidcSignInAllowlist } : {}),
  } as unknown as IIdentitySignInConfig;
  const request = new Request(
    `${origin}/callback/oidc?state=${state}&code=code-1`,
    { headers: { cookie: `__Host-mosetta-oidc-${state}=${browserToken}` } },
  );
  return { flow: new IdentitySignIn(config), request, signIn, open, install };
}

describe('OIDC_SIGN_IN_ALLOWLIST enforcement', () => {
  it('stays inactive when unset or whitespace-only (prod default)', async () => {
    expect(parseOidcSignInAllowlist(undefined)).toBeUndefined();
    expect(parseOidcSignInAllowlist('  ,  ')).toBeUndefined();

    const f = makeSignIn({ email: 'anyone@example.com', allowlist: undefined });
    const res = await f.flow.handle(f.request);
    expect(res?.status).toBe(302);
    expect(f.signIn).toHaveBeenCalledOnce();
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.install).toHaveBeenCalledOnce();
  });

  it('rejects emails outside the allowlist with 403 without creating a user or session', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = makeSignIn({ email: 'stranger@example.com', allowlist: 'owner@mosetta.dev, tester@mosetta.dev' });
    const res = await f.flow.handle(f.request);
    expect(res?.status).toBe(403);
    expect(await res?.text()).toContain('restricted to invited users');
    expect(res?.headers.get('set-cookie')).toContain(`__Host-mosetta-oidc-${state}=`);
    expect(res?.headers.get('set-cookie')).not.toContain('__Host-mosetta-session=');
    expect(f.signIn).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.install).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Sign-in callback rejected', expect.objectContaining({ phase: 'allowlist', code: 'FORBIDDEN' }));
  });

  it('rejects missing email when allowlist is active', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = makeSignIn({ email: undefined, allowlist: 'owner@mosetta.dev' });
    const res = await f.flow.handle(f.request);
    expect(res?.status).toBe(403);
    expect(f.signIn).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
  });

  it('rejects allowlisted email when emailVerified is false or missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const emailVerified of [false, undefined] as const) {
      const f = makeSignIn({ email: 'owner@mosetta.dev', emailVerified, allowlist: 'owner@mosetta.dev' });
      const res = await f.flow.handle(f.request);
      expect(res?.status).toBe(403);
      expect(await res?.text()).toContain('restricted to invited users');
      expect(res?.headers.get('set-cookie')).toContain(`__Host-mosetta-oidc-${state}=`);
      expect(res?.headers.get('set-cookie')).not.toContain('__Host-mosetta-session=');
      expect(f.signIn).not.toHaveBeenCalled();
      expect(f.open).not.toHaveBeenCalled();
      expect(f.install).not.toHaveBeenCalled();
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith('Sign-in callback rejected', expect.objectContaining({ phase: 'allowlist', code: 'FORBIDDEN' }));
  });

  it('allows matching email case-insensitively with trimmed whitespace', async () => {
    const f = makeSignIn({ email: '  Owner@Mosetta.DEV ', allowlist: ' owner@mosetta.dev , tester@mosetta.dev ' });
    const res = await f.flow.handle(f.request);
    expect(res?.status).toBe(302);
    expect(res?.headers.get('set-cookie')).toContain('__Host-mosetta-session=');
    expect(f.signIn).toHaveBeenCalledOnce();
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.install).toHaveBeenCalledOnce();
  });
});
