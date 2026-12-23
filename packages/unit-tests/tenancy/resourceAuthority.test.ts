import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentProjectAccess, IdentityError, IdentitySessionManager, ProjectCataloguePolicy } from '../../identity/src/identity';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlRegistry } from '../../tenancy/src/sql';
import { SqlIdentitySessions } from '../../tenancy/src/identity/sqlSessions';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { SqlResourceOwnership } from '../../tenancy/src/resources/sqlOwnership';
import { SqlResourceReadGuard } from '../../tenancy/src/resources/sqlReadGuard';
import { SqlPreviewReads } from '../../tenancy/src/resources/sqlPreviewReads';
import { SqlProjectRetirements } from '../../tenancy/src/projects/sqlProjectRetirements';
import { ResourceReservationAuthority } from '../../tenancy/src/resources/authority';
import { MaterializedProjectAuthorization, FixedCredentialResourceAuthority } from '../../host-platform/src/authorities';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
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

function sqlOf(db: DatabaseSync): ISqlDatabase {
  const statement = (sql: string, values: unknown[] = []): ISqlStatement & { sync(): { meta: { changes: number } } } => ({
    bind: (...next) => statement(sql, next),
    first: <T>() => Promise.resolve((db.prepare(sql).get(...values as never[]) as T | undefined) ?? null),
    all: <T>() => Promise.resolve({ results: db.prepare(sql).all(...values as never[]) as T[] }),
    run: () => Promise.resolve({ meta: { changes: Number(db.prepare(sql).run(...values as never[]).changes) } }),
    sync: () => ({ meta: { changes: Number(db.prepare(sql).run(...values as never[]).changes) } }),
  });
  return {
    prepare: (sql) => statement(sql),
    batch: (statements) => {
      db.exec('BEGIN');
      try {
        const result = statements.map((one) => (one as ReturnType<typeof statement>).sync());
        db.exec('COMMIT');
        return Promise.resolve(result);
      } catch (error) {
        db.exec('ROLLBACK');
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
}

const digest = 'a'.repeat(64);
const intent = (fields: Partial<IResourceMutationIntent> = {}): IResourceMutationIntent => ({
  operationId: crypto.randomUUID(),
  projectId: 'project',
  resourceId: 'resource',
  incarnation: 'incarnation',
  accessVersion: 1,
  operation: 'publish',
  payloadDigest: digest,
  recovery: { stagingRef: 'private-staging/object' },
  ...fields,
});

async function fixture(ttl = 10_000, program = true) {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const migration of REGISTRY_MIGRATIONS) db.exec(migration.sql);
  const sql = sqlOf(db);
  const registry = new SqlRegistry(sql);
  const person = await registry.signIn({ issuer: 'https://upstream.invalid', subject: 'verified-person', login: 'Display' });
  await registry.setProjectLimit(person, 1);
  const made = await registry.create({ subdomain: 'project', owner: person });
  if (!made.ok) throw new Error('project fixture');
  const projectId = made.project.id;
  db.prepare('UPDATE projects SET status = ?, ready = 1 WHERE id = ?').run('active', projectId);
  const catalogue = new SqlProjectResourceCatalogues(sql);
  const sourceKey = 'c'.repeat(64);
  await catalogue.bindSource(projectId, (await catalogue.source(projectId)).sourceGeneration, sourceKey);
  await new SqlResourceOwnership(sql).seed([{
    projectId,
    resourceId: 'resource',
    incarnation: 'incarnation',
    kind: 'pages',
    lookupKey: 'pages/article',
    scopeId: 'common',
    accessVersion: 1,
  }]);
  const keys = new AccessKeyRepository({
    keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'test' }],
  }, 'test');
  const policy = new AccessPassPolicy({ issuer: 'https://identity.invalid', audience: 'mosetta:fixture' });
  const sessions = new SqlIdentitySessions(sql);
  const tokens = await new IdentitySessionManager(policy, keys, sessions).open({
    personId: person.id,
    kind: program ? 'program' : 'session',
    label: 'Fixture',
    ...(program ? { grant: { id: crypto.randomUUID(), ceiling: [{ projectId, permission: 'content.publish', scopeId: 'common' }] } } : {}),
  });
  let fetches = 0;
  let onFetch: (() => Promise<void>) | undefined;
  const providers: IStoreConnector[] = [{ name: 'code', source: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.invalid/' } }];
  const permissions = new ProjectPermissionCatalogues(async () => {
    fetches++;
    await onFetch?.();
    return Response.json({ version: 1, palettes: {} });
  });
  const providerAttachments: string[][] = [];
  const source = new MaterializedProjectAuthorization(catalogue, registry, sourceKey, (project) => {
    providerAttachments.push([...(project.palettes ?? [])]);
    return providers;
  }, permissions);
  const current = new CurrentProjectAccess(sessions, sessions, source, Date.now, ttl);
  const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()));
  const root = new FixedCredentialResourceAuthority(tokens.accessToken, verifier, current);
  const ownershipStore = new SqlResourceOwnership(sql);
  const command = (fields: Partial<IResourceMutationIntent> = {}) => intent({ projectId, ...fields });
  return {
    db,
    sql,
    registry,
    projectId,
    person,
    tokens,
    verifier,
    root,
    current,
    source,
    providers,
    providerAttachments,
    permissions,
    catalogue,
    sourceKey,
    ownershipStore,
    command,
    fetches: () => fetches,
    onFetch: (hook: () => Promise<void>) => {
      onFetch = hook;
    },
  };
}

