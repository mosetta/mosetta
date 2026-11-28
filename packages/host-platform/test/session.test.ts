// The platform session: signed by the auth Worker, verified by every project Worker with the
// same secret, nothing stored anywhere. Tampering, a foreign secret, expiry and a token from the
// future are all refused; the cookie lands on the parent domain.
import { describe, expect, it } from 'vitest';
import { cookieHeader, cookieValue, signSession, verifySession } from '../src/tokens/tokens';

const identity = { sub: 'u_octocat', via: 'github', login: 'octocat', email: 'o@example.com', name: 'Octo' };

describe('session token', () => {
  it('round-trips the identity with issue and expiry times', async () => {
    const now = new Date('2026-09-23T10:00:00Z');
    const token = await signSession(identity, 's3cret', now, 3600);
    const session = await verifySession(token, 's3cret', new Date('2026-09-23T10:30:00Z'));
    expect(session).toMatchObject(identity);
    expect(session!.exp - session!.iat).toBe(3600);
  });

  it('refuses a tampered payload, a foreign secret, an expired token and junk', async () => {
    const now = new Date('2026-09-23T10:00:00Z');
    const token = await signSession(identity, 's3cret', now, 3600);
    const [payload, sig] = token.split('.');
    const forged = `${payload.slice(0, -2)}AA.${sig}`;
    expect(await verifySession(forged, 's3cret', now)).toBeNull();
    expect(await verifySession(token, 'other', now)).toBeNull();
    expect(await verifySession(token, 's3cret', new Date('2026-09-23T11:00:01Z')), 'expired').toBeNull();
    expect(await verifySession(token, 's3cret', new Date('2026-09-23T09:00:00Z')), 'from the future').toBeNull();
    for (const junk of ['', 'a', 'a.b', '..', null, undefined]) expect(await verifySession(junk, 's3cret', now)).toBeNull();
    expect(await verifySession(token, '', now), 'no secret → nobody is signed in').toBeNull();
  });

  it('cookies: read by name, written with the parent domain and the safety attributes', () => {
    const header = cookieHeader('mosetta-session', 'a.b', { domain: 'mosetta.org', maxAge: 30 });
    expect(header).toBe('mosetta-session=a.b; Path=/; Max-Age=30; HttpOnly; Secure; SameSite=Lax; Domain=mosetta.org');
    const request = new Request('https://x/', { headers: { cookie: 'other=1; mosetta-session=a.b; z=2' } });
    expect(cookieValue(request, 'mosetta-session')).toBe('a.b');
    expect(cookieValue(request, 'missing')).toBeNull();
  });
});
