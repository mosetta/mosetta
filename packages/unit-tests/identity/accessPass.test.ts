import { beforeAll, describe, expect, it } from 'vitest';
import { decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { JWK } from 'jose';
import { ACCESS_PASS_TYPE, AccessKeyRepository, AccessPassIssuer, AccessPassPolicy, AccessPassVerifier, IdentityError } from '../../identity/src/identity';
import type { IAccessIssue } from '../../identity/src/identity';

const start = 1_800_000_000;
const configuration = { issuer: 'https://identity.test', audience: 'mosetta:prod' };
let privateKey: CryptoKey;
let first: JWK;
let second: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  privateKey = pair.privateKey;
  first = { ...await exportJWK(pair.privateKey), kid: 'first', alg: 'ES256', use: 'sig' };
  second = { ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'second', alg: 'ES256', use: 'sig' };
});

function fixture(ttlSeconds = 600) {
  let now = start;
  let ids = 0;
  const clock = () => now;
  const policy = new AccessPassPolicy({ ...configuration, ttlSeconds });
  const keys = new AccessKeyRepository({ keys: [first] }, 'first');
  const publicKeys = new AccessKeyRepository(keys.jwks());
  const issuer = new AccessPassIssuer(policy, keys, clock, () => `pass-${++ids}`);
  const verifier = new AccessPassVerifier(policy, publicKeys, clock);
  const input: IAccessIssue = { kind: 'session', personId: 'alice', sessionId: 'session', sessionExpiresAt: start + 30 * 86400 };
  return { policy, keys, publicKeys, issuer, verifier, input, clock, advance: (seconds: number) => {
    now += seconds;
  } };
}

function claims(overrides: Record<string, unknown> = {}) {
  return { iss: configuration.issuer, aud: configuration.audience, sub: 'alice', sid: 'session', jti: 'pass',
    iat: start, exp: start + 600, v: 1, kind: 'session', via: [], ...overrides };
}

function signed(overrides: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  return new SignJWT(claims(overrides)).setProtectedHeader({ alg: 'ES256', typ: ACCESS_PASS_TYPE, kid: 'first', ...header }).sign(privateKey);
}

