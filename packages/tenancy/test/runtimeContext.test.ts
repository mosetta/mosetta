import { describe, expect, it } from 'vitest';
import { CachedRegistry, MemoryRegistry, REGISTRY_MIGRATIONS, SqlRegistry } from '../src/tenancy';
import type { IProjectRegistry } from '../src/tenancy';
import { d1Like, migrated } from './sqlite';

const adapters: [string, () => IProjectRegistry][] = [
  ['memory', () => new MemoryRegistry()],
  ['SQL', () => new SqlRegistry(d1Like(migrated()))],
  ['cached SQL', () => new CachedRegistry(new SqlRegistry(d1Like(migrated())))],
];

describe.each(adapters)('project JS lifetime in %s', (_name, make) => {
  it('creates an isolated user project and rotates identity only on authorized changes', async () => {
    const registry = make();
    const owner = await registry.signIn({ issuer: 'github', subject: '1', login: 'owner' });
    const other = await registry.signIn({ issuer: 'github', subject: '2', login: 'other' });
    const made = await registry.create({ subdomain: 'contexts', owner, newcomerLimit: 1, status: 'active' });
    if (!made.ok) throw new Error(made.message);
    const { id } = made.project;
    expect(await registry.runtimeContexts.read(id)).toEqual({ policy: 'isolated', revision: 1 });
    expect(await registry.runtimeContexts.set(id, other.id, 'reusable')).toBe(false);
    expect(await registry.runtimeContexts.set(id, owner.id, 'unknown' as 'isolated')).toBe(false);
    expect(await registry.runtimeContexts.set(id, owner.id, 'reusable')).toBe(true);
    expect(await registry.runtimeContexts.set(id, owner.id, 'reusable')).toBe(true);
    expect(await registry.runtimeContexts.read(id)).toEqual({ policy: 'reusable', revision: 2 });
    await registry.runtimeContexts.set(id, owner.id, 'isolated');
    await registry.runtimeContexts.set(id, owner.id, 'reusable');
    expect(await registry.runtimeContexts.read(id)).toEqual({ policy: 'reusable', revision: 4 });
    await registry.setStatus(id, 'suspended');
    await expect(registry.runtimeContexts.read(id)).rejects.toThrow();
    expect(await registry.runtimeContexts.set(id, owner.id, 'isolated')).toBe(false);
  });

  it('stores per-handler overrides with inherit, owner guard, revisions on change, id bounds, and 1024/project cap', async () => {
    const registry = make();
    const owner = await registry.signIn({ issuer: 'github', subject: '10', login: 'owner' });
    const other = await registry.signIn({ issuer: 'github', subject: '11', login: 'other' });
    const made = await registry.create({ subdomain: 'handlers', owner, newcomerLimit: 2, status: 'active' });
    const second = await registry.create({ subdomain: 'handlers-two', owner, newcomerLimit: 2, status: 'active' });
    if (!made.ok) throw new Error(made.message);
    if (!second.ok) throw new Error(second.message);
    const { id } = made.project;
    const ssr = { kind: 'ssr' as const, id: '/shop/[slug]' };
    const action = { kind: 'action' as const, id: '/shop/[slug]' };

    // Missing handler row inherits project policy with handlerRevision 0.
    expect(await registry.runtimeContexts.read(id, ssr)).toEqual({
      policy: 'isolated', revision: 1, handlerPolicy: 'inherit', handlerRevision: 0,
    });

    // Owner guard and input validation (kind, id length 1..512, policy).
    expect(await registry.runtimeContexts.setHandler(id, other.id, ssr, 'reusable')).toBe(false);
    expect(await registry.runtimeContexts.setHandler(id, owner.id, { kind: 'job' as 'ssr', id: '/x' }, 'reusable')).toBe(false);
    expect(await registry.runtimeContexts.setHandler(id, owner.id, { kind: 'ssr', id: '' }, 'reusable')).toBe(false);
    expect(await registry.runtimeContexts.setHandler(id, owner.id, { kind: 'ssr', id: 'a'.repeat(513) }, 'reusable')).toBe(false);
    expect(await registry.runtimeContexts.setHandler(id, owner.id, ssr, 'unknown' as 'inherit')).toBe(false);
    await expect(registry.runtimeContexts.read(id, { kind: 'ssr', id: '' })).rejects.toThrow();
    await expect(registry.runtimeContexts.read(id, { kind: 'ssr', id: 'a'.repeat(513) })).rejects.toThrow();
    await expect(registry.runtimeContexts.read(id, { kind: 'job' as 'ssr', id: '/x' })).rejects.toThrow();

    // Boundary target IDs (1 and 512 chars) are accepted.
    const maxIdTarget = { kind: 'action' as const, id: 'z'.repeat(512) };
    expect(await registry.runtimeContexts.setHandler(id, owner.id, { kind: 'ssr', id: 'x' }, 'reusable')).toBe(true);
    expect(await registry.runtimeContexts.setHandler(id, owner.id, maxIdTarget, 'isolated')).toBe(true);
    expect(await registry.runtimeContexts.read(id, maxIdTarget)).toEqual({
      policy: 'isolated', revision: 1, handlerPolicy: 'isolated', handlerRevision: 1,
    });

    // Setting inherit on an absent row stores inherit without bumping handlerRevision from 0.
    expect(await registry.runtimeContexts.setHandler(id, owner.id, ssr, 'inherit')).toBe(true);
    expect(await registry.runtimeContexts.read(id, ssr)).toEqual({
      policy: 'isolated', revision: 1, handlerPolicy: 'inherit', handlerRevision: 0,
    });

    // Revision increments strictly on policy change, and inherit stays stored with its revision.
    expect(await registry.runtimeContexts.setHandler(id, owner.id, ssr, 'reusable')).toBe(true);
    expect(await registry.runtimeContexts.setHandler(id, owner.id, ssr, 'reusable')).toBe(true);
    expect(await registry.runtimeContexts.read(id, ssr)).toEqual({
      policy: 'reusable', revision: 1, handlerPolicy: 'reusable', handlerRevision: 1,
    });
    // Same id under a different kind stays independent.
    expect(await registry.runtimeContexts.read(id, action)).toEqual({
      policy: 'isolated', revision: 1, handlerPolicy: 'inherit', handlerRevision: 0,
    });

    expect(await registry.runtimeContexts.set(id, owner.id, 'reusable')).toBe(true);
    expect(await registry.runtimeContexts.setHandler(id, owner.id, ssr, 'isolated')).toBe(true);
    expect(await registry.runtimeContexts.read(id, ssr)).toEqual({
      policy: 'isolated', revision: 2, handlerPolicy: 'isolated', handlerRevision: 2,
    });
    expect(await registry.runtimeContexts.setHandler(id, owner.id, ssr, 'inherit')).toBe(true);
    expect(await registry.runtimeContexts.setHandler(id, owner.id, ssr, 'inherit')).toBe(true);
    expect(await registry.runtimeContexts.read(id, ssr)).toEqual({
      policy: 'reusable', revision: 2, handlerPolicy: 'inherit', handlerRevision: 3,
    });
    // Changing project policy updates effective policy for an inherited handler without touching handlerRevision.
    expect(await registry.runtimeContexts.set(id, owner.id, 'isolated')).toBe(true);
    expect(await registry.runtimeContexts.read(id, ssr)).toEqual({
      policy: 'isolated', revision: 3, handlerPolicy: 'inherit', handlerRevision: 3,
    });

    // Enforce max 1024 stored handlers per project; updates to existing rows and other projects still succeed.
    // Already stored in `id`: 'x' (ssr), maxIdTarget (action), ssr (3 rows). Fill up to 1024.
    for (let i = 3; i < 1024; i += 1) {
      expect(await registry.runtimeContexts.setHandler(id, owner.id, { kind: 'ssr', id: `/p/${i}` }, 'reusable')).toBe(true);
    }
    expect(await registry.runtimeContexts.setHandler(id, owner.id, { kind: 'ssr', id: '/p/overflow' }, 'reusable')).toBe(false);
    expect(await registry.runtimeContexts.read(id, { kind: 'ssr', id: '/p/overflow' })).toEqual({
      policy: 'isolated', revision: 3, handlerPolicy: 'inherit', handlerRevision: 0,
    });
    expect(await registry.runtimeContexts.setHandler(id, owner.id, ssr, 'reusable')).toBe(true);
    expect(await registry.runtimeContexts.read(id, ssr)).toEqual({
      policy: 'reusable', revision: 3, handlerPolicy: 'reusable', handlerRevision: 4,
    });
    expect(await registry.runtimeContexts.setHandler(second.project.id, owner.id, { kind: 'ssr', id: '/other-project' }, 'reusable')).toBe(true);

    // Suspended project rejects read and returns false on setHandler.
    await registry.setStatus(id, 'suspended');
    await expect(registry.runtimeContexts.read(id, ssr)).rejects.toThrow();
    expect(await registry.runtimeContexts.setHandler(id, owner.id, ssr, 'isolated')).toBe(false);
  });
});

