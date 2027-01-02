import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord } from '@mosetta/tenancy';
import {
  CAPABILITIES_API_PREFIX,
  createCapabilitiesPort,
  handleCapabilitiesDatabase,
  handleCapabilitiesHttp,
} from '../src/platform';
import type { ICapabilitiesDatabaseActor, ICapabilitiesDatabasePort, TSiteResourceCapability } from '../src/platform';

function createSqliteRpc(): IDatabaseRpc {
  const db = new DatabaseSync(':memory:');
  const applied = new Set<string>();
  const runOne = (sql: string, params: readonly unknown[] = []) => {
    const stmt = db.prepare(sql);
    const cols = stmt.columns().map((c) => c.name);
    if (cols.length > 0) {
      const objects = stmt.all(...(params as (string | number | null)[]));
      const rows = objects.map((obj) => cols.map((col) => (obj as Record<string, unknown>)[col]));
      return { columns: cols, rows, changes: 0, lastRowId: 0, rowsRead: rows.length, rowsWritten: 0 };
    }
    const info = stmt.run(...(params as (string | number | null)[]));
    return {
      columns: [],
      rows: [],
      changes: Number(info.changes),
      lastRowId: Number(info.lastInsertRowid),
      rowsRead: 0,
      rowsWritten: Number(info.changes),
    };
  };
  return {
    query: (sql, params) => Promise.resolve(runOne(sql, params)),
    batch: (statements: readonly IDatabaseStatement[]) => Promise.resolve(statements.map((s) => runOne(s.sql, s.params))),
    migrate: (migrations: readonly IMigration[]) => {
      const done: string[] = [];
      for (const m of migrations) {
        if (applied.has(m.name)) continue;
        db.exec(m.sql);
        applied.add(m.name);
        done.push(m.name);
      }
      return Promise.resolve(done);
    },
  };
}

function actorWith(capabilities: readonly TSiteResourceCapability[], readOnly = false): ICapabilitiesDatabaseActor {
  return { capabilities: new Set(capabilities), readOnly };
}

