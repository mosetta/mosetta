import { IdentityError } from '@mosetta/identity';
import type { AccessPassVerifier, CurrentProjectAccess, IAccessProof, IProjectMutationAccess } from '@mosetta/identity';
import { NOTES_MAX } from '@mosetta/content';
import { PROJECT_MEMORY_KINDS } from '@mosetta/tenancy';
import type {
  IProjectMemoryStored,
  IProjectMemoryWrite,
  IResourceAuthorityChallenge,
  IResourceOwnership,
  ISqlDatabase,
  SqlProjectMemoryPrimary,
  SqlProjectMemoryRepository,
  TProjectMemoryIoGuard,
} from '@mosetta/tenancy';
import { describe, expect, it, vi } from 'vitest';
import {
  ProjectMemoryAuthority,
  ProjectMemoryScopeDenied,
} from '../src/authorities/projectMemory/projectMemoryAuthority';
import type { IProjectMemoryCheck, IProjectMemorySource } from '../src/authorities/projectMemory/projectMemoryAuthority';
import {
  MemoryConflict,
  createMemoryEntry,
  deleteMemoryEntry,
  loadMemoryTarget,
  memoryConflictResult,
  memoryInvalidResult,
  moveMemoryEntry,
  projectMemoryTargetOf,
  saveMemoryEntry,
} from '../src/authorities/projectMemory/projectMemoryMutations';
import type { IMemoryMutationServices } from '../src/authorities/projectMemory/projectMemoryMutations';
import { RootProjectMemory } from '../src/authorities/projectMemory/projectMemory';
import { RootProjectMemoryController } from '../src/authorities/projectMemory/projectMemoryController';
import {
  portableProjectMemoryController,
  portableProjectMemoryForPlatformInitialization,
} from '../src/authorities/projectMemory/projectMemoryRuntime';
import type { IPortableProjectMemoryRuntime } from '../src/authorities/projectMemory/projectMemoryRuntime';
import { createPlatformInternalHttp } from '../src/wiring/platformWiringInternal';
import { INTERNAL_SECRET_HEADER } from '../src/internal/internalAuth';
import type { IProjectMemory } from '@mosetta/content';

const PROJECT_ID = 'proj-mem-1';
const PERSON_ID = 'person-1';
const SCOPE_A = 'scope-a';
const SCOPE_B = 'scope-b';

const HEX64_A = 'a'.repeat(64);
const HEX64_B = 'b'.repeat(64);
const HEX64_C = 'c'.repeat(64);

function makeProof(overrides: Partial<IAccessProof> = {}): IAccessProof {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    issuer: 'https://auth.mosetta.test',
    audience: 'mosetta',
    kind: 'session',
    personId: PERSON_ID,
    sessionId: 'sess-1',
    tokenId: 'tok-id-1',
    via: ['github'],
    issuedAt: nowSec - 60,
    expiresAt: nowSec + 3600,
    ...overrides,
  };
}

function makeAccess(
  permissions: readonly string[] = ['content.read', 'content.edit', 'content.delete', 'resource.move'],
  overrides: Partial<IProjectMutationAccess> = {},
): IProjectMutationAccess {
  const nowMs = Date.now();
  const base: IProjectMutationAccess = {
    catalogue: {
      sourceKey: HEX64_A,
      sourceGeneration: 1,
      revision: 1,
      hash: HEX64_B,
    },
    operations: [],
    sourceExpiresAtMs: nowMs + 60_000,
    current: {
      projectId: PROJECT_ID,
      personId: PERSON_ID,
      accessRevision: 3,
      checkedAtMs: nowMs,
      expiresAtMs: nowMs + 60_000,
      cacheable: true,
      scopeIds: [SCOPE_A, SCOPE_B],
      may: [
        ...permissions.map((permission) => ({ projectId: PROJECT_ID, permission, scopeId: SCOPE_A })),
        ...permissions.map((permission) => ({ projectId: PROJECT_ID, permission, scopeId: SCOPE_B })),
      ],
    },
    ...overrides,
  };
  return base;
}

function makeSource(slot: 'content' | 'platform' = 'content', checkImpl?: () => Promise<void>): IProjectMemorySource {
  return {
    slot,
    seal: {
      deploymentId: 'dep-1',
      revision: 1,
      pinId: HEX64_C,
    },
    check: checkImpl ?? (async () => {}),
  };
}

async function bindAuthority(options: {
  proof?: IAccessProof;
  access?: IProjectMutationAccess;
  verifyImpl?: (token: string) => Promise<IAccessProof>;
  readForMutationImpl?: (proof: IAccessProof, projectId: string) => Promise<IProjectMutationAccess>;
  source?: IProjectMemorySource;
} = {}): Promise<ProjectMemoryAuthority> {
  const proof = options.proof ?? makeProof();
  const access = options.access ?? makeAccess();
  const verifier = {
    verify: options.verifyImpl ?? (() => Promise.resolve(proof)),
  } as unknown as AccessPassVerifier;
  const current: Pick<CurrentProjectAccess, 'readForMutation'> = {
    readForMutation: options.readForMutationImpl ?? (() => Promise.resolve(access)),
  };
  return ProjectMemoryAuthority.bind(PROJECT_ID, 'tok-1', verifier, current, options.source ?? makeSource());
}

function makeOwnership(overrides: Partial<IResourceOwnership> = {}): IResourceOwnership {
  return {
    projectId: PROJECT_ID,
    resourceId: 'res-1',
    incarnation: 'inc-1',
    accessVersion: 1,
    kind: PROJECT_MEMORY_KINDS.notes,
    lookupKey: 'notes/main',
    scopeId: SCOPE_A,
    state: 'live',
    ...overrides,
  };
}

interface IFakeMemoryBackend {
  ownerships: Map<string, IResourceOwnership>;
  docs: Map<string, IProjectMemoryStored>;
  confirmResult: boolean;
  createDirectResult: boolean;
  moveDirectResult: { ok: true; accessVersion: number } | { ok: false };
  deleteDirectResult: boolean;
  primary: SqlProjectMemoryPrimary;
  repository: SqlProjectMemoryRepository;
}

