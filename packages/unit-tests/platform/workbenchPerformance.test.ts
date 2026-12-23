import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassIssuer, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, IdentitySessionManager, ProjectCataloguePolicy } from '../../identity/src/identity';
import {
  PROJECT_MEMORY_KINDS,
  PROJECT_MEMORY_MIGRATIONS,
  REGISTRY_MIGRATIONS,
  SqlContentManifest,
  SqlIdentitySessions,
  SqlProjectMemoryPrimary,
  SqlProjectMemoryRepository,
  SqlProjectResourceCatalogues,
  SqlRegistry,
  SqlResourceOwnership,
  SqlResourceReadGuard,
} from '../../tenancy/src/tenancy';
import type { IResourceAuthorityCheck, ISqlDatabase, ISqlStatement } from '../../tenancy/src/tenancy';
import { contentBlobOf } from '../../content/src/manifest';
import { rootsEntryOf } from '../../content/src/roots';
import type { IStoreConnector } from '../../stores/src/stores';
import {
  FixedCredentialStoreReadAuthority,
  MaterializedProjectAuthorization,
  ProjectMemoryAuthority,
  ResourceStoreCapability,
  RootProjectMemory,
} from '../../host-platform/src/authorities';
import { paletteMcpListing } from '../../host-platform/src/host/paletteMcp';
import type { IHostConfig } from '../../host-platform/src/host/hostConfigTypes';
import { projectCapabilityAdmissionOf } from '../../host-platform/src/host/projectCapabilityAdmission';
import { readWorkbenchList } from '../../host-platform/src/authorities/resourceWorkbenchList';
import { ProjectPermissionCatalogues } from '../../host-platform/src/permissions/projectPermissions';
import { freshCoalescedRegistryFor } from '../../host-platform/src/wiring/platformWiringRegistry';

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function countingSqlOf(db: DatabaseSync, delayMs = 0): { readonly sql: ISqlDatabase; queries: () => number; reset: () => void } {
  let count = 0;
  const pause = () => (delayMs > 0 ? new Promise<void>((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve());
  const statement = (sqlText: string, values: unknown[] = []): ISqlStatement & { sync(): { meta: { changes: number } } } => ({
    bind: (...next) => statement(sqlText, next),
    first: async <T>() => {
      count += 1;
      await pause();
      return (db.prepare(sqlText).get(...values as never[]) as T | undefined) ?? null;
    },
    all: async <T>() => {
      count += 1;
      await pause();
      return { results: db.prepare(sqlText).all(...values as never[]) as T[] };
    },
    run: async () => {
      count += 1;
      await pause();
      return { meta: { changes: Number(db.prepare(sqlText).run(...values as never[]).changes) } };
    },
    sync: () => {
      count += 1;
      return { meta: { changes: Number(db.prepare(sqlText).run(...values as never[]).changes) } };
    },
  });
  return {
    sql: {
      prepare: (sqlText) => statement(sqlText),
      batch: (statements) => {
        db.exec('BEGIN');
        try {
          const results = statements.map((one) => (one as ReturnType<typeof statement>).sync());
          db.exec('COMMIT');
          return Promise.resolve(results);
        } catch (error) {
          db.exec('ROLLBACK');
          return Promise.reject(error instanceof Error ? error : new Error('Transaction failed'));
        }
      },
    },
    queries: () => count,
    reset: () => {
      count = 0;
    },
  };
}

async function createPerfFixture(pageCount: number, memoryItemCount: number) {
  const db = new DatabaseSync(':memory:');
  const internalDb = new DatabaseSync(':memory:');
  databases.push(db, internalDb);
  db.exec('PRAGMA foreign_keys = ON');
  for (const migration of REGISTRY_MIGRATIONS) db.exec(migration.sql);
  for (const migration of PROJECT_MEMORY_MIGRATIONS) internalDb.exec(migration.sql);

  const primaryCounter = countingSqlOf(db);
  const internalCounter = countingSqlOf(internalDb);
  const sql = primaryCounter.sql;
  const registry = new SqlRegistry(sql);
  const person = await registry.signIn({ issuer: 'https://oidc.test', subject: 'perf-owner', login: 'PerfOwner' });
  await registry.setProjectLimit(person, 10);
  const created = await registry.create({ subdomain: 'perf-site', owner: person, status: 'active' });
  if (!created.ok) throw new Error(created.message);
  const projectId = created.project.id;
  const restricted = await registry.createScope(projectId, { title: 'Restricted' });
  if (!restricted.ok) throw new Error(restricted.code);

  const ownership = new SqlResourceOwnership(sql);
  const manifests = new SqlContentManifest(sql);
  const nowMs = Date.now();
  db.prepare('INSERT INTO project_content_heads (project_id,revision,generation,config_json,synced_revision,updated_at_ms) VALUES (?,1,?,?,1,?)')
    .run(projectId, 'gen-1', JSON.stringify({ namespace: 'perf-site' }), nowMs);

  const seeds = [];
  for (let i = 0; i < pageCount; i += 1) {
    const name = `page${String(i).padStart(3, '0')}`;
    const resourceId = `res-${name}`;
    seeds.push({ projectId, resourceId, incarnation: `inc-${name}`, kind: 'pages', lookupKey: `pages/${name}`, scopeId: 'common', accessVersion: 1 });
  }
  seeds.push({ projectId, resourceId: 'res-hidden', incarnation: 'inc-hidden', kind: 'pages', lookupKey: 'pages/hidden', scopeId: restricted.scope.id, accessVersion: 1 });
  await ownership.seed(seeds);

  for (let i = 0; i < pageCount; i += 1) {
    const name = `page${String(i).padStart(3, '0')}`;
    const resourceId = `res-${name}`;
    const blob = contentBlobOf({ content: name });
    db.prepare('INSERT INTO project_content_entities (project_id,resource_id,kind,name,live_rev,next_rev,locked,type,deleted) VALUES (?,?,?,?,1,2,0,NULL,0)')
      .run(projectId, resourceId, 'pages', name);
    db.prepare('INSERT INTO project_content_versions (project_id,resource_id,rev,status,blob_key,blob_sha256,pattern,roots_entry_json,created_at_ms) VALUES (?,?,1,\'published\',?,?,?,?,?)')
      .run(projectId, resourceId, blob.key, blob.sha256, `/${name}`, JSON.stringify(rootsEntryOf('pages', { content: name })), nowMs);
  }
  db.prepare('INSERT INTO project_content_entities (project_id,resource_id,kind,name,live_rev,next_rev,locked,type,deleted) VALUES (?,?,?,?,NULL,1,0,NULL,0)')
    .run(projectId, 'res-hidden', 'pages', 'hidden');

  const catalogue = new SqlProjectResourceCatalogues(sql);
  const sourceKey = 'd'.repeat(64);
  await catalogue.bindSource(projectId, (await catalogue.source(projectId)).sourceGeneration, sourceKey);
  const pair = await generateKeyPair('ES256', { extractable: true });
  const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK(pair.privateKey), kid: 'perf-key' }] }, 'perf-key');
  const policy = new AccessPassPolicy({ issuer: 'https://root.test', audience: 'mosetta:perf' });
  const verifier = new AccessPassVerifier(policy, keys);
  const sessions = new SqlIdentitySessions(sql);
  const sessionManager = new IdentitySessionManager(policy, keys, sessions);
  const program = await sessionManager.open({
    personId: person.id,
    kind: 'program',
    label: 'Common read',
    grant: {
      id: crypto.randomUUID(),
      ceiling: [
        { projectId, permission: 'content.read', scopeId: 'common' },
        { projectId, permission: 'content.edit', scopeId: 'common' },
        { projectId, permission: 'content.delete', scopeId: 'common' },
      ],
    },
  });
  const permissions = new ProjectPermissionCatalogues(() => Promise.resolve(Response.json({ version: 1, palettes: {} })));
  const codeProviders: IStoreConnector[] = [{ name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.test/' } }];
  const source = new MaterializedProjectAuthorization(catalogue, registry, sourceKey, () => codeProviders, permissions);
  const current = new CurrentProjectAccess(sessions, sessions, source, Date.now, 10_000);
  const primary = new SqlResourceReadGuard(sql);

  const policyRow = db.prepare('SELECT revision FROM root_source_deployments WHERE deployment_id = \'origin-policy-v1\'').get() as { revision: number };
  const seal = {
    deploymentId: 'origin-policy-v1',
    revision: policyRow.revision,
    pinId: '0000000000000000000000000000000000000000000000000000000000000001',
  };
  const memoryAuthority = await ProjectMemoryAuthority.bind(projectId, program.accessToken, verifier, current, {
    slot: 'content',
    seal,
    check: () => Promise.resolve(undefined),
  });
  const memoryRepo = new SqlProjectMemoryRepository(internalCounter.sql);
  const memory = new RootProjectMemory({
    database: sql,
    repository: memoryRepo,
    authority: memoryAuthority,
    actor: person,
    repositories: () => Promise.resolve([]),
  });
  await memory.createNotes({ scopeId: 'common', text: 'Perf notes' });
  for (let i = 0; i < memoryItemCount; i += 1) {
    await memory.linkResource({ scopeId: 'common', link: { kind: 'web', url: `https://example.test/res-${i}` } });
    await memory.addJournal({ scopeId: 'common', source: 'editor', action: 'edit', summary: `Entry #${i}` });
  }

  return {
    db,
    sql,
    primaryCounter,
    internalCounter,
    projectId,
    restrictedScopeId: restricted.scope.id,
    registry,
    sessions,
    verifier,
    current,
    primary,
    manifests,
    program,
    person,
    memory,
    seal,
    issuer: new AccessPassIssuer(policy, keys),
    grant: {
      provider: {
        name: 'content',
        store: 'content',
        intent: 'read-write',
        connector: { transport: 's3', endpoint: 'https://r2.test/', bucket: 'content', prefix: 'p/', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } },
      } as IStoreConnector,
      mode: 'read-write' as const,
    },
  };
}

