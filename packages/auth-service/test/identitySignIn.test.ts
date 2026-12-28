import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityError } from '../../identity/src/identity';
import { IdentitySignIn } from '../src/auth-service';
import type { IIdentitySignInConfig } from '../src/auth-service';

const origin = 'https://auth.test';
const state = 'A'.repeat(43);
const browserToken = 'B'.repeat(43);
const privateDetail = 'private-error-token-person@example.test';
afterEach(() => vi.restoreAllMocks());

function fixture(failAt?: string, failure: Error = new IdentityError('FORBIDDEN')) {
  const check = (phase: string) => {
    if (phase === failAt) throw failure;
  };
  const tokens = {
    accessToken: 'private-access',
    refreshToken: 'private-refresh',
    sessionId: 'private-session',
    expiresAt: Math.floor(Date.now() / 1000) + 60,
    sessionExpiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
  const finish = vi.fn(() => {
    check('provider');
    return Promise.resolve({ identity: { issuer: 'https://provider.test', subject: 'private-subject', email: 'person@example.test' }, returnTo: '/account' });
  });
  const signIn = vi.fn(() => {
    check('people');
    return Promise.resolve({ id: 'private-person' });
  });
  const open = vi.fn(() => {
    check('session');
    return Promise.resolve(tokens);
  });
  const revoke = vi.fn(() => Promise.resolve(true));
  const install = vi.fn(() => {
    check('browser_install');
    return Promise.resolve({ ok: true, value: undefined });
  });
  const config = {
    origin,
    home: origin + '/',
    provider: { finish },
    people: { signIn },
    runtime: { manager: { open, revoke } },
    sessions: { open: () => ({ install }) },
  } as unknown as IIdentitySignInConfig;
  const request = (selectedState = state, cookie: string | null = browserToken) => new Request(
    origin + '/callback/oidc?state=' + selectedState + '&code=private-code',
    { headers: cookie === null ? {} : { cookie: '__Host-mosetta-oidc-' + selectedState + '=' + cookie } },
  );
  return { flow: new IdentitySignIn(config), request, finish, signIn, open, revoke, install };
}

describe('safe failure-only Root sign-in callback diagnostics', () => {
  it.each(['state', 'provider', 'people', 'session', 'browser_install'])('identifies the %s failure without exposing callback or identity data', async (phase) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = new IdentityError(phase === 'provider' ? 'INVALID_SIGN_IN' : 'FORBIDDEN');
    Object.assign(error, { privateDetail });
    const f = fixture(phase, error);
    const response = await f.flow.handle(f.request(phase === 'state' ? 'invalid-state' : state));
    const code = phase === 'state' || phase === 'provider' ? 'INVALID_SIGN_IN' : 'FORBIDDEN';
    expect(response?.status).toBe(code === 'INVALID_SIGN_IN' ? 401 : 403);
    expect(warn.mock.calls).toEqual([['Sign-in callback rejected', {
      phase,
      code,
      stateValid: phase !== 'state',
      attemptCookiePresent: phase !== 'state',
      attemptCookieValid: phase !== 'state',
    }]]);
    const logged = JSON.stringify(warn.mock.calls);
    for (const privateValue of [state, browserToken, privateDetail, origin, 'private-code', 'private-subject', 'private-person', 'private-access', 'private-refresh', 'private-session']) {
      expect(logged).not.toContain(privateValue);
    }
    expect(await response?.text()).not.toContain(privateDetail);
    expect(f.revoke).toHaveBeenCalledTimes(phase === 'browser_install' ? 1 : 0);
    if (phase === 'browser_install') expect(f.revoke).toHaveBeenCalledWith('private-session', 'private-person');
    if (phase === 'state') expect(f.finish).not.toHaveBeenCalled();
    if (phase === 'state' || phase === 'provider') expect(f.signIn).not.toHaveBeenCalled();
    if (['state', 'provider', 'people'].includes(phase)) expect(f.open).not.toHaveBeenCalled();
  });

  it.each([null, '', 'short', browserToken])('distinguishes cookie presence and shape on provider preflight rejection: %s', async (cookie) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture('provider', new IdentityError('INVALID_SIGN_IN'));
    expect((await f.flow.handle(f.request(state, cookie)))?.status).toBe(401);
    expect(warn.mock.calls).toEqual([['Sign-in callback rejected', {
      phase: 'provider',
      code: 'INVALID_SIGN_IN',
      stateValid: true,
      attemptCookiePresent: cookie !== null,
      attemptCookieValid: cookie === browserToken,
    }]]);
    expect(f.finish).toHaveBeenCalledWith(expect.any(URLSearchParams), cookie ?? '');
  });

  it('maps unknown failures to a fixed safe code and retains revoke compensation even when revoke fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture('browser_install', new Error(privateDetail));
    f.revoke.mockRejectedValueOnce(new Error('private-revoke-detail'));
    const response = await f.flow.handle(f.request());
    expect(response?.status).toBe(503);
    expect(warn.mock.calls).toEqual([['Sign-in callback rejected', {
      phase: 'browser_install',
      code: 'IDENTITY_UNAVAILABLE',
      stateValid: true,
      attemptCookiePresent: true,
      attemptCookieValid: true,
    }]]);
    expect(await response?.text()).not.toContain(privateDetail);
    expect(f.revoke).toHaveBeenCalledWith('private-session', 'private-person');
  });

  it('remains silent on success and preserves the browser redirect and both cookies', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture();
    const response = await f.flow.handle(f.request());
    expect(response?.status).toBe(302);
    expect(response?.headers.get('location')).toBe(origin + '/account');
    expect(response?.headers.get('set-cookie')).toContain('HttpOnly');
    expect(response?.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(f.install).toHaveBeenCalledOnce();
    expect(f.revoke).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('preserves /account/program/edit return URLs through /start and /callback/oidc', async () => {
    const editReturn = `${origin}/account/program/edit?id=fam-1`;
    const begin = vi.fn((_redirectUri: string, returnTo: string) => Promise.resolve({
      url: 'https://provider.test/oauth/authorize',
      state,
      browserToken,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
      returnTo,
    }));
    const finish = vi.fn(() => Promise.resolve({
      identity: { issuer: 'https://provider.test', subject: 'sub-1', email: 'person@example.test', emailVerified: true },
      returnTo: editReturn,
    }));
    const tokens = {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      sessionId: 'session-1',
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      sessionExpiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    const flow = new IdentitySignIn({
      origin,
      home: 'https://platform.test/',
      provider: { begin, finish },
      people: { signIn: vi.fn(() => Promise.resolve({ id: 'person-1' })) },
      runtime: { manager: { open: vi.fn(() => Promise.resolve(tokens)), revoke: vi.fn(() => Promise.resolve(true)) } },
      sessions: { open: () => ({ install: vi.fn(() => Promise.resolve({ ok: true, value: undefined })) }) },
    } as unknown as IIdentitySignInConfig);

    const startRes = await flow.handle(new Request(`${origin}/start?return=${encodeURIComponent(editReturn)}`));
    expect(startRes?.status).toBe(302);
    expect(begin).toHaveBeenCalledWith(origin + '/callback/oidc', editReturn);

    const finishRes = await flow.handle(new Request(
      `${origin}/callback/oidc?state=${state}&code=code-1`,
      { headers: { cookie: `__Host-mosetta-oidc-${state}=${browserToken}` } },
    ));
    expect(finishRes?.status).toBe(302);
    expect(finishRes?.headers.get('location')).toBe(editReturn);
  });
});
