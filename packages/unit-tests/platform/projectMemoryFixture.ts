import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, IdentityDelegation, IdentityError, IdentityService, IdentitySessionManager } from '../../identity/src/identity';
import type { IProjectAllowance } from '../../identity/src/authorization';
import { SqlRegistry } from '../../tenancy/src/sql';
import type { ISqlDatabase } from '../../tenancy/src/sql';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlIdentitySessions } from '../../tenancy/src/identity/sqlSessions';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { SqlRootSourcePolicies, rootSourcePinId } from '../../tenancy/src/identity/sqlSourcePolicies';
import { PROJECT_MEMORY_MIGRATIONS, SqlProjectMemoryRepository } from '../../tenancy/src/resources/sqlProjectMemory';
import { rpcOf, namespaceOf } from './sqlBoundaryFixture';
import { RootSourcePolicies } from '../../host-platform/src/authorities';
import { d1Like } from '../tenancy/sqlite';
import { MaterializedProjectAuthorization } from '../../host-platform/src/authorities';
import type { IProjectMemorySource } from '../../host-platform/src/authorities';
import { ProjectMemoryAuthority } from '../../host-platform/src/authorities';
import { RootProjectMemory } from '../../host-platform/src/authorities';
import { RootProjectMemoryController } from '../../host-platform/src/authorities';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
import type { IStoreConnector } from '../../stores/src/stores';
import { HostProjectMemory } from '../../content/src/projectMemory';

