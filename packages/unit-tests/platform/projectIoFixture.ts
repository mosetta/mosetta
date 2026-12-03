import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import { expect } from 'vitest';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentProjectAccess, IdentitySessionManager, IdentitySecrets } from '../../identity/src/identity';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlRegistry } from '../../tenancy/src/sql';
import { SqlIdentitySessions } from '../../tenancy/src/identity/sqlSessions';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { SqlProjectIo } from '../../tenancy/src/projectIo/sqlProjectIo';
import type { IProjectIoCheck, IProjectIoOperation, TProjectIoPermission } from '../../tenancy/src/projectIo/model';
import { FixedCredentialProjectAuthority } from '../../host-platform/src/authorities';
import { MaterializedProjectAuthorization } from '../../host-platform/src/authorities';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
import { d1Like } from '../tenancy/sqlite';
import type { IStoreConnector } from '../../stores/src/stores';

const databases: DatabaseSync[] = [];
export function cleanupProjectIo(): void {
  for (const db of databases.splice(0)) {
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok'); db.close();
  }
}
export async function projectIoFixture(ttl = 10000, kind: 'program' | 'session' = 'program', permission: TProjectIoPermission = 'code.release') {
  const db = new DatabaseSync(':memory:'); databases.push(db); db.exec('PRAGMA foreign_keys=ON');
  for (const step of REGISTRY_MIGRATIONS) db.exec(step.sql);
  let clock = Date.now();
  // SQLite still executes the production statement; only its wall clock is deterministic here.
  db.function('strftime', { varargs: true }, (format) => format === '%s' ? String(Math.floor(clock / 1000))
    : format === '%f' ? new Date(clock).getUTCSeconds().toString().padStart(2, '0') + '.' + (clock % 1000).toString().padStart(3, '0') : null);
  const sql = d1Like(db), registry = new SqlRegistry(sql);
  const person = await registry.signIn({ issuer: 'https://idp.test', subject: 'project-io', login: 'Verified' });
  await registry.setProjectLimit(person, 1);
  const made = await registry.create({ subdomain: 'project', owner: person });
  if (!made.ok) throw new Error('Project fixture failed');
  const projectId = made.project.id; await registry.setStatus(projectId, 'active'); db.prepare('UPDATE projects SET ready=1 WHERE id=?').run(projectId);
  const catalogues = new SqlProjectResourceCatalogues(sql), sourceKey = 'c'.repeat(64);
  await catalogues.bindSource(projectId, (await catalogues.source(projectId)).sourceGeneration, sourceKey);
  const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'project-io' }] }, 'project-io');
  const policy = new AccessPassPolicy({ issuer: 'https://root.test', audience: 'mosetta:project-io' }), sessions = new SqlIdentitySessions(sql);
  const may = [{ projectId, permission, scopeId: '*' }];
  const manager = new IdentitySessionManager(policy, keys, sessions, () => Math.floor(clock / 1000));
  const tokens = await manager.open({ personId: person.id, kind, label: 'I/O',
    ...(kind === 'program' ? { grant: { id: crypto.randomUUID(), ceiling: may } } : {}) });
  const providers: IStoreConnector[] = [{ name: 'code', source: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/' } }];
  const permissions = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} })), () => clock, 10000);
  const projects = new MaterializedProjectAuthorization(catalogues, registry, sourceKey, () => providers, permissions, () => clock);
  const current = new CurrentProjectAccess(sessions, sessions, projects, () => clock, ttl);
  const verifier = new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks()), () => Math.floor(clock / 1000));
  let sourcePolicy: IProjectIoCheck['sourcePolicy'];
  const authority = new FixedCredentialProjectAuthority(tokens.accessToken, projectId, permission, verifier, current,
    () => Promise.resolve(sourcePolicy!));
  const initial = await authority.read();
  const operation: IProjectIoOperation = { id: crypto.randomUUID(), nonce: crypto.randomUUID(), capability: IdentitySecrets.random(), permission,
    target: { projectId, name: 'palettes/project', sourceKey: initial.catalogue.sourceKey, sourceGeneration: initial.catalogue.sourceGeneration, providerGeneration: 'd'.repeat(64) },
    payloadDigest: 'a'.repeat(64), credentialKey: await IdentitySecrets.hash(tokens.accessToken), originalProof: initial.proof };
  let afterRead: (() => void) | undefined;
  const read = async () => {
    const check = await authority.read(operation.target); afterRead?.(); return check;
  };
  const engine = new SqlProjectIo(sql, read, () => clock);
  return { db, sql, registry, sessions, projectId, person, tokens, initial, authority, operation, engine, read, verifier, permissions, providers, manager,
    advance: (ms: number) => {
      clock += ms;
    }, now: () => clock,
    hook: (callback?: () => void) => {
      afterRead = callback;
    },
    source: (value: IProjectIoCheck['sourcePolicy']) => {
      sourcePolicy = value;
    } };
}