function makeFakeBackend(): IFakeMemoryBackend {
  const ownerships = new Map<string, IResourceOwnership>();
  const docs = new Map<string, IProjectMemoryStored>();
  const state: IFakeMemoryBackend = {
    ownerships,
    docs,
    confirmResult: true,
    createDirectResult: true,
    moveDirectResult: { ok: true, accessVersion: 2 },
    deleteDirectResult: true,
    primary: null as unknown as SqlProjectMemoryPrimary,
    repository: null as unknown as SqlProjectMemoryRepository,
  };

  state.primary = {
    read: (projectId: string, resourceId: string) => Promise.resolve().then(() => {
      const found = ownerships.get(resourceId);
      return found && found.projectId === projectId ? found : null;
    }),
    lookup: (projectId: string, kind: string, lookupKey: string) => Promise.resolve().then(() => {
      for (const one of ownerships.values()) {
        if (one.projectId === projectId && one.kind === kind && one.lookupKey === lookupKey && one.state === 'live') {
          return one;
        }
      }
      return null;
    }),
    list: (projectId: string, kind: string) => Promise.resolve().then(() => {
      return [...ownerships.values()].filter((o) => o.projectId === projectId && o.kind === kind && o.state === 'live');
    }),
    confirm: () => Promise.resolve(state.confirmResult),
    createDirect: (input: {
      projectId: string;
      resourceId: string;
      incarnation: string;
      kind: string;
      lookupKey: string;
      scopeId: string;
    }) => Promise.resolve().then(() => {
      if (!state.createDirectResult) return false;
      ownerships.set(input.resourceId, {
        projectId: input.projectId,
        resourceId: input.resourceId,
        incarnation: input.incarnation,
        accessVersion: 1,
        kind: input.kind,
        lookupKey: input.lookupKey,
        scopeId: input.scopeId,
        state: 'live',
      });
      return true;
    }),
    moveDirect: (saved: IResourceOwnership, scopeId: string) => Promise.resolve().then(() => {
      if (!state.moveDirectResult.ok) return { ok: false };
      ownerships.set(saved.resourceId, { ...saved, scopeId, accessVersion: state.moveDirectResult.accessVersion });
      return state.moveDirectResult;
    }),
    deleteDirect: (saved: IResourceOwnership) => Promise.resolve().then(() => {
      if (!state.deleteDirectResult) return false;
      ownerships.set(saved.resourceId, { ...saved, state: 'deleted', accessVersion: saved.accessVersion + 1 });
      return true;
    }),
  } as unknown as SqlProjectMemoryPrimary;

  state.repository = {
    read: async (resourceId: string, incarnation: string, kind: string, guard: TProjectMemoryIoGuard) => {
      const lease = await guard();
      lease.checkpoint();
      return docs.get(`${resourceId}:${incarnation}:${kind}`) ?? null;
    },
    apply: async (input: IProjectMemoryWrite, guard: TProjectMemoryIoGuard) => {
      const lease = await guard();
      lease.checkpoint();
      const key = `${input.resourceId}:${input.incarnation}:${input.kind}`;
      if (input.action === 'delete') {
        docs.delete(key);
        return input.expectedRev;
      }
      const nextRev = input.expectedRev + 1;
      docs.set(key, { rev: nextRev, payload: input.payload });
      return nextRev;
    },
  } as unknown as SqlProjectMemoryRepository;

  return state;
}

function makeFakeSqlDbForPrimary(backend: IFakeMemoryBackend): ISqlDatabase {
  const makeStmt = (sql: string, bound: unknown[] = []) => ({
    bind: (...params: unknown[]) => makeStmt(sql, params),
    first: async <T>(): Promise<T | null> => {
      if (sql.includes('SELECT 1 AS allowed')) {
        return (backend.confirmResult ? { allowed: 1 } : null) as T | null;
      }
      if (sql.includes('FROM resource_ownership') && sql.includes('resource_id = ?')) {
        const [projectId, resourceId] = bound as [string, string];
        const found = await backend.primary.read(projectId, resourceId);
        if (!found) return null;
        return {
          project_id: found.projectId,
          resource_id: found.resourceId,
          incarnation: found.incarnation,
          access_version: found.accessVersion,
          kind: found.kind,
          lookup_key: found.lookupKey,
          scope_id: found.scopeId,
          state: found.state,
        } as T;
      }
      if (sql.includes('FROM resource_ownership') && sql.includes('lookup_key = ?')) {
        const [projectId, kind, lookupKey] = bound as [string, string, string];
        const found = await backend.primary.lookup(projectId, kind, lookupKey);
        if (!found) return null;
        return {
          project_id: found.projectId,
          resource_id: found.resourceId,
          incarnation: found.incarnation,
          access_version: found.accessVersion,
          kind: found.kind,
          lookup_key: found.lookupKey,
          scope_id: found.scopeId,
          state: found.state,
        } as T;
      }
      return null;
    },
    all: async <T>(): Promise<{ results: T[] }> => {
      if (sql.includes('SELECT r.resource_id') && sql.includes('json_each(i.intent)')) {
        const items = JSON.parse(bound[1] as string) as IResourceOwnership[];
        const allowed: T[] = [];
        for (const item of items) {
          if (await backend.primary.confirm(item, {} as IProjectMemoryCheck)) {
            allowed.push({ resource_id: item.resourceId } as T);
          }
        }
        return { results: allowed };
      }
      if (sql.includes('SELECT * FROM resource_ownership') && sql.includes('json_each(?)')) {
        const [projectId, kindsJson] = bound as [string, string];
        const kinds = JSON.parse(kindsJson) as string[];
        const rows: T[] = [];
        for (const kind of kinds) {
          for (const found of await backend.primary.list(projectId, kind)) {
            rows.push({
              project_id: found.projectId,
              resource_id: found.resourceId,
              incarnation: found.incarnation,
              access_version: found.accessVersion,
              kind: found.kind,
              lookup_key: found.lookupKey,
              scope_id: found.scopeId,
              state: found.state,
            } as T);
          }
        }
        return { results: rows };
      }
      if (sql.includes('SELECT * FROM resource_ownership') && sql.includes('kind = ?')) {
        const [projectId, kind] = bound as [string, string];
        const items = await backend.primary.list(projectId, kind);
        return {
          results: items.map((found) => ({
            project_id: found.projectId,
            resource_id: found.resourceId,
            incarnation: found.incarnation,
            access_version: found.accessVersion,
            kind: found.kind,
            lookup_key: found.lookupKey,
            scope_id: found.scopeId,
            state: found.state,
          }) as T),
        };
      }
      if (sql.includes('SELECT resource_id FROM resource_ownership')) {
        const [projectId, kind] = bound as [string, string];
        const items = await backend.primary.list(projectId, kind);
        return { results: items.map((i) => ({ resource_id: i.resourceId }) as T) };
      }
      return { results: [] };
    },
    run: async () => {
      if (sql.includes('INSERT INTO resource_ownership')) {
        const input = JSON.parse(bound[1] as string) as {
          projectId: string;
          resourceId: string;
          incarnation: string;
          kind: string;
          lookupKey: string;
          scopeId: string;
        };
        const ok = await backend.primary.createDirect(input, {} as IProjectMemoryCheck);
        return { meta: { changes: ok ? 1 : 0 } };
      }
      if (sql.includes('UPDATE resource_ownership SET scope_id')) {
        const input = JSON.parse(bound[1] as string) as IResourceOwnership;
        const nextScopeId = bound[4] as string;
        const res = await backend.primary.moveDirect(input, nextScopeId, {} as IProjectMemoryCheck);
        return { meta: { changes: res.ok ? 1 : 0 } };
      }
      if (sql.includes('UPDATE resource_ownership SET state = \'deleted\'')) {
        const input = JSON.parse(bound[1] as string) as IResourceOwnership;
        const ok = await backend.primary.deleteDirect(input, {} as IProjectMemoryCheck);
        return { meta: { changes: ok ? 1 : 0 } };
      }
      return { meta: { changes: 0 } };
    },
  });
  return {
    prepare: (sql: string) => makeStmt(sql),
    batch: () => Promise.resolve([]),
  };
}

