import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SqlCatalogueRecovery } from '../src/projectIo/sqlCatalogueRecovery';
import { SqlRegistry } from '../src/sql';
import { d1Like, migrated } from './sqlite';

const databases: DatabaseSync[] = [];
const hashes = { public: 'a'.repeat(64), private: 'b'.repeat(64) };

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

async function fixture(policyFormat: 'array' | 'object' = 'array') {
  const db = migrated();
  databases.push(db);
  const sql = d1Like(db);
  const registry = new SqlRegistry(sql);
  const owner = await registry.signIn({ issuer: 'https://idp.example', subject: 'legacy-catalogue', login: 'Owner' });
  await registry.setProjectLimit(owner, 1);
  const target = await registry.create({ subdomain: 'catalogue', owner, status: 'active' });
  if (!target.ok) throw new Error('Legacy publication fixture failed');
  const id = target.project.id;
  const sourceKey = 'c'.repeat(64);
  db.prepare('UPDATE projects SET ready=1 WHERE id=?').run(id);
  db.prepare(`UPDATE project_resource_catalogues SET source_key=?,source_generation=2,operations_hash=?,operations_json='[]',checked_at_ms=1,expires_at_ms=2
 WHERE project_id=?`).run(sourceKey, hashes.public, id);
  db.exec(`INSERT INTO root_source_deployments VALUES('deployment',1,1);
 INSERT INTO root_source_pins VALUES('deployment','platform','api','code','server.js',NULL,'integrity','https://code.test/server.js',1)`);
  const revision = db.prepare('SELECT revision FROM root_source_deployments WHERE deployment_id=\'deployment\'').get()?.revision;
  const sourcePolicy = JSON.stringify(policyFormat === 'array'
    ? ['platform', 'deployment', revision, 'api']
    : { slot: 'platform', deploymentId: 'deployment', revision, pinId: 'api' });
  db.prepare(`INSERT INTO project_io_operations(operation_id,nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,
 provider_generation,payload_digest,credential_key,original_proof,source_policy,credential_end_ms,state,created_at_ms)
 VALUES('legacy','nonce','capability',?,'platform','code.release',?,1,'provider','payload','credential','{}',?,0,'active',0)`).run(id, sourceKey, sourcePolicy);
  db.exec('INSERT INTO project_io_catalogues VALUES(\'legacy\',NULL,\'{}\',0,\'pending\')');
  db.prepare('INSERT INTO project_io_catalogue_projects VALUES(\'legacy\',?,?,1,2)').run(id, sourceKey);
  for (const step of ['artifact', 'public', 'private']) db.prepare('INSERT INTO project_io_steps VALUES(\'legacy\',?,?,\'request\',\'confirmed\',0,200)').run(step, step);
  for (const side of ['public', 'private'] as const) db.prepare('INSERT INTO project_io_catalogue_index_steps VALUES(\'legacy\',?,?,?)').run(side, side, hashes[side]);
  return { db, id, recovery: new SqlCatalogueRecovery(sql) };
}

function savePendingPlan(db: DatabaseSync): string {
  const digest = 'e'.repeat(64);
  db.prepare('INSERT INTO project_io_catalogue_plans VALUES(\'legacy\',?,?,?,NULL,NULL,NULL,0)').run(digest, hashes.public, hashes.private);
  db.exec('UPDATE project_io_steps SET state=\'claimed\',result_status=NULL WHERE step_id=\'private\'');
  return digest;
}

describe('saved catalogue plan source pin', () => {
  it.each(['array', 'object'] as const)('settles a plan whose %s pin is current', async (format) => {
    const { db, recovery } = await fixture(format);
    const digest = savePendingPlan(db);
    await expect(recovery.check('legacy', digest)).resolves.toBeUndefined();
    await expect(recovery.settle('legacy', digest)).resolves.toBeUndefined();
    expect(await recovery.read('legacy')).toMatchObject({ state: 'completed', operation_state: 'completed' });
    expect(db.prepare('SELECT state,result_status FROM project_io_steps WHERE step_id=\'private\'').get())
      .toEqual({ state: 'confirmed', result_status: 200 });
  });

  it.each(['array', 'object'] as const)('rejects a plan whose %s pin was revoked before settlement', async (format) => {
    const { db, recovery } = await fixture(format);
    const digest = savePendingPlan(db);
    await expect(recovery.check('legacy', digest)).resolves.toBeUndefined();
    db.exec('UPDATE root_source_pins SET enabled=0 WHERE deployment_id=\'deployment\'');
    await expect(recovery.check('legacy', digest)).rejects.toMatchObject({ status: 503 });
    await expect(recovery.settle('legacy', digest)).rejects.toThrow();
    expect(await recovery.read('legacy')).toMatchObject({ state: 'pending', operation_state: 'active' });
    expect(db.prepare('SELECT state,result_status FROM project_io_steps WHERE step_id=\'private\'').get())
      .toEqual({ state: 'claimed', result_status: null });
  });
});

