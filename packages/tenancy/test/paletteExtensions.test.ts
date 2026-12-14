import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { CachedRegistry } from '../src/cached';
import { MemoryRegistry } from '../src/memory';
import { REGISTRY_MIGRATIONS } from '../src/migrations';
import { SqlRegistry } from '../src/sql';
import type { ISqlDatabase, ISqlStatement } from '../src/sql/database';

function openRegistryDb(): { readonly db: ISqlDatabase; readonly queries: string[]; close(): void } {
  const raw = new DatabaseSync(':memory:');
  for (const migration of REGISTRY_MIGRATIONS) raw.exec(migration.sql);
  const queries: string[] = [];
  const makeStmt = (sql: string, params: readonly unknown[] = []): ISqlStatement => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    first<T>() {
      queries.push(sql);
      return Promise.resolve((raw.prepare(sql).get(...(params as SQLInputValue[])) ?? null) as T | null);
    },
    all<T>() {
      queries.push(sql);
      return Promise.resolve({ results: raw.prepare(sql).all(...(params as SQLInputValue[])) as T[] });
    },
    run() {
      queries.push(sql);
      const info = raw.prepare(sql).run(...(params as SQLInputValue[]));
      return Promise.resolve({ meta: { changes: Number(info.changes ?? 0) } });
    },
  });
  return {
    queries,
    db: {
      prepare: (sql) => makeStmt(sql),
      async batch(stmts) {
        const out: { meta: { changes?: number } }[] = [];
        for (const stmt of stmts) out.push(await stmt.run());
        return out;
      },
    },
    close: () => raw.close(),
  };
}

describe('paletteExtensions store and 0016 migration', () => {
  it('defaults to enabled, persists disable/re-enable toggles, and loads in O(1) SQL with the project', async () => {
    const { db, queries, close } = openRegistryDb();
    try {
      const registry = new SqlRegistry(db);
      const owner = await registry.signIn({ issuer: 'test', subject: 'owner-1', login: 'owner' });
      const created = await registry.create({
        subdomain: 'ext-demo',
        owner: { id: owner.id },
        status: 'active',
        newcomerLimit: 5,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      // Default: no disabled extensions
      const initial = await registry.bySubdomain('ext-demo');
      expect(initial?.disabledExtensions ?? []).toEqual([]);

      // Disable a UI slot and a Data extension point
      const disabledSlot = await registry.paletteExtensions.set(created.project.id, {
        source: 'host',
        palette: '@mosetta/telemetry-app',
        kind: 'slot',
        name: 'workbench.home.banners',
        enabled: false,
      });
      expect(disabledSlot?.enabled).toBe(false);

      const disabledPoint = await registry.paletteExtensions.set(created.project.id, {
        source: 'host',
        palette: '@mosetta/telemetry-app',
        kind: 'point',
        name: 'mosetta.entity-badges',
        enabled: false,
      });
      expect(disabledPoint?.enabled).toBe(false);

      // Single O(1) SQL lookup loads both disabled extensions on IProjectRecord
      queries.length = 0;
      const loaded = await registry.bySubdomain('ext-demo');
      expect(queries).toHaveLength(1);
      expect(loaded?.disabledExtensions).toEqual([
        { source: 'host', palette: '@mosetta/telemetry-app', kind: 'point', name: 'mosetta.entity-badges' },
        { source: 'host', palette: '@mosetta/telemetry-app', kind: 'slot', name: 'workbench.home.banners' },
      ]);

      // Re-enabling removes it from disabledExtensions
      const reEnabled = await registry.paletteExtensions.set(created.project.id, {
        source: 'host',
        palette: '@mosetta/telemetry-app',
        kind: 'slot',
        name: 'workbench.home.banners',
        enabled: true,
      });
      expect(reEnabled?.enabled).toBe(true);
      const after = await registry.byId(created.project.id);
      expect(after?.disabledExtensions).toEqual([
        { source: 'host', palette: '@mosetta/telemetry-app', kind: 'point', name: 'mosetta.entity-badges' },
      ]);
    } finally {
      close();
    }
  });

  it('invalidates CachedRegistry immediately on MemoryRegistry extension toggles', async () => {
    const inner = new MemoryRegistry();
    const cached = new CachedRegistry(inner, { ttlMs: 60_000 });
    const owner = await cached.signIn({ issuer: 'test', subject: 'owner-2', login: 'owner2' });
    const created = await cached.create({
      subdomain: 'cached-ext',
      owner: { id: owner.id },
      status: 'active',
      newcomerLimit: 5,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect((await cached.bySubdomain('cached-ext'))?.disabledExtensions ?? []).toEqual([]);
    await cached.paletteExtensions.set(created.project.id, {
      source: 'host',
      palette: '@acme/badges',
      kind: 'point',
      name: 'mosetta.entity-badges',
      enabled: false,
    });
    expect((await cached.bySubdomain('cached-ext'))?.disabledExtensions).toEqual([
      { source: 'host', palette: '@acme/badges', kind: 'point', name: 'mosetta.entity-badges' },
    ]);
  });
});