describe('ProjectMemoryAuthority', () => {
  it('binds, validates, checks scopes, reads, mayDelete, and settles mutations', async () => {
    const auth = await bindAuthority();
    expect(auth.personId).toBe(PERSON_ID);

    const lease = await auth.validate();
    lease.checkpoint();
    expect(lease.check.sourcePolicy.slot).toBe('content');

    const createLease = await auth.createScope(SCOPE_A);
    expect(createLease.deadlineMs).toBeGreaterThan(Date.now());

    const ownership = makeOwnership();
    const readLease = await auth.read(ownership, { confirm: () => Promise.resolve(true) });
    expect(readLease.check.accessRevision).toBe(3);

    expect(await auth.mayDelete(ownership)).toBe(true);
    expect(await auth.mayDelete(makeOwnership({ scopeId: null }))).toBe(false);

    const challenge: IResourceAuthorityChallenge = {
      ownership,
      intent: {
        projectId: PROJECT_ID,
        resourceId: ownership.resourceId,
        incarnation: ownership.incarnation,
        accessVersion: ownership.accessVersion,
        operationId: 'op-1',
        operation: 'save',
        payloadDigest: 'digest-1',
        recovery: { payload: JSON.stringify({ domain: 'project-memory', requireRead: true }) },
      },
    };
    const settled = await auth.settlement(challenge);
    expect(settled.sourcePolicy.slot).toBe('content');

    const moveChallenge: IResourceAuthorityChallenge = {
      ownership,
      intent: {
        ...challenge.intent,
        operationId: 'op-move',
        operation: 'move',
        move: { lookupKey: ownership.lookupKey, scopeId: SCOPE_B },
      },
    };
    const moveLease = await auth.mutation(moveChallenge);
    expect(moveLease.check.accessRevision).toBe(3);

    const delChallenge: IResourceAuthorityChallenge = {
      ownership,
      intent: {
        ...challenge.intent,
        operationId: 'op-del',
        operation: 'delete',
        recovery: { payload: '' },
      },
    };
    const delLease = await auth.mutation(delChallenge);
    expect(delLease.check.accessRevision).toBe(3);
  });

  it('enforces checkpoint expiry and non-cacheable decision deadlines', async () => {
    const expiredProof = makeProof({ expiresAt: Math.floor(Date.now() / 1000) - 10 });
    await expect(bindAuthority({ proof: expiredProof })).rejects.toMatchObject({ code: 'INVALID_PASS' });

    const expiredSource = makeAccess(undefined, { sourceExpiresAtMs: Date.now() - 10 });
    await expect(bindAuthority({ access: expiredSource })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    const expiredCacheable = makeAccess(undefined, {
      current: { ...makeAccess().current, cacheable: true, expiresAtMs: Date.now() - 10 },
    });
    await expect(bindAuthority({ access: expiredCacheable })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // Non-cacheable current with past expiresAtMs should still pass checkpoint
    const nonCacheable = makeAccess(undefined, {
      current: { ...makeAccess().current, cacheable: false, expiresAtMs: Date.now() - 10 },
    });
    const auth = await bindAuthority({ access: nonCacheable });
    const lease = await auth.validate();
    expect(lease.check.cacheable).toBe(false);
  });

  it('rejects mismatched ownership, changed proof, changed catalogue, denied permissions, and invalid intents', async () => {
    const auth = await bindAuthority({ access: makeAccess(['content.read']) });

    // Scope denied on createScope
    await expect(auth.createScope(SCOPE_A)).rejects.toBeInstanceOf(ProjectMemoryScopeDenied);
    expect(await auth.mayDelete(makeOwnership())).toBe(false);

    // Null scopeId on read
    await expect(auth.read(makeOwnership({ scopeId: null }), { confirm: () => Promise.resolve(true) })).rejects.toBeInstanceOf(ProjectMemoryScopeDenied);

    // Confirm false on read
    await expect(auth.read(makeOwnership(), { confirm: () => Promise.resolve(false) })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Wrong projectId / non-live ownership
    await expect(auth.read(makeOwnership({ projectId: 'other' }), { confirm: () => Promise.resolve(true) })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(auth.read(makeOwnership({ state: 'deleted' }), { confirm: () => Promise.resolve(true) })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Mismatched intent fields and missing move target
    const ownership = makeOwnership();
    await expect(auth.mutation({
      ownership,
      intent: {
        projectId: 'other',
        resourceId: ownership.resourceId,
        incarnation: ownership.incarnation,
        accessVersion: ownership.accessVersion,
        operationId: 'op',
        operation: 'save',
        payloadDigest: 'd',
        recovery: { payload: '{}' },
      },
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(auth.mutation({
      ownership,
      intent: {
        projectId: PROJECT_ID,
        resourceId: ownership.resourceId,
        incarnation: ownership.incarnation,
        accessVersion: ownership.accessVersion,
        operationId: 'op',
        operation: 'move',
        payloadDigest: 'd',
        recovery: { payload: '{}' },
      },
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Proof changes between bind and validate
    let verifyCalls = 0;
    const authChangedProof = await bindAuthority({
      verifyImpl: () => Promise.resolve().then(() => {
        verifyCalls += 1;
        return makeProof({ tokenId: `tok-${verifyCalls}` });
      }),
    });
    await expect(authChangedProof.validate()).rejects.toMatchObject({ code: 'INVALID_PASS' });

    // Catalogue changes between bind and validate
    let readCalls = 0;
    const authChangedCat = await bindAuthority({
      readForMutationImpl: () => Promise.resolve().then(() => {
        readCalls += 1;
        return makeAccess(undefined, {
          catalogue: { sourceKey: HEX64_A, sourceGeneration: 1, revision: readCalls, hash: HEX64_B },
        });
      }),
    });
    await expect(authChangedCat.validate()).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Non-IdentityError thrown by source.check wraps to IDENTITY_UNAVAILABLE and propagates from mayDelete
    let checkCount = 0;
    const authFlakySource = await bindAuthority({
      source: makeSource('platform', () => Promise.resolve().then(() => {
        checkCount += 1;
        if (checkCount > 2) throw new Error('network boom');
      })),
    });
    await expect(authFlakySource.mayDelete(ownership)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
  });
});

describe('projectMemoryMutations', () => {
  it('covers MemoryConflict, helpers, loadMemoryTarget, create, save, move, and delete branches', async () => {
    const err = new MemoryConflict();
    expect(err.status).toBe(409);
    expect(err.appErrorType).toBe('MEMORY_CONFLICT');
    expect(memoryConflictResult().code).toBe('CONFLICT');
    expect(memoryInvalidResult().code).toBe('INVALID_INPUT');

    const auth = await bindAuthority();
    const backend = makeFakeBackend();
    const services: IMemoryMutationServices = {
      authority: auth,
      primary: backend.primary,
      repository: backend.repository,
    };

    // loadMemoryTarget conflict when missing
    await expect(loadMemoryTarget(services, 'notes', { resourceId: 'missing', incarnation: 'i', accessVersion: 1 }))
      .rejects.toBeInstanceOf(MemoryConflict);

    // createMemoryEntry happy path (notes returns rev)
    const created = await createMemoryEntry(services, {
      kind: 'notes',
      lookupKey: 'notes/main',
      scopeId: SCOPE_A,
      command: { text: 'hello' },
      payload: () => ({ text: 'hello', at: '2026-01-01T00:00:00.000Z', by: 'alice' }),
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected ok');
    expect(created.rev).toBe(1);

    // createMemoryEntry conflict when lookupKey already exists
    const dup = await createMemoryEntry(services, {
      kind: 'notes',
      lookupKey: 'notes/main',
      scopeId: SCOPE_A,
      command: { text: 'hello' },
      payload: () => ({ text: 'hello', at: '2026-01-01T00:00:00.000Z', by: 'alice' }),
    });
    expect(dup).toEqual(memoryConflictResult());

    // createMemoryEntry when createDirect returns false without concurrent winner -> IDENTITY_UNAVAILABLE
    backend.createDirectResult = false;
    await expect(createMemoryEntry(services, {
      kind: 'journal',
      lookupKey: 'journal/j1',
      scopeId: SCOPE_A,
      command: { summary: 's' },
      payload: () => ({ summary: 's' }),
    })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // createMemoryEntry when createDirect returns false AND concurrent winner exists -> CONFLICT
    const origCreateDirect = backend.primary.createDirect;
    backend.primary.createDirect = (input) => Promise.resolve().then(() => {
      backend.ownerships.set('winner-id', {
        projectId: input.projectId,
        resourceId: 'winner-id',
        incarnation: 'winner-inc',
        accessVersion: 1,
        kind: input.kind,
        lookupKey: input.lookupKey,
        scopeId: input.scopeId,
        state: 'live',
      });
      return false;
    });
    const raceConflict = await createMemoryEntry(services, {
      kind: 'journal',
      lookupKey: 'journal/j-race',
      scopeId: SCOPE_A,
      command: { summary: 's' },
      payload: () => ({ summary: 's' }),
    });
    expect(raceConflict).toEqual(memoryConflictResult());
    backend.primary.createDirect = origCreateDirect;
    backend.createDirectResult = true;

    // saveMemoryEntry happy path
    const saved = await saveMemoryEntry(services, {
      kind: 'notes',
      target: created.target,
      command: { text: 'updated' },
      payload: (held) => ({ text: `updated:${held.rev}`, at: '2026-01-02T00:00:00.000Z', by: 'alice' }),
      requireRead: true,
    });
    expect(saved.ok).toBe(true);
    if (saved.ok) expect(saved.rev).toBe(2);

    // saveMemoryEntry conflict when payload throws MemoryConflict
    const saveConflict = await saveMemoryEntry(services, {
      kind: 'notes',
      target: created.target,
      command: {},
      payload: () => {
        throw new MemoryConflict(); 
      },
    });
    expect(saveConflict).toEqual(memoryConflictResult());

    // saveMemoryEntry confirm=false -> FORBIDDEN
    backend.confirmResult = false;
    await expect(saveMemoryEntry(services, {
      kind: 'notes',
      target: created.target,
      command: {},
      payload: () => ({}),
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    backend.confirmResult = true;

    // saveMemoryEntry when doc missing in repository -> IDENTITY_UNAVAILABLE
    const savedDocs = new Map(backend.docs);
    backend.docs.clear();
    await expect(saveMemoryEntry(services, {
      kind: 'notes',
      target: created.target,
      command: {},
      payload: () => ({}),
    })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    for (const [k, v] of savedDocs) backend.docs.set(k, v);

    // moveMemoryEntry happy path
    const moved = await moveMemoryEntry(services, {
      kind: 'notes',
      target: created.target,
      scopeId: SCOPE_B,
      command: { scopeId: SCOPE_B },
    });
    expect(moved.ok).toBe(true);
    if (!moved.ok) throw new Error('expected ok');
    expect(moved.target.accessVersion).toBe(2);

    // moveMemoryEntry when moveDirect fails and ownership unchanged -> IDENTITY_UNAVAILABLE
    backend.moveDirectResult = { ok: false };
    await expect(moveMemoryEntry(services, {
      kind: 'notes',
      target: moved.target,
      scopeId: SCOPE_A,
      command: { scopeId: SCOPE_A },
    })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // moveMemoryEntry when moveDirect fails and ownership changed concurrently -> CONFLICT
    const origMoveDirect = backend.primary.moveDirect;
    backend.primary.moveDirect = (own) => Promise.resolve().then(() => {
      backend.ownerships.set(own.resourceId, { ...own, accessVersion: own.accessVersion + 1 });
      return { ok: false };
    });
    const moveRace = await moveMemoryEntry(services, {
      kind: 'notes',
      target: moved.target,
      scopeId: SCOPE_A,
      command: { scopeId: SCOPE_A },
    });
    expect(moveRace).toEqual(memoryConflictResult());
    backend.primary.moveDirect = origMoveDirect;
    backend.moveDirectResult = { ok: true, accessVersion: 4 };

    // deleteMemoryEntry when deleteDirect fails and ownership unchanged -> IDENTITY_UNAVAILABLE
    const currentOwn = backend.ownerships.get(moved.target.resourceId)!;
    const currentTarget = projectMemoryTargetOf(currentOwn);
    backend.deleteDirectResult = false;
    await expect(deleteMemoryEntry(services, {
      kind: 'notes',
      target: currentTarget,
      command: {},
    })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });

    // deleteMemoryEntry when deleteDirect fails and ownership changed -> CONFLICT
    const origDeleteDirect = backend.primary.deleteDirect;
    backend.primary.deleteDirect = (own) => Promise.resolve().then(() => {
      backend.ownerships.set(own.resourceId, { ...own, accessVersion: own.accessVersion + 1 });
      return false;
    });
    const delRace = await deleteMemoryEntry(services, {
      kind: 'notes',
      target: currentTarget,
      command: {},
    });
    expect(delRace).toEqual(memoryConflictResult());
    backend.primary.deleteDirect = origDeleteDirect;
    backend.deleteDirectResult = true;

    // deleteMemoryEntry happy path (also exercises repo cleanup)
    const latestOwn = backend.ownerships.get(moved.target.resourceId)!;
    const deleted = await deleteMemoryEntry(services, {
      kind: 'notes',
      target: projectMemoryTargetOf(latestOwn),
      command: {},
    });
    expect(deleted.ok).toBe(true);
    if (deleted.ok) expect(deleted.target.accessVersion).toBe(latestOwn.accessVersion + 1);

    // deleteMemoryEntry when target already deleted -> CONFLICT
    const delAgain = await deleteMemoryEntry(services, {
      kind: 'notes',
      target: projectMemoryTargetOf(latestOwn),
      command: {},
    });
    expect(delAgain).toEqual(memoryConflictResult());
  });

  it('swallows repository cleanup errors after deleteDirect succeeds', async () => {
    const auth = await bindAuthority();
    const backend = makeFakeBackend();
    const services: IMemoryMutationServices = {
      authority: auth,
      primary: backend.primary,
      repository: backend.repository,
    };
    const created = await createMemoryEntry(services, {
      kind: 'journal',
      lookupKey: 'journal/cleanup-err',
      scopeId: SCOPE_A,
      command: {},
      payload: () => ({ summary: 'x' }),
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected ok');

    backend.repository.read = vi.fn().mockRejectedValue(new Error('disk offline'));
    const deleted = await deleteMemoryEntry(services, {
      kind: 'journal',
      target: created.target,
      command: {},
    });
    expect(deleted.ok).toBe(true);
  });
});

describe('RootProjectMemory', () => {
  it('rejects mismatched actor id in constructor', async () => {
    const auth = await bindAuthority();
    const backend = makeFakeBackend();
    expect(() => new RootProjectMemory({
      database: makeFakeSqlDbForPrimary(backend),
      repository: backend.repository,
      authority: auth,
      actor: { id: 'wrong-person', via: 'github', login: 'mallory' },
      repositories: () => Promise.resolve([]),
    })).toThrow(IdentityError);
  });

  it('handles full notes lifecycle including create, read, save, editNotes variants, move, and delete', async () => {
    const auth = await bindAuthority();
    const backend = makeFakeBackend();
    const memory = new RootProjectMemory({
      database: makeFakeSqlDbForPrimary(backend),
      repository: backend.repository,
      authority: auth,
      actor: { id: PERSON_ID, via: 'github', login: 'alice' },
      repositories: () => Promise.resolve([]),
    });

    // Empty readNotes
    expect(await memory.readNotes()).toEqual({ notes: null });

    // Invalid createNotes / saveNotes / editNotes / move / delete
    expect(await memory.createNotes({ scopeId: '', text: 'hi' })).toEqual(memoryInvalidResult());
    expect(await memory.saveNotes({ target: { resourceId: '', incarnation: '', accessVersion: 0 }, rev: 0, text: 'hi' })).toEqual(memoryInvalidResult());
    expect(await memory.editNotes({ target: { resourceId: '', incarnation: '', accessVersion: 0 } })).toEqual(memoryInvalidResult());
    expect(await memory.move({ kind: 'notes', target: { resourceId: '', incarnation: '', accessVersion: 0 }, scopeId: '' })).toEqual(memoryInvalidResult());
    expect(await memory.delete({ kind: 'notes', target: { resourceId: '', incarnation: '', accessVersion: 0 } })).toEqual(memoryInvalidResult());

    // Create notes
    const created = await memory.createNotes({ scopeId: SCOPE_A, text: '  Hello world  ' });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected ok');

    // Read notes
    const read1 = await memory.readNotes();
    expect(read1.notes?.text).toBe('Hello world');
    expect(read1.notes?.rev).toBe(1);
    expect(read1.notes?.by).toBe('alice');

    // Save notes with wrong rev -> CONFLICT
    const wrongRev = await memory.saveNotes({ target: created.target, rev: 99, text: 'nope' });
    expect(wrongRev).toEqual(memoryConflictResult());

    // Save notes with byAssistant=true
    const saved = await memory.saveNotes({ target: created.target, rev: 1, text: 'Alpha Beta Alpha', byAssistant: true });
    expect(saved.ok).toBe(true);
    const read2 = await memory.readNotes();
    expect(read2.notes?.by).toBe('alice (assistant)');
    expect(read2.notes?.rev).toBe(2);

    // editNotes invalid combinations (no ops, text without rev, text with append)
    expect(await memory.editNotes({ target: created.target })).toEqual(memoryInvalidResult());
    expect(await memory.editNotes({ target: created.target, text: 'full' })).toEqual(memoryInvalidResult());
    expect(await memory.editNotes({ target: created.target, rev: 2, text: 'full', append: 'more' })).toEqual(memoryInvalidResult());

    // editNotes rev mismatch -> CONFLICT
    expect(await memory.editNotes({ target: created.target, rev: 1, append: 'x' })).toEqual(memoryConflictResult());

    // editNotes ambiguous match ("Alpha" appears twice) -> CONFLICT
    expect(await memory.editNotes({ target: created.target, edits: [{ old: 'Alpha', new: 'Gamma' }] })).toEqual(memoryConflictResult());

    // editNotes missing match -> CONFLICT
    expect(await memory.editNotes({ target: created.target, edits: [{ old: 'Missing', new: 'Gamma' }] })).toEqual(memoryConflictResult());

    // editNotes valid edit + append
    const edited = await memory.editNotes({
      target: created.target,
      rev: 2,
      edits: [{ old: 'Beta', new: 'Delta' }],
      append: 'Line 2',
    });
    expect(edited.ok).toBe(true);
    expect((await memory.readNotes()).notes?.text).toBe('Alpha Delta Alpha\nLine 2');

    // editNotes full text replacement
    const replaced = await memory.editNotes({ target: created.target, rev: 3, text: 'Fresh' });
    expect(replaced.ok).toBe(true);
    expect((await memory.readNotes()).notes?.text).toBe('Fresh');

    // editNotes exceeding NOTES_MAX -> CONFLICT
    const tooBig = await memory.editNotes({ target: created.target, append: 'a'.repeat(NOTES_MAX) });
    expect(tooBig).toEqual(memoryConflictResult());

    // Move notes
    const moved = await memory.move({ kind: 'notes', target: created.target, scopeId: SCOPE_B });
    expect(moved.ok).toBe(true);
    if (!moved.ok) throw new Error('expected ok');

    // Delete notes
    const deleted = await memory.delete({ kind: 'notes', target: moved.target });
    expect(deleted.ok).toBe(true);
    expect(await memory.readNotes()).toEqual({ notes: null });
  });

  it('handles resources (web & github) and journal entries, including scope-denied filtering', async () => {
    const auth = await bindAuthority();
    const backend = makeFakeBackend();
    const memory = new RootProjectMemory({
      database: makeFakeSqlDbForPrimary(backend),
      repository: backend.repository,
      authority: auth,
      actor: { id: PERSON_ID, via: 'github', login: 'alice' },
      repositories: () => Promise.resolve([{ fullName: 'Mosetta/Demo', installationId: 42 }]),
    });

    // Invalid linkResource inputs
    expect(await memory.linkResource({ scopeId: '', link: { kind: 'web', url: 'https://example.com' } })).toEqual(memoryInvalidResult());
    expect(await memory.linkResource({ scopeId: SCOPE_A, link: { kind: 'web', url: 'ftp://example.com/a' } })).toEqual(memoryInvalidResult());
    expect(await memory.linkResource({ scopeId: SCOPE_A, link: { kind: 'web', url: 'https://user:pass@example.com/a' } })).toEqual(memoryInvalidResult());

    // Valid web resource (strips hash)
    const web = await memory.linkResource({ scopeId: SCOPE_A, link: { kind: 'web', url: 'https://example.com/docs#sec' } });
    expect(web.ok).toBe(true);

    // Valid github resource (case-insensitive match)
    const gh = await memory.linkResource({ scopeId: SCOPE_A, link: { kind: 'github', fullName: 'mosetta/demo', installationId: 42 } });
    expect(gh.ok).toBe(true);

    // Unowned github resource -> FORBIDDEN
    await expect(memory.linkResource({
      scopeId: SCOPE_A,
      link: { kind: 'github', fullName: 'other/repo', installationId: 99 },
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const listed = await memory.listResources();
    expect(listed.resources).toHaveLength(2);
    expect(listed.resources.some((r) => r.href === 'https://example.com/docs')).toBe(true);
    expect(listed.resources.some((r) => r.href === 'https://github.com/Mosetta/Demo' && r.removable)).toBe(true);

    // Unlink resource
    if (!web.ok) throw new Error('expected ok');
    const unlinked = await memory.unlinkResource({ target: web.target });
    expect(unlinked.ok).toBe(true);
    expect((await memory.listResources()).resources).toHaveLength(1);

    // Journal invalid + valid + readJournal with limit
    expect(await memory.addJournal({ scopeId: '', source: 'editor', action: 'edit', summary: '' })).toEqual(memoryInvalidResult());
    const j1 = await memory.addJournal({ scopeId: SCOPE_A, source: 'editor', action: 'edit', summary: 'First' });
    const j2 = await memory.addJournal({ scopeId: SCOPE_A, source: 'assistant', action: 'publish', summary: 'Second' });
    expect(j1.ok && j2.ok).toBe(true);

    const journal = await memory.readJournal({ limit: 1 });
    expect(journal.entries).toHaveLength(1);

    // Read-only authority without scope-b access filters out scope-b items and returns null for notes in scope-b
    const restrictedAuth = await bindAuthority({
      access: makeAccess(['content.read'], {
        current: {
          ...makeAccess().current,
          scopeIds: [SCOPE_A],
          may: [{ projectId: PROJECT_ID, permission: 'content.read', scopeId: SCOPE_A }],
        },
      }),
    });
    const restrictedMemory = new RootProjectMemory({
      database: makeFakeSqlDbForPrimary(backend),
      repository: backend.repository,
      authority: restrictedAuth,
      actor: { id: PERSON_ID, via: 'github', login: 'alice' },
      repositories: () => Promise.resolve([]),
    });
    // Put a notes entry in SCOPE_B directly
    backend.ownerships.set('notes-b', makeOwnership({ resourceId: 'notes-b', scopeId: SCOPE_B, kind: PROJECT_MEMORY_KINDS.notes, lookupKey: 'notes/main' }));
    expect(await restrictedMemory.readNotes()).toEqual({ notes: null });

    // Put a resource and journal in SCOPE_B; restrictedMemory silently skips them
    backend.ownerships.set('res-b', makeOwnership({ resourceId: 'res-b', scopeId: SCOPE_B, kind: PROJECT_MEMORY_KINDS.resource, lookupKey: 'resources/b' }));
    backend.ownerships.set('jour-b', makeOwnership({ resourceId: 'jour-b', scopeId: SCOPE_B, kind: PROJECT_MEMORY_KINDS.journal, lookupKey: 'journal/b' }));
    expect((await restrictedMemory.listResources()).resources).toHaveLength(1);
    expect((await restrictedMemory.readJournal({})).entries).toHaveLength(2);
  });
});

describe('RootProjectMemoryController and runtime guards', () => {
  const validJwt = 'aaa.bbb.ccc';
  const authHeader = { authorization: `Bearer ${validJwt}` };
  const target = { resourceId: 'r1', incarnation: 'i1', accessVersion: 1 };

  function makeStubMemory(): IProjectMemory {
    return {
      readHomeMemory: vi.fn().mockResolvedValue({ notes: null, resources: [], entries: [] }),
      readNotes: vi.fn().mockResolvedValue({ notes: null }),
      createNotes: vi.fn().mockResolvedValue({ ok: true, target, rev: 1 }),
      saveNotes: vi.fn().mockResolvedValue({ ok: true, target, rev: 2 }),
      editNotes: vi.fn().mockResolvedValue({ ok: true, target, rev: 3 }),
      listResources: vi.fn().mockResolvedValue({ resources: [] }),
      linkResource: vi.fn().mockResolvedValue({ ok: true, target }),
      unlinkResource: vi.fn().mockResolvedValue({ ok: true, target }),
      readJournal: vi.fn().mockResolvedValue({ entries: [] }),
      addJournal: vi.fn().mockResolvedValue({ ok: true, target }),
      move: vi.fn().mockResolvedValue({ ok: true, target }),
      delete: vi.fn().mockResolvedValue({ ok: true, target }),
    };
  }

  it('validates HTTP method, URL, auth header, body size, JSON, schema, and error mapping', async () => {
    const stub = makeStubMemory();
    const ctrl = new RootProjectMemoryController(PROJECT_ID, () => Promise.resolve(stub));

    expect((await ctrl.fetch(new Request('https://x.test/mem', { method: 'GET' }))).status).toBe(405);
    expect((await ctrl.fetch(new Request('https://x.test/mem?a=1', { method: 'POST', headers: authHeader }))).status).toBe(400);
    expect((await ctrl.fetch(new Request('https://x.test/mem', { method: 'POST' }))).status).toBe(401);
    expect((await ctrl.fetch(new Request('https://x.test/mem', {
      method: 'POST',
      headers: { authorization: `Bearer ${'a'.repeat(16_400)}.b.c` },
    }))).status).toBe(401);

    // Oversized body -> 413
    const bigBody = 'x'.repeat(65 * 1024);
    expect((await ctrl.fetch(new Request('https://x.test/mem', { method: 'POST', headers: authHeader, body: bigBody }))).status).toBe(413);

    // Invalid JSON -> 400
    expect((await ctrl.fetch(new Request('https://x.test/mem', { method: 'POST', headers: authHeader, body: '{bad' }))).status).toBe(400);

    // Schema invalid -> 400
    expect((await ctrl.fetch(new Request('https://x.test/mem', { method: 'POST', headers: authHeader, body: JSON.stringify({ action: 'unknown' }) }))).status).toBe(400);

    // IdentityError from open -> mapped status
    const ctrlForbidden = new RootProjectMemoryController(PROJECT_ID, () => Promise.resolve().then(() => {
      throw new IdentityError('FORBIDDEN'); 
    }));
    const forbRes = await ctrlForbidden.fetch(new Request('https://x.test/mem', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ action: 'readNotes', input: {} }),
    }));
    expect(forbRes.status).toBe(403);

    // Unexpected error -> 503 IDENTITY_UNAVAILABLE
    const ctrlBoom = new RootProjectMemoryController(PROJECT_ID, () => Promise.resolve().then(() => {
      throw new Error('boom'); 
    }));
    const boomRes = await ctrlBoom.fetch(new Request('https://x.test/mem', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ action: 'readNotes', input: {} }),
    }));
    expect(boomRes.status).toBe(503);
  });

  it('dispatches all 11 project memory commands', async () => {
    const stub = makeStubMemory();
    const ctrl = new RootProjectMemoryController(PROJECT_ID, () => Promise.resolve(stub));
    const commands = [
      { action: 'readNotes', input: {} },
      { action: 'createNotes', input: { scopeId: SCOPE_A, text: 'hi' } },
      { action: 'saveNotes', input: { target, text: 'hi', rev: 1 } },
      { action: 'editNotes', input: { target, append: 'more' } },
      { action: 'listResources', input: {} },
      { action: 'linkResource', input: { scopeId: SCOPE_A, link: { kind: 'web', url: 'https://example.com' } } },
      { action: 'unlinkResource', input: { target } },
      { action: 'readJournal', input: { limit: 10 } },
      { action: 'addJournal', input: { scopeId: SCOPE_A, source: 'editor', action: 'edit', summary: 'did it' } },
      { action: 'move', input: { kind: 'notes', target, scopeId: SCOPE_B } },
      { action: 'delete', input: { kind: 'notes', target } },
    ];
    for (const cmd of commands) {
      const res = await ctrl.fetch(new Request('https://x.test/mem', {
        method: 'POST',
        headers: authHeader,
        body: JSON.stringify(cmd),
      }));
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(stub.readNotes).toHaveBeenCalledOnce();
    expect(stub.delete).toHaveBeenCalledOnce();
  });

  it('enforces slot and pass-kind guards in portableProjectMemoryController and portableProjectMemoryForPlatformInitialization', async () => {
    const config = {
      database: {} as ISqlDatabase,
      verifier: { verify: () => Promise.resolve(makeProof({ kind: 'delegated' })) } as unknown as AccessPassVerifier,
      ttlMs: -1,
      providers: () => [],
      permissions: {} as IPortableProjectMemoryRuntime['permissions'],
      internalDatabase: () => null,
      sourcePolicy: { check: async () => {} } as unknown as IPortableProjectMemoryRuntime['sourcePolicy'],
    } as IPortableProjectMemoryRuntime;

    // Platform slot rejected by content controller
    const wrongSlotCtrl = portableProjectMemoryController(PROJECT_ID, config, {
      slot: 'platform',
      seal: { deploymentId: 'd1', revision: 1, pinId: HEX64_C },
    } as Parameters<typeof portableProjectMemoryController>[2]);
    const res1 = await wrongSlotCtrl.fetch(new Request('https://x.test/mem', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ action: 'readNotes', input: {} }),
    }));
    expect(res1.status).toBe(403);

    // Invalid ttlMs rejected by openProjectMemory
    const badTtlCtrl = portableProjectMemoryController(PROJECT_ID, config, {
      slot: 'content',
      seal: { deploymentId: 'd1', revision: 1, pinId: HEX64_C },
    } as Parameters<typeof portableProjectMemoryController>[2]);
    const res2 = await badTtlCtrl.fetch(new Request('https://x.test/mem', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ action: 'readNotes', input: {} }),
    }));
    expect(res2.status).toBe(500);

    // Delegated pass rejected by portableProjectMemoryForPlatformInitialization
    await expect(portableProjectMemoryForPlatformInitialization(PROJECT_ID, validJwt, config, {
      slot: 'platform',
      seal: { deploymentId: 'd1', revision: 1, pinId: HEX64_C },
    } as Parameters<typeof portableProjectMemoryForPlatformInitialization>[3])).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects linkResource URLs that expand past 2048 chars after percent-encoding without poisoning listResources/readHomeMemory', async () => {
    const authority = await bindAuthority();
    const backend = makeFakeBackend();
    const memory = new RootProjectMemory({
      database: makeFakeSqlDbForPrimary(backend),
      repository: backend.repository,
      authority,
      actor: { id: PERSON_ID, via: 'github', login: 'alice' },
      repositories: () => Promise.resolve([]),
    });

    // 400 Cyrillic chars = 420 raw chars (passes raw max(2048)), expands to 2420 chars after new URL() percent-encoding.
    const rawUrl = `https://example.com/${'я'.repeat(400)}`;
    expect(rawUrl.length).toBeLessThan(2048);
    expect(new URL(rawUrl).href.length).toBeGreaterThan(2048);

    const res = await memory.linkResource({ scopeId: SCOPE_A, link: { kind: 'web', url: rawUrl } });
    expect(res).toEqual(memoryInvalidResult());
    expect(backend.docs.size).toBe(0);
    await expect(memory.listResources()).resolves.toEqual({ resources: [] });
    await expect(memory.readHomeMemory({})).resolves.toEqual({ notes: null, resources: [], entries: [] });
  });

  it('returns structured JSON bodies on 400/401/405/413 so runInternalJsonCommand preserves status instead of mapping to 503', async () => {
    const stub = makeStubMemory();
    const ctrl = new RootProjectMemoryController(PROJECT_ID, () => Promise.resolve(stub));

    for (const [req, expectedStatus] of [
      [new Request('https://x.test/mem', { method: 'GET' }), 405],
      [new Request('https://x.test/mem?a=1', { method: 'POST', headers: authHeader }), 400],
      [new Request('https://x.test/mem', { method: 'POST' }), 401],
      [new Request('https://x.test/mem', { method: 'POST', headers: authHeader, body: 'x'.repeat(65 * 1024) }), 413],
      [new Request('https://x.test/mem', { method: 'POST', headers: authHeader, body: '{bad' }), 400],
      [new Request('https://x.test/mem', { method: 'POST', headers: authHeader, body: JSON.stringify({ action: 'unknown' }) }), 400],
    ] as const) {
      const res = await ctrl.fetch(req);
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toMatchObject({ error: { code: expect.any(String) } });
    }

    // Verify end-to-end through createPlatformInternalHttp -> runInternalJsonCommand (which calls await res.json()).
    const internalSecret = 'secret-test-value';
    const internalHttp = createPlatformInternalHttp({
      internalSecret,
      contentSourcePolicy: () => undefined,
      contentFor: () => ({ handle: () => Promise.resolve(new Response('{}')) }),
      siteIconFor: () => ({ handle: () => Promise.resolve(new Response('{}')) }),
      projectMemoryFor: () => ctrl,
      personalPlatformRuntime: () => null,
      personalMemoryFetch: () => Promise.resolve(new Response('{}')),
      controlAuthority: () => undefined,
      resourceReadConfig: () => ({} as never),
      previewConfig: () => ({} as never),
      previewReadConfig: () => ({} as never),
      contentFetch: () => fetch,
      bindMedia: () => Promise.resolve({} as never),
      serveMedia: () => Promise.resolve(new Response('{}')),
    });
    const source = { slot: 'content', seal: { deploymentId: 'd1', revision: 1, pinId: HEX64_C } };
    const unauth = await internalHttp.handle(new Request('https://platform.internal/internal/platform/project-memory/command', {
      method: 'POST',
      headers: { [INTERNAL_SECRET_HEADER]: internalSecret, 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: PROJECT_ID, originalPass: null, body: JSON.stringify({ action: 'readNotes', input: {} }), source }),
    }));
    expect(unauth?.status).toBe(200);
    expect(await unauth?.json()).toMatchObject({ status: 401, body: { error: { code: 'UNAUTHORIZED' } } });

    const badJson = await internalHttp.handle(new Request('https://platform.internal/internal/platform/project-memory/command', {
      method: 'POST',
      headers: { [INTERNAL_SECRET_HEADER]: internalSecret, 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: PROJECT_ID, originalPass: validJwt, body: '{bad-json', source }),
    }));
    expect(badJson?.status).toBe(200);
    expect(await badJson?.json()).toMatchObject({ status: 400, body: { error: { code: 'INVALID_REQUEST' } } });
  });

  it('maps concurrent CAS races during saveNotes/editNotes repository.apply() to CONFLICT instead of 503', async () => {
    const authority = await bindAuthority();
    const backend = makeFakeBackend();
    const ownership = makeOwnership();
    const docKey = `${ownership.resourceId}:${ownership.incarnation}:notes`;
    backend.ownerships.set(ownership.resourceId, ownership);
    backend.docs.set(docKey, { rev: 1, payload: { text: 'initial', at: '2026-01-01T00:00:00.000Z', by: 'alice' } });

    // Simulate a concurrent writer incrementing rev 1 -> 2 between repository.read() and repository.apply().
    let raceActive = true;
    const racingRepo = {
      read: (...args: Parameters<SqlProjectMemoryRepository['read']>) => backend.repository.read(...args),
      apply: async (input: IProjectMemoryWrite, guard: TProjectMemoryIoGuard) => {
        if (raceActive) {
          raceActive = false;
          backend.docs.set(docKey, { rev: 2, payload: { text: 'concurrent', at: '2026-01-01T00:00:01.000Z', by: 'bob' } });
          throw new Error('NOT NULL constraint failed: root_project_memory_assert.required');
        }
        return backend.repository.apply(input, guard);
      },
    } as unknown as SqlProjectMemoryRepository;

    const services: IMemoryMutationServices = { authority, primary: backend.primary, repository: racingRepo };
    const result = await saveMemoryEntry(services, {
      kind: 'notes',
      target: projectMemoryTargetOf(ownership),
      command: { text: 'v2', rev: 1 },
      payload: () => ({ text: 'v2', at: '2026-01-01T00:00:02.000Z', by: 'alice' }),
    });
    expect(result).toEqual(memoryConflictResult());

    // Genuine non-CAS DB failure (rev unchanged) still propagates 503 IDENTITY_UNAVAILABLE.
    const brokenRepo = {
      read: (...args: Parameters<SqlProjectMemoryRepository['read']>) => backend.repository.read(...args),
      apply: () => Promise.reject(new Error('SQLITE_BUSY: database is locked')),
    } as unknown as SqlProjectMemoryRepository;
    await expect(saveMemoryEntry({ authority, primary: backend.primary, repository: brokenRepo }, {
      kind: 'notes',
      target: projectMemoryTargetOf(ownership),
      command: { text: 'v3', rev: 2 },
      payload: () => ({ text: 'v3', at: '2026-01-01T00:00:03.000Z', by: 'alice' }),
    })).rejects.toMatchObject({ status: 503, code: 'IDENTITY_UNAVAILABLE' });
  });
});