describe('coherent materialized mutation authority', () => {
  it('resolves a cold first attachment at its committed generation under the original program ceiling', async () => {
    const f = await fixture(0);
    const before = await f.catalogue.source(f.projectId);
    expect(before.project.palettes).toEqual([]);
    f.onFetch(async () => {
      if (f.fetches() === 1) expect(await f.registry.ensureOwnPalette(f.projectId)).not.toBeNull();
    });

    const proof = await f.verifier.verify(f.tokens.accessToken);
    const result = await f.current.readForMutation(proof, f.projectId);
    expect(f.fetches()).toBe(2);
    expect(f.providerAttachments).toEqual([[], ['project']]);
    expect(result.catalogue).toMatchObject({ sourceKey: f.sourceKey, sourceGeneration: before.sourceGeneration + 1 });
    expect(result.current.may).toEqual([{ projectId: f.projectId, permission: 'content.publish', scopeId: 'common' }]);
    expect((await f.catalogue.source(f.projectId)).project.palettes).toEqual(['project']);
  });

  it('keeps the existing source key pin when a different source wins during materialization', async () => {
    const f = await fixture(0);
    const before = await f.catalogue.source(f.projectId);
    f.onFetch(async () => {
      expect(await f.catalogue.bindSource(f.projectId, before.sourceGeneration, 'd'.repeat(64))).toBe(true);
    });

    const proof = await f.verifier.verify(f.tokens.accessToken);
    await expect(f.current.readForMutation(proof, f.projectId)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(f.fetches()).toBe(1);
    expect(f.db.prepare('SELECT operations_json FROM project_resource_catalogues WHERE project_id=?').get(f.projectId))
      .toEqual({ operations_json: null });
  });

  it('preserves the effective program ceiling and source deadline from one fresh snapshot at TTL zero', async () => {
    const f = await fixture(0);
    const proof = await f.verifier.verify(f.tokens.accessToken);
    const result = await f.current.readForMutation(proof, f.projectId);
    expect(f.fetches()).toBe(1);
    expect(result.current.cacheable).toBe(false);
    expect(result.current.expiresAtMs).toBe(result.current.checkedAtMs);
    expect(result.sourceExpiresAtMs).toBeGreaterThan(result.current.checkedAtMs);
    expect(result.catalogue.sourceKey).toBe(f.sourceKey);
  });

  it('strips extra credential fields from ResourceReservationAuthority and enforces one-use handles', async () => {
    const f = await fixture();
    const ownership = (await f.ownershipStore.read(f.projectId, 'resource'))!;
    const challenge = { intent: f.command(), ownership };
    const auth = new ResourceReservationAuthority(async (ch) => {
      const base = f.root.authority.consume(await f.root.authority.prepare(ch), ch);
      return { ...base, accessToken: f.tokens.accessToken, secret: 'never-persisted' } as typeof base;
    });
    const handle = await auth.prepare(challenge);
    const check = auth.consume(handle, challenge);
    expect(JSON.stringify(check)).not.toContain(f.tokens.accessToken);
    expect(JSON.stringify(check)).not.toContain('never-persisted');
    // Second consumption of the same handle fails
    expect(() => auth.consume(handle, challenge)).toThrow(IdentityError);
    // Consuming a JSON-cloned handle fails
    const handle2 = await auth.prepare(challenge);
    expect(() => auth.consume(JSON.parse(JSON.stringify(handle2)) as object, challenge)).toThrow(IdentityError);
  });

  it.each([false, true])('keeps batched reads equivalent to individual checks for program=%s', async (program) => {
    const f = await fixture(10_000, program);
    const row = (await f.ownershipStore.read(f.projectId, 'resource'))!;
    const challenge = { intent: f.command(), ownership: row };
    const check = f.root.authority.consume(await f.root.authority.prepare(challenge), challenge);
    expect(check.proof.kind).toBe(program ? 'program' : 'session');
    const guard = new SqlResourceReadGuard(f.sql);
    const withRow = new Set([row.resourceId]);
    expect(await guard.confirmBatch([row], check)).toEqual(withRow);
    const foreign = { ...row, projectId: 'foreign', resourceId: 'unlisted' };
    const staleBatch = Array.from({ length: 200 }, () => ({ ...row, accessVersion: row.accessVersion + 1 }));
    expect(await guard.confirmBatch([foreign, ...staleBatch, row], check)).toEqual(withRow);
    for (const stale of [
      { ...row, projectId: 'foreign' }, { ...row, scopeId: 'elsewhere' }, { ...row, accessVersion: row.accessVersion + 1 },
      { ...row, lookupKey: 'pages/other' }, { ...row, incarnation: 'old' }, { ...row, kind: 'prefabs' },
    ]) {
      expect(await guard.confirmBatch([stale], check)).toEqual(new Set());
    }
    for (const invalid of [
      { ...check, sourceDeadlineMs: 0 }, { ...check, cacheable: true, decisionDeadlineMs: 0 },
      { ...check, catalogue: { ...check.catalogue, hash: 'wrong' } },
      { ...check, proof: { ...check.proof, expiresAt: 0 } }, { ...check, proof: { ...check.proof, personId: 'other' } },
      { ...check, proof: { ...check.proof, kind: program ? 'session' as const : 'program' as const } },
    ]) {
      expect(await guard.confirm(row, invalid)).toBe(false);
      expect(await guard.confirmBatch([row], invalid)).toEqual(new Set());
    }
    if (program) {
      f.db.prepare('UPDATE identity_grants SET revoked_at = issued_at').run();
    } else {
      f.db.prepare('UPDATE identity_sessions SET revoked_at = created_at').run();
    }
    expect(await guard.confirmBatch([row], check)).toEqual(new Set());
  });

  it('confirms live reads via SqlResourceReadGuard and SqlPreviewReads without active_operation_id', async () => {
    const f = await fixture(10_000, false);
    const ownership = (await f.ownershipStore.read(f.projectId, 'resource'))!;
    const challenge = { intent: f.command(), ownership };
    const check = f.root.authority.consume(await f.root.authority.prepare(challenge), challenge);
    const readGuard = new SqlResourceReadGuard(f.sql);
    const previewReads = new SqlPreviewReads(f.sql);

    expect(await readGuard.confirm(ownership, check)).toBe(true);
    expect(await previewReads.confirm({
      projectId: f.projectId,
      resourceId: ownership.resourceId,
      incarnation: ownership.incarnation,
      accessVersion: ownership.accessVersion,
      kind: 'pages',
      lookupKey: ownership.lookupKey,
      sourceKey: f.sourceKey,
      sourceGeneration: check.catalogue.sourceGeneration,
      expiresAtMs: Date.now() + 60_000,
    })).toBe(true);

    // Revoking session blocks SqlResourceReadGuard
    f.db.prepare('UPDATE identity_sessions SET revoked_at = 1').run();
    expect(await readGuard.confirm(ownership, check)).toBe(false);

    // Expiring preview target blocks SqlPreviewReads
    expect(await previewReads.confirm({
      projectId: f.projectId,
      resourceId: ownership.resourceId,
      incarnation: ownership.incarnation,
      accessVersion: ownership.accessVersion,
      kind: 'pages',
      lookupKey: ownership.lookupKey,
      sourceKey: f.sourceKey,
      sourceGeneration: check.catalogue.sourceGeneration,
      expiresAtMs: Date.now() - 1000,
    })).toBe(false);
  });

  it('retires an idle ready project cleanly after 0044 without lock tables', async () => {
    const f = await fixture(10_000, false);
    const retirements = new SqlProjectRetirements(f.sql);

    expect(await retirements.busy(f.projectId)).toBe(false);
    expect(await retirements.busyReasons(f.projectId)).toEqual({
      creations: false,
      projectIo: false,
      catalogues: false,
      serviceTechnical: false,
    });

    const ownership = (await f.ownershipStore.read(f.projectId, 'resource'))!;
    const challenge = { intent: f.command(), ownership };
    const baseCheck = f.root.authority.consume(await f.root.authority.prepare(challenge), challenge);
    const project = (await f.registry.byId(f.projectId))!;

    const result = await retirements.retire({
      id: crypto.randomUUID(),
      nonce: crypto.randomUUID(),
      credentialKey: await ProjectCataloguePolicy.hash(JSON.stringify(baseCheck.proof)),
      digest: 'a'.repeat(64),
      cabinetProjectId: 'cabinet-proj',
      templateProjectId: 'template-proj',
      project,
      check: {
        ...baseCheck,
        sourcePolicy: {
          slot: 'platform',
          deploymentId: 'origin-policy-v1',
          revision: Number(f.db.prepare('SELECT revision FROM root_source_deployments WHERE deployment_id = \'origin-policy-v1\'').get()!.revision),
          pinId: '0000000000000000000000000000000000000000000000000000000000000003',
        },
      },
    });
    expect(result.ok).toBe(true);
    expect(f.db.prepare('SELECT status FROM projects WHERE id = ?').get(f.projectId)).toEqual({ status: 'deleting' });
  });
});
