import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentProjectAccess, IdentitySessionManager, ProjectCataloguePolicy } from '../../identity/src/identity';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlRegistry } from '../../tenancy/src/sql';
import { SqlIdentitySessions } from '../../tenancy/src/identity/sqlSessions';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { SqlResourceOwnership } from '../../tenancy/src/resources/sqlOwnership';
import { SqlResourceReservations } from '../../tenancy/src/resources/sqlReservations';
import { SqlResourceExecution } from '../../tenancy/src/resources/sqlExecution';
import { ResourceReservationAuthority } from '../../tenancy/src/resources/authority';
import { MaterializedProjectAuthorization, FixedCredentialResourceAuthority } from '../../cloudflare/src/identity/resourceAuthority';
import { ProjectPermissionCatalogues } from '../../cloudflare/src/projectPermissions';
import type { IResourceMutationIntent } from '../../tenancy/src/resources/model';
import type { ISqlDatabase, ISqlStatement } from '../../tenancy/src/sql';
import type { IStoreConnector } from '../../stores/src/stores';

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    try {
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');
    } finally {
      db.close();
    }
  }
});
// An actual transactional SQLite adapter; first supports UPDATE RETURNING just like primary SQL.
function sqlOf(db: DatabaseSync): ISqlDatabase {
  const statement = (sql: string, values: unknown[] = []): ISqlStatement & { sync(): { meta: { changes: number } } } => ({
    bind: (...next) => statement(sql, next),
    first: <T>() => Promise.resolve((db.prepare(sql).get(...values as never[]) as T | undefined) ?? null),
    all: <T>() => Promise.resolve({ results: db.prepare(sql).all(...values as never[]) as T[] }),
    run: () => Promise.resolve({ meta: { changes: Number(db.prepare(sql).run(...values as never[]).changes) } }),
    sync: () => ({ meta: { changes: Number(db.prepare(sql).run(...values as never[]).changes) } }),
  });
  return { prepare: (sql) => statement(sql), batch: (statements) => {
    db.exec('BEGIN');
    try {
      const result = statements.map((one) => (one as ReturnType<typeof statement>).sync()); db.exec('COMMIT'); return Promise.resolve(result);
    } catch (error) {
      db.exec('ROLLBACK'); return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  } };
}
const digest = 'a'.repeat(64);
const intent = (fields: Partial<IResourceMutationIntent> = {}): IResourceMutationIntent => ({ operationId: crypto.randomUUID(), projectId: 'project', resourceId: 'resource',
  incarnation: 'incarnation', accessVersion: 1, operation: 'publish', payloadDigest: digest, recovery: { stagingRef: 'private-staging/object' }, ...fields });
async function fixture(ttl = 10_000, program = true) {
  const db = new DatabaseSync(':memory:'); databases.push(db); db.exec('PRAGMA foreign_keys = ON');
  for (const migration of REGISTRY_MIGRATIONS) db.exec(migration.sql);
  const sql = sqlOf(db); const registry = new SqlRegistry(sql);
  const person = await registry.signIn({ issuer: 'https://upstream.invalid', subject: 'verified-person', login: 'Display' });
  await registry.setProjectLimit(person, 1);
  const made = await registry.create({ subdomain: 'project', owner: person });
  if (!made.ok) throw new Error('project fixture');
  const projectId = made.project.id;
  db.prepare('UPDATE projects SET status = ? WHERE id = ?').run('active', projectId);
  const catalogue = new SqlProjectResourceCatalogues(sql);
  const sourceKey = 'c'.repeat(64);
  await catalogue.bindSource(projectId, (await catalogue.source(projectId)).sourceGeneration, sourceKey);
  await new SqlResourceOwnership(sql).seed([{ projectId, resourceId: 'resource', incarnation: 'incarnation', kind: 'page', lookupKey: 'pages/article', scopeId: 'common', accessVersion: 1 }]);
  const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'test' }] }, 'test');
  const policy = new AccessPassPolicy({ issuer: 'https://identity.invalid', audience: 'mosetta:fixture' });
  const sessions = new SqlIdentitySessions(sql);
  const tokens = await new IdentitySessionManager(policy, keys, sessions).open({ personId: person.id, kind: program ? 'program' : 'session', label: 'Fixture',
    ...(program ? { grant: { id: crypto.randomUUID(), ceiling: [{ projectId, permission: 'content.publish', scopeId: 'common' }] } } : {}) });
  let fetches = 0;
  let onFetch: (() => Promise<void>) | undefined;
  const providers: IStoreConnector[] = [{ name: 'code', source: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.invalid/' } }];
  const permissions = new ProjectPermissionCatalogues(async () => {
    fetches++; await onFetch?.(); return Response.json([]);
  });
  const source = new MaterializedProjectAuthorization(catalogue, registry, sourceKey, () => providers, permissions);
  const current = new CurrentProjectAccess(sessions, sessions, source, Date.now, ttl);
  const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()));
  const root = new FixedCredentialResourceAuthority(tokens.accessToken, verifier, current);
  const reservations = new SqlResourceReservations(sql, root.authority);
  const execution = new SqlResourceExecution(sql, root.authority);
  const command = (fields: Partial<IResourceMutationIntent> = {}) => intent({ projectId, ...fields });
  async function reserve(fields: Partial<IResourceMutationIntent> = {}) {
    const result = await reservations.reserve(command(fields));
    if (!result.ok) throw new Error('expected reservation');
    return result.mutation;
  }
  return { db, sql, registry, projectId, person, tokens, verifier, root, current, source, providers, permissions, catalogue, sourceKey, reservations, execution, command, reserve,
    fetches: () => fetches, onFetch: (hook: () => Promise<void>) => {
      onFetch = hook;
    } };
}

