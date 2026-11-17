import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, IdentityDelegation, IdentityError,
  IdentitySessionManager, MemoryIdentitySessions } from '../../identity/src/identity';
import type { IIdentityDelegationRequest, IProjectAuthorizationSource } from '../../identity/src/identity';
import type { IOperationDefinition } from '../../identity/src/authorization';

let keys: AccessKeyRepository;
const policy = new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:test' });
beforeAll(async () => {
  keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'delegation' }] }, 'delegation');
});

describe('private delegation from actual credentials', () => {
  async function fixture() {
    let time = 1_800_000_000_000;
    let available = true;
    const seconds = () => Math.floor(time / 1000);
    const sessions = new MemoryIdentitySessions();
    const manager = new IdentitySessionManager(policy, keys, sessions, seconds);
    const human = await manager.open({ personId: 'alice', kind: 'session', label: 'Browser' });
    const program = await manager.open({ personId: 'alice', kind: 'program', label: 'Agent',
      grant: { id: 'program-grant', ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }] } });
    const scopeIds = ['common', 'blog'];
    const operations: IOperationDefinition[] = [{ name: 'content.read', target: 'resource' }, { name: 'content.edit', target: 'resource' }, { name: 'code.edit', target: 'project' }];
    const reads: boolean[] = [];
    const source: IProjectAuthorizationSource = { read: (_id, projectId, fresh) => {
      reads.push(fresh);
      if (!available) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return Promise.resolve({ projectId, accessRevision: 1, scopeIds, operations, may: [{ projectId, permission: '*', scopeId: '*' }], checkedAtMs: time, expiresAtMs: time + 10_000 });
    } };
    const verifier = new AccessPassVerifier(policy, keys, seconds);
    const identity = new CurrentIdentity(sessions, sessions, () => time);
    const current = new CurrentProjectAccess(sessions, sessions, source, () => time);
    const service = new IdentityDelegation(policy, keys, verifier, identity, current, source, sessions, seconds);
    const input = { via: 'api', projects: [{ projectId: 'project' }] };
    return { service, sessions, current, identity, verifier, human, program, scopeIds, operations, reads, input,
      advance: (ms: number) => {
        time += ms;
      }, fail: () => {
        available = false;
      } };
  }

  it('preserves the original human and family and freezes only the selected current scopes', async () => {
    const f = await fixture();
    const parent = await f.verifier.verify(f.human.accessToken);
    const issued = await f.service.issue(f.human.accessToken, { via: 'api', projects: [{ projectId: 'project', scopeIds: ['blog'], permissions: ['content.read'] }] });
    expect(Object.keys(issued).sort()).toEqual(['accessToken', 'expiresAt']);
    const proof = await f.verifier.verify(issued.accessToken);
    expect(proof).toMatchObject({ personId: 'alice', sessionId: f.human.sessionId, kind: 'delegated', parentTokenId: parent.tokenId, via: ['api'] });
    expect(proof.expiresAt).toBeLessThanOrEqual(parent.expiresAt);
    expect(await f.sessions.grant(proof.grantId!)).toMatchObject({ ceiling: [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }] });
    expect(f.reads.every((fresh) => fresh)).toBe(true);
  });

  it('cannot turn the same person program into the owner or widen a nested ceiling', async () => {
    const f = await fixture();
    const first = await f.service.issue(f.program.accessToken, f.input);
    const second = await f.service.issue(first.accessToken, { ...f.input, via: 'service' });
    const proof = await f.verifier.verify(second.accessToken);
    expect(proof).toMatchObject({ kind: 'delegated', sessionId: f.program.sessionId, personId: 'alice', via: ['api', 'service'] });
    expect((await f.current.read(proof, 'project')).may).toEqual([{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }]);
    expect((await f.sessions.grant(proof.grantId!))?.parentId).toBe((await f.verifier.verify(first.accessToken)).grantId);
    await expect(f.service.issue(first.accessToken, { via: 'service', projects: [{ projectId: 'project', permissions: ['content.edit'] }] })).rejects.toMatchObject({ status: 403 });
  });

  it('does not add newly introduced scopes and operations to an existing program or child', async () => {
    const f = await fixture();
    const child = await f.service.issue(f.human.accessToken, f.input);
    f.scopeIds.push('finance');
    f.operations.push({ name: 'notes.read', target: 'resource' });
    for (const parent of [f.program.accessToken, child.accessToken]) {
      const next = await f.service.issue(parent, f.input);
      const proof = await f.verifier.verify(next.accessToken);
      const grant = await f.sessions.grant(proof.grantId!);
      expect(grant?.ceiling.some((one) => one.scopeId === 'finance' || one.permission === 'notes.read')).toBe(false);
    }
  });

  it('keeps project operations project-wide while an empty scope selection grants no resource access', async () => {
    const f = await fixture();
    const issued = await f.service.issue(f.human.accessToken, { via: 'api', projects: [{ projectId: 'project', scopeIds: [] }] });
    const proof = await f.verifier.verify(issued.accessToken);
    expect((await f.sessions.grant(proof.grantId!))?.ceiling).toEqual([{ projectId: 'project', permission: 'code.edit', scopeId: '*' }]);
  });

  it('rejects asserted subjects, unknown references and malformed filters instead of trusting a request body', async () => {
    const f = await fixture();
    for (const request of [{ ...f.input, personId: 'owner' }, { ...f.input, audience: 'another-installation' },
      { via: 'api', projects: [{ projectId: 'project', scopeIds: ['missing'] }] },
      { via: 'api', projects: [{ projectId: 'project', permissions: ['missing.operation'] }] },
      { via: 'api', projects: [{ projectId: 'project', permissions: ['*'] }] },
      { via: 'api', projects: [{ projectId: 'project', scopeIds: ['*'] }] },
      { via: 'api', projects: [{ projectId: 'project' }, { projectId: 'project' }] }])
      await expect(f.service.issue(f.human.accessToken, request as IIdentityDelegationRequest)).rejects.toMatchObject({ status: 400 });
    await expect(f.service.issue(JSON.stringify({ personId: 'alice', kind: 'session' }), f.input)).rejects.toMatchObject({ status: 401 });
  });

  it('rechecks revocation and every parent grant for descendants, while outages fail closed', async () => {
    const f = await fixture();
    const child = await f.service.issue(f.program.accessToken, f.input);
    await f.sessions.revokeGrant('program-grant', 'alice', 1_800_000_000);
    await expect(f.service.issue(child.accessToken, f.input)).rejects.toMatchObject({ status: 401 });
    await expect(f.identity.read(await f.verifier.verify(child.accessToken))).rejects.toMatchObject({ status: 401 });
    f.fail();
    await expect(f.service.issue(f.human.accessToken, f.input)).rejects.toMatchObject({ status: 503 });
  });

  it('cannot extend a near-expired access or exceed the bounded hop chain', async () => {
    const f = await fixture();
    const parent = await f.verifier.verify(f.human.accessToken);
    f.advance(590_000);
    const child = await f.service.issue(f.human.accessToken, f.input);
    expect(child.expiresAt).toBe(parent.expiresAt);
    let token = f.program.accessToken;
    for (let hop = 0; hop < 8; hop += 1) token = (await f.service.issue(token, { ...f.input, via: 'api-' + hop })).accessToken;
    await expect(f.service.issue(token, f.input)).rejects.toMatchObject({ status: 403 });
  });
});
