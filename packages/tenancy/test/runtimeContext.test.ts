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
