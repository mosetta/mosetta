import { describe, expect, it } from 'vitest';
import { CachedRegistry, SqlRegistry } from '../src/tenancy';
import type { IPaletteCapabilitySelection, ISqlDatabase } from '../src/tenancy';
import { d1Like, migrated } from './sqlite';

const selection: IPaletteCapabilitySelection = {
  source: 'host', palette: '@acme/demo', version: '1.0.0', required: ['content.read'], granted: ['content.read'],
};

function fixture() {
  const sqlite = migrated();
  for (const id of ['one', 'two']) {
    sqlite.prepare(`INSERT INTO projects(id, subdomain, status, mode, storage_prefix, created_at)
      VALUES (?, ?, 'active', 'shared', ?, '2026-12-13T00:00:00Z')`).run(id, id, `projects/${id}`);
  }
  const inner = d1Like(sqlite);
  let queries = 0;
  const db: ISqlDatabase = {
    ...inner,
    prepare: (sql) => {
      queries++;
      return inner.prepare(sql);
    },
  };
  const registry = new SqlRegistry(db);
  return { registry, count: () => queries, close: () => sqlite.close() };
}

describe('project palette policies', () => {
  it('hydrates any number of palette policies with the project query and lists them with one query', async () => {
    const { registry, count, close } = fixture();
    try {
      let written = 0;
      for (const size of [2, 32]) {
        for (; written < size; written++) {
          expect(await registry.paletteCapabilities.put('one', { ...selection, palette: `palette-${written}` }, 0))
            .toMatchObject({ revision: 1 });
        }
        let queryCount = count();
        expect(await registry.paletteCapabilities.list('one')).toHaveLength(size);
        expect(count() - queryCount).toBe(1);
        queryCount = count();
        expect((await registry.bySubdomain('one'))?.paletteCapabilities).toHaveLength(size);
        expect(count() - queryCount).toBe(1);
      }
      expect((await registry.bySubdomain('two'))?.paletteCapabilities).toBeUndefined();
    } finally {
      close();
    }
  });

  it('isolates projects and sources, invalidates a local snapshot, and rejects stale revisions', async () => {
    const { registry, close } = fixture();
    const cached = new CachedRegistry(registry);
    try {
      expect((await cached.bySubdomain('one'))?.paletteCapabilities).toBeUndefined();
      expect(await cached.paletteCapabilities.put('one', selection, 1)).toBeNull();
      expect(await cached.paletteCapabilities.put('one', selection, 0)).toEqual({ ...selection, revision: 1 });
      expect((await cached.bySubdomain('one'))?.paletteCapabilities).toEqual([{ ...selection, revision: 1 }]);
      expect(await cached.paletteCapabilities.put('one', { ...selection, source: 'ext/demo' }, 0)).toMatchObject({ revision: 1 });
      const updates = await Promise.all([
        cached.paletteCapabilities.put('one', { ...selection, granted: [] }, 1),
        cached.paletteCapabilities.put('one', selection, 1),
      ]);
      expect(updates.filter(Boolean)).toHaveLength(1);
      expect((await cached.bySubdomain('one'))?.paletteCapabilities).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: 'host', revision: 2 }),
        expect.objectContaining({ source: 'ext/demo', revision: 1 }),
      ]));
      expect(await registry.paletteCapabilities.list('two')).toEqual([]);
      expect(await registry.paletteCapabilities.put('missing', selection, 0)).toBeNull();
    } finally {
      close();
    }
  });
});