describe('confirmed legacy catalogue indexes', () => {
  it('settles both journals and clears cached rights only for the pair observed by the caller', async () => {
    const { db, id, recovery } = await fixture();
    const observed = await recovery.confirmedLegacyIndexes('legacy');
    expect(observed).toEqual(hashes);
    const otherHash = 'd'.repeat(64);
    const updateHash = db.prepare('UPDATE project_io_catalogue_index_steps SET body_hash=? WHERE side=\'private\'');
    updateHash.run(otherHash);
    expect(await recovery.settleConfirmedLegacyIndexes('legacy', observed!)).toBe(false);
    expect(await recovery.read('legacy')).toMatchObject({ state: 'pending', operation_state: 'active' });
    updateHash.run(hashes.private);
    expect(await recovery.settleConfirmedLegacyIndexes('legacy', observed!)).toBe(true);
    expect(await recovery.read('legacy')).toMatchObject({ state: 'completed', operation_state: 'completed' });
    expect(db.prepare('SELECT operations_hash, operations_json, source_generation FROM project_resource_catalogues WHERE project_id=?').get(id))
      .toEqual({ operations_hash: null, operations_json: null, source_generation: 2 });
    expect(await recovery.settleConfirmedLegacyIndexes('legacy', observed!)).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS count FROM project_io_steps WHERE result_status=200').get()?.count).toBe(3);
  });

  it.each([
    ['missing index', 'DELETE FROM project_io_catalogue_index_steps WHERE side=\'private\''],
    ['duplicate public index', 'INSERT INTO project_io_catalogue_index_steps VALUES(\'legacy\',\'artifact\',\'public\',lower(hex(zeroblob(32))))'],
    ['malformed hash', 'UPDATE project_io_catalogue_index_steps SET body_hash=replace(body_hash,\'b\',\'g\') WHERE side=\'private\''],
    ['trailing data after NUL in hash', 'UPDATE project_io_catalogue_index_steps SET body_hash=body_hash||char(0)||\'b\' WHERE side=\'private\''],
    ['unconfirmed write', 'UPDATE project_io_steps SET state=\'claimed\' WHERE step_id=\'private\''],
    ['unsuccessful write', 'UPDATE project_io_steps SET result_status=412 WHERE step_id=\'public\''],
    ['missing result', 'UPDATE project_io_steps SET result_status=NULL WHERE step_id=\'artifact\''],
    ['active lease', 'UPDATE project_io_catalogues SET deadline_ms=32503680000000'],
    ['changed source generation', 'UPDATE project_resource_catalogues SET source_generation=3 WHERE source_key IS NOT NULL'],
    ['revoked deployment pin', 'UPDATE root_source_pins SET enabled=0 WHERE deployment_id=\'deployment\''],
    ['trace', 'INSERT INTO project_io_catalogue_traces VALUES(\'legacy\',\'artifact\',\'releases/trace.json\',lower(hex(zeroblob(32))))'],
    ['saved plan', 'INSERT INTO project_io_catalogue_plans VALUES(\'legacy\',lower(hex(zeroblob(32))),lower(hex(zeroblob(32))),lower(hex(zeroblob(32))),NULL,NULL,NULL,0)'],
  ])('refuses recovery with %s even when the previous observation was eligible', async (_label, change) => {
    const { db, recovery } = await fixture();
    const observed = await recovery.confirmedLegacyIndexes('legacy');
    expect(observed).toEqual(hashes);
    db.exec(change);
    expect(await recovery.confirmedLegacyIndexes('legacy')).toBeNull();
    expect(await recovery.settleConfirmedLegacyIndexes('legacy', observed!)).toBe(false);
    expect(await recovery.read('legacy')).toMatchObject({ state: 'pending', operation_state: 'active' });
  });
});

