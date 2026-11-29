import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import {
  IdentityActivitySamples,
  IdentityDeviceError,
  IdentityError,
  IdentityInvitationError,
  IdentityRedirects,
  IdentitySecrets,
  ProjectInvitationsClient,
} from '../src/identity';
import { IdentityClock, MAX_CLOCK_SKEW_MS } from '../src/clock';
import { IdentityValidation } from '../src/validation';
import type { IAccessProof } from '../src/identity';

describe('identity AppError hierarchy and shared helpers', () => {
  it('derives IdentityDeviceError from AppError while preserving OAuth device codes and messages', () => {
    const codes = ['authorization_pending', 'slow_down', 'access_denied', 'expired_token', 'invalid_grant'] as const;
    for (const code of codes) {
      const error = new IdentityDeviceError(code);
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(AppError);
      expect(error.name).toBe('IdentityDeviceError');
      expect(error.code).toBe(code);
      expect(error.message).toBe(code);
      expect(error.status).toBe(400);
      expect(error.exposure).toBe('public');
      expect(AppError.isAppError<IdentityDeviceError>(error, `IDENTITY_DEVICE_${code.toUpperCase()}`)).toBe(true);
    }
  });

  it('throws IdentityInvitationError (AppError subclass) with preserved messages on HTTP and payload failures', async () => {
    const httpFail = new ProjectInvitationsClient(() => Promise.resolve(
      Response.json({ error: { message: 'Revision conflict.' } }, { status: 409 }),
    ));
    await expect(httpFail.list('https://site.test/inv')).rejects.toSatisfy((error: unknown) => (
      error instanceof IdentityInvitationError
      && error instanceof AppError
      && error.status === 409
      && error.message === 'Revision conflict.'
      && AppError.isAppError(error, 'IDENTITY_INVITATION_ERROR')
    ));

    const badList = new ProjectInvitationsClient(() => Promise.resolve(
      Response.json({ projectId: 'p1', revision: -1, invitations: [] }),
    ));
    await expect(badList.list('https://site.test/inv')).rejects.toThrow('The site returned an invalid invitation list.');

    const badLink = new ProjectInvitationsClient(() => Promise.resolve(
      Response.json({ id: 'inv-1', url: 'http://remote.test/invite', expiresAtMs: 1000 }),
    ));
    await expect(badLink.create('https://site.test/inv', 1, ['editor'])).rejects.toSatisfy((error: unknown) => (
      error instanceof IdentityInvitationError && error.message === 'The site returned an invalid invitation link.'
    ));

    const badRevoke = new ProjectInvitationsClient(() => Promise.resolve(
      Response.json({ revoked: false }),
    ));
    await expect(badRevoke.revoke('https://site.test/inv', 1, 'inv-1')).rejects.toSatisfy((error: unknown) => (
      error instanceof IdentityInvitationError && error.message === 'The site returned an invalid invitation result.'
    ));
  });

  it('validates 43-char base64url tokens, 64-char hex hashes, and base64url encoding in IdentitySecrets', async () => {
    const token = IdentitySecrets.random();
    const hash = await IdentitySecrets.hash(token);
    expect(IdentitySecrets.isToken(token)).toBe(true);
    expect(IdentitySecrets.isToken('short')).toBe(false);
    expect(IdentitySecrets.isToken('a'.repeat(42) + '+')).toBe(false);
    expect(IdentitySecrets.isHash(hash)).toBe(true);
    expect(IdentitySecrets.isHash('A'.repeat(64))).toBe(false);
    expect(IdentitySecrets.isHash('a'.repeat(63))).toBe(false);
  });

  it('normalizes bounded forward clock skew and rejects excessive skew or inverted windows', () => {
    const now = 100_000;
    const shifted = IdentityClock.normalizeRemoteStamp({
      checkedAtMs: now + MAX_CLOCK_SKEW_MS,
      expiresAtMs: now + MAX_CLOCK_SKEW_MS + 10_000,
      now,
    });
    expect(shifted).toEqual({ checkedAtMs: now, expiresAtMs: now + 10_000 });
    expect(() => IdentityClock.normalizeRemoteStamp({
      checkedAtMs: now + MAX_CLOCK_SKEW_MS + 1,
      expiresAtMs: now + 20_000,
      now,
    })).toThrow(IdentityError);
    expect(() => IdentityClock.normalizeRemoteStamp({
      checkedAtMs: now,
      expiresAtMs: now - 1,
      now,
    })).toThrow(IdentityError);
  });

  it('enforces https or localhost http without credentials across IdentityValidation and IdentityRedirects', () => {
    expect(IdentityRedirects.valid('https://app.test/cb?x=1')).toBe(true);
    expect(IdentityRedirects.valid('http://localhost:3000/cb')).toBe(true);
    expect(IdentityRedirects.valid('http://127.0.0.1:8787/cb')).toBe(true);
    expect(IdentityRedirects.valid('http://[::1]:8787/cb')).toBe(true);
    expect(IdentityRedirects.valid('http://app.test/cb')).toBe(false);
    expect(IdentityRedirects.valid('https://user:pass@app.test/cb')).toBe(false);
    expect(IdentityRedirects.valid('https://app.test/cb#frag')).toBe(false);
    expect(IdentityValidation.parseAllowedUrl('https://app.test/path?q=1')).toBeNull();
    expect(IdentityValidation.parseAllowedUrl('https://app.test/path', { requireRootPath: true })).toBeNull();
    expect(IdentityValidation.parseAllowedUrl('https://app.test/', { requireRootPath: true })?.origin).toBe('https://app.test');
  });

  it('treats activity sampling write failures as best-effort observability without throwing', async () => {
    const samples = new IdentityActivitySamples(() => 10_000, 60_000, 2);
    const proof: IAccessProof = {
      issuer: 'https://identity.test',
      audience: 'mosetta:test',
      personId: 'alice',
      sessionId: 'sess-1',
      tokenId: 'tok-1',
      kind: 'session',
      via: [],
      issuedAt: 1,
      expiresAt: 1000,
    };
    let calls = 0;
    await expect(samples.observe(proof, 10_000, () => {
      calls += 1;
      return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    })).resolves.toBeUndefined();
    await samples.observe(proof, 10_000, () => {
      calls += 1;
      return Promise.resolve();
    });
    expect(calls).toBe(1);
  });
});
