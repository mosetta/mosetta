import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, IdentityClient,
  IdentityDelegation, IdentityError, IdentityRequestAccess, IdentityService, IdentitySessionManager, MemoryIdentitySessions } from '../../identity/src/identity';
import type { IIdentityPersonAccess } from '../../identity/src/identity';
import { MemoryRegistry } from '../../tenancy/src/tenancy';
import type { IPerson } from '../../tenancy/src/tenancy';
import { RolePolicy } from '../../server-action/src/access/access';
import { SITE_PERMISSIONS } from '../../content/src/permissionCatalogue';
import { StoreResolver, sriOf } from '../../server/src/factory/shared';
import type { IExecutionTarget } from '../../server/src/FactoryGate';
import { StoreConnectors } from '../../stores/src/stores';
import { storesFromSingleOrigin } from '../../router/src/core/core';
import { PersonalMemoryExecutor, PersonalMemoryReleases } from '../../host-platform/src/bridges';
import type { IPersonalConversation, IPersonalConversationState, IPersonalMemoryBinding, IPersonalMemoryPorts, TPersonalMemoryIo,
  IPersonalMemoryReleasePin, IPersonalMemoryRepository, IPersonalWaitingTask } from '../../host-platform/src/bridges';

const MODULE = '@mosetta/editor@0.0.84/memory/server';
const PATH = '@mosetta/editor@0.0.84/memory/memory.server.mjs';
const SOURCE = 'https://trusted.test/private-code/' + PATH;
const ID = 'aaaaaaaa-1';

afterEach(() => vi.useRealTimers());

async function release() {
  const integrity = await sriOf('trusted personal memory monolith');
  const pin: IPersonalMemoryReleasePin = { moduleId: MODULE, path: PATH, integrity, sourceUrl: SOURCE };
  const target: IExecutionTarget = { moduleId: MODULE, source: { store: 'provider-private', path: PATH, integrity }, endpoint: null };
  const resolver = new StoreResolver(new StoreConnectors([{ name: 'trusted-private', store: 'private-code', intent: 'read',
    connector: { transport: 'web', url: 'https://trusted.test/private-code/' } }]), storesFromSingleOrigin('https://unused.test/'),
  () => Promise.reject(new Error('The kernel does not fetch or materialize artifact bytes')));
  const located = resolver.locate(target.source);
  if (!located) throw new Error('The real StoreResolver did not locate the fixture monolith');
  return { pin, target, located, releases: new PersonalMemoryReleases([pin]) };
}

/** Domain-only repositories, fixed to Root's project/person. There is no path/SQL/user selector. */
function memoryRepositories() {
  const conversations = new Map<string, Map<string, IPersonalConversation>>();
  const tasks = new Map<string, IPersonalWaitingTask>();
  const subjects: { projectId: string; personId: string }[] = [];
  const key = (subject: { projectId: string; personId: string }) => JSON.stringify([subject.projectId, subject.personId]);
  const repository = (subject: { projectId: string; personId: string }, io: TPersonalMemoryIo): IPersonalMemoryRepository => {
    subjects.push({ ...subject });
    const subjectKey = key(subject);
    let held = conversations.get(subjectKey);
    if (!held) {
      held = new Map(); conversations.set(subjectKey, held);
    }
    const rows = held;
    const heads = () => [...rows.values()].map(({ state: _state, ...head }) => head);
    return {
      listConversations: () => io(() => Promise.resolve(heads())),
      readConversation: (id) => io(() => Promise.resolve(rows.get(id) ?? null)),
      keepConversation: (id, title, state) => io(() => {
        rows.set(id, { id, title, state, updatedAt: '2026-11-17T00:00:00.000Z' });
        return Promise.resolve({ ok: true, conversations: heads() });
      }),
      removeConversation: (id) => io(() => {
        rows.delete(id); return Promise.resolve(heads());
      }),
      takeTask: () => io(() => {
        // One atomic fixture operation, standing for a compare-and-consume transaction.
        const task = tasks.get(subjectKey) ?? null;
        tasks.delete(subjectKey);
        return Promise.resolve(task);
      }),
    };
  };
  return { repository, subjects, leaveTask: (subject: { projectId: string; personId: string }, task: IPersonalWaitingTask) => tasks.set(key(subject), task) };
}

