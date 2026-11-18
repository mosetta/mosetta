import { describe, expect, it } from 'vitest';
import { creationFixture } from '../cloudflare/platformCreationFixture';

describe('Primary readiness bootstrap latch', ()=>{
  it('keeps existing ready projects monotone and permits status pause with source invalidation', async ()=>{
    const f = await creationFixture(); expect((await f.registry.byId(f.projectId))?.ready).toBe(true);
    expect(()=>f.db.prepare('UPDATE projects SET ready=0 WHERE id=?').run(f.projectId)).toThrow('Project readiness cannot be reset');
    const source = await f.catalogue.source(f.projectId); await f.registry.setStatus(f.projectId, 'suspended');
    expect(await f.registry.byId(f.projectId)).toMatchObject({ ready: true, status: 'suspended' }); expect((await f.catalogue.source(f.projectId)).sourceGeneration).toBe(source.sourceGeneration + 1);
  });
  it('allows actual held bootstrap to commit once and allows transaction rollback to retain its original hold', async ()=>{
    const f = await creationFixture(); const intent = await f.intent('latch'); const store = f.ledger(); const allocated = await store.allocate(intent); if (!allocated.ok) throw new Error('allocation');
    f.db.exec('BEGIN'); f.db.prepare('UPDATE projects SET ready=1 WHERE id=?').run(intent.project.id); f.db.exec('ROLLBACK');
    expect((await f.registry.byId(intent.project.id))?.ready).toBe(false);
    await store.sealTemplate(allocated.handle, [], 'a'.repeat(64)); await store.complete(allocated.handle); expect((await f.registry.byId(intent.project.id))?.ready).toBe(true);
    expect(()=>f.db.prepare('UPDATE projects SET ready=0 WHERE id=?').run(intent.project.id)).toThrow('Project readiness cannot be reset'); expect((await store.inspect(intent.requestId))?.state).toBe('completed');
  });
});