describe('Capabilities database palette guard', () => {
  it('returns 404 PALETTE_NOT_FOUND without calling openDatabase for uninstalled palettes across query, batch, and migrate', async () => {
    const openDatabase = vi.fn(() => createSqliteRpc());
    const port: ICapabilitiesDatabasePort = {
      projectId: 'proj-db-guard',
      listPalettes: () => Promise.resolve([
        { palette: '@shop/catalog', hasDatabase: true },
        { palette: '@shop/disabled', hasDatabase: false },
      ]),
      openDatabase,
    };
    const owner = actorWith(['database.read', 'database.write']);
    const reader = actorWith(['database.read'], true);

    const cases: readonly { readonly subpath: string; readonly body: unknown; readonly actor: ICapabilitiesDatabaseActor }[] = [
      { subpath: 'qa-uninstalled-pkg/query', body: { sql: 'SELECT 1 AS a' }, actor: reader },
      { subpath: 'qa-uninstalled-pkg/query', body: { sql: 'SELECT 1 AS a' }, actor: owner },
      { subpath: `${encodeURIComponent('@evil/uninstalled')}/batch`, body: { statements: [{ sql: 'SELECT 1' }] }, actor: reader },
      { subpath: 'qa-uninstalled-pkg/migrate', body: { migrations: [{ name: '001_init', sql: 'CREATE TABLE t(id INT)' }] }, actor: owner },
      { subpath: `${encodeURIComponent('@shop/disabled')}/query`, body: { sql: 'SELECT 1' }, actor: owner },
      { subpath: `${encodeURIComponent('@shop/disabled')}/migrate`, body: { migrations: [{ name: '001', sql: 'CREATE TABLE t(id INT)' }] }, actor: owner },
    ];

    for (const testCase of cases) {
      const res = await handleCapabilitiesDatabase(
        new Request(`https://shop.test${CAPABILITIES_API_PREFIX}/database/${testCase.subpath}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(testCase.body),
        }),
        testCase.subpath,
        { port, actor: testCase.actor },
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: { code: 'PALETTE_NOT_FOUND' } });
    }
    expect(openDatabase).not.toHaveBeenCalled();

    // Installed palette with hasDatabase=true continues to work normally
    const ok = await handleCapabilitiesDatabase(
      new Request(`https://shop.test${CAPABILITIES_API_PREFIX}/database/${encodeURIComponent('@shop/catalog')}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT 1 AS a' }),
      }),
      `${encodeURIComponent('@shop/catalog')}/query`,
      { port, actor: reader },
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ columns: ['a'], rows: [[1]] });
    expect(openDatabase).toHaveBeenCalledTimes(1);
  });

  it('rejects actors without database capability before checking installed palettes or opening a database', async () => {
    const listPalettes = vi.fn(() => Promise.resolve([{ palette: '@shop/catalog', hasDatabase: true }]));
    const openDatabase = vi.fn(() => createSqliteRpc());
    const port: ICapabilitiesDatabasePort = { projectId: 'proj-db-guard', listPalettes, openDatabase };

    for (const palette of ['@shop/catalog', 'qa-uninstalled-pkg']) {
      const subpath = `${encodeURIComponent(palette)}/query`;
      const res = await handleCapabilitiesDatabase(
        new Request(`https://shop.test${CAPABILITIES_API_PREFIX}/database/${subpath}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT 1' }),
        }),
        subpath,
        { port, actor: actorWith(['content.read'], true) },
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'CAPABILITY_DENIED', capability: 'database.read' } });
    }
    expect(listPalettes).not.toHaveBeenCalled();
    expect(openDatabase).not.toHaveBeenCalled();
  });

  it('does not open a lazy database when a read-only actor attempts a write or migration on an installed palette', async () => {
    const openDatabase = vi.fn(() => createSqliteRpc());
    const port: ICapabilitiesDatabasePort = {
      projectId: 'proj-db-guard',
      listPalettes: () => Promise.resolve([{ palette: '@shop/catalog', hasDatabase: true }]),
      openDatabase,
    };
    const reader = actorWith(['database.read'], true);

    const writeQuery = await handleCapabilitiesDatabase(
      new Request(`https://shop.test${CAPABILITIES_API_PREFIX}/database/${encodeURIComponent('@shop/catalog')}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'CREATE TABLE should_not_open(id INT)' }),
      }),
      `${encodeURIComponent('@shop/catalog')}/query`,
      { port, actor: reader },
    );
    expect(writeQuery.status).toBe(403);
    expect(await writeQuery.json()).toMatchObject({ error: { code: 'DATABASE_READ_ONLY', capability: 'database.write' } });

    const migrate = await handleCapabilitiesDatabase(
      new Request(`https://shop.test${CAPABILITIES_API_PREFIX}/database/${encodeURIComponent('@shop/catalog')}/migrate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ migrations: [{ name: '001', sql: 'CREATE TABLE should_not_open(id INT)' }] }),
      }),
      `${encodeURIComponent('@shop/catalog')}/migrate`,
      { port, actor: reader },
    );
    expect(migrate.status).toBe(403);
    expect(await migrate.json()).toMatchObject({ error: { code: 'DATABASE_READ_ONLY', capability: 'database.write' } });
    expect(openDatabase).not.toHaveBeenCalled();
  });

  it('marks disabled and external palettes with hasDatabase=false in createCapabilitiesPort and blocks opening DBs for them', async () => {
    const project: IProjectRecord = {
      id: 'proj-cap-guard',
      namespace: 'shop',
      subdomain: 'shop',
      createdAt: '2026-12-29T00:00:00Z',
      status: 'active',
      ready: true,
      mode: 'shared',
      storage: { bucket: null, prefix: 'projects/shop/' },
      palettes: ['@shop/catalog', '@shop/disabled', '@ext/widget'],
      disabledDistributions: ['@shop/disabled'],
    };
    const providers: readonly IStoreConnector[] = [
      { name: 'pub', store: 'public-code', intent: 'read', source: 'shop', palettes: ['@shop/catalog', '@shop/disabled'], connector: { transport: 'web', url: 'https://code.test/projects/shop/' } },
      { name: 'priv', store: 'private-code', intent: 'read', source: 'shop', palettes: ['@shop/catalog', '@shop/disabled'], connector: { transport: 'web', url: 'https://priv.test/projects/shop/' } },
      { name: 'ext', store: 'public-code', intent: 'read', source: 'ext/widget', palettes: ['@ext/widget'], connector: { transport: 'web', url: 'https://ext.example/catalog/' } },
    ];
    const openDatabase = vi.fn(() => createSqliteRpc());
    const port = createCapabilitiesPort({
      project,
      providers,
      origin: 'https://shop.mosetta.dev',
      publicOrigin: 'https://shop.mosetta.dev',
      platformOrigin: 'https://platform.mosetta.dev',
      apiOrigin: 'https://api.mosetta.dev',
      openDatabase,
    });
    const owner = {
      capabilities: new Set<TSiteResourceCapability>(['database.read', 'database.write']),
      readOnly: false,
      owner: true,
      canManageSecrets: true,
    };

    const listRes = await handleCapabilitiesHttp(
      new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/database`),
      port,
      owner,
    );
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({
      writable: true,
      palettes: [
        { palette: '@shop/catalog', hasDatabase: true },
        { palette: '@shop/disabled', hasDatabase: false },
        { palette: '@ext/widget', hasDatabase: false },
      ],
    });

    for (const blocked of ['qa-uninstalled-pkg', '@shop/disabled', '@ext/widget']) {
      const res = await handleCapabilitiesHttp(
        new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/database/${encodeURIComponent(blocked)}/query`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sql: 'SELECT 1' }),
        }),
        port,
        owner,
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: { code: 'PALETTE_NOT_FOUND' } });
    }
    expect(openDatabase).not.toHaveBeenCalled();
  });
});
