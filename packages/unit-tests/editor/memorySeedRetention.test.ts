import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RESOURCES_SEED_KEY, SiteMemory } from '../../editor/tiles/memory/memoryLogic';
import type { IMemoryDatabase, IMemoryDocuments } from '../../editor/tiles/memory/memoryLogic';

const person = { id: 'u_verified', via: 'github', login: 'Verified' };
const known = { id: 'web:https://fixture.test/', link: { kind: 'web', url: 'https://fixture.test/' }, title: 'Fixture',
  addedBy: person, addedAt: '2026-11-17T00:00:00.000Z' };

function fixture(seed: unknown) {
  const db = new DatabaseSync(':memory:');
  let source: string | null = JSON.stringify(seed, null, 2) + '\n';
  const original = source;
  const statement = (sql: string, values: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    all: <T>() => Promise.resolve({ results: db.prepare(sql).all(...values as (string | number | null)[]) as T[] }),
    run: () => Promise.resolve(db.prepare(sql).run(...values as (string | number | null)[])),
  });
  const database: IMemoryDatabase = { prepare: (sql) => statement(sql), migrate: (steps) => {
    for (const step of steps) db.exec(step.sql);
    return Promise.resolve();
  } };
  const deleted = vi.fn(() => {
    source = null;
    return Promise.resolve();
  });
  const written = vi.fn(() => Promise.resolve());
  const documents: IMemoryDocuments = { read: (key) => Promise.resolve(key === RESOURCES_SEED_KEY && source !== null ? JSON.parse(source) as unknown : null), write: written, delete: deleted };
  return { memory: new SiteMemory(database, documents), db, original, source: () => source, deleted, written };
}

beforeEach(() => SiteMemory.forgetSchema());

describe('legacy and unknown resource seed retention', () => {
  it('keeps a nonempty legacy author without id byte-for-byte and performs no import or adoption', async () => {
    const f = fixture([{ ...known, addedBy: { via: person.via, login: person.login } }]);
    try {
      expect(await f.memory.resources(person)).toEqual([]);
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM editor_resources').get()).toEqual({ n: 0 });
      expect(f.source()).toBe(f.original);
      expect(f.deleted).not.toHaveBeenCalled();
      expect(f.written).not.toHaveBeenCalled();
    } finally {
      f.db.close();
    }
  });

  it.each([null, { ...known, addedBy: { via: 'github', login: 'Old' } }, { ...known, link: { kind: 'unknown' } },
    { ...known, id: 'different' }, { ...known, title: 'Duplicate' }])('validates the entire mixed seed before importing any accepted prefix: %j', async (row) => {
    const f = fixture([known, row]);
    try {
      expect(await f.memory.resources(person)).toEqual([]);
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM editor_resources').get()).toEqual({ n: 0 });
      expect(f.source()).toBe(f.original);
      expect(f.deleted).not.toHaveBeenCalled();
    } finally {
      f.db.close();
    }
  });

  it('keeps the existing all-known-ID import path without accepting a legacy author', async () => {
    const f = fixture([known]);
    try {
      expect((await f.memory.resources(person)).map((row) => row.id)).toEqual([known.id]);
      expect(f.db.prepare('SELECT added_by_id FROM editor_resources').get()).toEqual({ added_by_id: person.id });
      expect(f.deleted).toHaveBeenCalledTimes(1);
      expect(f.source()).toBeNull();
      expect((await f.memory.resources(person)).length).toBe(1);
    } finally {
      f.db.close();
    }
  });
});
