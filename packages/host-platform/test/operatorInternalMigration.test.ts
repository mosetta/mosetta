import { describe, expect, it, vi } from 'vitest';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { codeIoFetch } from '../src/authorities/codeIoProtocol';
import { upgradePinnedTileRef } from '../src/authorities/content/operatorInternalMigration';
import { migrateOperatorInternalDatabases, runOperatorMigrationRequest } from '../src/authorities/content/operatorMigration';

function fakeRegistryDb(rows: readonly { readonly id: string; readonly subdomain: string }[]): ISqlDatabase {
  return {
    prepare: (sql: string) => ({
      bind: (...params: unknown[]) => ({
        first: () => Promise.resolve(null),
        all: <T = Record<string, unknown>>() => {
          const filter = typeof params[0] === 'string' ? params[0] : '';
          const filtered = sql.includes('id = ?')
            ? rows.filter((row) => row.id === filter)
            : sql.includes('subdomain = ?')
              ? rows.filter((row) => row.subdomain === filter)
              : rows;
          return Promise.resolve({ results: filtered as unknown as T[] });
        },
        run: () => Promise.resolve({ meta: { changes: 0 } }),
      }),
      first: () => Promise.resolve(null),
      all: <T = Record<string, unknown>>() => Promise.resolve({ results: rows as unknown as T[] }),
      run: () => Promise.resolve({ meta: { changes: 0 } }),
    }),
    batch: () => Promise.resolve([]),
  };
}

function fakeInternalRpc(appliedNames: readonly string[]): IDatabaseRpc {
  return {
    query: vi.fn(),
    batch: vi.fn(),
    migrate: vi.fn(() => Promise.resolve([...appliedNames])),
  };
}

describe('migrateOperatorInternalDatabases', () => {
  const migrations = [{ name: 'root_service_io_0001', sql: 'SELECT 1;' }];

  it('applies internal migrations idempotently across active projects and filters by subdomain', async () => {
    const db = fakeRegistryDb([
      { id: 'p-1', subdomain: 'assistant' },
      { id: 'p-2', subdomain: 'docs' },
      { id: 'p-3', subdomain: 'platform' },
    ]);
    const rpcs = new Map<string, IDatabaseRpc | null>([
      ['p-1', fakeInternalRpc(['root_service_io_0001'])],
      ['p-2', fakeInternalRpc([])],
      ['p-3', null],
    ]);

    const result = await migrateOperatorInternalDatabases({
      database: db,
      openInternal: (id) => rpcs.get(id) ?? null,
      migrations,
    });
    expect(result).toEqual({
      updated: [{ id: 'p-1', subdomain: 'assistant', applied: ['root_service_io_0001'] }],
      skipped: ['docs', 'platform'],
    });

    const filtered = await migrateOperatorInternalDatabases({
      database: db,
      openInternal: (id) => rpcs.get(id) ?? null,
      migrations,
      projectSubdomain: 'assistant',
    });
    expect(filtered.updated).toHaveLength(1);
    expect(filtered.skipped).toEqual([]);
  });

  it('returns 503 when migrateInternal is requested without internal database wiring', async () => {
    const res = await runOperatorMigrationRequest({
      request: new Request('https://platform.internal/internal/platform/operator/migrate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ migrateInternal: true }),
      }),
      isRebuild: false,
      database: fakeRegistryDb([]),
      providers: () => [],
      contentFetch: fetch,
      secrets: null,
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'NO_INTERNAL_DATABASE' } });
  });
});

describe('codeIoFetch fresh runtime on catalogue indexes', () => {
  it('requests a fresh runtime snapshot for action=indexes and reuses default for reads', async () => {
    const seen: Array<{ readonly fresh?: boolean } | undefined> = [];
    const runtimeOf = vi.fn((opts?: { readonly fresh?: boolean }) => {
      seen.push(opts);
      return Promise.reject(new Error('stop-after-runtime-lookup'));
    });

    await codeIoFetch(new Request('https://code-io.invalid/indexes?side=private&key=', {
      method: 'POST',
      body: '{}',
    }), runtimeOf);
    await codeIoFetch(new Request('https://code-io.invalid/get?side=public&key=index.json', {
      method: 'GET',
    }), runtimeOf);

    expect(seen).toEqual([{ fresh: true }, undefined]);
  });
});

describe('upgradePinnedTileRef', () => {
  const latest = new Map([
    ['@mosetta/ui-kit-react/dock', '0.0.11'],
    ['@mosetta/ui-kit-react/dock/component', '0.0.11'],
    ['@mosetta/editor/page', '0.0.109'],
  ]);

  it('upgrades outdated pinned blueprint and tile refs and stays idempotent on latest/live refs', () => {
    expect(upgradePinnedTileRef('@mosetta/ui-kit-react@0.0.9/dock', latest)).toEqual({
      value: '@mosetta/ui-kit-react@0.0.11/dock',
      changed: true,
    });
    expect(upgradePinnedTileRef('@mosetta/ui-kit-react@0.0.9/dock/component', latest)).toEqual({
      value: '@mosetta/ui-kit-react@0.0.11/dock/component',
      changed: true,
    });
    expect(upgradePinnedTileRef('@mosetta/ui-kit-react@0.0.11/dock', latest)).toEqual({
      value: '@mosetta/ui-kit-react@0.0.11/dock',
      changed: false,
    });
    expect(upgradePinnedTileRef('@mosetta/editor@live/workbench/prefab', latest)).toEqual({
      value: '@mosetta/editor@live/workbench/prefab',
      changed: false,
    });
  });
});