function lostReply(sql: ISqlDatabase, match: string, batch = false): ISqlDatabase {
  let failed = false;
  const wrap = (word: string, statement: ISqlStatement): ISqlStatement => ({ ...statement,
    bind: (...values) => wrap(word, statement.bind(...values)), run: async () => {
      const result = await statement.run();
      if (!batch && !failed && word.includes(match)) {
        failed = true; throw new Error('Lost committed SQL reply');
      }
      return result;
    } });
  return { prepare: (word) => wrap(word, sql.prepare(word)), batch: async (statements) => {
    const result = await sql.batch(statements);
    if (batch && !failed) {
      failed = true; throw new Error('Lost committed batch reply');
    }
    return result;
  } };
}

describe('coherent materialized mutation authority', () => {
  it('preserves the effective program ceiling and source deadline from one fresh snapshot at TTL zero', async () => {
    const f = await fixture(0);
    const proof = await f.verifier.verify(f.tokens.accessToken);
    const result = await f.current.readForMutation(proof, f.projectId);
    expect(f.fetches()).toBe(1);
    expect(result.current.cacheable).toBe(false);
    expect(result.current.expiresAtMs).toBe(result.current.checkedAtMs);
    expect(result.sourceExpiresAtMs).toBeGreaterThan(result.current.expiresAtMs);
    expect(result.current.may).toEqual([{ projectId: f.projectId, permission: 'content.publish', scopeId: 'common' }]);
    expect(JSON.stringify(result)).not.toContain(f.tokens.accessToken);
    expect((await f.reserve()).authority.catalogue.hash).toBe(result.catalogue.hash);
  });
  it('canonicalizes operations and refuses duplicate names, with a CAS against competing materialization', async () => {
    const f = await fixture();
    const a = await f.catalogue.source(f.projectId); const b = await f.catalogue.source(f.projectId);
    const operations = [{ name: 'content.publish', target: 'resource' as const }, { name: 'code.edit', target: 'project' as const }];
    const one = await f.catalogue.materialize(a, f.sourceKey, operations, Date.now(), Date.now() + 5000);
    // Concurrent identical materialization on the same sourceGeneration must succeed idempotently without bumping revision.
    const same = await f.catalogue.materialize(b, f.sourceKey, [...operations].reverse(), Date.now(), Date.now() + 5000);
    expect(same.witness.revision).toBe(one.witness.revision);
    expect(same.witness.hash).toBe(one.witness.hash);
    // Competing materialization with a DIFFERENT operation set on a stale revision is still refused with 503.
    await expect(f.catalogue.materialize(b, f.sourceKey, [{ name: 'another', target: 'project' }], Date.now(), Date.now() + 5000)).rejects.toMatchObject({ status: 503 });
    expect(await ProjectCataloguePolicy.digest(f.sourceKey, [...operations].reverse())).toBe(one.witness.hash);
    await expect(ProjectCataloguePolicy.digest(f.sourceKey, [operations[0], operations[0]])).rejects.toMatchObject({ status: 503 });
  });
  it('rejects source configuration changes between external fetch and primary materialization', async () => {
    const f = await fixture();
    f.onFetch(() => {
      f.db.prepare('UPDATE projects SET storage_prefix = ? WHERE id = ?').run('changed/', f.projectId); return Promise.resolve();
    });
    await expect(f.current.readForMutation(await f.verifier.verify(f.tokens.accessToken), f.projectId)).rejects.toMatchObject({ status: 503 });
    expect(f.db.prepare('SELECT operations_hash FROM project_resource_catalogues WHERE project_id = ?').get(f.projectId)!.operations_hash).toBeNull();
  });
  it('never lets an old invocation replace the operator-bound source key', async () => {
    const f = await fixture();
    const before = await f.catalogue.source(f.projectId);
    await f.catalogue.bindSource(f.projectId, before.sourceGeneration, 'd'.repeat(64));
    await expect(f.reserve()).rejects.toMatchObject({ status: 503 });
    expect(f.fetches()).toBe(0);
  });
});