/** Actual ES256 Root and fresh global interactive(), with no project-membership requirement. */
async function world() {
  const registry = new MemoryRegistry();
  const alice = await registry.signIn({ issuer: 'oidc', subject: 'alice', login: 'Alice' });
  const bob = await registry.signIn({ issuer: 'oidc', subject: 'bob', login: 'Bob' });
  await registry.setProjectLimit(alice, 10);
  const created = await registry.create({ subdomain: 'personal-memory', owner: alice, status: 'active' });
  if (!created.ok) throw new Error(created.message);
  const projectId = created.project.id;
  const policy = new AccessPassPolicy({ issuer: 'https://root.test', audience: 'mosetta:personal-memory' });
  const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'personal-memory' }] }, 'personal-memory');
  const sessions = new MemoryIdentitySessions();
  const manager = new IdentitySessionManager(policy, keys, sessions);
  const verifier = new AccessPassVerifier(policy, keys);
  const identity = new CurrentIdentity(sessions, sessions);
  let projectReads = 0;
  const source = { read: async (personId: string, id: string) => {
    projectReads += 1;
    const state = await registry.roleState(id);
    if (!state) throw new IdentityError('FORBIDDEN');
    const may = new RolePolicy(id, state.roles, state.scopeIds, SITE_PERMISSIONS).expand(state.members.filter(({ userId }) => userId === personId).map(({ roleId }) => ({ roleId })));
    return { projectId: id, accessRevision: state.revision, scopeIds: state.scopeIds, may, operations: SITE_PERMISSIONS,
      checkedAtMs: Date.now(), expiresAtMs: Date.now() + 10_000 };
  } };
  const current = new CurrentProjectAccess(sessions, sessions, source);
  const root = new IdentityService(keys, verifier, identity, current, manager, { person: (id) => registry.user({ id }) });
  const delegation = new IdentityDelegation(policy, keys, verifier, identity, current, source, sessions);
  let profileCalls = 0;
  let unavailable = false;
  const access = new IdentityRequestAccess(new IdentityClient(verifier, {
    current: (token, id, options) => root.current(token, id, options),
    profile: (token) => {
      profileCalls += 1; return unavailable ? Promise.reject(new Error('Root status unavailable')) : root.profile(token);
    },
  }));
  const issue = (person: IPerson, kind: 'session' | 'program' = 'session') => manager.open({ personId: person.id, kind, label: 'Personal memory test',
    ...(kind === 'program' ? { grant: { id: crypto.randomUUID(), ceiling: SITE_PERMISSIONS.map(({ name, target }) => ({ projectId, permission: name, scopeId: target === 'resource' ? 'common' : '*' })) } } : {}) });
  const selected = (token: string) => {
    const request = new Request('https://project.test', { headers: { authorization: 'Bearer ' + token } });
    return { request, interactive: () => access.interactive(request), identity: () => access.identity(request), cached: () => access.cachedIdentity(request) };
  };
  const releases = await release();
  let currentReleases = releases.releases;
  const repositories = memoryRepositories();
  const bound = async (token: string, overrides: Partial<IPersonalMemoryPorts> = {}, changeBinding: Partial<IPersonalMemoryBinding> = {}) => {
    const proof = await verifier.verify(token);
    const chosen = selected(token);
    const binding: IPersonalMemoryBinding = { projectId, personId: proof.personId, sessionId: proof.sessionId, tokenId: proof.tokenId,
      expiresAtMs: proof.expiresAt * 1000, admission: releases.releases.admit(releases.target, releases.located.url), ...changeBinding };
    return new PersonalMemoryExecutor(binding, { session: chosen.interactive, releases: () => currentReleases, repository: repositories.repository, ...overrides });
  };
  return { registry, alice, bob, projectId, root, sessions, issue, delegation, verifier, selected, bound, repositories, releases,
    profileCalls: () => profileCalls, projectReads: () => projectReads, outage: () => {
      unavailable = true;
    },
    revokeReleases: () => {
      currentReleases = new PersonalMemoryReleases([]);
    } };
}

