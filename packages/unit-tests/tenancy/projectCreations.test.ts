import { describe, expect, it, vi } from 'vitest';
import { creationFixture } from '../platform/platformCreationFixture';
import { DEFAULT_ABANDONED_CREATION_MS, SqlResourceReconciler } from '../../tenancy/src/resources/sqlReconciler';
import type { ISqlDatabase } from '../../tenancy/src/sql';

describe('Primary project allocation and retained bootstrap claims', ()=>{
  it('atomically creates active held project, Common, Owner and source without any cabinet or Common membership', async ()=>{
    const f = await creationFixture(); f.db.prepare('DELETE FROM grants WHERE user_id=?').run(f.person.id);
    const intent = await f.intent('fresh'); const allocated = await f.ledger().allocate(intent); expect(allocated.ok).toBe(true);
    expect(await f.registry.byId(intent.project.id)).toMatchObject({ status: 'active', ready: false });
    expect(await f.registry.runtimeContexts.read(intent.project.id)).toEqual({ policy: 'isolated', revision: 1 });
    expect(f.db.prepare('SELECT id FROM project_scopes WHERE project_id=?').all(intent.project.id)).toEqual([{ id: 'common' }]);
    expect(f.db.prepare('SELECT user_id,role_id FROM grants WHERE project_id=?').get(intent.project.id)).toEqual({ user_id: f.person.id, role_id: 'owner' });
    expect(await f.catalogue.source(intent.project.id)).toMatchObject({ sourceKey: intent.sourceKey, sourceGeneration: 2 });
    expect(f.fetches()).toBe(0);
    expect(f.db.prepare('SELECT binding_id,physical_fingerprint FROM project_media_storage_bindings WHERE project_id=?').get(intent.project.id)).toEqual({ binding_id: intent.mediaBinding.bindingId, physical_fingerprint: intent.mediaBinding.physicalFingerprint });
  });
  it('serializes a real two-create quota race and charges held receipts even if their grant is revoked', async ()=>{
    const f = await creationFixture(); await f.registry.setProjectLimit(f.person, 2);
    const a = await f.intent('first'); const b = await f.intent('second');
    const results = await Promise.all([f.ledger().allocate(a), f.ledger().allocate(b)]);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_media_storage_bindings').get()).toEqual({ n: 1 });
    expect(results.filter(one=>one.ok)).toHaveLength(1); expect(results.filter(one=>!one.ok)).toEqual([{ ok: false, code: 'LIMIT_REACHED' }]);
    const held = f.db.prepare('SELECT project_id FROM project_creations').get(); f.db.prepare('DELETE FROM grants WHERE project_id=?').run(held!.project_id);
    expect(await f.ledger().allocate(await f.intent('third'))).toEqual({ ok: false, code: 'LIMIT_REACHED' });
  });
  it('rechecks revocation in the allocation batch after asynchronous identity work', async ()=>{
    const f = await creationFixture(); const intent = await f.intent('revoked');
    const db: ISqlDatabase = { prepare: sql=>f.sql.prepare(sql), batch: statements=>{
      f.db.prepare('UPDATE identity_sessions SET revoked_at=1 WHERE id=?').run(f.tokens.sessionId); return f.sql.batch(statements);
    } };
    await expect(f.ledger(db).allocate(intent)).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_creations').get()).toEqual({ n: 0 }); expect(await f.registry.byId(intent.project.id)).toBeNull();
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_media_storage_bindings').get()).toEqual({ n: 0 });
  });
  it('atomically rejects changed source/template authority without a partial owner grant', async ()=>{
    const f = await creationFixture(); const intent = await f.intent('changed');
    f.db.prepare('UPDATE project_resource_catalogues SET source_generation=source_generation+1 WHERE project_id=?').run(f.projectId);
    expect(await f.ledger().allocate(intent)).toEqual({ ok: false, code: 'TEMPLATE_CHANGED' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_creations').get()).toEqual({ n: 0 });
  });
  it('retains an unknown committed allocation and refuses to reconstruct its private execution handle', async ()=>{
    const f = await creationFixture(); const intent = await f.intent('unknown'); let batches = 0;
    const db: ISqlDatabase = { prepare: sql=>f.sql.prepare(sql), batch: async statements=>{
      batches++; await f.sql.batch(statements); throw new Error('Committed reply lost');
    } };
    await expect(f.ledger(db).allocate(intent)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' }); expect(batches).toBe(1);
    expect(f.db.prepare('SELECT binding_id FROM project_media_storage_bindings WHERE project_id=?').get(intent.project.id)).toEqual({ binding_id: intent.mediaBinding.bindingId });
    expect(await f.ledger().inspect(intent.requestId)).toMatchObject({ state: 'uncertain', projectId: intent.project.id, project: { ready: false } });
    expect(await f.ledger().allocate(intent)).toEqual({ ok: false, code: 'REQUEST_EXISTS' });
    await expect(f.ledger().step({}, 'fake', 'f'.repeat(64), ()=>Promise.resolve())).rejects.toMatchObject({ code: 'INVALID_PASS' });
  });
  it('does not replay an unknown physical write and never releases the claim on elapsed time', async ()=>{
    const f = await creationFixture(); const store = f.ledger(); const allocated = await store.allocate(await f.intent('physical')); if (!allocated.ok) throw new Error('allocation'); let writes = 0;
    await expect(store.step(allocated.handle, 'write', 'f'.repeat(64), ()=>{
      writes++; return Promise.reject(new Error('Unknown write reply'));
    })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    await expect(store.step(allocated.handle, 'write', 'f'.repeat(64), ()=>{
      writes++; return Promise.resolve();
    })).rejects.toMatchObject({ code: 'INVALID_PASS' });
    expect(writes).toBe(1); expect(f.db.prepare('SELECT state FROM project_creations').get()).toEqual({ state: 'uncertain' });
    expect(f.db.prepare('SELECT state FROM project_creation_steps').get()).toEqual({ state: 'claimed' });
  });
  it('requires an intact Source33 pin again before a late physical I/O and final readiness', async ()=>{
    const f = await creationFixture(); const store = f.ledger(); const intent = await f.intent('source'); const allocated = await store.allocate(intent); if (!allocated.ok) throw new Error('allocation');
    await store.sealTemplate(allocated.handle, [], 'a'.repeat(64)); f.db.prepare('UPDATE root_source_pins SET enabled=0 WHERE pin_id=?').run(f.bound.seal.pinId); let calls = 0;
    await expect(store.step(allocated.handle, 'late', 'f'.repeat(64), ()=>{
      calls++; return Promise.resolve();
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(calls).toBe(0); expect((await f.registry.byId(intent.project.id))?.ready).toBe(false);
  });
  it('rolls back final readiness if the current quota or SQL Source33 seal changes at commit', async ()=>{
    for (const change of ['quota', 'source']) {
      const f = await creationFixture(); let final = false;
      const db: ISqlDatabase = { prepare: sql=>f.sql.prepare(sql), batch: statements=>{
        if (final) {
          if (change === 'quota')f.db.prepare('UPDATE users SET project_limit=1 WHERE id=?').run(f.person.id); else f.db.prepare('UPDATE root_source_pins SET enabled=0 WHERE pin_id=?').run(f.bound.seal.pinId);
        } return f.sql.batch(statements);
      } };
      const store = f.ledger(db); const intent = await f.intent('late' + change); const allocated = await store.allocate(intent); if (!allocated.ok) throw new Error('allocation'); await store.sealTemplate(allocated.handle, [], 'a'.repeat(64)); final = true;
      await expect(store.complete(allocated.handle)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' }); expect((await f.registry.byId(intent.project.id))?.ready).toBe(false); expect(f.db.prepare('SELECT state FROM project_creations').get()).toEqual({ state: 'uncertain' });
    }
  });
  it('preserves a completed final transaction if its reply is lost and does not repeat it', async ()=>{
    const f = await creationFixture(); let lost = false; let commits = 0; const db: ISqlDatabase = { prepare: sql=>f.sql.prepare(sql), batch: async pending=>{
      const answer = await f.sql.batch(pending); if (lost) {
        commits++; throw new Error('Final commit reply lost');
      } return answer;
    } };
    const store = f.ledger(db); const intent = await f.intent('finalunknown'); const allocation = await store.allocate(intent); if (!allocation.ok) throw new Error('allocation'); await store.sealTemplate(allocation.handle, [], 'a'.repeat(64)); lost = true;
    await expect(store.complete(allocation.handle)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' }); expect(commits).toBe(1); expect(await f.ledger().inspect(intent.requestId)).toMatchObject({ state: 'completed', project: { ready: true } });
    expect(await f.ledger().allocate(intent)).toEqual({ ok: false, code: 'REQUEST_EXISTS' });
  });
  it('does not start a new physical operation after the original credential deadline', async ()=>{
    const f = await creationFixture(); const store = f.ledger(); const allocated = await store.allocate(await f.intent('deadline')); if (!allocated.ok) throw new Error('allocation'); const proof = await f.verifier.verify(f.tokens.accessToken); let calls = 0;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(proof.expiresAt * 1000); try {
      await expect(store.step(allocated.handle, 'late', 'd'.repeat(64), ()=>{
        calls++; return Promise.resolve();
      })).rejects.toMatchObject({ code: 'INVALID_PASS' });
    } finally {
      clock.mockRestore();
    }expect(calls).toBe(0);
  });
  it('retains completed storage history when physical removal is refused and never recreates grants', async ()=>{
    const f = await creationFixture(); const store = f.ledger(); const intent = await f.intent('finished'); const allocated = await store.allocate(intent); if (!allocated.ok) throw new Error('allocation');
    await store.sealTemplate(allocated.handle, [], 'a'.repeat(64)); await store.complete(allocated.handle);
    expect(await store.inspect(intent.requestId)).toMatchObject({ state: 'completed', project: { ready: true } });
    f.db.prepare('DELETE FROM grants WHERE project_id=?').run(intent.project.id); f.db.prepare('DELETE FROM project_roles WHERE project_id=?').run(intent.project.id); expect(() => f.db.prepare('DELETE FROM projects WHERE id=?').run(intent.project.id)).toThrow('FOREIGN KEY constraint failed');
    expect(await store.inspect(intent.requestId)).toMatchObject({ state: 'completed', project: { id: intent.project.id, ready: true } });
    expect(f.db.prepare('SELECT binding_id FROM project_media_storage_bindings WHERE project_id=?').get(intent.project.id)).toEqual({ binding_id: intent.mediaBinding.bindingId });
    expect(await store.allocate(intent)).toEqual({ ok: false, code: 'REQUEST_EXISTS' });
    expect(f.db.prepare('SELECT count(*) AS n FROM grants WHERE project_id=?').get(intent.project.id)).toEqual({ n: 0 });
  });
  it('reads an operator-imported legacy completed receipt with no surviving project without enrolling unknown storage', async () => {
    const f = await creationFixture(); const intent = await f.intent('historical'); const actor = await f.actor.identity(true);
    f.db.prepare(`INSERT INTO project_creations(id,request_id,person_id,project_id,template_project_id,request_digest,request_json,project_json,template_json,source_key,source_generation,proof_json,source_policy_json,nonce,state,created_at_ms,completed_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,2,?,?,?,'completed',0,1)`).run(intent.id, intent.requestId, f.person.id, intent.project.id, f.projectId, intent.requestDigest, JSON.stringify(intent.request), JSON.stringify(intent.project), JSON.stringify(intent.template), intent.sourceKey, JSON.stringify(actor.proof), JSON.stringify(f.bound.seal), crypto.randomUUID());
    expect(await f.ledger().inspect(intent.requestId)).toMatchObject({ state: 'completed', project: null });
    expect(await f.ledger().allocate(intent)).toEqual({ ok: false, code: 'REQUEST_EXISTS' });
    expect(await f.registry.byId(intent.project.id)).toBeNull();
    expect(f.db.prepare('SELECT count(*) AS n FROM project_media_storage_bindings').get()).toEqual({ n: 0 });
  });
  it('abandons stale ready=0 creations after 5 minutes and releases held quota without touching fresh creations', async () => {
    const f = await creationFixture();
    await f.registry.setProjectLimit(f.person, 2);
    const intent = await f.intent('abandoned');
    const allocated = await f.ledger().allocate(intent);
    expect(allocated.ok).toBe(true);
    expect(await f.ledger().quota(1)).toEqual({ owned: 2, limit: 2 });

    const createdAt = (f.db.prepare('SELECT created_at_ms FROM project_creations WHERE id = ?').get(intent.id) as { created_at_ms: number }).created_at_ms;
    const reconciler = new SqlResourceReconciler(f.sql);

    // Fresh creation (< 5 min) must remain untouched and still hold quota.
    expect(await reconciler.abandonStaleCreations({ personId: f.person.id, nowMs: createdAt + DEFAULT_ABANDONED_CREATION_MS - 1 })).toBe(0);
    expect(await f.ledger().quota(1)).toEqual({ owned: 2, limit: 2 });

    // Once >= 5 min old, the ready=0 creation is retired as deleted/uncertain and quota is released.
    expect(await reconciler.abandonStaleCreations({ personId: f.person.id, nowMs: createdAt + DEFAULT_ABANDONED_CREATION_MS })).toBe(1);
    expect(f.db.prepare('SELECT state FROM project_creations WHERE id = ?').get(intent.id)).toEqual({ state: 'uncertain' });
    expect(await f.registry.byId(intent.project.id)).toMatchObject({ status: 'deleted', ready: false });
    expect(await f.ledger().quota(1)).toEqual({ owned: 1, limit: 2 });
  });
  it('inherits template palette_attachments atomically during allocation without breaking source_generation=2', async () => {
    const f = await creationFixture();
    f.db.prepare('INSERT INTO projects(id,subdomain,namespace,status,ready,mode,storage_bucket,storage_prefix,created_at) VALUES(\'p-editor\',\'editor\',\'editor\',\'active\',1,\'shared\',\'b\',\'projects/p-editor/\',\'2026-01-01T00:00:00Z\')').run();
    f.db.prepare('INSERT INTO projects(id,subdomain,namespace,status,ready,mode,storage_bucket,storage_prefix,created_at) VALUES(\'p-uikit\',\'ui-kit\',\'ui-kit\',\'active\',1,\'shared\',\'b\',\'projects/p-uikit/\',\'2026-01-01T00:00:00Z\')').run();
    f.db.prepare('INSERT INTO tile_palettes(brand,project_id,created_at) VALUES(\'@mosetta/editor\',\'p-editor\',\'2026-01-01T00:00:00Z\')').run();
    f.db.prepare('INSERT INTO tile_palettes(brand,project_id,created_at) VALUES(\'@mosetta/ui-kit-react\',\'p-uikit\',\'2026-01-01T00:00:00Z\')').run();
    f.db.prepare('INSERT INTO palette_attachments(project_id,brand,attached_at,served_by) VALUES(?,\'@mosetta/editor\',\'2026-01-01T00:00:00Z\',\'editor\')').run(f.projectId);
    f.db.prepare('INSERT INTO palette_attachments(project_id,brand,attached_at,served_by) VALUES(?,\'@mosetta/ui-kit-react\',\'2026-01-01T00:00:00Z\',\'ui-kit\')').run(f.projectId);
    const store = f.ledger();
    const intent = await f.intent('decentralized');
    const allocated = await store.allocate(intent);
    expect(allocated.ok).toBe(true);
    if (!allocated.ok) throw new Error('allocation');
    expect(await f.catalogue.source(intent.project.id)).toMatchObject({ sourceKey: intent.sourceKey, sourceGeneration: 2 });
    const attached = f.db.prepare('SELECT brand, served_by FROM palette_attachments WHERE project_id=? ORDER BY brand').all(intent.project.id);
    expect(attached).toEqual([
      { brand: '@mosetta/editor', served_by: 'editor' },
      { brand: '@mosetta/ui-kit-react', served_by: 'ui-kit' },
    ]);
    await store.sealTemplate(allocated.handle, [], 'a'.repeat(64));
    await store.complete(allocated.handle);
    const created = await f.registry.byId(intent.project.id);
    expect(created).toMatchObject({ ready: true, palettes: ['@mosetta/editor', '@mosetta/ui-kit-react'], paletteOwners: { '@mosetta/editor': 'editor', '@mosetta/ui-kit-react': 'ui-kit' } });
  });
});
