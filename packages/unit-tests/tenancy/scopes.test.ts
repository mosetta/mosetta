import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { CachedRegistry, MemoryRegistry, SqlRegistry } from '../../tenancy/src/tenancy';
import type { IProjectRegistry, IProjectScope, TScopeWriteResult } from '../../tenancy/src/tenancy';
import { steppingClock } from './registryContract';
import { d1Like, migrated, migrations } from './sqlite';

function made(result: TScopeWriteResult): IProjectScope {
  if (!result.ok) throw new Error(result.code);
  return result.scope;
}

const adapters: [string, () => IProjectRegistry][] = [
  ['memory', () => new MemoryRegistry(steppingClock())],
  ['SQL', () => new SqlRegistry(d1Like(migrated()), steppingClock())],
  ['cached', () => new CachedRegistry(new MemoryRegistry(steppingClock()))],
];

describe.each(adapters)('project scopes through %s', (_name, factory) => {
  let registry: IProjectRegistry;
  let first: string;
  let second: string;

  beforeEach(async () => {
    registry = factory();
    const owner = await registry.signIn({ issuer: 'github', subject: '17', login: 'ann' });
    await registry.setProjectLimit(owner, 2);
    const a = await registry.create({ subdomain: 'scope-a', owner });
    const b = await registry.create({ subdomain: 'scope-b', owner });
    if (!a.ok || !b.ok) throw new Error('could not prepare projects');
    first = a.project.id;
    second = b.project.id;
  });

  it('creates Common with its project and keeps its ID independent of its display title', async () => {
    expect(await registry.scopes(first)).toMatchObject([{ projectId: first, id: 'common', title: 'Common', revision: 1 }]);
    const changed = made(await registry.updateScope(first, 'common', 1, { title: 'Shared' }));
    expect(changed).toMatchObject({ projectId: first, id: 'common', title: 'Shared', revision: 2 });
    expect(await registry.scope(second, 'common')).toMatchObject({ projectId: second, title: 'Common', revision: 1 });
  });

  it('normalizes display fields, rejects duplicate titles in one project and allows them in another', async () => {
    const blog = made(await registry.createScope(first, { title: '  Blog  ', description: '  News and posts  ' }));
    expect(blog).toMatchObject({ projectId: first, title: 'Blog', description: 'News and posts', revision: 1 });
    expect(blog.id).not.toBe('Blog');
    expect(await registry.createScope(first, { title: 'BLOG' })).toEqual({ ok: false, code: 'TITLE_TAKEN' });
    const other = made(await registry.createScope(second, { title: 'Blog' }));
    expect(other.id).not.toBe(blog.id);
    expect(await registry.scope(second, blog.id)).toBeNull();
  });

  it('updates a stable ID only at the version the writer read', async () => {
    const blog = made(await registry.createScope(first, { title: 'Blog' }));
    const updated = made(await registry.updateScope(first, blog.id, blog.revision, { title: 'News', description: 'Published news' }));
    expect(updated).toMatchObject({ id: blog.id, createdAt: blog.createdAt, revision: 2, title: 'News' });
    expect(await registry.updateScope(first, blog.id, blog.revision, { title: 'Old tab' })).toEqual({ ok: false, code: 'CONFLICT' });
    expect(await registry.scope(first, blog.id)).toEqual(updated);
  });

  it('makes exactly one concurrent writer succeed at an expected version', async () => {
    const blog = made(await registry.createScope(first, { title: 'Blog' }));
    const results = await Promise.all([
      registry.updateScope(first, blog.id, 1, { title: 'First' }),
      registry.updateScope(first, blog.id, 1, { title: 'Second' }),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, code: 'CONFLICT' }]);
    expect(await registry.scope(first, blog.id)).toMatchObject({ revision: 2 });
  });

  it('does not overwrite a different scope when a renamed title is taken', async () => {
    const blog = made(await registry.createScope(first, { title: 'Blog' }));
    const legal = made(await registry.createScope(first, { title: 'Legal' }));
    expect(await registry.updateScope(first, legal.id, 1, { title: 'blog' })).toEqual({ ok: false, code: 'TITLE_TAKEN' });
    expect(await registry.scope(first, legal.id)).toEqual(legal);
    expect(await registry.scope(first, blog.id)).toEqual(blog);
  });

  it('rejects invalid fields, unknown projects and attempts to put identity into editable fields', async () => {
    expect(await registry.createScope(first, { title: ' ' })).toEqual({ ok: false, code: 'INVALID_SCOPE' });
    expect(await registry.createScope(first, { title: 'A', description: 'x'.repeat(1001) })).toEqual({ ok: false, code: 'INVALID_SCOPE' });
    expect(await registry.createScope(first, { title: 'B', id: 'common' } as { title: string })).toEqual({ ok: false, code: 'INVALID_SCOPE' });
    expect(await registry.createScope('missing-project', { title: 'Blog' })).toEqual({ ok: false, code: 'NO_PROJECT' });
    expect(await registry.scope('missing-project', 'common')).toBeNull();
    expect(await registry.updateScope(first, 'absent', 1, { title: 'A' })).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await registry.updateScope(first, 'common', 0, { title: 'A' })).toEqual({ ok: false, code: 'CONFLICT' });
  });

  it('keeps returned records independent from storage and puts Common first', async () => {
    await registry.createScope(first, { title: 'Zulu' });
    await registry.createScope(first, { title: 'Alpha' });
    const scopes = await registry.scopes(first);
    expect(scopes.map((scope) => scope.title)).toEqual(['Common', 'Alpha', 'Zulu']);
    scopes.splice(0);
    expect(await registry.scopes(first)).toHaveLength(3);
  });

  it('removes only the deleted project\'s scopes with the project', async () => {
    await registry.createScope(first, { title: 'Blog' });
    await registry.remove(first);
    expect(await registry.scopes(first)).toEqual([]);
    expect(await registry.scope(second, 'common')).toMatchObject({ projectId: second, title: 'Common' });
  });
});

