import { afterEach, describe, expect, it } from 'vitest';
import { SqlProjectCataloguePublish } from '../../tenancy/src/projectIo/sqlCataloguePublish';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { RESOURCE_CATALOGUE_TRANSITION_GUARD } from '../../tenancy/src/resources/reserveSql';
import { projectIoFixture, cleanupProjectIo } from './projectIoFixture';

afterEach(cleanupProjectIo);
const digest = 'f'.repeat(64);
describe('owned catalogue publication', () => {
  it('lets an independent editor revalidate unchanged rights while the affected global publication stays blocked', async () => {
    const f = await projectIoFixture();
    await f.registry.setProjectLimit(f.person, 3);
    const tenant = await f.registry.create({ subdomain: 'independent', owner: f.person });
    if (!tenant.ok) throw new Error('Tenant fixture failed');
    await f.registry.setStatus(tenant.project.id, 'active');
    f.db.prepare('UPDATE projects SET ready=1,disabled_distributions=? WHERE id=?').run('["news"]', tenant.project.id);
    const cache = new SqlProjectResourceCatalogues(f.sql), key = 'b'.repeat(64);
    const existing = await cache.source(tenant.project.id);
    await cache.bindSource(tenant.project.id, existing.sourceGeneration, key);
    const source = () => cache.source(tenant.project.id);
    await cache.materialize(await source(), key, [], f.now(), f.now() + 90000);
    const operation = { ...f.operation, target: { ...f.operation.target, name: 'platform' } };
    await f.engine.open(operation);
    const publish = new SqlProjectCataloguePublish(f.sql, operation, f.read, f.now);
    await publish.begin({ digest, public: digest, private: digest, changedBrands: ['news'], before: { public: null, private: null } });
    await publish.abandon();
    const admitted = (id: string) => f.db.prepare('SELECT p.id FROM projects p WHERE p.id=?' + RESOURCE_CATALOGUE_TRANSITION_GUARD).get(id);
    expect(admitted(tenant.project.id)).toBeUndefined();
    const checked = Date.now() + 20;
    await expect(cache.materialize(await source(), key, [{ name: 'test.access', target: 'project' }], checked, checked + 90000)).rejects.toMatchObject({ status: 503 });
    await cache.materialize(await source(), key, [], checked, checked + 90000);
    expect(admitted(tenant.project.id)).toBeDefined();
    expect(admitted(f.projectId)).toBeUndefined();
    f.db.prepare('UPDATE projects SET disabled_distributions=NULL WHERE id=?').run(tenant.project.id);
    expect(admitted(tenant.project.id)).toBeUndefined();
  });
  it('publishes normally and invalidates all actual attached consumers using exactly one owned generation', async () => {
    const f = await projectIoFixture();
    await f.registry.ensureOwnPalette(f.projectId);
    // Attachment is a separate prior configuration change, before capture of this operation.
    const initial = await f.authority.read();
    const operation = { ...f.operation, target: { ...f.operation.target, sourceGeneration: initial.catalogue.sourceGeneration } };
    const consumer = await f.registry.create({ subdomain: 'consumer', owner: f.person });
    // Creation quota is unrelated to a publication's affected-set authority.
    if (!consumer.ok) {
      await f.registry.setProjectLimit(f.person, 3);
    }
    const made = consumer.ok ? consumer : await f.registry.create({ subdomain: 'consumer', owner: f.person });
    if (!made.ok) throw new Error('Consumer fixture failed');
    await f.registry.setStatus(made.project.id, 'active'); f.db.prepare('UPDATE projects SET ready=1 WHERE id=?').run(made.project.id);
    f.db.prepare('UPDATE project_resource_catalogues SET source_key=? WHERE project_id=?').run('e'.repeat(64), made.project.id);
    f.db.prepare('INSERT INTO palette_attachments(project_id,brand,attached_at) VALUES(?,?,?)').run(made.project.id, 'project', 'now');
    const read = () => f.authority.read(operation.target);
    const engine = new (f.engine.constructor as typeof import('../../tenancy/src/projectIo/sqlProjectIo').SqlProjectIo)(f.sql, read, f.now);
    const handle = await engine.open(operation);
    const publish = new SqlProjectCataloguePublish(f.sql, operation, read, f.now);
    const before = f.db.prepare('SELECT project_id,source_generation FROM project_resource_catalogues ORDER BY project_id').all();
    await publish.begin();
    const affected = f.db.prepare('SELECT * FROM project_io_catalogue_projects').all(); expect(affected).toHaveLength(2);
    for (const row of before) expect(affected.find((one) => one.project_id === row.project_id)?.next_generation).toBe(Number(row.source_generation) + 1);
    await expect(engine.step(handle, 'concurrent-protected-write', digest, () => Promise.resolve({ confirmed: true, status: 200, value: true }))).rejects.toMatchObject({ status: 503 });
    // That independent denied operation poisons its own operation; use a separate publication fixture below.
  });
  it('finishes a normal two-catalogue commit and rematerializes rather than retaining an old catalogue', async () => {
    const f = await projectIoFixture(); await f.engine.open(f.operation);
    const publish = new SqlProjectCataloguePublish(f.sql, f.operation, f.read, f.now); await publish.begin(); let sent = 0;
    for (const side of ['public', 'private']) expect(await publish.step(digest, (checkpoint) => {
      checkpoint(); sent++; return Promise.resolve({ confirmed: true, status: 200, value: side });
    })).toBe(side);
    await publish.finish(); expect(sent).toBe(2);
    expect(f.db.prepare('SELECT state FROM project_io_catalogues').get()!.state).toBe('completed');
    expect(f.db.prepare('SELECT operations_hash FROM project_resource_catalogues').get()!.operations_hash).toBeNull();
  });
  it('does not adopt a concurrent provider generation or unlock an ambiguous catalogue commit', async () => {
    const f = await projectIoFixture(); await f.engine.open(f.operation);
    const publish = new SqlProjectCataloguePublish(f.sql, f.operation, f.read, f.now); await publish.begin(); let sent = 0;
    await expect(publish.step(digest, () => {
      sent++; return Promise.reject(new Error('Committed reply unknown'));
    })).rejects.toMatchObject({ status: 503 });
    await expect(publish.step(digest, () => {
      sent++; return Promise.resolve({ confirmed: true, status: 200, value: true });
    })).rejects.toMatchObject({ status: 503 });
    expect(sent).toBe(1); expect(f.db.prepare('SELECT state FROM project_io_catalogues').get()!.state).toBe('uncertain');
    await expect(publish.finish()).rejects.toMatchObject({ status: 503 });
  });
  it('keeps the short catalogue phase bounded instead of extending its decision after a slow first commit', async () => {
    const f = await projectIoFixture(); await f.engine.open(f.operation);
    const publish = new SqlProjectCataloguePublish(f.sql, f.operation, f.read, f.now); await publish.begin(); let sent = 0;
    await publish.step(digest, () => {
      sent++; f.advance(11000); return Promise.resolve({ confirmed: true, status: 200, value: true });
    });
    await expect(publish.step(digest, () => {
      sent++; return Promise.resolve({ confirmed: true, status: 200, value: true });
    })).rejects.toMatchObject({ status: 403 }); expect(sent).toBe(1);
  });
  it('publishes a global platform catalogue even when client projects have active/uncertain mutations, creations, or retired rows', async () => {
    const f = await projectIoFixture();
    await f.registry.setProjectLimit(f.person, 4);
    const tenant = await f.registry.create({ subdomain: 'tenant', owner: f.person });
    const retired = await f.registry.create({ subdomain: 'retired', owner: f.person });
    if (!tenant.ok || !retired.ok) throw new Error('Tenant fixture failed');
    await f.registry.setStatus(tenant.project.id, 'active');
    f.db.prepare('UPDATE projects SET ready=1 WHERE id=?').run(tenant.project.id);
    f.db.prepare('UPDATE project_resource_catalogues SET source_key=? WHERE project_id=?').run('e'.repeat(64), tenant.project.id);
    f.db.prepare('UPDATE projects SET status=\'deleted\' WHERE id=?').run(retired.project.id);

    // Seed busy/uncertain client activity across remaining tenant tables (including an abandoned creation referencing template).
    f.db.prepare(`INSERT INTO project_creations(id,request_id,person_id,project_id,template_project_id,request_digest,request_json,project_json,template_json,source_key,source_generation,proof_json,source_policy_json,nonce,state,created_at_ms)
      VALUES('cre-1','req-1',?,?,?,?,'{}','{}','{}',?,1,'{}','{}','n2','uncertain',?)`).run(f.person.id, retired.project.id, tenant.project.id, digest, 'e'.repeat(64), f.now());
    f.db.prepare(`INSERT INTO project_io_operations(operation_id,nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,provider_generation,payload_digest,credential_key,original_proof,credential_end_ms,state,created_at_ms)
      VALUES('other-io','n3',?,?,'palettes/tenant','code.release',?,1,?,?,?,'{}',?,'active',?)`)
      .run(digest, tenant.project.id, 'e'.repeat(64), digest, digest, digest, f.now() + 60000, f.now());
    f.db.prepare(`INSERT INTO service_technical_attempts(proof_digest,consumer_project_id,consumer_source_key,consumer_generation,publisher_project_id,consumer_origin,publisher_origin,brand,version,grant_json,expires_at_ms,state,publisher_state)
      VALUES(?,?,?,1,NULL,'https://tenant.test','https://foreign.example','assistant','1.0.0','[]',?,'active','none')`)
      .run('b'.repeat(64), tenant.project.id, 'e'.repeat(64), f.now() + 60000);

    // Seed cached operations_hash on tenant to verify finish() invalidates it without bumping tenant's source_generation.
    f.db.prepare('UPDATE project_resource_catalogues SET operations_hash=?,operations_json=\'[]\',checked_at_ms=?,expires_at_ms=? WHERE project_id=?')
      .run(digest, f.now(), f.now() + 60000, tenant.project.id);
    const tenantGenBefore = (f.db.prepare('SELECT source_generation FROM project_resource_catalogues WHERE project_id=?').get(tenant.project.id) as { source_generation: number }).source_generation;

    const platformOp = { ...f.operation, target: { ...f.operation.target, name: 'platform' } };
    const read = () => f.authority.read(platformOp.target);
    const engine = new (f.engine.constructor as typeof import('../../tenancy/src/projectIo/sqlProjectIo').SqlProjectIo)(f.sql, read, f.now);
    await engine.open(platformOp);
    const publish = new SqlProjectCataloguePublish(f.sql, platformOp, read, f.now);
    await publish.begin();

    const affected = f.db.prepare('SELECT project_id FROM project_io_catalogue_projects WHERE operation_id=? ORDER BY project_id').all(platformOp.id) as { project_id: string }[];
    // Global platform publish only owns the platform target's generation, never bumping unrelated tenant projects.
    expect(affected.map((row) => row.project_id)).toEqual([f.projectId]);
    expect((f.db.prepare('SELECT source_generation FROM project_resource_catalogues WHERE project_id=?').get(tenant.project.id) as { source_generation: number }).source_generation).toBe(tenantGenBefore);

    await publish.step(digest, (checkpoint) => {
      checkpoint(); return Promise.resolve({ confirmed: true, status: 200, value: 'public' });
    });
    await publish.finish();
    expect(f.db.prepare('SELECT state FROM project_io_catalogues WHERE operation_id=?').get(platformOp.id)!.state).toBe('completed');
    expect(f.db.prepare('SELECT operations_hash FROM project_resource_catalogues WHERE project_id=?').get(tenant.project.id)!.operations_hash).toBeNull();
  });
  it('ignores orphaned idle active operations on the target while still blocking uncertain or in-flight steps', async () => {
    const f = await projectIoFixture();
    // Orphaned active operation on the same target with zero unconfirmed steps must not deadlock future pushes.
    const orphanOp = { ...f.operation, id: crypto.randomUUID(), nonce: crypto.randomUUID(), target: { ...f.operation.target, name: 'platform' } };
    const platformOp = { ...f.operation, id: crypto.randomUUID(), nonce: crypto.randomUUID(), target: { ...f.operation.target, name: 'platform' } };
    const read = () => f.authority.read(platformOp.target);
    const engine = new (f.engine.constructor as typeof import('../../tenancy/src/projectIo/sqlProjectIo').SqlProjectIo)(f.sql, read, f.now);
    const orphanHandle = await engine.open(orphanOp);
    await engine.open(platformOp);

    // An in-flight claimed step on the orphan MUST still block begin().
    f.db.prepare(`INSERT INTO project_io_steps(operation_id,step_id,nonce,request_digest,state,started_at_ms)
      VALUES(?,'step-1','n1',?,'claimed',?)`).run(orphanOp.id, digest, f.now());
    const blocked = new SqlProjectCataloguePublish(f.sql, platformOp, read, f.now);
    await expect(blocked.begin()).rejects.toMatchObject({ status: 503 });

    // Once that step is confirmed (idle orphan), begin() succeeds and fences out the orphan via source_generation.
    f.db.prepare('UPDATE project_io_steps SET state=\'confirmed\',result_status=200 WHERE operation_id=? AND step_id=\'step-1\'').run(orphanOp.id);
    const publish = new SqlProjectCataloguePublish(f.sql, platformOp, read, f.now);
    await publish.begin();
    await expect(engine.step(orphanHandle, 'late-write', digest, () => Promise.resolve({ confirmed: true, status: 200, value: true }))).rejects.toMatchObject({ status: 503 });
    await publish.step(digest, (checkpoint) => {
      checkpoint(); return Promise.resolve({ confirmed: true, status: 200, value: 'public' });
    });
    await publish.finish();
    expect(f.db.prepare('SELECT state FROM project_io_catalogues WHERE operation_id=?').get(platformOp.id)!.state).toBe('completed');
  });
});
