import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  CachedRegistry,
  isValidMcpActionKey,
  MemoryRegistry,
  readProjectMcpOverrides,
  REGISTRY_MIGRATIONS,
  SqlRegistry,
} from '../src/tenancy';
import type { ISqlDatabase, ISqlStatement } from '../src/tenancy';

function createSqliteHarness(): { readonly db: ISqlDatabase; readonly raw: DatabaseSync; queryCount(): number; resetCount(): void } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  for (const step of REGISTRY_MIGRATIONS) raw.exec(step.sql);
  let count = 0;

  const statement = (sql: string, params: unknown[] = []): ISqlStatement => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: <T = Record<string, unknown>>() => {
      count += 1;
      return Promise.resolve((raw.prepare(sql).get(...(params as never[])) as T | undefined) ?? null);
    },
    all: <T = Record<string, unknown>>() => {
      count += 1;
      return Promise.resolve({ results: raw.prepare(sql).all(...(params as never[])) as T[] });
    },
    run: () => {
      count += 1;
      const result = raw.prepare(sql).run(...(params as never[]));
      return Promise.resolve({ meta: { changes: Number(result.changes) } });
    },
  });

  const db: ISqlDatabase = {
    prepare: (sql: string) => statement(sql),
    batch: async <T = unknown>(statements: readonly ISqlStatement[]) => {
      raw.exec('BEGIN');
      try {
        const out: { results?: T[]; meta?: { changes?: number } }[] = [];
        for (const stmt of statements) out.push(await stmt.run());
        raw.exec('COMMIT');
        return out;
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return {
    db,
    raw,
    queryCount: () => count,
    resetCount: () => {
      count = 0;
    },
  };
}

describe('project MCP overrides store (0023_project_mcp_overrides)', () => {
  it('validates action keys and handles corrupted JSON rows safely', () => {
    expect(isValidMcpActionKey('')).toBe(true);
    expect(isValidMcpActionKey('content.toolListPages')).toBe(true);
    expect(isValidMcpActionKey('admin/orders.list_items')).toBe(true);
    expect(isValidMcpActionKey('../evil.run')).toBe(false);
    expect(isValidMcpActionKey('noDotAction')).toBe(false);
    expect(isValidMcpActionKey('/leading.run')).toBe(false);
    expect(readProjectMcpOverrides('not-json')).toEqual([]);
    expect(readProjectMcpOverrides(JSON.stringify([
      { source: 'host', palette: '@mosetta/editor', actionKey: '', enabled: 0 },
      { source: 'host', palette: 'bad palette!', actionKey: '', enabled: 0 },
      { source: 'host', palette: '@acme/shop', actionKey: 'orders.list', enabled: true },
    ]))).toEqual([
      { source: 'host', palette: '@acme/shop', actionKey: 'orders.list', enabled: true },
      { source: 'host', palette: '@mosetta/editor', actionKey: '', enabled: false },
    ]);
  });

  it('persists palette and action overrides in SQLite with O(1) lookup query count', async () => {
    const { db, raw, queryCount, resetCount } = createSqliteHarness();
    try {
      const registry = new SqlRegistry(db, { now: () => '2026-12-26T00:00:00.000Z' });
      const owner = await registry.signIn({ issuer: 'https://auth.test', subject: 'owner-1', login: 'owner' });
      const created = await registry.create({ subdomain: 'shop', owner, status: 'active', newcomerLimit: 5 });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const projectId = created.project.id;

      // Rejects invalid inputs and inactive projects
      expect(await registry.mcpOverrides.set(projectId, { source: '', palette: '@mosetta/editor', actionKey: '', enabled: false })).toBeNull();
      expect(await registry.mcpOverrides.set(projectId, { source: 'host', palette: '@mosetta/editor', actionKey: '../bad.act', enabled: false })).toBeNull();

      // Seed 2 overrides and measure lookup queryCount
      await registry.mcpOverrides.set(projectId, { source: 'host', palette: '@mosetta/editor', actionKey: '', enabled: false });
      await registry.mcpOverrides.set(projectId, { source: 'host', palette: '@acme/shop', actionKey: 'orders.refund', enabled: false });
      resetCount();
      const snap2 = await registry.byId(projectId);
      const queriesFor2 = queryCount();
      expect(snap2?.mcpOverrides).toEqual([
        { source: 'host', palette: '@acme/shop', actionKey: 'orders.refund', enabled: false },
        { source: 'host', palette: '@mosetta/editor', actionKey: '', enabled: false },
      ]);

      // Seed 38 more overrides (40 total) and verify O(1) queryCount
      for (let i = 0; i < 38; i += 1) {
        await registry.mcpOverrides.set(projectId, {
          source: 'host',
          palette: '@acme/shop',
          actionKey: `tile_${i}.action_${i}`,
          enabled: i % 2 === 0,
        });
      }
      resetCount();
      const snap40 = await registry.bySubdomain('shop');
      const queriesFor40 = queryCount();
      expect(snap40?.mcpOverrides).toHaveLength(40);
      expect(queriesFor40).toBe(queriesFor2);
      expect(queriesFor40).toBe(1);

      // Upsert toggles an existing override back on
      const updated = await registry.mcpOverrides.set(projectId, { source: 'host', palette: '@mosetta/editor', actionKey: '', enabled: true });
      expect(updated).toEqual({
        source: 'host',
        palette: '@mosetta/editor',
        actionKey: '',
        enabled: true,
        updatedAt: '2026-12-26T00:00:00.000Z',
      });
      const listed = await registry.mcpOverrides.list(projectId);
      expect(listed.find((o) => o.palette === '@mosetta/editor' && o.actionKey === '')?.enabled).toBe(true);

      // Inactive project refuses writes
      await registry.setStatus(projectId, 'suspended');
      expect(await registry.mcpOverrides.set(projectId, { source: 'host', palette: '@acme/shop', actionKey: '', enabled: false })).toBeNull();
    } finally {
      raw.close();
    }
  });

  it('hydrates overrides in MemoryRegistry and invalidates CachedRegistry on write', async () => {
    const inner = new MemoryRegistry({ now: () => '2026-12-26T00:00:00.000Z' });
    const cached = new CachedRegistry(inner);
    const owner = await cached.signIn({ issuer: 'https://auth.test', subject: 'owner-2', login: 'owner2' });
    const created = await cached.create({ subdomain: 'acme-blog', owner, status: 'active', newcomerLimit: 5 });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const projectId = created.project.id;

    expect((await cached.bySubdomain('acme-blog'))?.mcpOverrides).toBeUndefined();
    const saved = await cached.mcpOverrides.set(projectId, { source: 'host', palette: '@mosetta/editor', actionKey: 'content.toolListPages', enabled: false });
    expect(saved?.enabled).toBe(false);
    const refreshed = await cached.bySubdomain('acme-blog');
    expect(refreshed?.mcpOverrides).toEqual([
      { source: 'host', palette: '@mosetta/editor', actionKey: 'content.toolListPages', enabled: false, updatedAt: '2026-12-26T00:00:00.000Z' },
    ]);

    expect(await cached.remove(projectId)).toBe(true);
    expect(await inner.mcpOverrides.list(projectId)).toEqual([]);
  });
});