describe('one-use execution ownership and fresh per-I/O claims', () => {
  it('gives exactly one executor a runtime handle even after reservation replay/inspection', async () => {
    const f = await fixture(0); const operation = await f.reserve();
    const results = await Promise.all([f.execution.claim(operation.operationId, operation.nonce), f.execution.claim(operation.operationId, operation.nonce)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const handle = results.find(Boolean)!;
    let sends = 0;
    expect(await f.execution.step(handle, 'version-put', digest, () => {
      sends++; return Promise.resolve({ confirmed: true, value: 'done' });
    })).toBe('done');
    await expect(f.execution.step(JSON.parse(JSON.stringify(handle)) as object, 'forged', digest, () => {
      sends++; return Promise.resolve({ confirmed: true, value: 'bad' });
    })).rejects.toMatchObject({ status: 401 });
    expect(sends).toBe(1);
    expect(await f.execution.finish(handle)).toBe(true);
    expect(await f.reservations.complete(operation.operationId, operation.nonce)).toBe(true);
    expect(await f.execution.claim(operation.operationId, operation.nonce)).toBeNull();
    expect(f.fetches()).toBeGreaterThanOrEqual(3);
  });
  it('marks an unknown committed execution claim uncertain and never retries it into another handle', async () => {
    const f = await fixture(); const operation = await f.reserve();
    const execution = new SqlResourceExecution(lostReply(f.sql, 'INSERT INTO resource_execution ('), f.root.authority);
    await expect(execution.claim(operation.operationId, operation.nonce)).rejects.toMatchObject({ status: 503 });
    expect((await f.reservations.inspect(operation.operationId))!.state).toBe('uncertain');
    expect(await f.execution.claim(operation.operationId, operation.nonce)).toBeNull();
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM resource_execution').get()!.n).toBe(1);
  });
  it('never invokes an external callback after an unknown step-claim batch reply', async () => {
    const f = await fixture(); const operation = await f.reserve();
    const execution = new SqlResourceExecution(lostReply(f.sql, '', true), f.root.authority);
    const handle = (await execution.claim(operation.operationId, operation.nonce))!;
    let sends = 0;
    await expect(execution.step(handle, 'put', digest, () => {
      sends++; return Promise.resolve({ confirmed: true, value: 'bad' });
    })).rejects.toMatchObject({ status: 503 });
    expect(sends).toBe(0);
    expect((await f.reservations.inspect(operation.operationId))!.state).toBe('uncertain');
  });
  it.each(['revoked', 'suspended', 'source', 'catalogue', 'roles'] as const)('rechecks %s before a second new I/O without running it', async (change) => {
    const f = await fixture(); const operation = await f.reserve(); const handle = (await f.execution.claim(operation.operationId, operation.nonce))!;
    await f.execution.step(handle, 'first', digest, () => Promise.resolve({ confirmed: true, value: null }));
    if (change === 'revoked') await new SqlIdentitySessions(f.sql).revoke(f.tokens.sessionId, f.person.id, Math.floor(Date.now() / 1000));
    if (change === 'suspended') f.db.prepare('UPDATE projects SET status = ? WHERE id = ?').run('suspended', f.projectId);
    if (change === 'source') f.db.prepare('UPDATE projects SET storage_prefix = ? WHERE id = ?').run('new/', f.projectId);
    if (change === 'roles') f.db.prepare('UPDATE project_access_versions SET revision = revision + 1 WHERE project_id = ?').run(f.projectId);
    if (change === 'catalogue') await f.catalogue.materialize(await f.catalogue.source(f.projectId), f.sourceKey, [{ name: 'content.publish', target: 'resource' }], Date.now(), Date.now() + 5000);
    let sends = 0;
    await expect(f.execution.step(handle, 'second', digest, () => {
      sends++; return Promise.resolve({ confirmed: true, value: null });
    })).rejects.toBeDefined();
    expect(sends).toBe(0);
    expect((await f.reservations.inspect(operation.operationId))!.state).toBe('uncertain');
  });
  it('does not extend an original reservation deadline through a fresh source/authority read', async () => {
    const f = await fixture(1000); const operation = await f.reserve();
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, operation.authority.decisionDeadlineMs - Date.now() + 10)));
    // The bounded decision naturally expires while later authority/source reads remain possible.
    const execution = await f.execution.claim(operation.operationId, operation.nonce);
    expect(execution).toBeNull();
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM resource_execution').get()!.n).toBe(0);
  });
  it('allows a live claimed executor to seal after the initial window using a new bounded snapshot', async () => {
    const f = await fixture(1000); const operation = await f.reserve();
    const handle = (await f.execution.claim(operation.operationId, operation.nonce))!;
    await f.execution.step(handle, 'first', digest, () => Promise.resolve({ confirmed: true, value: null }));
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, operation.authority.decisionDeadlineMs - Date.now() + 10)));
    await expect(f.execution.step(handle, 'later', digest, () => Promise.resolve({ confirmed: true, value: 'fresh' }))).resolves.toBe('fresh');
    await f.execution.sealContentPlan(handle, { commandDigest: operation.intent.payloadDigest, planDigest: digest,
      stagingRef: operation.intent.recovery.stagingRef!, stageRequestDigest: digest, steps: [] });
    const later = JSON.parse(f.db.prepare('SELECT authority_json FROM resource_execution_steps WHERE step_id=?').get('later')!.authority_json as string) as { checkedAtMs: number; decisionDeadlineMs: number; proof: { expiresAt: number } };
    expect(later.checkedAtMs).toBeGreaterThan(operation.authority.decisionDeadlineMs);
    expect(later.decisionDeadlineMs - later.checkedAtMs).toBeLessThanOrEqual(1000);
    expect(later.proof.expiresAt).toBe(operation.authority.proof.expiresAt);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM resource_content_plans').get()!.n).toBe(1);
  });
  it('refuses a changed effective ceiling on a later fresh step even when its permission remains allowed', async () => {
    const f = await fixture(); const operation = await f.reserve(); let changed = false;
    const authority = new ResourceReservationAuthority(async (challenge) => {
      const check = f.root.authority.consume(await f.root.authority.prepare(challenge), challenge);
      return changed ? { ...check, ceilingDigest: 'f'.repeat(64) } : check;
    });
    const execution = new SqlResourceExecution(f.sql, authority);
    const handle = (await execution.claim(operation.operationId, operation.nonce))!; changed = true; let sends = 0;
    await expect(execution.step(handle, 'changed-ceiling', digest, () => {
      sends++; return Promise.resolve({ confirmed: true, value: null });
    })).rejects.toMatchObject({ status: 403 });
    expect(sends).toBe(0);
    expect((await f.reservations.inspect(operation.operationId))!.state).toBe('uncertain');
  });
  it('keeps an ambiguous external result uncertain and never repeats the same callback', async () => {
    const f = await fixture(0); const operation = await f.reserve(); const handle = (await f.execution.claim(operation.operationId, operation.nonce))!;
    let sends = 0;
    await expect(f.execution.step(handle, 'put', digest, () => {
      sends++; return Promise.reject(new Error('Lost external reply'));
    })).rejects.toMatchObject({ status: 503 });
    await expect(f.execution.step(handle, 'put', digest, () => {
      sends++; return Promise.resolve({ confirmed: true, value: null });
    })).rejects.toMatchObject({ status: 401 });
    expect(sends).toBe(1);
    expect((await f.reservations.inspect(operation.operationId))!.state).toBe('uncertain');
    expect(JSON.stringify(f.db.prepare('SELECT authority_json FROM resource_mutations').all())).not.toContain(f.tokens.accessToken);
  });
});

