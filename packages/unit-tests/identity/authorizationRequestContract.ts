import { describe, expect, it } from 'vitest';
import { IdentityAuthorizationRequests, IdentitySecrets } from '../../identity/src/identity';
import type { IAccessProof, IIdentityAuthorizationRequests, IIdentityConsentTemplate } from '../../identity/src/identity';

export function authorizationRequestContract(name: string, make: () => Promise<{ store: IIdentityAuthorizationRequests; personId: string; sessionId: string; cleanup?: () => void }>) {
  describe(name, () => {
    async function fixture() {
      const given = await make();
      let now = 1000;
      const requests = new IdentityAuthorizationRequests(given.store, () => now);
      const proof: IAccessProof = { issuer: 'https://identity.test', audience: 'mosetta:test', personId: given.personId,
        sessionId: given.sessionId, kind: 'session', tokenId: 'token', issuedAt: 1000, expiresAt: 2000, via: [] };
      const input = { mode: 'program' as const, clientId: 'client', redirectUri: 'https://client.test/callback',
        challenge: 'c'.repeat(43), state: 'client-state', label: 'Program' };
      const templates: IIdentityConsentTemplate[] = [{ id: 'project:editor', name: 'Editor', projectId: 'project', projectName: 'Project',
        may: [{ projectId: 'project', permission: 'content.read', scopeId: 'common' }] }];
      return { ...given, requests, proof, input, templates, view: { personId: given.personId, sessionId: given.sessionId, templates },
        advance: (seconds: number) => {
          now += seconds;
        } };
    }

    it('stores a fingerprint and a detached first proposal; reload never enlarges it', async () => {
      const f = await fixture();
      try {
        const issued = await f.requests.create(f.input);
        expect(issued.expiresAt).toBe(1600);
        const row = await f.requests.read(issued.nonce);
        expect(row.hash).toBe(await IdentitySecrets.hash(issued.nonce));
        expect(JSON.stringify(row)).not.toContain(issued.nonce);
        await f.requests.bind(issued.nonce, f.proof, f.view);
        f.templates.push({ ...f.templates[0], id: 'project:publisher', may: [{ projectId: 'project', permission: 'content.publish', scopeId: 'common' }] });
        const again = await f.requests.bind(issued.nonce, f.proof, f.view);
        expect(again.view?.templates).toHaveLength(1);
        expect(again.view?.templates[0].may).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'common' }]);
      } finally {
        f.cleanup?.();
      }
    });

    it('requires the same person and interactive family without consuming on mismatch', async () => {
      const f = await fixture();
      try {
        const issued = await f.requests.create(f.input);
        await f.requests.bind(issued.nonce, f.proof, f.view);
        for (const proof of [{ ...f.proof, personId: 'other' }, { ...f.proof, sessionId: 'other' }]) {
          await expect(f.requests.bind(issued.nonce, proof, { ...f.view, personId: proof.personId, sessionId: proof.sessionId })).rejects.toMatchObject({ status: 401 });
          await expect(f.requests.take(issued.nonce, proof)).rejects.toMatchObject({ status: 400 });
        }
        expect((await f.requests.take(issued.nonce, f.proof)).view?.personId).toBe(f.personId);
        await expect(f.requests.take(issued.nonce, f.proof)).rejects.toMatchObject({ status: 400 });
      } finally {
        f.cleanup?.();
      }
    });

    it('permits exactly one concurrent confirmation and preserves the winning first view', async () => {
      const f = await fixture();
      try {
        const issued = await f.requests.create(f.input);
        const views = await Promise.all([f.view, { ...f.view, templates: [] }].map((view) => f.requests.bind(issued.nonce, f.proof, view)));
        expect(views[0].view).toEqual(views[1].view);
        const outcomes = await Promise.allSettled([1, 2].map(() => f.requests.take(issued.nonce, f.proof)));
        expect(outcomes.filter((one) => one.status === 'fulfilled')).toHaveLength(1);
      } finally {
        f.cleanup?.();
      }
    });

    it('cannot confirm an unseen request or bind it with a program or expired proof', async () => {
      const f = await fixture();
      try {
        const issued = await f.requests.create(f.input);
        await expect(f.requests.take(issued.nonce, f.proof)).rejects.toMatchObject({ status: 400 });
        for (const proof of [{ ...f.proof, kind: 'program' as const }, { ...f.proof, expiresAt: 1000 }])
          await expect(f.requests.bind(issued.nonce, proof, f.view)).rejects.toMatchObject({ status: 401 });
        await f.requests.bind(issued.nonce, f.proof, f.view);
        expect((await f.requests.take(issued.nonce, f.proof)).mode).toBe('program');
      } finally {
        f.cleanup?.();
      }
    });

    it('expires exactly at the configured deadline', async () => {
      const f = await fixture();
      try {
        const issued = await f.requests.create(f.input);
        await f.requests.bind(issued.nonce, f.proof, f.view);
        f.advance(600);
        await expect(f.requests.read(issued.nonce)).rejects.toMatchObject({ status: 400 });
        await expect(f.requests.take(issued.nonce, f.proof)).rejects.toMatchObject({ status: 400 });
        for (const ttl of [0, -1, NaN, 0.5, 3601]) expect(() => new IdentityAuthorizationRequests(f.store, () => 1000, ttl)).toThrow();
      } finally {
        f.cleanup?.();
      }
    });

    it('rejects client-asserted grants, insecure callbacks and malformed or foreign-project proposals', async () => {
      const f = await fixture();
      try {
        for (const bad of [{ ...f.input, may: [] }, { ...f.input, redirectUri: 'http://client.test' }, { ...f.input, challenge: 'plain' },
          { ...f.input, browserProjectId: 'project' }]) await expect(f.requests.create(bad)).rejects.toMatchObject({ status: 400 });
        const issued = await f.requests.create(f.input);
        for (const may of [[{ projectId: 'other', permission: 'content.read', scopeId: 'common' }], [{ projectId: 'project', permission: '*', scopeId: '*' }]])
          await expect(f.requests.bind(issued.nonce, f.proof, { ...f.view, templates: [{ ...f.templates[0], may }] })).rejects.toMatchObject({ status: 400 });
        await expect(f.requests.read('invalid')).rejects.toMatchObject({ status: 400 });
      } finally {
        f.cleanup?.();
      }
    });
  });
}
