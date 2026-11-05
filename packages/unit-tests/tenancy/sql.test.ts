// The SQL adapter against a REAL SQLite (node:sqlite) with the real migrations — D1 is SQLite,
// so this runs the very statements production runs. The wrapper below gives node:sqlite the
// D1-shaped API the adapter expects (`batch` = one transaction).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { MemoryProjectJournal, MemoryProjectResources, resourceIdOf, SqlAccess, SqlProjectJournal, SqlProjectResources, SqlRegistry } from '../../tenancy/src/tenancy';
import type { IProjectJournal, IProjectResource, IProjectResources, ISqlDatabase, ISqlStatement, TResourceLink } from '../../tenancy/src/tenancy';
import { describeAccessContract } from './accessContract';
import { describeRegistryContract, steppingClock } from './registryContract';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrations = path.join(here, '..', '..', 'tenancy', 'migrations');

type TValue = string | number | bigint | null | Uint8Array;

function d1Like(db: DatabaseSync): ISqlDatabase {
  const statement = (sql: string, values: TValue[] = []): ISqlStatement & { runSync(): { meta: { changes: number } } } => ({
    bind: (...next: unknown[]) => statement(sql, next as TValue[]),
    first: <T>() => Promise.resolve((db.prepare(sql).get(...values) as T | undefined) ?? null),
    all: <T>() => Promise.resolve({ results: db.prepare(sql).all(...values) as T[] }),
    run: () => Promise.resolve({ meta: { changes: Number(db.prepare(sql).run(...values).changes) } }),
    runSync: () => ({ meta: { changes: Number(db.prepare(sql).run(...values).changes) } }),
  });
  return {
    prepare: (sql) => statement(sql),
    batch: (statements) => {
      db.exec('BEGIN');
      try {
        const results = statements.map((s) => (s as ReturnType<typeof statement>).runSync());
        db.exec('COMMIT');
        return Promise.resolve(results);
      } catch (e) {
        db.exec('ROLLBACK');
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
  };
}

function migrated(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of fs.readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(migrations, file), 'utf8'));
  }
  return db;
}

describeRegistryContract('SqlRegistry over SQLite', () => new SqlRegistry(d1Like(migrated()), steppingClock()));
describeAccessContract('SqlAccess over SQLite', () => new SqlAccess(d1Like(migrated()), steppingClock()));

const alice = { via: 'github', login: 'Alice' };
const linked = (link: TResourceLink, title: string, at: string, by = alice): IProjectResource => ({ id: resourceIdOf(link), link, title, addedBy: by, addedAt: at });

function describeResources(name: string, make: () => Promise<{ resources: IProjectResources; projectId: string }>) {
  describe(`a project's resources — ${name}`, () => {
    it('linked, listed in the order linked, linked again renewed — who linked it first stays — and unlinked', async () => {
      const { resources, projectId } = await make();
      const repo: TResourceLink = { kind: 'github', fullName: 'Alice/Portfolio', installationId: 7 };
      await resources.put(projectId, linked(repo, 'Alice/Portfolio', '2026-11-05T10:00:00.000Z'));
      await resources.put(projectId, linked({ kind: 'web', url: 'https://alice.dev/' }, 'alice.dev', '2026-11-05T10:00:01.000Z'));
      expect(resourceIdOf(repo), 'a repository by its name, as compared').toBe('github:alice/portfolio');
      expect(await resources.list(projectId)).toEqual([
        { id: 'github:alice/portfolio', link: repo, title: 'Alice/Portfolio', addedBy: { via: 'github', login: 'alice' }, addedAt: '2026-11-05T10:00:00.000Z' },
        { id: 'web:https://alice.dev/', link: { kind: 'web', url: 'https://alice.dev/' }, title: 'alice.dev', addedBy: { via: 'github', login: 'alice' }, addedAt: '2026-11-05T10:00:01.000Z' },
      ]);
      await resources.put(projectId, linked({ ...repo, installationId: 8 }, 'Alice/Portfolio', '2026-11-06T00:00:00.000Z', { via: 'github', login: 'bob' }));
      expect((await resources.list(projectId))[0]).toMatchObject({ link: { installationId: 8 }, addedBy: { login: 'alice' }, addedAt: '2026-11-05T10:00:00.000Z' });
      expect(await resources.list('another'), 'another project\'s are its own').toEqual([]);
      expect(await resources.remove(projectId, 'github:alice/portfolio')).toBe(true);
      expect(await resources.remove(projectId, 'github:alice/portfolio')).toBe(false);
      expect((await resources.list(projectId)).map((r) => r.id)).toEqual(['web:https://alice.dev/']);
    });
  });
}

describeResources('in memory', () => Promise.resolve({ resources: new MemoryProjectResources(), projectId: 'p1' }));
describeResources('SQL over SQLite', async () => {
  const db = d1Like(migrated());
  const registry = new SqlRegistry(db, steppingClock());
  await registry.setProjectLimit(alice, 1);
  const made = await registry.create({ subdomain: 'acme', owner: alice });
  if (!made.ok) throw new Error(made.message);
  return { resources: new SqlProjectResources(db), projectId: made.project.id };
});

describe('a project removed', () => {
  it('takes its resources with it', async () => {
    const db = d1Like(migrated());
    const registry = new SqlRegistry(db, steppingClock());
    await registry.setProjectLimit(alice, 1);
    const made = await registry.create({ subdomain: 'acme', owner: alice });
    if (!made.ok) throw new Error(made.message);
    const resources = new SqlProjectResources(db);
    await resources.put(made.project.id, linked({ kind: 'web', url: 'https://alice.dev/' }, 'alice.dev', '2026-11-05T10:00:00.000Z'));
    expect(await registry.remove(made.project.id)).toBe(true);
    expect(await resources.list(made.project.id)).toEqual([]);
  });
});

function describeJournal(name: string, make: () => Promise<{ journal: IProjectJournal; projectId: string }>) {
  describe(`a project's journal — ${name}`, () => {
    it('written as changes happen, read newest first and bounded; another project\'s are its own', async () => {
      const { journal, projectId } = await make();
      for (const [i, summary] of ['published the page home', 'released the site\'s blocks 0.0.2', 'set the site\'s icon'].entries()) {
        await journal.add(projectId, { at: `2026-11-06T10:00:0${i}.000Z`, by: alice, source: 'assistant', action: 'x', summary });
      }
      expect((await journal.recent(projectId)).map((e) => e.summary)).toEqual(['set the site\'s icon', 'released the site\'s blocks 0.0.2', 'published the page home']);
      expect(await journal.recent(projectId, 1)).toEqual([{ at: '2026-11-06T10:00:02.000Z', by: { via: 'github', login: 'alice' }, source: 'assistant', action: 'x', summary: 'set the site\'s icon' }]);
      expect(await journal.recent('another')).toEqual([]);
    });
  });
}

describeJournal('in memory', () => Promise.resolve({ journal: new MemoryProjectJournal(), projectId: 'p1' }));
describeJournal('SQL over SQLite', async () => {
  const db = d1Like(migrated());
  const registry = new SqlRegistry(db, steppingClock());
  await registry.setProjectLimit(alice, 1);
  const made = await registry.create({ subdomain: 'acme', owner: alice });
  if (!made.ok) throw new Error(made.message);
  const journal = new SqlProjectJournal(db);
  return { journal, projectId: made.project.id };
});