describe('PM-0050 O(1) SQL authorization and security batch invariants', () => {
  it('reads one project and one credential for a palette MCP listing regardless of action count', async () => {
    const f = await createPerfFixture(2, 1);
    const queryCount = async (count: number) => {
      f.primaryCounter.reset();
      const project = await f.registry.bySubdomain('perf-site');
      if (!project) throw new Error('Missing fixture project');
      const config = {
        projectId: f.projectId,
        providers: [],
        identity: {
          caller: async () => {
            const proof = await f.verifier.verify(f.program.accessToken);
            const current = await f.current.read(proof, f.projectId, { fresh: true });
            return { person: f.person, current };
          },
        },
        actionCapabilityAdmission: projectCapabilityAdmissionOf(() => Promise.resolve(project)),
      } as unknown as IHostConfig;
      const actions = Array.from({ length: count }, (_, index) => ({
        name: 'read' + index, capabilities: ['content.read'], input: { type: 'object' },
        mcp: { name: 'read_' + index, description: 'Read an item', readOnly: true },
      }));
      const result = await paletteMcpListing(config, Response.json({ modules: [{ module: 'perf-site@1.0.0/items/server', actions }] }));
      const body = await result.json() as { modules: { actions: unknown[] }[] };
      expect(body.modules[0].actions).toHaveLength(count);
      return f.primaryCounter.queries();
    };
    const small = await queryCount(2);
    expect(small).toBeGreaterThan(0);
    expect(await queryCount(32)).toBe(small);
  });

  it('executes O(1) SQL queries for readWorkbenchList and ResourceStoreCapability listPublished/listCollection on 35+ pages', async () => {
    const small = await createPerfFixture(2, 1);
    const large = await createPerfFixture(35, 1);

    const authSmall = await FixedCredentialStoreReadAuthority.bind(small.projectId, small.program.accessToken, small.verifier, small.current, small.primary, new CurrentIdentity(small.sessions, small.sessions));
    const authLarge = await FixedCredentialStoreReadAuthority.bind(large.projectId, large.program.accessToken, large.verifier, large.current, large.primary, new CurrentIdentity(large.sessions, large.sessions));

    small.primaryCounter.reset();
    const resSmall = await readWorkbenchList(small.manifests, authSmall, 'pages');
    const qSmall = small.primaryCounter.queries();
    const bodySmall = await resSmall.json() as { pages: { name: string }[] };
    expect(bodySmall.pages).toHaveLength(2);

    large.primaryCounter.reset();
    const resLarge = await readWorkbenchList(large.manifests, authLarge, 'pages');
    const qLarge = large.primaryCounter.queries();
    const bodyLarge = await resLarge.json() as { pages: { name: string }[] };
    expect(bodyLarge.pages).toHaveLength(35);
    expect(bodyLarge.pages.some((p) => p.name === 'hidden')).toBe(false);
    // Strict O(1): query count on 35 pages equals query count on 2 pages (5 SQL statements total)
    expect(qLarge).toBe(qSmall);
    expect(qLarge).toBeLessThanOrEqual(6);

    const capLarge = new ResourceStoreCapability(large.grant, authLarge, large.primary, fetch, large.manifests);
    large.primaryCounter.reset();
    const pub = await capLarge.list('pages/published/');
    expect(pub).toHaveLength(35);
    expect(large.primaryCounter.queries()).toBeLessThanOrEqual(6);

    large.primaryCounter.reset();
    const coll = await capLarge.list('pages/');
    expect(coll).toHaveLength(35 * 2); // meta + v1 per page
    expect(large.primaryCounter.queries()).toBeLessThanOrEqual(6);
  });

  it('executes O(1) SQL queries for ProjectMemoryAuthority listResources, readJournal, readNotes, and readHomeMemory on 30+ items', async () => {
    const small = await createPerfFixture(1, 2);
    const large = await createPerfFixture(1, 30);

    small.primaryCounter.reset();
    small.internalCounter.reset();
    const smallRes = await small.memory.listResources();
    const smallPrimaryQ = small.primaryCounter.queries();
    const smallInternalQ = small.internalCounter.queries();
    expect(smallRes.resources).toHaveLength(2);

    large.primaryCounter.reset();
    large.internalCounter.reset();
    const largeRes = await large.memory.listResources();
    const largePrimaryQ = large.primaryCounter.queries();
    const largeInternalQ = large.internalCounter.queries();
    expect(largeRes.resources).toHaveLength(30);
    expect(largePrimaryQ).toBe(smallPrimaryQ);
    expect(largeInternalQ).toBe(smallInternalQ);
    expect(largeInternalQ).toBe(1);

    large.primaryCounter.reset();
    large.internalCounter.reset();
    const journal = await large.memory.readJournal({ limit: 15 });
    expect(journal.entries).toHaveLength(15);
    expect(large.primaryCounter.queries()).toBe(smallPrimaryQ);
    expect(large.internalCounter.queries()).toBe(1);

    large.primaryCounter.reset();
    large.internalCounter.reset();
    const home = await large.memory.readHomeMemory({ journalLimit: 8 });
    expect(home.notes?.text).toBe('Perf notes');
    expect(home.resources).toHaveLength(30);
    expect(home.entries).toHaveLength(8);
    expect(large.primaryCounter.queries()).toBe(smallPrimaryQ);
    expect(large.internalCounter.queries()).toBe(1);
  });

  it('confirmBatch enforces session revocation, foreign scopeId, inactive state, accessRevision, incarnation, and sourcePolicy', async () => {
    const f = await createPerfFixture(3, 1);
    const proof = await f.verifier.verify(f.program.accessToken);
    const original = await f.current.readForMutation(proof, f.projectId);
    const check: IResourceAuthorityCheck = {
      proof,
      catalogue: original.catalogue,
      accessRevision: original.current.accessRevision,
      checkedAtMs: original.current.checkedAtMs,
      cacheable: original.current.cacheable,
      decisionDeadlineMs: original.current.expiresAtMs,
      sourceDeadlineMs: original.sourceExpiresAtMs,
      ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(original.current.may)),
      sourcePolicy: { slot: 'content', ...f.seal },
    };
    const entities = await f.manifests.listEntities(f.projectId, 'pages');
    const liveOwned = entities.filter((e) => e.ownership.scopeId === 'common').map((e) => e.ownership);
    expect(liveOwned).toHaveLength(3);

    // 1. Baseline valid batch confirms all 3
    expect((await f.primary.confirmBatch(liveOwned, check)).size).toBe(3);

    // 2. Foreign scopeId / tampered incarnation / inactive state rejected per tuple
    const tampered = [
      liveOwned[0],
      { ...liveOwned[1], scopeId: f.restrictedScopeId },
      { ...liveOwned[2], incarnation: 'wrong-incarnation' },
      { ...liveOwned[2], state: 'tombstone' as const },
    ];
    const partial = await f.primary.confirmBatch(tampered, check);
    expect([...partial]).toEqual([liveOwned[0].resourceId]);

    // 2b. Primary DB state transition to tombstone rejects even an unmodified ownership tuple
    f.db.prepare('UPDATE project_content_entities SET deleted = 1 WHERE project_id = ? AND resource_id = ?')
      .run(f.projectId, liveOwned[2].resourceId);
    f.db.prepare('UPDATE resource_ownership SET state = \'tombstone\', scope_id = NULL, access_version = access_version + 1 WHERE project_id = ? AND resource_id = ?')
      .run(f.projectId, liveOwned[2].resourceId);
    const afterTombstone = await f.primary.confirmBatch(liveOwned, check);
    expect([...afterTombstone].sort()).toEqual([liveOwned[0].resourceId, liveOwned[1].resourceId].sort());
    const remainingLive = liveOwned.slice(0, 2);

    // 3. Stale accessRevision rejects the entire batch
    const staleRev = await f.primary.confirmBatch(remainingLive, { ...check, accessRevision: check.accessRevision + 1 });
    expect(staleRev.size).toBe(0);

    // 4. Disabled sourcePolicy rejects the entire batch
    f.db.prepare('UPDATE root_source_pins SET enabled = 0 WHERE slot = \'content\'').run();
    expect((await f.primary.confirmBatch(remainingLive, check)).size).toBe(0);
    f.db.prepare('UPDATE root_source_pins SET enabled = 1 WHERE slot = \'content\'').run();
    // Re-read updated revision after pin toggle
    const afterPin = f.db.prepare('SELECT revision FROM root_source_deployments WHERE deployment_id = ?').get('origin-policy-v1') as { revision: number };
    const refreshedCheck = { ...check, sourcePolicy: { slot: 'content' as const, ...f.seal, revision: afterPin.revision } };
    expect((await f.primary.confirmBatch(remainingLive, refreshedCheck)).size).toBe(2);

    // 5. Revoked session rejects the entire batch (both confirmBatch and SqlProjectMemoryPrimary.confirmBatch)
    await f.sessions.revoke(proof.sessionId, proof.personId, Math.floor(Date.now() / 1000));
    expect((await f.primary.confirmBatch(remainingLive, refreshedCheck)).size).toBe(0);
    const memPrimary = new SqlProjectMemoryPrimary(f.sql);
    const memRows = await memPrimary.listKinds(f.projectId, [PROJECT_MEMORY_KINDS.notes]);
    expect((await memPrimary.confirmBatch(memRows, { ...refreshedCheck, sourcePolicy: { slot: 'content', ...f.seal, revision: afterPin.revision } })).size).toBe(0);
  });

  it('coalesces 10 concurrent SqlRegistry.bySubdomain and freshCoalescedRegistryFor lookups into 1 SQL query while keeping sequential reads fresh', async () => {
    const db = new DatabaseSync(':memory:');
    databases.push(db);
    db.exec('PRAGMA foreign_keys = ON');
    for (const migration of REGISTRY_MIGRATIONS) db.exec(migration.sql);
    const counter = countingSqlOf(db, 30);
    const seedReg = new SqlRegistry(counter.sql);
    const person = await seedReg.signIn({ issuer: 'https://oidc.test', subject: 'coal-owner', login: 'CoalOwner' });
    await seedReg.setProjectLimit(person, 5);
    const created = await seedReg.create({ subdomain: 'coal-site', owner: person, status: 'active' });
    if (!created.ok) throw new Error(created.message);

    counter.reset();
    // 10 separate SqlRegistry instances over the same ISqlDatabase arriving concurrently -> 1 SQL query
    const results = await Promise.all(
      Array.from({ length: 10 }, () => new SqlRegistry(counter.sql).bySubdomain('coal-site')),
    );
    expect(results.every((r) => r?.id === created.project.id)).toBe(true);
    expect(counter.queries()).toBe(1);

    // Concurrent freshCoalescedRegistryFor over a stable cacheBinding -> 1 SQL query
    const binding = {};
    counter.reset();
    const freshResults = await Promise.all(
      Array.from({ length: 10 }, () => freshCoalescedRegistryFor(counter.sql, binding, 'vps').bySubdomain('coal-site')),
    );
    expect(freshResults.every((r) => r?.id === created.project.id)).toBe(true);
    expect(counter.queries()).toBe(1);

    // Sequential read after mutation MUST NOT return stale data
    await seedReg.setStatus(created.project.id, 'suspended');
    const afterStatus = await freshCoalescedRegistryFor(counter.sql, binding, 'vps').bySubdomain('coal-site');
    expect(afterStatus?.status).toBe('suspended');
  });

  it('coalesces concurrent ProjectPermissionCatalogues snapshots, reuses immutable release manifests via conditional index GET, and fails closed on outage', async () => {
    const counts = new Map<string, number>();
    let outage = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const pathname = new URL(req.url).pathname;
      counts.set(pathname, (counts.get(pathname) ?? 0) + 1);
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (outage) throw new Error('store unavailable');
      if (pathname.endsWith('/index.json')) {
        if (req.headers.get('if-none-match') === '"idx-v1"') return new Response(null, { status: 304, headers: { etag: '"idx-v1"' } });
        return Response.json({ version: 1, palettes: { '@acme/ui': { latest: '1.0.0', versions: ['1.0.0'] } } }, { headers: { etag: '"idx-v1"' } });
      }
      if (pathname.endsWith('/@acme/ui@1.0.0/manifest.json')) {
        return Response.json({
          version: 1,
          pkg: '@acme/ui',
          release: '1.0.0',
          entities: [{ id: '@acme/ui@1.0.0/main/component', reference: { namespace: '@acme/ui', name: 'main', version: '1.0.0', type: 'component' } }],
        });
      }
      return new Response(null, { status: 404 });
    };
    const providers: IStoreConnector[] = [{ name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://perm.test/' } }];
    const catalogues = new ProjectPermissionCatalogues(fetchImpl);

    // 10 parallel fresh snapshots -> 1 index GET + 1 immutable manifest GET
    const batch = await Promise.all(Array.from({ length: 10 }, () => catalogues.snapshot(providers, [], true)));
    expect(batch).toHaveLength(10);
    expect(counts.get('/index.json')).toBe(1);
    expect(counts.get('/@acme/ui@1.0.0/manifest.json')).toBe(1);

    // Subsequent sequential fresh snapshot -> 1 conditional index GET (304) + 0 manifest GETs
    const codes: number[] = [];
    const next = await catalogues.snapshot(providers, [], true, code => codes.push(code));
    expect(codes).toEqual([304]);
    expect(next.entries.length).toBeGreaterThan(0);
    expect(counts.get('/index.json')).toBe(2);
    expect(counts.get('/@acme/ui@1.0.0/manifest.json')).toBe(1);

    // Outage on fresh snapshot MUST fail closed rather than serving stale permissions
    outage = true;
    await expect(catalogues.snapshot(providers, [], true)).rejects.toThrow(/permission catalogue is unavailable/i);
  });
});
