import { afterEach, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentProjectAccess, IdentitySessionManager } from '../../identity/src/identity';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlRegistry } from '../../tenancy/src/sql';
import { SqlIdentitySessions } from '../../tenancy/src/identity/sqlSessions';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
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
export async function authorityFixture(ttl = 10_000, program = false) {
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
  const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'test' }] }, 'test');
  const policy = new AccessPassPolicy({ issuer: 'https://identity.invalid', audience: 'mosetta:fixture' });
  const sessions = new SqlIdentitySessions(sql);
  const tokens = await new IdentitySessionManager(policy, keys, sessions).open({ personId: person.id, kind: program ? 'program' : 'session', label: 'Fixture',
    ...(program ? { grant: { id: crypto.randomUUID(), ceiling: [{ projectId, permission: 'content.publish', scopeId: 'common' }] } } : {}) });
  let fetches = 0;
  let onFetch: (() => Promise<void>) | undefined;
  const providers: IStoreConnector[] = [{ name: 'code', source: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.invalid/' } }];
  const permissions = new ProjectPermissionCatalogues(async () => {
    fetches++; await onFetch?.(); return Response.json({ version: 1, palettes: {} });
  });
  const source = new MaterializedProjectAuthorization(catalogue, registry, sourceKey, () => providers, permissions);
  const current = new CurrentProjectAccess(sessions, sessions, source, Date.now, ttl);
  const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()));
  const root = new FixedCredentialResourceAuthority(tokens.accessToken, verifier, current);
  const command = (fields: Partial<IResourceMutationIntent> = {}) => intent({ projectId, ...fields });
  return { db, sql, registry, projectId, person, tokens, verifier, root, current, source, providers, permissions, catalogue, sourceKey, command, keys, policy, sessions,
    fetches: () => fetches, onFetch: (hook: () => Promise<void>) => {
      onFetch = hook;
    } };
}