describe('scope migration and caching', () => {
  it('backfills a pre-existing project with Common using its original creation time', async () => {
    const db = migrated('0016');
    db.exec('INSERT INTO projects (id, subdomain, namespace, status, mode, storage_bucket, storage_prefix, created_at) VALUES (\'old-project\', \'old-site\', \'old-site\', \'active\', \'shared\', NULL, \'old/\', \'2026-11-01T00:00:00.000Z\')');
    db.exec(fs.readFileSync(path.join(migrations, '0016_project_scopes.sql'), 'utf8'));
    const registry = new SqlRegistry(d1Like(db));
    expect(await registry.scopes('old-project')).toEqual([{
      projectId: 'old-project', id: 'common', title: 'Common', description: '', revision: 1, createdAt: '2026-11-01T00:00:00.000Z',
    }]);
  });

  it('expires a list from its original read, invalidates local writes and keeps point lookups authoritative', async () => {
    let now = 0;
    const inner = new MemoryRegistry(steppingClock());
    const registry = new CachedRegistry(inner, { now: () => now, membersTtlMs: 10 });
    const owner = await registry.personAt('github', 'ann');
    await registry.setProjectLimit(owner, 1);
    const created = await registry.create({ subdomain: 'cached-scope', owner });
    if (!created.ok) throw new Error(created.message);
    const id = created.project.id;
    expect(await registry.scopes(id)).toHaveLength(1);
    const blog = made(await inner.createScope(id, { title: 'Blog' }));
    now = 5;
    expect(await registry.scopes(id)).toHaveLength(1);
    expect(await registry.scope(id, blog.id)).toEqual(blog);
    now = 11;
    expect(await registry.scopes(id)).toHaveLength(2);
    await registry.createScope(id, { title: 'Legal' });
    expect(await registry.scopes(id)).toHaveLength(3);
    await registry.updateScope(id, blog.id, 1, { title: 'News' });
    expect((await registry.scopes(id)).find((scope) => scope.id === blog.id)?.title).toBe('News');
  });
});
