import { afterEach, describe, expect, it } from 'vitest';
import { SqlProjectCataloguePublish, SqlProjectRetirements, SqlResourceReconciler } from '../../tenancy/src/tenancy';
import { cleanupProjectIo, projectIoFixture } from './projectIoFixture';

afterEach(cleanupProjectIo);

async function interruptedServices() {
  const f = await projectIoFixture();
  const { db, projectId, initial: { catalogue } } = f;
  db.exec(`INSERT INTO projects(id,subdomain,status,mode,storage_prefix,created_at)
           VALUES ('publisher','publisher','active','shared','projects/publisher/','fixture'),
                  ('other','other','active','shared','projects/other/','fixture')`);
  const attempt = (id: string, end: number, consumer = projectId, generation = catalogue.sourceGeneration) => {
    db.prepare(`INSERT INTO service_technical_attempts
      (proof_digest,consumer_project_id,consumer_source_key,consumer_generation,publisher_project_id,publisher_source_key,
       publisher_generation,consumer_origin,publisher_origin,brand,version,grant_json,expires_at_ms,state,publisher_state)
      VALUES (?,?,?,?, 'publisher',?,1,?, 'https://publisher.test',?,'1.0.0','[]',?,'active','claimed')`)
      .run(id, consumer, catalogue.sourceKey, generation, catalogue.sourceKey, 'https://' + consumer + '.test', id, end);
  };
  const operation = (id: string, end: number, permission = 'services.defaults', owner = projectId) => {
    db.prepare(`INSERT INTO project_io_operations
      (operation_id,nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,
       provider_generation,payload_digest,credential_key,original_proof,credential_end_ms,state,created_at_ms)
      VALUES (?,?,?,?,'services',?,?,?,?,?,?,?,?,'active',?)`)
      .run(id, crypto.randomUUID(), 'a'.repeat(64), owner, permission, catalogue.sourceKey, catalogue.sourceGeneration,
        'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), JSON.stringify(f.initial.proof), end, f.now() - 1000);
    db.prepare(`INSERT INTO project_io_steps (operation_id,step_id,nonce,request_digest,state,started_at_ms)
                VALUES (?,'install',?,?,'claimed',?)`).run(id, crypto.randomUUID(), 'e'.repeat(64), f.now());
  };
  const reconciler = new SqlResourceReconciler(f.sql);
  return {
    ...f, attempt, operation, retirements: new SqlProjectRetirements(f.sql),
    reconcile: (nowMs?: number) => reconciler.reconcileExpiredServiceAttempts({ projectId, nowMs }),
    technical: (id: string) => db.prepare('SELECT state,publisher_state,installation_id FROM service_technical_attempts WHERE proof_digest=?').get(id),
    status: (id: string) => db.prepare(`SELECT o.state,s.state AS step,s.result_status FROM project_io_operations o
      JOIN project_io_steps s USING(operation_id) WHERE operation_id=? AND step_id='install'`).get(id),
  };
}

describe('expired service handshake reconciliation (PM-0023)', () => {
  it('releases the two locks independently at SQL expiry without inventing an installation or an HTTP result', async () => {
    const f = await interruptedServices();
    const end = f.now() + 600_000;
    f.attempt('proof', f.now() + 300_000);
    f.operation('connect', end);
    expect(await f.reconcile(end)).toEqual({ technicalAttempts: 0, serviceOperations: 0 });
    expect(await f.retirements.busyReasons(f.projectId)).toMatchObject({ serviceTechnical: true, projectIo: true });
    f.advance(300_000);
    expect(await f.reconcile()).toEqual({ technicalAttempts: 1, serviceOperations: 0 });
    expect(f.technical('proof')).toEqual({ state: 'completed', publisher_state: 'completed', installation_id: null });
    expect(f.status('connect')).toEqual({ state: 'active', step: 'claimed', result_status: null });
    expect(await f.retirements.busy(f.projectId)).toBe(true);
    f.advance(300_000);
    expect(await f.reconcile()).toEqual({ technicalAttempts: 0, serviceOperations: 1 });
    expect(f.status('connect')).toEqual({ state: 'completed', step: 'uncertain', result_status: null });
    expect(await f.retirements.busy(f.projectId)).toBe(false);
    expect(await f.reconcile()).toEqual({ technicalAttempts: 0, serviceOperations: 0 });
  });

  it('keeps live and unrelated grants intact and refuses to infer outcomes for arbitrary external mutations', async () => {
    const f = await interruptedServices();
    const end = f.now() + 10_000;
    f.attempt('first', end);
    f.attempt('second', end + 1);
    f.attempt('unrelated', end, 'other');
    f.operation('connect', end);
    f.operation('foreign', end, 'services.defaults', 'other');
    f.operation('manual', end, 'services.manage');
    f.operation('release', end, 'code.release');
    f.operation('replace', end);
    f.db.prepare(`INSERT INTO project_io_steps (operation_id,step_id,nonce,request_digest,state,started_at_ms,result_status)
                  VALUES ('replace','prior',?,?,'confirmed',?,204)`).run(crypto.randomUUID(), 'f'.repeat(64), f.now() - 500);
    f.advance(10_000);
    expect(await f.reconcile()).toEqual({ technicalAttempts: 1, serviceOperations: 0 });
    expect(f.technical('second')).toMatchObject({ state: 'active', publisher_state: 'claimed' });
    f.advance(1);
    expect(await f.reconcile(end + 1)).toEqual({ technicalAttempts: 1, serviceOperations: 1 });
    expect(f.status('connect')).toMatchObject({ state: 'completed' });
    expect(f.technical('unrelated')).toMatchObject({ state: 'active', publisher_state: 'claimed' });
    for (const id of ['foreign', 'manual', 'release', 'replace']) {
      expect(f.status(id)).toEqual({ state: 'active', step: 'claimed', result_status: null });
    }
    expect(await f.retirements.busy(f.projectId)).toBe(true);
  });

  it('does not use an older source or a non-overlapping proof to clear an interrupted install', async () => {
    const f = await interruptedServices();
    f.attempt('old', f.now() - 1);
    f.attempt('different-generation', f.now() + 1, f.projectId, f.initial.catalogue.sourceGeneration + 1);
    f.operation('connect', f.now() + 10_000);
    f.advance(10_000);
    expect(await f.reconcile()).toEqual({ technicalAttempts: 2, serviceOperations: 0 });
    expect(f.status('connect')).toMatchObject({ state: 'active', step: 'claimed' });
  });

  it('settles expired uncertain service attempts and operations while preserving unexpired ones', async () => {
    const f = await projectIoFixture();
    const expiredAt = f.now() - 60_000;
    const futureAt = f.now() + 60_000;

    f.db.prepare(
      `INSERT INTO service_technical_attempts
        (proof_digest, consumer_project_id, consumer_source_key, consumer_generation, publisher_project_id, publisher_source_key, publisher_generation, consumer_origin, publisher_origin, brand, version, grant_json, expires_at_ms, state, publisher_state)
       VALUES (?, ?, ?, ?, NULL, NULL, NULL, 'https://a.test', 'https://p.test', '@mosetta/assistant', '0.0.10', '[]', ?, 'uncertain', 'uncertain')`,
    ).run('a'.repeat(64), f.projectId, f.initial.catalogue.sourceKey, f.initial.catalogue.sourceGeneration, expiredAt);

    f.db.prepare(
      `INSERT INTO service_technical_attempts
        (proof_digest, consumer_project_id, consumer_source_key, consumer_generation, publisher_project_id, publisher_source_key, publisher_generation, consumer_origin, publisher_origin, brand, version, grant_json, expires_at_ms, state, publisher_state)
       VALUES (?, ?, ?, ?, NULL, NULL, NULL, 'https://b.test', 'https://p.test', '@mosetta/other', '0.0.10', '[]', ?, 'uncertain', 'uncertain')`,
    ).run('b'.repeat(64), f.projectId, f.initial.catalogue.sourceKey, f.initial.catalogue.sourceGeneration, futureAt);

    const staleOpId = crypto.randomUUID();
    f.db.prepare(
      `INSERT INTO project_io_operations
        (operation_id, nonce, capability_hash, project_id, target_name, permission, source_key, source_generation, provider_generation, payload_digest, credential_key, original_proof, source_policy, credential_end_ms, state, created_at_ms)
       VALUES (?, ?, ?, ?, 'services', 'services.defaults', ?, ?, ?, ?, ?, ?, NULL, ?, 'uncertain', ?)`,
    ).run(
      staleOpId,
      crypto.randomUUID(),
      'c'.repeat(64),
      f.projectId,
      f.initial.catalogue.sourceKey,
      f.initial.catalogue.sourceGeneration,
      'd'.repeat(64),
      'e'.repeat(64),
      'f'.repeat(64),
      JSON.stringify(f.initial.proof),
      expiredAt,
      expiredAt - 1_000,
    );
    f.db.prepare(
      `INSERT INTO project_io_steps (operation_id, step_id, nonce, request_digest, state, started_at_ms)
       VALUES (?, ?, ?, ?, 'uncertain', ?)`,
    ).run(staleOpId, crypto.randomUUID(), crypto.randomUUID(), '1'.repeat(64), expiredAt - 500);

    // Unexpired uncertain row still cannot be settled by trigger or reconciler.
    expect(() => f.db.prepare('UPDATE service_technical_attempts SET state = \'completed\' WHERE proof_digest = ?').run('b'.repeat(64))).toThrow('Technical intent cannot restart');

    const reconciler = new SqlResourceReconciler(f.sql);
    const first = await reconciler.reconcileExpiredServiceAttempts({ projectId: f.projectId });
    expect(first).toEqual({ technicalAttempts: 1, serviceOperations: 1 });

    // Expired row is now settled; unexpired row remains uncertain until expiry.
    expect(f.db.prepare('SELECT state, publisher_state FROM service_technical_attempts WHERE proof_digest = ?').get('a'.repeat(64)))
      .toEqual({ state: 'completed', publisher_state: 'completed' });
    expect(f.db.prepare('SELECT state FROM service_technical_attempts WHERE proof_digest = ?').get('b'.repeat(64)))
      .toEqual({ state: 'uncertain' });
    expect(f.db.prepare('SELECT state FROM project_io_operations WHERE operation_id = ?').get(staleOpId))
      .toEqual({ state: 'completed' });

    // Once the second row also expires and is reconciled, catalogue.begin() succeeds cleanly.
    f.advance(120_000);
    const second = await reconciler.reconcileExpiredServiceAttempts({ projectId: f.projectId });
    expect(second).toEqual({ technicalAttempts: 1, serviceOperations: 0 });

    await f.engine.open(f.operation);
    const catalogue = new SqlProjectCataloguePublish(f.sql, f.operation, f.read, f.now);
    await expect(catalogue.begin()).resolves.toBeUndefined();
  });
});