it('reads project and handler runtime context in a single SQL query and enforces 0026 constraints', async () => {
  const db = migrated();
  let prepareCalls = 0;
  const inner = d1Like(db);
  const counted = {
    prepare: (sql: string) => {
      prepareCalls += 1;
      return inner.prepare(sql);
    },
    batch: inner.batch,
  };
  const registry = new SqlRegistry(counted);
  try {
    const owner = await registry.signIn({ issuer: 'github', subject: '99', login: 'sql-owner' });
    const made = await registry.create({ subdomain: 'one-sql', owner, newcomerLimit: 1, status: 'active' });
    if (!made.ok) throw new Error(made.message);
    const { id } = made.project;
    const target = { kind: 'action' as const, id: '@pkg/cart.add' };

    expect(await registry.runtimeContexts.setHandler(id, owner.id, target, 'reusable')).toBe(true);
    expect(await registry.runtimeContexts.setHandler(id, owner.id, target, 'inherit')).toBe(true);

    // Verify `inherit` row is persisted in SQL with its incremented revision.
    expect(
      db.prepare('SELECT policy, revision FROM project_handler_runtime_contexts WHERE project_id = ? AND target_kind = ? AND target_id = ?')
        .get(id, target.kind, target.id),
    ).toEqual({ policy: 'inherit', revision: 2 });

    prepareCalls = 0;
    expect(await registry.runtimeContexts.read(id, target)).toEqual({
      policy: 'isolated', revision: 1, handlerPolicy: 'inherit', handlerRevision: 2,
    });
    expect(prepareCalls).toBe(1);

    // Schema CHECK constraints on 0026 reject invalid kind, id length, policy, and revision=0 for overrides.
    expect(() => db.exec(`INSERT INTO project_handler_runtime_contexts(project_id, target_kind, target_id, policy) VALUES ('${id}', 'cron', '/a', 'isolated')`)).toThrow();
    expect(() => db.exec(`INSERT INTO project_handler_runtime_contexts(project_id, target_kind, target_id, policy) VALUES ('${id}', 'ssr', '', 'isolated')`)).toThrow();
    expect(() => db.exec(`INSERT INTO project_handler_runtime_contexts(project_id, target_kind, target_id, policy) VALUES ('${id}', 'ssr', '/a', 'prepared')`)).toThrow();
    expect(() => db.exec(`INSERT INTO project_handler_runtime_contexts(project_id, target_kind, target_id, policy, revision) VALUES ('${id}', 'ssr', '/a', 'isolated', 0)`)).toThrow();

    // Missing 0026 table fails closed for targeted read while keeping untargeted read working.
    db.exec('DROP TABLE project_handler_runtime_contexts');
    expect(await registry.runtimeContexts.read(id)).toEqual({ policy: 'isolated', revision: 1 });
    await expect(registry.runtimeContexts.read(id, target)).rejects.toThrow();
  } finally {
    db.close();
  }
});