describe('pre-catalogue operation reconciliation', () => {
  it('settles expired pre-catalogue uncertain/active operations while refusing active leases and catalogue-phase rows', async () => {
    const { db, id, recovery } = await fixture();
    const { SqlResourceReconciler } = await import('../src/resources/sqlReconciler');
    const reconciler = new SqlResourceReconciler(d1Like(db));
    const sourceKey = 'c'.repeat(64);
    const now = Date.now();
    const futureMs = now + 600_000;
    const oneYearMs = now + 365 * 86_400_000;
    const twentyMinAgo = now - 20 * 60_000;
    const insertOp = db.prepare(`INSERT INTO project_io_operations(operation_id,nonce,capability_hash,project_id,target_name,permission,source_key,source_generation,
      provider_generation,payload_digest,credential_key,original_proof,source_policy,credential_end_ms,state,created_at_ms)
      VALUES(?,?,?,?,?,'code.release',?,1,'provider','payload','credential','{}',NULL,?,?,?)`);
    insertOp.run('pre-expired-uncertain', 'n1', 'cap', id, 'palettes/@mosetta/editor', sourceKey, 1, 'uncertain', 0);
    insertOp.run('pre-expired-active', 'n2', 'cap', id, 'palettes/acme', sourceKey, 1, 'active', 0);
    insertOp.run('pre-live-uncertain', 'n3', 'cap', id, 'palettes/live', sourceKey, futureMs, 'uncertain', now);
    insertOp.run('pre-recent-step-uncertain', 'n4', 'cap', id, 'palettes/recent-step', sourceKey, oneYearMs, 'uncertain', twentyMinAgo);
    insertOp.run('pre-stale-ci-uncertain', 'n5', 'cap', id, 'palettes/stale-ci', sourceKey, oneYearMs, 'uncertain', twentyMinAgo);
    db.prepare('INSERT INTO project_io_steps VALUES(\'pre-expired-uncertain\',\'s1\',\'n1\',\'req\',\'uncertain\',0,NULL)').run();
    db.prepare('INSERT INTO project_io_steps VALUES(\'pre-recent-step-uncertain\',\'s2\',\'n4\',\'req\',\'confirmed\',?,200)').run(now - 60_000);
    db.prepare('INSERT INTO project_io_steps VALUES(\'pre-stale-ci-uncertain\',\'s3\',\'n5\',\'req\',\'confirmed\',?,200)').run(twentyMinAgo + 30_000);

    // Live or recently-active uncertain operations cannot be settled via targeted recovery
    expect(await recovery.settleExpiredPreCatalogueOperation('pre-live-uncertain')).toBe('active');
    expect(await recovery.settleExpiredPreCatalogueOperation('pre-recent-step-uncertain')).toBe('active');
    expect(db.prepare('SELECT state FROM project_io_operations WHERE operation_id=?').get('pre-live-uncertain')).toEqual({ state: 'uncertain' });

    // Targeted settlement closes expired pre-catalogue uncertain operation and its steps
    expect(await recovery.settleExpiredPreCatalogueOperation('pre-expired-uncertain')).toBe('completed');
    expect(await recovery.settleExpiredPreCatalogueOperation('pre-expired-uncertain')).toBe('completed');
    expect(db.prepare('SELECT state FROM project_io_operations WHERE operation_id=?').get('pre-expired-uncertain')).toEqual({ state: 'completed' });
    expect(db.prepare('SELECT state FROM project_io_steps WHERE operation_id=?').get('pre-expired-uncertain')).toEqual({ state: 'confirmed' });

    // Batch sweep settles expired active AND stale long-lived CI-token uncertain rows without touching live/recent/catalogue rows
    expect(await reconciler.reconcileExpiredPreCatalogueOperations({ projectId: id })).toBe(2);
    expect(db.prepare('SELECT state FROM project_io_operations WHERE operation_id=?').get('pre-expired-active')).toEqual({ state: 'completed' });
    expect(db.prepare('SELECT state FROM project_io_operations WHERE operation_id=?').get('pre-stale-ci-uncertain')).toEqual({ state: 'completed' });
    expect(db.prepare('SELECT state FROM project_io_operations WHERE operation_id=?').get('pre-live-uncertain')).toEqual({ state: 'uncertain' });
    expect(db.prepare('SELECT state FROM project_io_operations WHERE operation_id=?').get('pre-recent-step-uncertain')).toEqual({ state: 'uncertain' });
    expect(db.prepare('SELECT state FROM project_io_operations WHERE operation_id=?').get('legacy')).toEqual({ state: 'active' });
  });
});
