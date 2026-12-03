import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess,
  IdentityError, IdentityService, IdentitySessionManager, MemoryIdentitySessions } from '../../identity/src/identity';
import type { IProjectAllowance } from '../../identity/src/authorization';
import { MemoryRegistry } from '../../tenancy/src/tenancy';
import type { IPerson } from '../../tenancy/src/tenancy';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { RolePolicy } from '../../server-action/src/access/access';
import { IdentityReplies } from '../../auth-service/src/consumerEntry';
import type { IIdentityServiceBinding } from '../../auth-service/src/consumerEntry';
import { IdentityApiAccess } from '../../auth-service/src/consumerEntry';

/** A local Root: real signed passes, registry roles and immutable program grant ceilings. */
export async function apiIdentityFixture(options: { readonly paletteOwner?: 'octocat' | 'bob'; readonly paletteProjectId?: string } = {}) {
  const ids = ['octocat', 'bob', 'eve', crypto.randomUUID(), options.paletteProjectId ?? crypto.randomUUID()];
  const registry = new MemoryRegistry({ newId: () => ids.shift() ?? crypto.randomUUID() });
  const people = await Promise.all(['octocat', 'bob', 'eve'].map((login) => registry.signIn({ issuer: 'github', subject: login, login })));
  const [octocat, bob, eve] = people;
  for (const person of people) await registry.setProjectLimit(person, 10);
  const create = async (subdomain: string, owner = octocat) => {
    const result = await registry.create({ subdomain, owner, status: 'active' });
    if (!result.ok) throw new Error(result.message);
    return result.project;
  };
  const cabinet = await create('actual-cabinet');
  const acme = await create('acme', options.paletteOwner === 'octocat' ? octocat : bob);
  const policy = new AccessPassPolicy({ issuer: 'https://root.test', audience: 'mosetta:test' });
  const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'api-fixture' }] }, 'api-fixture');
  const sessions = new MemoryIdentitySessions();
  const manager = new IdentitySessionManager(policy, keys, sessions);
  const verifier = new AccessPassVerifier(policy, keys);
  const operations = [...SITE_PERMISSIONS, { name: '@mosetta/cabinet.operate', target: 'project' as const, title: 'Operate cabinet', about: 'Installation operations' }];
  const capabilities = new CurrentProjectAccess(sessions, sessions, { read: async (personId, projectId) => {
    const state = await registry.roleState(projectId);
    if (!state) throw new IdentityError('FORBIDDEN');
    const may = new RolePolicy(projectId, state.roles, state.scopeIds, operations).expand(state.members.filter(({ userId }) => userId === personId).map(({ roleId }) => ({ roleId })));
    return { projectId, accessRevision: state.revision, scopeIds: state.scopeIds, may, operations, checkedAtMs: Date.now(), expiresAtMs: Date.now() + 10_000 };
  } });
  const service = new IdentityService(keys, verifier, new CurrentIdentity(sessions, sessions), capabilities, manager, {
    person: (id) => registry.user({ id }),
  });
  const unavailable = () => Promise.reject(new Error('No browser or legacy identity fallback in this fixture'));
  const binding: IIdentityServiceBinding = {
    publicKeys: () => Promise.resolve({ ok: true, value: service.jwks() }),
    current: (token, projectId, fresh) => IdentityReplies.capture(() => service.current(token, projectId, { fresh })),
    profile: (token) => IdentityReplies.capture(() => service.profile(token)),
    browserAccess: unavailable, refresh: unavailable, redeemBrowser: unavailable, prepareBrowser: unavailable,
    completeBrowser: unavailable, revokeBrowser: unavailable, delegate: unavailable,
  };
  const env = { IDENTITY_ISSUER: policy.issuer, IDENTITY_AUDIENCE: policy.audience, IDENTITY_AUTHORITY: binding };
  const issue = async (person: IPerson, ceiling?: readonly IProjectAllowance[]) => {
    const issued = await manager.open({ personId: person.id, kind: 'program', label: 'API test',
      grant: { id: crypto.randomUUID(), ceiling: ceiling ?? [{ projectId: cabinet.id, permission: '@mosetta/cabinet.operate', scopeId: '*' },
        { projectId: cabinet.id, permission: 'code.edit', scopeId: '*' }, { projectId: cabinet.id, permission: 'code.release', scopeId: '*' },
        { projectId: acme.id, permission: 'code.edit', scopeId: '*' }, { projectId: acme.id, permission: 'code.release', scopeId: '*' }] } });
    const proof = await verifier.verify(issued.accessToken);
    return { token: issued.accessToken, tokenId: proof.tokenId };
  };
  return { registry, cabinet, acme, octocat, bob, eve, issue, create, env,
    openSession: (person: IPerson) => manager.open({ personId: person.id, kind: 'session', label: 'Browser test' }),
    identity: (request: Request) => new IdentityApiAccess(request, env) };
}
