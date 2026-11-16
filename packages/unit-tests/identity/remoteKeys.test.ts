import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassIssuer, AccessPassPolicy, AccessPassVerifier, RemoteAccessKeys } from '../../identity/src/identity';
import type { JWK } from 'jose';

let first: JWK;
let second: JWK;
const policy = new AccessPassPolicy({ issuer: 'https://auth.test', audience: 'mosetta:test' });
const issue = { personId: 'alice', sessionId: 'session', kind: 'session' as const, sessionExpiresAt: 2_000_000_000 };

beforeAll(async () => {
  first = { ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'first' };
  second = { ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'second' };
});

describe('configured remote access verification keys', () => {
  it('verifies locally from cached public keys and bounds unknown-kid refreshes', async () => {
    let fetches = 0;
    const keys = new AccessKeyRepository({ keys: [first] }, 'first');
    const remote = new RemoteAccessKeys({ url: 'https://auth.test/.well-known/jwks.json' }, (url, init) => {
      expect(url).toBe('https://auth.test/.well-known/jwks.json');
      expect(init?.redirect).toBe('manual');
      fetches += 1;
      return Promise.resolve(Response.json(keys.jwks()));
    });
    const verifier = new AccessPassVerifier(policy, remote, () => 1_800_000_000);
    const token = await new AccessPassIssuer(policy, keys, () => 1_800_000_000).issue(issue);
    expect((await verifier.verify(token)).personId).toBe('alice');
    expect((await verifier.verify(token)).personId).toBe('alice');
    for (let index = 0; index < 20; index += 1) await expect(remote.resolve(`unknown-${index}`)).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect(fetches).toBe(1);
  });

  it('accepts overlapping published keys during rotation without trusting token-supplied endpoints', async () => {
    const keys = new AccessKeyRepository({ keys: [first, second] });
    const remote = new RemoteAccessKeys({ url: 'https://auth.test/keys' }, () => Promise.resolve(Response.json(keys.jwks())));
    const verifier = new AccessPassVerifier(policy, remote, () => 1_800_000_000);
    for (const kid of ['first', 'second']) {
      const token = await new AccessPassIssuer(policy, new AccessKeyRepository({ keys: [first, second] }, kid), () => 1_800_000_000).issue(issue);
      expect((await verifier.verify(token)).personId).toBe('alice');
    }
  });

  it('does not return expired keys during an outage and supports disabling the cache', async () => {
    let fetches = 0;
    const keys = new AccessKeyRepository({ keys: [first] });
    const remote = new RemoteAccessKeys({ url: 'https://auth.test/keys', ttlMs: 0 }, () => {
      fetches += 1;
      return Promise.resolve(fetches === 1 ? Response.json(keys.jwks()) : new Response(null, { status: 503 }));
    });
    await remote.resolve('first');
    await expect(remote.resolve('first')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    await expect(remote.resolve('first')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    expect(fetches).toBe(2);
  });

  it('rejects unsafe endpoints and translates redirects or malformed JWKS into temporary failures', async () => {
    expect(() => new RemoteAccessKeys({ url: 'http://attacker.test/keys' })).toThrow();
    expect(() => new RemoteAccessKeys({ url: 'https://user:password@auth.test/keys' })).toThrow();
    for (const response of [new Response(null, { status: 302, headers: { location: 'https://attacker.test/keys' } }), Response.json({ invalid: true })]) {
      const remote = new RemoteAccessKeys({ url: 'https://auth.test/keys' }, () => Promise.resolve(response));
      await expect(remote.resolve('first')).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    }
  });
});