it('keeps legacy projects reusable only after a successful lookup and reads changes outside the TTL', async () => {
  const db = migrated('0025');
  const r = new SqlRegistry(d1Like(db));
  const cached = new CachedRegistry(r);
  try {
    db.exec('INSERT INTO projects (id, subdomain, status, ready, mode, storage_prefix, created_at) VALUES (\'p\',\'legacy\',\'active\',1,\'shared\',\'projects/p/\',\'2026-01-01\')');
    await expect(r.runtimeContexts.read('p')).rejects.toThrow();
    db.exec(REGISTRY_MIGRATIONS.find((m) => m.name === '0025_project_runtime_contexts')!.sql);
    expect(await cached.runtimeContexts.read('p')).toEqual({ policy: 'reusable', revision: 0 });
    db.exec('INSERT INTO project_runtime_contexts(project_id,policy) VALUES (\'p\',\'isolated\')');
    expect(await cached.runtimeContexts.read('p')).toEqual({ policy: 'isolated', revision: 1 });
    await expect(cached.runtimeContexts.read('unknown')).rejects.toThrow();
    expect(() => db.exec('UPDATE project_runtime_contexts SET policy = \'prepared\'')).toThrow();
    db.exec('DROP TABLE project_runtime_contexts');
    await expect(cached.runtimeContexts.read('p')).rejects.toThrow();
  } finally {
    db.close();
  }
});
