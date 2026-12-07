import { afterEach, describe, expect, it } from 'vitest';
import { SqlProjectCataloguePublish, SqlResourceReconciler } from '../../tenancy/src/tenancy';
import { cleanupProjectIo, projectIoFixture } from './projectIoFixture';

afterEach(cleanupProjectIo);

describe('expired uncertain service handshake reconciliation (PM-0023)', () => {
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
