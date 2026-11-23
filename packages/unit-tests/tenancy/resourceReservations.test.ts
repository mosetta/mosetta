import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IdentityError } from '../../identity/src/identity';
import type { IAccessProof } from '../../identity/src/identity';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { ResourceReservationAuthority } from '../../tenancy/src/resources/authority';
import { SqlResourceOwnership } from '../../tenancy/src/resources/sqlOwnership';
import { SqlResourceExecution } from '../../tenancy/src/resources/sqlExecution';
import { SqlResourceReservations } from '../../tenancy/src/resources/sqlReservations';
import type { IResourceAuthorityCheck, IResourceMutation, IResourceMutationIntent, IResourceSeed } from '../../tenancy/src/resources/model';
import { d1Like } from './sqlite';

const databases: DatabaseSync[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) {
    try {
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');
    } finally {
      db.close();
    }
  }
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
const seed = (resourceId = 'r1', scopeId = 'common', lookupKey = 'pages/article'): IResourceSeed => ({
  projectId: 'project',
  resourceId,
  kind: 'page',
  lookupKey,
  incarnation: 'incarnation-' + resourceId,
  scopeId,
  accessVersion: 1,
});
const intent = (fields: Partial<IResourceMutationIntent> = {}): IResourceMutationIntent => ({
  operationId: crypto.randomUUID(),
  projectId: 'project',
  resourceId: 'r1',
  incarnation: 'incarnation-r1',
  accessVersion: 1,
  operation: 'save',
  payloadDigest: 'a'.repeat(64),
  recovery: { payload: 'recovery bytes' },
  ...fields,
});
function reserved(result: Awaited<ReturnType<SqlResourceReservations['reserve']>>): IResourceMutation {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('expected reservation');
  return result.mutation;
}
async function fixture(filename?: string) {
  const db = new DatabaseSync(filename ?? ':memory:');
  databases.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  for (const step of REGISTRY_MIGRATIONS) db.exec(step.sql);
  const seconds = Math.floor(Date.now() / 1e3);
  db.exec('INSERT INTO users (id, via, login, created_at) VALUES (\'alice\', \'test\', \'display\', \'2026-01-01\'); INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at) VALUES (\'project\', \'project\', \'active\', \'shared\', \'\', \'2026-01-01\'), (\'foreign\', \'foreign\', \'active\', \'shared\', \'\', \'2026-01-01\'); INSERT INTO project_access_versions (project_id, revision) VALUES (\'project\', 1), (\'foreign\', 1); INSERT INTO project_scopes (project_id, id, title, title_key, created_at) VALUES (\'project\', \'common\', \'Common\', \'common\', \'2026-01-01\'), (\'project\', \'blog\', \'Blog\', \'blog\', \'2026-01-01\'), (\'foreign\', \'elsewhere\', \'Elsewhere\', \'elsewhere\', \'2026-01-01\')');
  db.prepare('INSERT INTO identity_sessions (id, person_id, kind, label, created_at, expires_at) VALUES (\'session\', \'alice\', \'session\', \'Browser\', ?, ?)').run(seconds - 10, seconds + 600);
  let proof: IAccessProof = {
    issuer: 'https://identity.invalid',
    audience: 'mosetta:fixture',
    personId: 'alice',
    sessionId: 'session',
    tokenId: 'original-token-id',
    kind: 'session',
    issuedAt: seconds - 1,
    expiresAt: seconds + 100,
    via: [],
  };
  const sql = d1Like(db);
  const catalogueStore = new SqlProjectResourceCatalogues(sql);
  const sourceKey = 'c'.repeat(64);
  await catalogueStore.bindSource('project', (await catalogueStore.source('project')).sourceGeneration, sourceKey);
  const materialized = await catalogueStore.materialize(await catalogueStore.source('project'), sourceKey, [{ name: 'content.edit', target: 'resource' }], Date.now(), Date.now() + 60_000);
  const ownership = new SqlResourceOwnership(sql);
  await ownership.seed([seed(), seed('r2', 'blog', 'pages/second')]);
  let hook: (() => void) | undefined;
  let zeroTtl = false;
  let expired: 'source' | 'decision' | undefined;
  const scopes = /* @__PURE__ */ new Set(['common', 'blog']);
  let reads = 0;
  const authority = new ResourceReservationAuthority((challenge, options) => {
    expect(options).toEqual({ fresh: true });
    reads += 1;
    if (!scopes.has(challenge.ownership.scopeId!) || challenge.intent.move && !scopes.has(challenge.intent.move.scopeId)) throw new IdentityError('FORBIDDEN');
    const now = Date.now();
    const check: IResourceAuthorityCheck = {
      catalogue: materialized.witness,
      proof: { ...proof },
      accessRevision: Number(db.prepare('SELECT revision FROM project_access_versions WHERE project_id = \'project\'').get()!.revision),
      checkedAtMs: expired ? now - 1e3 : now,
      decisionDeadlineMs: expired === 'decision' ? now - 1 : zeroTtl ? now : now + 1e3,
      sourceDeadlineMs: expired === 'source' ? now - 1 : now + 1e3,
      cacheable: !zeroTtl,
      ceilingDigest: 'b'.repeat(64),
    };
    hook?.();
    return Promise.resolve({ ...check, accessToken: 'raw-token-must-never-be-stored', refreshToken: 'private-refresh' });
  });
  const store = new SqlResourceReservations(sql, authority);
  return {
    db,
    sql,
    ownership,
    authority,
    store,
    scopes,
    reads: () => reads,
    setHook: (value: () => void) => {
      hook = value;
    },
    zeroTtl: () => {
      zeroTtl = true;
    },
    expired: (value: 'source' | 'decision') => {
      expired = value;
    },
    proof: (fields: Partial<IAccessProof>) => {
      proof = { ...proof, ...fields };
    },
    currentProof: () => ({ ...proof }),
    rows: (table: string) => db.prepare('SELECT * FROM ' + table).all(),
  };
}
describe('primary resource ownership operator port', () => {
  it('seeds idempotently and refuses conflicting backfills atomically', async () => {
    const f = await fixture();
    await f.ownership.seed([seed()]);
    await expect(f.ownership.seed([seed('new', 'blog', 'pages/new'), { ...seed(), scopeId: 'blog' }])).rejects.toMatchObject({ status: 503 });
    expect(await f.ownership.read('project', 'new')).toBeNull();
    expect((await f.ownership.read('project', 'r1'))!.scopeId).toBe('common');
  });
  it('enforces a same-project scope FK and immutable resource identity/lookup', async () => {
    const f = await fixture();
    await expect(f.ownership.seed([seed('new', 'elsewhere', 'pages/new')])).rejects.toMatchObject({ status: 503 });
    expect(() => f.db.exec('UPDATE resource_ownership SET lookup_key = \'pages/spoof\' WHERE resource_id = \'r1\'')).toThrow();
    expect(() => f.db.exec('UPDATE resource_ownership SET incarnation = \'spoof\' WHERE resource_id = \'r1\'')).toThrow();
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
  it('seeds initial template ownership rows in one batch for ready=0 projects and refuses ready=1 or conflicting batches', async () => {
    const f = await fixture();
    f.db.exec('INSERT INTO projects (id, subdomain, status, ready, mode, storage_prefix, created_at) VALUES (\'boot\', \'boot\', \'active\', 0, \'shared\', \'projects/boot/\', \'2026-01-01\'); INSERT INTO project_scopes (project_id, id, title, title_key, created_at) VALUES (\'boot\', \'common\', \'Common\', \'common\', \'2026-01-01\')');
    await f.ownership.seedInitial('boot', [
      { projectId: 'boot', resourceId: 'b1', kind: 'prefabs', lookupKey: 'prefabs/banner', incarnation: 'inc-b1', scopeId: 'common', accessVersion: 1 },
      { projectId: 'boot', resourceId: 'b2', kind: 'pages', lookupKey: 'pages/home', incarnation: 'inc-b2', scopeId: 'common', accessVersion: 1 },
    ]);
    expect(f.db.prepare('SELECT resource_id, kind, lookup_key, state FROM resource_ownership WHERE project_id = \'boot\' ORDER BY resource_id').all()).toEqual([
      { resource_id: 'b1', kind: 'prefabs', lookup_key: 'prefabs/banner', state: 'live' },
      { resource_id: 'b2', kind: 'pages', lookup_key: 'pages/home', state: 'live' },
    ]);
    // Ready=1 projects are rejected without inserting any rows.
    f.db.exec('UPDATE projects SET ready = 1 WHERE id = \'boot\'');
    await expect(f.ownership.seedInitial('boot', [
      { projectId: 'boot', resourceId: 'b3', kind: 'pages', lookupKey: 'pages/about', incarnation: 'inc-b3', scopeId: 'common', accessVersion: 1 },
    ])).rejects.toMatchObject({ status: 503 });
    expect(await f.ownership.read('boot', 'b3')).toBeNull();
  });
});
describe('atomic primary SQL reservations', () => {
  it('serializes two independent SQLite writers after both obtained the same ownership', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-resource-reservations-'));
    directories.push(directory);
    const filename = path.join(directory, crypto.randomUUID() + '.sqlite');
    const f = await fixture(filename);
    const other = new DatabaseSync(filename);
    databases.push(other);
    other.exec('PRAGMA foreign_keys = ON');
    const second = new SqlResourceReservations(d1Like(other), f.authority);
    const results = await Promise.all([f.store.reserve(intent()), second.reserve(intent())]);
    expect(results.filter((one) => one.ok)).toHaveLength(1);
    expect(f.rows('resource_mutations')).toHaveLength(1);
    expect(f.rows('resource_ownership').filter((one) => one.active_operation_id !== null)).toHaveLength(1);
  });
  it('owns the project publication projection across different resources', async () => {
    const f = await fixture();
    const one = reserved(await f.store.reserve(intent({ operation: 'publish' })));
    expect(await f.store.reserve(intent({ resourceId: 'r2', incarnation: 'incarnation-r2', operation: 'delete' }))).toEqual({ ok: false, code: 'CONFLICT' });
    expect((await f.ownership.read('project', 'r2'))!.activeOperationId).toBeNull();
    expect(f.rows('resource_mutations')).toHaveLength(1);
    expect(await f.store.complete(one.operationId, one.nonce)).toBe(true);
    expect(f.rows('resource_projection_locks')).toHaveLength(0);
    expect(reserved(await f.store.reserve(intent({ resourceId: 'r2', incarnation: 'incarnation-r2', operation: 'publish' }))).state).toBe('reserved');
  });
  it('keeps metadata payload reservations (e.g. media.share) per-resource while staged metadata holds the projection lock', async () => {
    const f = await fixture();
    const shareOne = reserved(await f.store.reserve(intent({ operation: 'metadata', recovery: { payload: '{"previewToken":"article.d1"}' } })));
    expect(f.rows('resource_projection_locks')).toHaveLength(0);
    // An independent resource's metadata payload reservation does not collide project-wide.
    const shareTwo = reserved(await f.store.reserve(intent({ resourceId: 'r2', incarnation: 'incarnation-r2', operation: 'metadata', recovery: { payload: '{"previewToken":"second.d1"}' } })));
    expect(f.rows('resource_projection_locks')).toHaveLength(0);
    expect(await f.store.complete(shareOne.operationId, shareOne.nonce)).toBe(true);
    expect(await f.store.complete(shareTwo.operationId, shareTwo.nonce)).toBe(true);
    // Staged metadata (e.g. site icon) still acquires the project-wide projection lock.
    const staged = reserved(await f.store.reserve(intent({ operation: 'metadata', recovery: { stagingRef: '__mosetta_mutations__/op/plan.json' } })));
    expect(f.rows('resource_projection_locks')).toHaveLength(1);
    expect(await f.store.reserve(intent({ resourceId: 'r2', incarnation: 'incarnation-r2', operation: 'publish' }))).toEqual({ ok: false, code: 'CONFLICT' });
    expect(await f.store.complete(staged.operationId, staged.nonce)).toBe(true);
    expect(f.rows('resource_projection_locks')).toHaveLength(0);
  });
  it('finishes resource_execution when recovering an uncertain mutation after execution claim', async () => {
    const f = await fixture();
    const execution = new SqlResourceExecution(f.sql, f.authority);
    const one = reserved(await f.store.reserve(intent({ operation: 'metadata', recovery: { payload: '{"previewToken":"article.d1"}' } })));
    const handle = await execution.claim(one.operationId, one.nonce);
    expect(handle).not.toBeNull();
    expect(await f.store.markUncertain(one.operationId, one.nonce)).toBe(true);
    expect(f.db.prepare('SELECT state FROM resource_execution WHERE operation_id = ?').get(one.operationId)).toEqual({ state: 'uncertain' });
    expect(await f.store.recover(one.operationId, one.nonce, false, 'Definite cancellation after claim')).toBe(true);
    expect(f.db.prepare('SELECT state FROM resource_execution WHERE operation_id = ?').get(one.operationId)).toEqual({ state: 'finished' });
  });
  it.each(['revision', 'session', 'deadline', 'ownership'] as const)('checks %s again in the SQL transaction after the fresh authority read', async (change) => {
    const f = await fixture();
    f.setHook(() => {
      if (change === 'revision') f.db.exec('UPDATE project_access_versions SET revision = revision + 1 WHERE project_id = \'project\'');
      if (change === 'session') f.db.exec('UPDATE identity_sessions SET revoked_at = created_at WHERE id = \'session\'');
      if (change === 'deadline') f.db.exec('UPDATE identity_sessions SET expires_at = created_at + 1 WHERE id = \'session\'');
      if (change === 'ownership') f.db.exec('INSERT INTO resource_mutations (operation_id,nonce,project_id,resource_id,incarnation,access_version,operation,intent_json,authority_json,credential_key,payload_digest,recovery_payload,projection,state,created_at_ms) VALUES (\'competing\',\'nonce\',\'project\',\'r1\',\'incarnation-r1\',1,\'save\',\'{}\',\'{}\',\'test\',\'digest\',\'payload\',0,\'reserved\',1); UPDATE resource_ownership SET active_operation_id = \'competing\' WHERE resource_id=\'r1\'');
    });
    expect(await f.store.reserve(intent())).toEqual({ ok: false, code: 'CONFLICT' });
    expect(f.rows('resource_mutations')).toHaveLength(change === 'ownership' ? 1 : 0);
    expect(f.rows('resource_projection_locks')).toHaveLength(0);
  });
  it('rolls back every lock and mutation when a later batch statement fails', async () => {
    const f = await fixture();
    f.db.exec('CREATE TRIGGER refuse_projection BEFORE INSERT ON resource_projection_locks BEGIN SELECT RAISE(ABORT, \'fixture failure\'); END');
    await expect(f.store.reserve(intent({ operation: 'publish' }))).rejects.toMatchObject({ status: 503 });
    expect(f.rows('resource_mutations')).toEqual([]);
    expect(f.rows('resource_projection_locks')).toEqual([]);
    expect((await f.ownership.read('project', 'r1'))!.activeOperationId).toBeNull();
  });
  it('keeps an immutable intent, retries the same op idempotently and refuses a different intent under that id', async () => {
    const f = await fixture();
    const input = intent();
    const first = reserved(await f.store.reserve(input));
    expect(await f.store.reserve(input)).toMatchObject({ ok: true, repeated: true, mutation: { nonce: first.nonce } });
    expect(await f.store.reserve({ ...input, payloadDigest: 'c'.repeat(64) })).toEqual({ ok: false, code: 'CONFLICT' });
    expect(() => f.db.exec('UPDATE resource_mutations SET payload_digest = \'spoof\'')).toThrow();
    expect((await f.store.inspect(first.operationId))!.intent).toEqual(input);
    expect(JSON.stringify(f.rows('resource_mutations'))).not.toMatch(/raw-token-must-never-be-stored|private-refresh|accessToken|refreshToken/);
  });
  it.each(['source', 'decision'] as const)('uses the original %s deadline without extension', async (deadline) => {
    const f = await fixture();
    f.expired(deadline);
    expect(await f.store.reserve(intent())).toEqual({ ok: false, code: 'CONFLICT' });
    expect(f.rows('resource_mutations')).toEqual([]);
  });
  it('accepts a fresh one-call zero-TTL decision and never retains or reuses its handle', async () => {
    const f = await fixture();
    f.zeroTtl();
    const one = reserved(await f.store.reserve(intent()));
    expect(one.authority.cacheable).toBe(false);
    expect(one.authority.decisionDeadlineMs).toBe(one.authority.checkedAtMs);
    expect(await f.store.complete(one.operationId, one.nonce)).toBe(true);
    reserved(await f.store.reserve(intent()));
    expect(f.reads()).toBe(2);
    const challenge = { intent: intent(), ownership: (await f.ownership.read('project', 'r2'))! };
    const handle = await f.authority.prepare(challenge);
    expect(() => f.authority.consume(JSON.parse(JSON.stringify(handle)) as object, challenge)).toThrowError(new IdentityError('INVALID_PASS'));
    f.authority.consume(handle, challenge);
    expect(() => f.authority.consume(handle, challenge)).toThrowError(new IdentityError('INVALID_PASS'));
  });
});
describe('move, tombstone and indefinite uncertain state', () => {
  it('authorizes both actual scopes and only changes scope/lookup through explicit move completion', async () => {
    const f = await fixture();
    f.scopes.delete('blog');
    const moving = intent({ operation: 'move', move: { scopeId: 'blog', lookupKey: 'pages/moved' } });
    await expect(f.store.reserve(moving)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.rows('resource_mutations')).toHaveLength(0);
    f.scopes.add('blog');
    const operation = reserved(await f.store.reserve(moving));
    expect((await f.ownership.read('project', 'r1'))!.scopeId).toBe('common');
    expect(await f.store.complete(operation.operationId, operation.nonce)).toBe(true);
    expect(await f.ownership.read('project', 'r1')).toMatchObject({ scopeId: 'blog', lookupKey: 'pages/moved', accessVersion: 2 });
    expect(await f.store.reserve(intent())).toEqual({ ok: false, code: 'CONFLICT' });
  });
  it('keeps locks if the destination scope disappears before finalization', async () => {
    const f = await fixture();
    f.db.exec('INSERT INTO project_scopes (project_id,id,title,title_key,created_at) VALUES (\'project\',\'target\',\'Target\',\'target\',\'2026-01-01\')');
    f.scopes.add('target');
    const one = reserved(await f.store.reserve(intent({ operation: 'move', move: { scopeId: 'target', lookupKey: 'pages/moved' } })));
    f.db.exec('DELETE FROM project_scopes WHERE project_id=\'project\' AND id=\'target\'');
    await expect(f.store.complete(one.operationId, one.nonce)).rejects.toMatchObject({ status: 503 });
    expect((await f.store.inspect(one.operationId))!.state).toBe('reserved');
    expect((await f.ownership.read('project', 'r1'))!.activeOperationId).toBe(one.operationId);
    expect(f.rows('resource_projection_locks')).toHaveLength(1);
  });
  it('allows a new incarnation at a deleted lookup key without reviving old operations', async () => {
    const f = await fixture();
    const oldInput = intent({ operation: 'delete' });
    const old = reserved(await f.store.reserve(oldInput));
    expect(await f.store.complete(old.operationId, old.nonce)).toBe(true);
    await f.ownership.seed([seed('new')]);
    expect(await f.ownership.read('project', 'r1')).toMatchObject({ state: 'tombstone', scopeId: null, accessVersion: 2 });
    expect(await f.ownership.read('project', 'new')).toMatchObject({ state: 'live', lookupKey: 'pages/article', incarnation: 'incarnation-new' });
    expect(await f.store.complete(old.operationId, old.nonce)).toBe(false);
    expect(await f.store.reserve(intent())).toEqual({ ok: false, code: 'CONFLICT' });
    expect(reserved(await f.store.reserve(intent({ resourceId: 'new', incarnation: 'incarnation-new' }))).intent.resourceId).toBe('new');
    expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(f.db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');
  });
  it('never unlocks an uncertain operation by expiry, complete, wrong nonce or a second writer', async () => {
    const f = await fixture();
    const input = intent({ operation: 'publish' });
    const one = reserved(await f.store.reserve(input));
    expect(await f.store.markUncertain(one.operationId, one.nonce)).toBe(true);
    expect(await f.store.complete(one.operationId, one.nonce)).toBe(false);
    expect(await f.store.recover(one.operationId, 'wrong', true, 'quiescent fixture')).toBe(false);
    f.db.exec('UPDATE identity_sessions SET expires_at = created_at + 1 WHERE id = \'session\'');
    expect(await f.store.reserve(intent())).toEqual({ ok: false, code: 'CONFLICT' });
    expect((await f.store.inspect(one.operationId))!.state).toBe('uncertain');
    expect(f.rows('resource_projection_locks')).toHaveLength(1);
    expect(await f.store.recover(one.operationId, one.nonce, false, 'Operator proved no old I/O remains; intent was not applied')).toBe(true);
    expect((await f.ownership.read('project', 'r1'))!.activeOperationId).toBeNull();
    expect((await f.store.inspect(one.operationId))!.state).toBe('cancelled');
  });
});

describe('primary session and full grant-chain SQL guard', () => {
  async function program() {
    const f = await fixture();
    const proof = f.currentProof();
    f.db.exec('UPDATE identity_sessions SET kind=\'program\', grant_id=\'root\' WHERE id=\'session\'');
    const insert = f.db.prepare('INSERT INTO identity_grants (id,person_id,session_id,kind,audience,ceiling,issued_at,expires_at,parent_id,parent_token_id) VALUES (?,?,?,?,?,?,?,?,?,?)');
    insert.run('root', 'alice', 'session', 'program', proof.audience, '[]', proof.issuedAt - 1, proof.expiresAt + 10, null, null);
    insert.run('leaf', 'alice', 'session', 'delegated', proof.audience, '[]', proof.issuedAt, proof.expiresAt, 'root', 'parent-token');
    f.proof({ kind: 'delegated', grantId: 'leaf', parentTokenId: 'parent-token' });
    return f;
  }
  it('keeps fixed delegated metadata without retaining credentials', async () => {
    const f = await program();
    const one = reserved(await f.store.reserve(intent()));
    expect(one.authority.proof).toMatchObject({ kind: 'delegated', grantId: 'leaf', sessionId: 'session', tokenId: 'original-token-id' });
    expect(one.authority.proof).not.toHaveProperty('accessToken');
  });
  it.each(['ancestor-revoked', 'leaf-revoked', 'leaf-expired', 'audience', 'parent-token', 'cycle', 'wrong-person', 'wrong-session-kind'] as const)('refuses %s after fresh authorization', async (change) => {
    const f = await program();
    if (change === 'parent-token') f.proof({ parentTokenId: 'another-parent-token' });
    if (change === 'wrong-session-kind') f.proof({ kind: 'session', grantId: undefined, parentTokenId: undefined });
    f.setHook(() => {
      if (change === 'ancestor-revoked') f.db.exec('UPDATE identity_grants SET revoked_at=issued_at WHERE id=\'root\'');
      if (change === 'leaf-revoked') f.db.exec('UPDATE identity_grants SET revoked_at=issued_at WHERE id=\'leaf\'');
      if (change === 'leaf-expired') f.db.exec('UPDATE identity_grants SET expires_at=issued_at+1 WHERE id=\'leaf\'');
      if (change === 'audience') f.db.exec('UPDATE identity_grants SET audience=\'another-audience\' WHERE id=\'leaf\'');
      if (change === 'cycle') f.db.exec('UPDATE identity_grants SET kind=\'delegated\', parent_id=\'leaf\', parent_token_id=\'cycle\' WHERE id=\'root\'');
      if (change === 'wrong-person') f.db.exec('INSERT INTO users (id,via,login,created_at) VALUES (\'other\',\'test\',\'Other\',\'2026-01-01\'); UPDATE identity_grants SET person_id=\'other\' WHERE id=\'root\'');
    });
    expect(await f.store.reserve(intent())).toEqual({ ok: false, code: 'CONFLICT' });
    expect(f.rows('resource_mutations')).toEqual([]);
    expect((await f.ownership.read('project', 'r1'))!.activeOperationId).toBeNull();
  });
  it('cannot revive an existing op-id after SQL revocation', async () => {
    const f = await fixture();
    const input = intent();
    const one = reserved(await f.store.reserve(input));
    f.setHook(() => f.db.exec('UPDATE identity_sessions SET revoked_at=created_at WHERE id=\'session\''));
    expect(await f.store.reserve(input)).toEqual({ ok: false, code: 'CONFLICT' });
    expect((await f.store.inspect(one.operationId))!.state).toBe('reserved');
  });
  it('refuses caller current/proof metadata instead of an authority port', async () => {
    const f = await fixture();
    await expect(f.store.reserve({ ...intent(), proof: f.currentProof() } as IResourceMutationIntent)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.reads()).toBe(0);
  });
});

describe('move destination key exclusion', () => {
  it('refuses an occupied destination without partially locking the source or project', async () => {
    const f = await fixture();
    expect(await f.store.reserve(intent({ operation: 'move', move: { lookupKey: 'pages/second', scopeId: 'blog' } }))).toEqual({ ok: false, code: 'CONFLICT' });
    expect(f.rows('resource_mutations')).toEqual([]);
    expect(f.rows('resource_projection_locks')).toEqual([]);
    expect(f.rows('resource_lookup_locks')).toEqual([]);
    expect((await f.ownership.read('project', 'r1'))!.activeOperationId).toBeNull();
  });
  it('excludes operator create at the destination until explicit recovery settles the move', async () => {
    const f = await fixture();
    const one = reserved(await f.store.reserve(intent({ operation: 'move', move: { lookupKey: 'pages/destination', scopeId: 'blog' } })));
    expect(await f.store.markUncertain(one.operationId, one.nonce)).toBe(true);
    await expect(f.ownership.seed([seed('third', 'blog', 'pages/destination')])).rejects.toMatchObject({ status: 503 });
    expect(f.rows('resource_lookup_locks')).toHaveLength(1);
    expect(await f.store.recover(one.operationId, one.nonce, false, 'Operator confirmed quiescence and no applied move')).toBe(true);
    expect(f.rows('resource_lookup_locks')).toHaveLength(0);
    await f.ownership.seed([seed('third', 'blog', 'pages/destination')]);
    expect((await f.ownership.read('project', 'third'))!.lookupKey).toBe('pages/destination');
  });
});

describe('bounded access versions', () => {
  it('refuses a version increment that cannot remain a safe integer before taking any locks', async () => {
    const f = await fixture();
    await f.ownership.seed([{ ...seed('limit', 'blog', 'pages/limit'), accessVersion: Number.MAX_SAFE_INTEGER }]);
    expect(await f.store.reserve(intent({ resourceId: 'limit', incarnation: 'incarnation-limit', accessVersion: Number.MAX_SAFE_INTEGER, operation: 'delete' }))).toEqual({ ok: false, code: 'CONFLICT' });
    expect(f.rows('resource_mutations')).toEqual([]);
  });
});