/** Real SQLite primary and private INTERNAL planes, ES256 Root issuer, frozen grants and current roles. */
export async function projectMemoryFixture(ttl = 10_000) {
  const db = new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys = ON');
  const internal = new DatabaseSync(':memory:'); internal.exec('PRAGMA foreign_keys = ON');
  for (const migration of REGISTRY_MIGRATIONS) db.exec(migration.sql);
  await rpcOf(internal).migrate(PROJECT_MEMORY_MIGRATIONS);
  const primary = d1Like(db); const privateSql = d1Like(internal);
  const registry = new SqlRegistry(primary);
  const person = await registry.signIn({ issuer: 'https://oidc.test', subject: 'memory-owner', login: 'Owner' });
  const second = await registry.signIn({ issuer: 'https://oidc.test', subject: 'memory-second', login: 'Other' });
  await registry.setProjectLimit(person, 10);
  const created = await registry.create({ subdomain: 'memory-project', owner: person, status: 'active' });
  if (!created.ok) throw new Error(created.message);
  const projectId = created.project.id;
  const blog = await registry.createScope(projectId, { title: 'Blog' });
  if (!blog.ok) throw new Error(blog.code);
  const catalogue = new SqlProjectResourceCatalogues(primary); const sourceKey = 'f'.repeat(64);
  await catalogue.bindSource(projectId, (await catalogue.source(projectId)).sourceGeneration, sourceKey);
  const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'project-memory' }] }, 'project-memory');
  const policy = new AccessPassPolicy({ issuer: 'https://root.test', audience: 'mosetta:project-memory' });
  const verifier = new AccessPassVerifier(policy, keys); const sessions = new SqlIdentitySessions(primary);
  const manager = new IdentitySessionManager(policy, keys, sessions);
  const providers: IStoreConnector[] = [{ name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/' } }];
  let unavailable = false;
  const permissions = new ProjectPermissionCatalogues(() => unavailable ? Promise.reject(new Error('Catalogue unavailable')) : Promise.resolve(Response.json({ version: 1, palettes: {} })));
  const source = new MaterializedProjectAuthorization(catalogue, registry, sourceKey, () => providers, permissions);
  const current = new CurrentProjectAccess(sessions, sessions, source, Date.now, ttl);
  const identity = new CurrentIdentity(sessions, sessions);
  const delegation = new IdentityDelegation(policy, keys, verifier, identity, current, source, sessions);
  const service = new IdentityService(keys, verifier, identity, current, manager, { person: (id) => registry.user({ id }) });
  const session = await manager.open({ personId: person.id, kind: 'session', label: 'Project memory fixture' });
  const pin = { moduleId: '/@mosetta/editor@1.0.0/memory', provider: 'trusted-editor', path: '@mosetta/editor/1.0.0/memory.server.js', integrity: 'sha256-' + 'A'.repeat(43) + '=', sourceUrl: 'https://trusted.test/memory.server.js' };
  const pinId = await rootSourcePinId(pin);
  db.prepare('INSERT INTO root_source_deployments VALUES (?,1,1)').run('memory-deployment');
  db.prepare('INSERT INTO root_source_pins VALUES (?,?,?,?,?,?,?,?,1)').run('memory-deployment', 'content', pinId, pin.moduleId, pin.path, pin.provider, pin.integrity, pin.sourceUrl);
  const platformPin = { ...pin, moduleId: '/@mosetta/platform@1.0.0/relocate', path: '@mosetta/platform/1.0.0/relocate.server.js', sourceUrl: 'https://trusted.test/relocate.server.js' };
  const platformPinId = await rootSourcePinId(platformPin);
  db.prepare('INSERT INTO root_source_pins VALUES (?,?,?,?,?,?,?,?,1)').run('memory-deployment', 'platform', platformPinId, platformPin.moduleId, platformPin.path, platformPin.provider, platformPin.integrity, platformPin.sourceUrl);
  const seal = { deploymentId: 'memory-deployment', revision: Number(db.prepare('SELECT revision FROM root_source_deployments WHERE deployment_id = ?').get('memory-deployment')?.revision), pinId };
  const sourcePolicies = new SqlRootSourcePolicies(primary);
  const boundSource: IProjectMemorySource = { slot: 'content', seal, check: async () => {
    if (!(await sourcePolicies.read('content', seal.deploymentId)).some((one) => one.seal.pinId === seal.pinId && one.seal.revision === seal.revision)) throw new IdentityError('FORBIDDEN');
  } };
  const rootPolicy = new RootSourcePolicies(() => new SqlRootSourcePolicies(primary), { deploymentId: seal.deploymentId, pins: { content: [pin], platform: [platformPin] } });
  const admit = async (slot: 'content' | 'platform') => {
    const selected = slot === 'content' ? pin : platformPin;
    const bound = await rootPolicy.bind({ moduleId: selected.moduleId, sourceUrl: selected.sourceUrl, endpoint: null,
      source: { store: 'provider-private', path: selected.path, provider: selected.provider, integrity: selected.integrity } }, slot);
    if (!bound) throw new Error('Expected trusted fixture source admission');
    return bound;
  };
  const runtime = { database: primary, verifier, ttlMs: ttl, providers: () => providers, permissions,
    internal: { PROJECT_INTERNAL_DATABASE: namespaceOf(internal, projectId) }, sourcePolicy: rootPolicy };
  const repository = new SqlProjectMemoryRepository(privateSql);
  let providerReads = 0;
  let rootOpens = 0;
  const root = async (token = session.accessToken, repositoryOverride = repository, sqlOverride: ISqlDatabase = primary) => {
    rootOpens += 1;
    const authority = await ProjectMemoryAuthority.bind(projectId, token, verifier, current, boundSource);
    const actor = await registry.user({ id: authority.personId });
    if (!actor) throw new Error('No fixture actor');
    return new RootProjectMemory({ database: sqlOverride, authority, repository: repositoryOverride, actor,
      repositories: () => {
        providerReads += 1; return Promise.resolve([{ installationId: 10, fullName: 'person/owned' }]);
      } });
  };
  const controller = new RootProjectMemoryController(projectId, (_projectId, token) => root(token));
  const site = (token = session.accessToken) => ({ origin: 'https://project.test', code: null, fetch: (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers); headers.set('authorization', 'Bearer ' + token);
    return controller.fetch(new Request(new URL(path, 'https://project.test'), { ...init, headers }));
  } });
  const client = (token = session.accessToken) => new HostProjectMemory(site(token));
  const issue = (may: readonly IProjectAllowance[]) => manager.open({ personId: person.id, kind: 'program', label: 'Frozen project memory floor', grant: { id: crypto.randomUUID(), ceiling: may } });
  const child = async (token: string) => delegation.issue(token, { via: 'service:memory-fixture', projects: [{ projectId }] });
  return { db, internal, primary, privateSql, registry, person, second, projectId, blog: blog.scope.id, keys, policy, verifier, sessions, manager, current, service,
    session, root, client, site, controller, issue, child, repository, boundSource, runtime, admit, providerReads: () => providerReads, rootOpens: () => rootOpens,
    outage: () => {
      unavailable = true;
    },
    disablePin: () => {
      db.prepare('UPDATE root_source_pins SET enabled = 0').run();
    },
    close: () => {
      for (const database of [db, internal]) {
        if (database.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' || database.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Fixture SQL integrity failed');
        database.close();
      }
    } };
}