describe('primary source and guarded reservation coherence', () => {
  it('uses the primary source descriptor without calling cached registry project lookups', async () => {
    const f = await fixture();
    f.registry.byId = () => Promise.reject(new Error('Cached project must not be read'));
    expect((await f.current.readForMutation(await f.verifier.verify(f.tokens.accessToken), f.projectId)).catalogue.sourceKey).toBe(f.sourceKey);
  });
  it('rejects a catalogue change committed after fresh authorization and before reserve SQL', async () => {
    const f = await fixture();
    const guarded: ISqlDatabase = { prepare: (word) => f.sql.prepare(word), batch: async (statements) => {
      await f.catalogue.materialize(await f.catalogue.source(f.projectId), f.sourceKey, [{ name: 'content.publish', target: 'resource' }], Date.now(), Date.now() + 5000);
      return f.sql.batch(statements);
    } };
    expect(await new SqlResourceReservations(guarded, f.root.authority).reserve(f.command())).toEqual({ ok: false, code: 'CONFLICT' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM resource_mutations').get()!.n).toBe(0);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM resource_projection_locks').get()!.n).toBe(0);
  });
});

describe('persistent barrier when claim status replies are unavailable', () => {
  it('keeps a possibly committed claim exclusive even when marking uncertain fails', async () => {
    const f = await fixture(0); const operation = await f.reserve();
    const lost = lostReply(f.sql, 'INSERT INTO resource_execution (');
    const broken: ISqlDatabase = { batch: (statements) => lost.batch(statements), prepare: (word) => {
      const wrap = (statement: ISqlStatement): ISqlStatement => ({ ...statement, bind: (...values) => wrap(statement.bind(...values)),
        run: () => word.includes('UPDATE resource_mutations SET state =') ? Promise.reject(new Error('Status RPC unavailable')) : statement.run() });
      return wrap(lost.prepare(word));
    } };
    await expect(new SqlResourceExecution(broken, f.root.authority).claim(operation.operationId, operation.nonce)).rejects.toMatchObject({ status: 503 });
    expect((await f.reservations.inspect(operation.operationId))!.state).toBe('reserved');
    expect(await f.execution.claim(operation.operationId, operation.nonce)).toBeNull();
    await expect(f.reservations.complete(operation.operationId, operation.nonce)).rejects.toMatchObject({ status: 503 });
    expect(f.db.prepare('SELECT active_operation_id FROM resource_ownership WHERE resource_id = ?').get('resource')!.active_operation_id).toBe(operation.operationId);
  });
});

