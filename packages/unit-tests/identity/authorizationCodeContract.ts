import { describe, expect, it } from 'vitest';
import { IdentityAuthorizationCodes, IdentitySecrets } from '../../identity/src/identity';
import type { IIdentityCodes } from '../../identity/src/identity';

export function authorizationCodeContract(name: string, make: () => Promise<{ store: IIdentityCodes; personId: string; sessionId: string; cleanup?: () => void }>) {
  describe(name, () => {
    async function fixture() {
      const given = await make();
      let now = 1000;
      const codes = new IdentityAuthorizationCodes(given.store, () => now);
      const verifier = 'v'.repeat(43);
      const input = { mode: 'program' as const, clientId: 'client', redirectUri: 'https://client.test/callback',
        personId: given.personId, sessionId: given.sessionId, label: 'Test program',
        challenge: await IdentityAuthorizationCodes.challenge(verifier),
        ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }] };
      return { ...given, codes, input, verifier, advance: (seconds: number) => {
        now += seconds;
      } };
    }

    it('stores only a fingerprint, preserves the frozen consent and consumes once', async () => {
      const f = await fixture();
      try {
        const issued = await f.codes.issue(f.input);
        expect(issued.code).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(issued.expiresAt).toBe(1060);
        f.input.ceiling.push({ projectId: 'project', permission: 'content.publish', scopeId: 'common' });
        const got = await f.codes.consume(issued.code, f.input.clientId, f.input.redirectUri, f.verifier, 'program');
        expect(got.hash).toBe(await IdentitySecrets.hash(issued.code));
        expect(got.ceiling).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'common' }]);
        expect(JSON.stringify(got)).not.toContain(issued.code);
        await expect(f.codes.consume(issued.code, f.input.clientId, f.input.redirectUri, f.verifier, 'program')).rejects.toMatchObject({ status: 401 });
      } finally {
        f.cleanup?.();
      }
    });

    it('requires the exact client, redirect, PKCE and trusted endpoint mode without consuming on mismatch', async () => {
      const f = await fixture();
      try {
        const issued = await f.codes.issue(f.input);
        for (const [client, redirect, verifier, mode] of [
          ['other', f.input.redirectUri, f.verifier, 'program'],
          [f.input.clientId, f.input.redirectUri + '?extra=1', f.verifier, 'program'],
          [f.input.clientId, f.input.redirectUri, 'w'.repeat(43), 'program'],
          [f.input.clientId, f.input.redirectUri, f.verifier, 'browser'],
        ] as const) await expect(f.codes.consume(issued.code, client, redirect, verifier, mode)).rejects.toMatchObject({ status: 401 });
        expect((await f.codes.consume(issued.code, f.input.clientId, f.input.redirectUri, f.verifier, 'program')).personId).toBe(f.personId);
      } finally {
        f.cleanup?.();
      }
    });

    it('never allows two concurrent redemptions of the same code', async () => {
      const f = await fixture();
      try {
        const issued = await f.codes.issue(f.input);
        const outcomes = await Promise.allSettled([1, 2].map(() => f.codes.consume(issued.code, f.input.clientId, f.input.redirectUri, f.verifier, 'program')));
        expect(outcomes.filter((one) => one.status === 'fulfilled')).toHaveLength(1);
      } finally {
        f.cleanup?.();
      }
    });

    it('expires exactly at the deadline and validates configured lifetimes', async () => {
      const f = await fixture();
      try {
        const issued = await f.codes.issue(f.input);
        f.advance(60);
        await expect(f.codes.consume(issued.code, f.input.clientId, f.input.redirectUri, f.verifier, 'program')).rejects.toMatchObject({ status: 401 });
        for (const ttl of [0, -1, 1.5, 601, NaN]) expect(() => new IdentityAuthorizationCodes(f.store, () => 1000, ttl)).toThrow();
      } finally {
        f.cleanup?.();
      }
    });

    it('keeps browser and program authorization contexts distinct', async () => {
      const f = await fixture();
      try {
        await expect(f.codes.issue({ ...f.input, mode: 'browser' })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
        await expect(f.codes.issue({ ...f.input, ceiling: null })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
        const browser = await f.codes.issue({ ...f.input, mode: 'browser', ceiling: null });
        await expect(f.codes.consume(browser.code, f.input.clientId, f.input.redirectUri, f.verifier, 'program')).rejects.toMatchObject({ status: 401 });
        expect((await f.codes.consume(browser.code, f.input.clientId, f.input.redirectUri, f.verifier, 'browser')).ceiling).toBeNull();
      } finally {
        f.cleanup?.();
      }
    });

    it('rejects malformed secrets, insecure redirects and unsupported PKCE', async () => {
      const f = await fixture();
      try {
        for (const redirectUri of ['http://client.test/callback', 'https://user:password@client.test/callback', 'https://client.test/callback#fragment'])
          await expect(f.codes.issue({ ...f.input, redirectUri })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
        await expect(f.codes.issue({ ...f.input, challenge: 'plain' })).rejects.toMatchObject({ code: 'INVALID_ISSUANCE' });
        await expect(f.codes.consume('not-a-code', f.input.clientId, f.input.redirectUri, f.verifier, 'program')).rejects.toMatchObject({ status: 401 });
        await expect(IdentityAuthorizationCodes.challenge('short')).rejects.toMatchObject({ status: 401 });
      } finally {
        f.cleanup?.();
      }
    });
  });
}