describe('installation access passes', () => {
  it('verifies identity and session references without freezing roles in the JWT', async () => {
    const { issuer, verifier, input } = fixture();
    const token = await issuer.issue(input);
    expect(await verifier.verify(token)).toEqual({ ...configuration, personId: 'alice', sessionId: 'session', tokenId: 'pass-1',
      kind: 'session', issuedAt: start, expiresAt: start + 600, via: [] });
    expect(decodeJwt(token)).not.toHaveProperty('may');
    expect(decodeJwt(token)).not.toHaveProperty('roles');
    expect(decodeProtectedHeader(token)).toEqual({ alg: 'ES256', typ: ACCESS_PASS_TYPE, kid: 'first' });
  });

  it('clips access to the absolute family end and expires exactly at that deadline', async () => {
    const { issuer, verifier, input, advance } = fixture();
    const token = await issuer.issue({ ...input, sessionExpiresAt: start + 120 });
    expect((await verifier.verify(token)).expiresAt).toBe(start + 120);
    advance(120);
    await expect(verifier.verify(token)).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
  });

  it('parameterizes access duration without accepting a longer signed lifetime', async () => {
    const { issuer, verifier, input } = fixture(30);
    expect((await verifier.verify(await issuer.issue(input))).expiresAt).toBe(start + 30);
    await expect(verifier.verify(await signed())).rejects.toMatchObject({ code: 'INVALID_PASS' });
  });

  it('keeps a delegated pass within its original person, family, chain and remaining access time', async () => {
    const { issuer, verifier, input, advance, publicKeys, clock } = fixture();
    const parent = await verifier.verify(await issuer.issue({ ...input, via: ['workbench'] }));
    advance(510);
    const token = await issuer.issue({ ...input, kind: 'delegated', grantId: 'narrow-grant', parent, via: ['service'], recipientAudience: 'external:service' });
    await expect(verifier.verify(token), 'the installation pass is not accepted for a foreign recipient').rejects.toMatchObject({ code: 'INVALID_PASS' });
    const recipient = new AccessPassVerifier(new AccessPassPolicy({ ...configuration, audience: 'external:service' }), publicKeys, clock);
    expect(await recipient.verify(token)).toMatchObject({ personId: parent.personId, sessionId: parent.sessionId, parentTokenId: parent.tokenId,
      kind: 'delegated', grantId: 'narrow-grant', expiresAt: start + 600, issuedAt: start + 510, via: ['workbench', 'service'] });
    await expect(issuer.issue({ ...input, kind: 'delegated', grantId: 'grant', parent, personId: 'bob' })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
    await expect(issuer.issue({ ...input, kind: 'delegated', grantId: 'grant', parent, sessionId: 'another-session' })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
  });

  it('requires an immutable grant reference for program and delegated access', async () => {
    const { issuer, verifier, input } = fixture();
    await expect(issuer.issue({ ...input, kind: 'program' })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
    await expect(issuer.issue({ ...input, grantId: 'invented' })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
    expect(await verifier.verify(await issuer.issue({ ...input, kind: 'program', grantId: 'program-consent' }))).toMatchObject({ kind: 'program', grantId: 'program-consent' });
    await expect(issuer.issue({ ...input, recipientAudience: 'another-installation' })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
  });

  it.each([
    { iss: 'https://other-issuer.test' }, { aud: 'mosetta:stage' }, { aud: [configuration.audience, 'another-installation'] },
    { sid: '' }, { sub: '' }, { jti: '' }, { kind: 'owner' }, { kind: 'program' },
    { kind: 'delegated', gid: 'grant' }, { gid: 'unexpected-grant' }, { parent: 'unexpected-parent' },
    { iat: start + 60 }, { exp: start + 601 }, { exp: start }, { v: 0 }, { via: ['ok', 42] },
    { may: [{ permission: '*', scopeId: '*' }] }, { roles: ['owner'] },
  ])('rejects signed claims outside the contract: %j', async (overrides) => {
    await expect(fixture().verifier.verify(await signed(overrides))).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
  });

  it('rejects changed signatures, missing claims and untrusted key selectors', async () => {
    const { issuer, verifier, input } = fixture();
    const parts = (await issuer.issue(input)).split('.');
    const signature = parts[2];
    parts[2] = signature.slice(0, 5) + (signature[5] === 'A' ? 'B' : 'A') + signature.slice(6);
    await expect(verifier.verify(parts.join('.'))).rejects.toMatchObject({ code: 'INVALID_PASS' });
    await expect(verifier.verify(await signed({}, { kid: 'unknown' }))).rejects.toMatchObject({ code: 'INVALID_PASS' });
    await expect(verifier.verify(await signed({}, { jku: 'https://attacker.test/jwks' }))).rejects.toMatchObject({ code: 'INVALID_PASS' });
    await expect(verifier.verify(await signed({ exp: undefined }))).rejects.toMatchObject({ code: 'INVALID_PASS' });
    const hs = await new SignJWT(claims()).setProtectedHeader({ alg: 'HS256', typ: ACCESS_PASS_TYPE, kid: 'first' }).sign(new Uint8Array(32).fill(1));
    await expect(verifier.verify(hs)).rejects.toMatchObject({ code: 'INVALID_PASS' });
  });

  it('keeps a key-service outage distinct from a bad pass and rejects oversized input before lookup', async () => {
    const { issuer, input, policy, clock } = fixture();
    let lookups = 0;
    const verifier = new AccessPassVerifier(policy, { resolve: () => {
      lookups += 1;
      return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    } }, clock);
    await expect(verifier.verify('x'.repeat(16_385))).rejects.toMatchObject({ status: 401 });
    expect(lookups).toBe(0);
    await expect(verifier.verify(await issuer.issue(input))).rejects.toMatchObject({ status: 503 });
    expect(lookups).toBe(1);
  });
});

describe('issuer signing key rotation', () => {
  it('publishes no private key material and keeps the previous public key while switching the signer', async () => {
    const { issuer, input, policy, clock } = fixture();
    const oldToken = await issuer.issue(input);
    const rotated = new AccessKeyRepository({ keys: [first, second] }, 'second');
    const newToken = await new AccessPassIssuer(policy, rotated, clock).issue(input);
    const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(rotated.jwks()), clock);
    expect((await verifier.verify(oldToken)).personId).toBe('alice');
    expect((await verifier.verify(newToken)).personId).toBe('alice');
    expect(decodeProtectedHeader(newToken).kid).toBe('second');
    expect(JSON.stringify(rotated.jwks())).not.toContain(first.d);
    expect(JSON.stringify(rotated.jwks())).not.toContain(second.d);
    expect(rotated.jwks().keys.every((key) => !('d' in key))).toBe(true);
  });

  it('rejects duplicate IDs, incompatible algorithms and an active key without signing material', () => {
    expect(() => new AccessKeyRepository({ keys: [first, first] }, 'first')).toThrow(IdentityError);
    expect(() => new AccessKeyRepository({ keys: [{ ...first, alg: 'HS256' }] }, 'first')).toThrow(IdentityError);
    expect(() => new AccessKeyRepository({ keys: [first] }, 'missing')).toThrow(IdentityError);
    const publicKeys = new AccessKeyRepository({ keys: [first] }).jwks();
    expect(() => new AccessKeyRepository(publicKeys, 'first')).toThrow(IdentityError);
  });
});