describe('Root-owned personal memory release policy', () => {
  it('admits the exact host pin using an actual StoreResolver URL, including only its correct SRI cachebuster', async () => {
    const f = await release();
    const admitted = f.releases.admit(f.target, f.located.url);
    expect(admitted).toMatchObject({ moduleId: MODULE, sourceUrl: f.located.url, mode: 'release' });
    expect(f.releases.admit(f.target, SOURCE).mode).toBe('release');
    const changed = { ...f.target, source: { ...f.target.source } };
    const held = f.releases.admit(changed, f.located.url);
    changed.source.path = 'foreign@0.0.84/memory/memory.server.mjs';
    expect(held.source.path).toBe(PATH);
    expect(() => f.releases.require(held)).not.toThrow();
  });

  it('refuses identical bytes under a foreign provider, namespace, source URL, path or endpoint', async () => {
    const f = await release();
    const attempts: { target: IExecutionTarget; url: string }[] = [
      { target: { ...f.target, moduleId: MODULE.replace('@mosetta/editor', 'forged') }, url: f.located.url },
      { target: { ...f.target, source: { ...f.target.source, provider: 'foreign' } }, url: f.located.url },
      { target: { ...f.target, source: { ...f.target.source, path: 'foreign@0.0.84/memory/memory.server.mjs' } }, url: f.located.url },
      { target: f.target, url: f.located.url.replace('trusted.test', 'foreign.test') },
      { target: { ...f.target, source: { ...f.target.source, store: 'content-private' } }, url: f.located.url },
      { target: { ...f.target, endpoint: { address: '/custom', pattern: '/custom', params: {}, handler: 'memory', settings: {} } }, url: f.located.url },
    ];
    for (const attempt of attempts) expect(() => f.releases.admit(attempt.target, attempt.url)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
  });

  it('does not strip arbitrary query words, duplicate or incorrect cachebusters, and requires the pinned source SRI', async () => {
    const f = await release();
    for (const url of [SOURCE + '?v=wrong', f.located.url + '&v=extra', f.located.url + '&other=word', f.located.url + '#fragment']) {
      expect(() => f.releases.admit(f.target, url)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
    }
    expect(() => f.releases.admit({ ...f.target, source: { ...f.target.source, integrity: undefined } }, SOURCE)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
    expect(() => f.releases.admit({ ...f.target, source: { ...f.target.source, integrity: 'sha256-' + 'A'.repeat(43) + '=' } }, SOURCE)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
  });

  it('allows development only through an explicit trusted policy, with the same pinned coordinates; localhost alone grants nothing', async () => {
    const f = await release();
    const localPin = { ...f.pin, sourceUrl: SOURCE.replace('https://trusted.test', 'http://localhost:3217') };
    const noSri = { ...f.target, source: { ...f.target.source, integrity: undefined } };
    expect(() => new PersonalMemoryReleases([localPin]).admit(noSri, localPin.sourceUrl)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
    expect(() => new PersonalMemoryReleases([localPin]).admit(f.target, localPin.sourceUrl)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
    const dev = new PersonalMemoryReleases([localPin], { allows: (_target, url) => url === localPin.sourceUrl });
    expect(dev.admit(noSri, localPin.sourceUrl).mode).toBe('development');
    expect(() => dev.admit(noSri, localPin.sourceUrl.replace('localhost', 'foreign.test'))).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
    expect(() => dev.admit({ ...noSri, moduleId: 'foreign-memory' }, localPin.sourceUrl)).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
  });
});

describe('Root-bound personal memory execution', () => {
  it('uses fresh global interactive identity for a session with empty project may, independent of membership/Common', async () => {
    const f = await world();
    const issued = await f.issue(f.bob);
    expect((await f.root.current(issued.accessToken, f.projectId)).may).toEqual([]);
    const before = f.projectReads();
    const executor = await f.bound(issued.accessToken);
    expect(await executor.listConversations()).toEqual([]);
    expect(await executor.keepConversation(ID, 'Bob', { items: ['private'], history: [] })).toMatchObject({ ok: true });
    expect(await executor.readConversation(ID)).toMatchObject({ title: 'Bob', state: { items: ['private'] } });
    expect(f.projectReads()).toBe(before);
    expect(f.profileCalls()).toBe(6);
    expect(f.repositories.subjects).toEqual(Array.from({ length: 3 }, () => ({ projectId: f.projectId, personId: f.bob.id })));
  });

  it('isolates two signed selves and project namespaces even with an identical conversation id and claimed person data in state', async () => {
    const f = await world();
    const alice = await f.bound((await f.issue(f.alice)).accessToken);
    const bobToken = (await f.issue(f.bob)).accessToken;
    const bob = await f.bound(bobToken);
    await alice.keepConversation(ID, 'Alice', { items: ['Alice private'], history: [] });
    expect(await bob.readConversation(ID)).toBeNull();
    const claimed = { items: ['Bob private'], history: [], personId: f.alice.id, folder: 'conversations/' + f.alice.id, role: 'Owner' };
    await bob.keepConversation(ID, 'Bob', claimed);
    expect(await alice.readConversation(ID)).toMatchObject({ title: 'Alice', state: { items: ['Alice private'] } });
    expect(await bob.removeConversation(ID)).toEqual([]);
    expect(await alice.listConversations()).toMatchObject([{ id: ID, title: 'Alice' }]);
    const otherProject = await f.bound(bobToken, {}, { projectId: 'another-host-project' });
    expect(await otherProject.listConversations()).toEqual([]);
  });

  it.each(['program', 'delegated'])('refuses a real signed %s owner capability rather than treating project authority as an interactive session', async (kind) => {
    const f = await world();
    const original = await f.issue(f.alice, kind === 'program' ? 'program' : 'session');
    const token = kind === 'program' ? original.accessToken
      : (await f.delegation.issue(original.accessToken, { via: 'tile:' + MODULE, projects: [{ projectId: f.projectId }] })).accessToken;
    expect((await f.root.current(token, f.projectId)).may).toEqual(expect.arrayContaining([{ projectId: f.projectId, permission: 'code.edit', scopeId: '*' }]));
    const executor = await f.bound(token);
    await expect(executor.listConversations()).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    // The executor also fails closed if a miswired trusted port returns fresh identity() instead of interactive().
    const wrongPort = await f.bound(token, { session: f.selected(token).identity });
    await expect(wrongPort.takeTask()).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(f.repositories.subjects).toEqual([]);
  });

  it('does not reuse cached WHO after session-family revocation or Root status outage', async () => {
    const f = await world();
    const issued = await f.issue(f.bob);
    const selected = f.selected(issued.accessToken);
    expect((await selected.cached())?.proof.kind).toBe('session');
    const executor = await f.bound(issued.accessToken, { session: selected.interactive });
    expect(await executor.listConversations()).toEqual([]);
    await f.sessions.revoke(issued.sessionId, f.bob.id, Math.floor(Date.now() / 1000));
    await expect(executor.listConversations()).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
    expect(f.repositories.subjects).toHaveLength(1);
    expect(f.profileCalls()).toBe(4);
    const live = await f.issue(f.bob);
    const next = await f.bound(live.accessToken);
    expect(await next.listConversations()).toEqual([]);
    f.outage();
    await expect(next.listConversations()).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE', status: 503 });
    expect(f.repositories.subjects).toHaveLength(2);
  });

  it('requires the exact bound person, original session/token and original expiration, with no anonymous fallback', async () => {
    const f = await world();
    const issued = await f.issue(f.bob);
    const selected = f.selected(issued.accessToken);
    const metadata = await selected.interactive();
    if (!metadata) throw new Error('Missing real session identity');
    for (const change of [{ personId: f.alice.id }, { sessionId: 'another-session' }, { tokenId: 'another-token' }, { expiresAtMs: metadata.proof.expiresAt * 1000 + 1000 }]) {
      await expect((await f.bound(issued.accessToken, {}, change)).takeTask()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    const wrongProfile = await f.bound(issued.accessToken, { session: () => Promise.resolve({ ...metadata, person: { ...metadata.person, id: f.alice.id } }) });
    await expect(wrongProfile.takeTask()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const anonymous = await f.bound(issued.accessToken, { session: () => Promise.resolve(null) });
    await expect(anonymous.takeTask()).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect(f.repositories.subjects).toEqual([]);
  });

  it('rechecks release policy both before and after the awaited fresh identity call', async () => {
    const f = await world();
    const issued = await f.issue(f.bob);
    const selected = f.selected(issued.accessToken);
    const during = await f.bound(issued.accessToken, { session: async () => {
      const found = await selected.interactive(); f.revokeReleases(); return found;
    } });
    await expect(during.listConversations()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const beforeCalls = f.profileCalls();
    await expect((await f.bound(issued.accessToken)).listConversations()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.profileCalls()).toBe(beforeCalls);
    expect(f.repositories.subjects).toEqual([]);
  });

  it('does not extend the private binding deadline across an awaited identity check', async () => {
    const f = await world();
    const issued = await f.issue(f.bob);
    const selected = f.selected(issued.accessToken);
    const executor = await f.bound(issued.accessToken, { session: async () => {
      const found = await selected.interactive();
      vi.useFakeTimers();
      vi.setSystemTime(issued.expiresAt * 1000 + 1);
      return found;
    } });
    await expect(executor.listConversations()).rejects.toMatchObject({ code: 'INVALID_PASS', status: 401 });
    expect(f.repositories.subjects).toEqual([]);
  });

  it('validates domain input before identity/repository I/O and snapshots mutable conversation state', async () => {
    const f = await world();
    const issued = await f.issue(f.bob);
    let resume: ((identity: IIdentityPersonAccess | null) => void) | undefined;
    const selected = f.selected(issued.accessToken);
    let first = true;
    const executor = await f.bound(issued.accessToken, { session: () => {
      if (!first) return selected.interactive();
      first = false;
      return new Promise((resolve) => {
        resume = resolve;
      });
    } });
    expect(() => executor.readConversation('../alice/private')).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
    expect(() => executor.removeConversation('short')).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
    expect(() => executor.keepConversation(ID, 'x'.repeat(1001), { items: [], history: [] })).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
    expect(() => executor.keepConversation(ID, 'Oversized', { items: ['x'.repeat(4 * 1024 * 1024)], history: [] })).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
    const items: unknown[] = [];
    const cyclic: IPersonalConversationState = { items, history: [] };
    items.push(cyclic);
    expect(() => executor.keepConversation(ID, 'Cyclic', cyclic)).toThrowError(expect.objectContaining({ code: 'INVALID_REQUEST' }));
    expect(f.profileCalls()).toBe(0);
    expect(f.repositories.subjects).toEqual([]);
    const state = { items: ['original'], history: [] };
    const saved = executor.keepConversation(ID, 'Snapshot', state);
    state.items[0] = 'changed after call';
    if (!resume) throw new Error('Missing pending identity check');
    resume(await selected.interactive());
    await saved;
    const reader = await f.bound(issued.accessToken);
    expect((await reader.readConversation(ID))?.state.items).toEqual(['original']);
  });

  it.each(['revoke', 'expiry', 'outage', 'release'])('reauthorizes after a slow preparation before commit: %s', async (change) => {
    const f = await world();
    const issued = await f.issue(f.bob);
    let reads = 0;
    let commits = 0;
    const executor = await f.bound(issued.accessToken, { repository: (subject, io) => ({
      ...f.repositories.repository(subject, io),
      keepConversation: async () => {
        await io(() => {
          reads += 1; return Promise.resolve([]);
        });
        // A storage preparation/lookup may complete after the earlier domain authorization.
        await Promise.resolve();
        if (change === 'revoke') await f.sessions.revoke(issued.sessionId, f.bob.id, Math.floor(Date.now() / 1000));
        if (change === 'outage') f.outage();
        if (change === 'release') f.revokeReleases();
        if (change === 'expiry') {
          vi.useFakeTimers(); vi.setSystemTime(issued.expiresAt * 1000 + 1);
        }
        return io(() => {
          commits += 1; return Promise.resolve({ ok: true, conversations: [] });
        });
      },
    }) });
    await expect(executor.keepConversation(ID, 'Private', { items: [], history: [] }))
      .rejects.toMatchObject({ status: change === 'outage' ? 503 : change === 'release' ? 403 : 401 });
    expect(reads).toBe(1);
    expect(commits).toBe(0);
  });

  it('launches each protected read and commit through a fresh same-credential check', async () => {
    const f = await world();
    const issued = await f.issue(f.bob);
    const before = f.profileCalls();
    let commits = 0;
    const executor = await f.bound(issued.accessToken, { repository: (subject, io) => ({
      ...f.repositories.repository(subject, io),
      keepConversation: async () => {
        await io(() => Promise.resolve([]));
        return io(() => {
          commits += 1; return Promise.resolve({ ok: true, conversations: [] });
        });
      },
    }) });
    expect(await executor.keepConversation(ID, 'Private', { items: [], history: [] })).toMatchObject({ ok: true });
    expect(f.profileCalls() - before).toBe(3);
    expect(commits).toBe(1);
  });

  it('consumes a waiting task atomically for only its bound self under concurrent calls', async () => {
    const f = await world();
    const alice = await f.bound((await f.issue(f.alice)).accessToken);
    const bob = await f.bound((await f.issue(f.bob)).accessToken);
    const task = { task: 'Alice private task', from: 'cabinet' };
    f.repositories.leaveTask({ projectId: f.projectId, personId: f.alice.id }, task);
    expect(await bob.takeTask()).toBeNull();
    const taken = await Promise.all([alice.takeTask(), alice.takeTask()]);
    expect(taken).toHaveLength(2);
    expect(taken).toEqual(expect.arrayContaining([task, null]));
    expect(await alice.takeTask()).toBeNull();
  });
});
