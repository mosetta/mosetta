import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentitySecrets } from '@mosetta/identity';
import { SqlRegistry } from '@mosetta/tenancy';
import { d1Like, migrated } from '../../unit-tests/tenancy/sqlite';
import { LocalCredentials } from '../src/auth-service';
import { deriveLocalPassword } from '../src/local/nodeScrypt';

const email = 'owner@example.test';
const password = 'testing password';
const issuer = 'https://idp.example.test';
const databases: ReturnType<typeof migrated>[] = [];
afterEach(() => {
  for (const raw of databases.splice(0)) {
    try {
      expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      raw.close();
    }
  }
});

async function setup(derive = deriveLocalPassword) {
  const raw = migrated();
  databases.push(raw);
  const db = d1Like(raw);
  const credentials = new LocalCredentials(db, derive);
  await credentials.migrate();
  return { raw, db, credentials };
}

describe('local SQL credential store', () => {
  it('creates exactly one first owner, salts each password and never converts another identity by email', async () => {
    const { raw, credentials, db } = await setup();
    const attempts = await Promise.allSettled([
      credentials.createOwner(email, password),
      credentials.createOwner(email, password),
    ]);
    expect(attempts.map((one) => one.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(raw.prepare('SELECT count(*) AS n FROM users').get()?.n).toBe(1);
    const saved = raw.prepare('SELECT * FROM local_credentials').get()!;
    expect(saved.scrypt_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.salt).toHaveLength(43);
    expect(JSON.stringify(saved)).not.toContain(password);
    await credentials.migrate();
    expect((await credentials.verify(' OWNER@example.TEST ', password)).person_id).toBe(saved.person_id);
    const registry = new SqlRegistry(db);
    const stranger = await registry.signIn({ issuer, subject: 'a', login: email });
    expect(stranger.id).not.toBe(saved.person_id);
    await expect(credentials.linkOidc(email, issuer, 'a')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await credentials.linkOidc(email, issuer, 'b');
    expect((await registry.signIn({ issuer, subject: 'b', login: 'other' })).id).toBe(saved.person_id);
    await credentials.resetPassword(email, password);
    const changed = raw.prepare('SELECT * FROM local_credentials').get()!;
    expect(changed.salt).not.toBe(saved.salt);
    expect(changed.scrypt_hash).not.toBe(saved.scrypt_hash);
  });

  it('resumes just the original setup intent after SQL commits', async () => {
    const { credentials } = await setup();
    const intent = await credentials.prepareOwner(email, password);
    expect(JSON.stringify(intent)).not.toContain(password);
    await credentials.installOwner(intent);
    expect(await credentials.installOwner(structuredClone(intent))).toBe(intent.id);
    await expect(credentials.createOwner(email, password)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('binds an external owner by issuer and subject without activating a password', async () => {
    const { credentials, raw, db } = await setup();
    await expect(credentials.createOidcOwner(email, '', 'sub')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(credentials.createOidcOwner(email, 'http://remote.example', 'sub')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    const owner = await credentials.createOidcOwner(email, issuer, 'sub');
    expect((await new SqlRegistry(db).signIn({ issuer, subject: 'sub', login: 'Display' })).id).toBe(owner);
    expect(raw.prepare('SELECT * FROM local_credentials').all()).toEqual([]);
    await expect(credentials.resetPassword(email, password)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(credentials.createOidcOwner(email, issuer, 'new')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('fails closed on malformed credentials and a broken password service', async () => {
    const derive = vi.fn(() => Promise.resolve('invalid'));
    const { credentials } = await setup(derive);
    for (const invalid of ['a', 'user@@example.test', '@', 'a@', 'a b@example.test', 'a@' + 'x'.repeat(253)]) {
      expect(() => LocalCredentials.validate(invalid, password)).toThrow();
    }
    for (const invalid of ['', 'x'.repeat(11), 'x'.repeat(257)]) {
      expect(() => LocalCredentials.validate(email, invalid)).toThrow();
    }
    await expect(deriveLocalPassword(password, 'invalid')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(credentials.verify(email, 'x'.repeat(257))).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(credentials.createOwner(email, password)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    await expect(credentials.verify(email, password)).rejects.toMatchObject({ code: 'INVALID_SIGN_IN' });
    expect(derive).toHaveBeenCalledTimes(2);
  });

  it('charges IP and email separately across workers and expires both limits using the SQL clock', async () => {
    const { credentials, db, raw } = await setup();
    const another = new LocalCredentials(db, deriveLocalPassword);
    const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? another : credentials).allowAttempt('ip-' + i, i % 2 ? email : email.toUpperCase())));
    expect(attempts.filter(Boolean)).toHaveLength(8);
    for (let i = 0; i < 40; i++) expect(await credentials.allowAttempt('same-ip', 'person' + i + '@test')).toBe(true);
    expect(await another.allowAttempt('same-ip', 'next@test')).toBe(false);
    const before = raw.prepare('SELECT count(*) AS n FROM local_sign_in_limits').get()?.n;
    expect(await another.allowAttempt('same-ip', 'extra@test')).toBe(false);
    expect(raw.prepare('SELECT count(*) AS n FROM local_sign_in_limits').get()?.n).toBe(before);
    raw.exec('UPDATE local_sign_in_limits SET expires_at = 0');
    expect(await credentials.allowAttempt('same-ip', email)).toBe(true);
    expect(raw.prepare('SELECT count(*) AS n FROM local_sign_in_limits').get()?.n).toBe(2);
  });

  it('refuses arbitrary registration and stale password proofs after a reset', async () => {
    const { credentials, raw } = await setup();
    const secret = IdentitySecrets.random();
    await credentials.createOwner(email, password);
    const proof = await credentials.verify(email, password);
    await credentials.resetPassword(email, password + ' new');
    await expect(credentials.assertCurrent(proof)).rejects.toMatchObject({ code: 'INVALID_SIGN_IN' });
    expect(await credentials.canRegister(secret)).toBe(false);
    await expect(credentials.register(secret, 'other@test', password)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(raw.prepare('SELECT count(*) AS n FROM users').get()?.n).toBe(1);
  });
});