describe('new I/O SQL linearization', () => {
  it('rechecks a session revoked after the fresh authority read but before step SQL', async () => {
    const f = await fixture(0); const operation = await f.reserve();
    let inject = false;
    const guarded: ISqlDatabase = { prepare: (word) => f.sql.prepare(word), batch: (statements) => {
      if (inject) f.db.prepare('UPDATE identity_sessions SET revoked_at = created_at WHERE id = ?').run(f.tokens.sessionId);
      return f.sql.batch(statements);
    } };
    const execution = new SqlResourceExecution(guarded, f.root.authority);
    const handle = (await execution.claim(operation.operationId, operation.nonce))!;
    inject = true;
    let sends = 0;
    await expect(execution.step(handle, 'put', digest, () => {
      sends++;
      return Promise.resolve({ confirmed: true, value: null });
    })).rejects.toMatchObject({ status: 403 });
    expect(sends).toBe(0);
    expect((await f.reservations.inspect(operation.operationId))!.state).toBe('uncertain');
  });
  it('keeps an unknown completed-step SQL reply uncertain without another external attempt', async () => {
    const f = await fixture(0); const operation = await f.reserve();
    const execution = new SqlResourceExecution(lostReply(f.sql, 'UPDATE resource_execution_steps SET state ='), f.root.authority);
    const handle = (await execution.claim(operation.operationId, operation.nonce))!;
    let sends = 0;
    await expect(execution.step(handle, 'put', digest, () => {
      sends++;
      return Promise.resolve({ confirmed: true, value: null });
    })).rejects.toMatchObject({ status: 503 });
    expect(sends).toBe(1);
    expect((await f.reservations.inspect(operation.operationId))!.state).toBe('uncertain');
    expect(await f.execution.claim(operation.operationId, operation.nonce)).toBeNull();
  });
  it('denies content.edit to an Owner program whose fixed ceiling only allows publish', async () => {
    const f = await fixture(0);
    await expect(f.reserve({ operation: 'save' })).rejects.toMatchObject({ status: 403 });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM resource_mutations').get()!.n).toBe(0);
  });
});
