import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { IDatabaseRpc, IDatabaseStatement, IMigration } from '@mosetta/server-action/server';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord } from '@mosetta/tenancy';
import {
  CAPABILITIES_API_PREFIX,
  createCapabilitiesPort,
  handleCapabilitiesHttp,
  isReadOnlySql,
  resolveEffectiveCapabilities,
  wrapReadOnlyDatabaseRpc,
} from '../src/platform';
import { evaluateCapabilities, hostExecutionOf, resolveActionDatabaseGrant } from '../src/host/hostExecution';
import {
  isReadOnlyViaChain,
  normalizeReadOnlyVia,
  resolveDownscopedReadOnlyCapabilities,
} from '../src/capabilities/capabilitiesModel';
import { serveProjectCapabilities } from '../src/capabilities/projectCapabilitiesRoute';
import type { IProjectConfig } from '../src/platform/project';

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

const project: IProjectRecord = {
  id: 'proj-cap-1',
  namespace: 'shop',
  subdomain: 'shop',
  createdAt: '2026-12-26T00:00:00Z',
  status: 'active',
  ready: true,
  mode: 'shared',
  storage: { bucket: null, prefix: 'projects/shop/' },
  palettes: ['@shop/catalog', '@shop/cart'],
};

const providers: readonly IStoreConnector[] = [
  { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 'web', url: 'https://content.test/' } },
  { name: 'pub', store: 'public-code', intent: 'read', source: 'shop', palettes: ['@shop/catalog', '@shop/cart'], connector: { transport: 'web', url: 'https://code.test/projects/shop/' } },
  { name: 'priv', store: 'private-code', intent: 'read', source: 'shop', palettes: ['@shop/catalog', '@shop/cart'], connector: { transport: 'web', url: 'https://priv.test/projects/shop/' } },
];

describe('1 palette = 1 lazy DB (ADR-0095)', () => {
  it('physically isolates two palettes with database.write in one project, keeps DB across versions, and creates 0 DBs without database.*', async () => {
    const opened = new Map<string, IDatabaseRpc>();
    const openSpy = vi.fn((dbId: string) => {
      let rpc = opened.get(dbId);
      if (!rpc) {
        rpc = createSqliteRpc();
        opened.set(dbId, rpc);
      }
      return rpc;
    });
    const databaseGrant = (dbId: string) => () => openSpy(dbId);

    const makeTarget = (moduleId: string, capabilities: IExecutionTarget['capabilities']): IExecutionTarget => ({
      moduleId,
      source: { store: 'provider-private', path: `${moduleId}.mjs` },
      endpoint: null,
      actionName: 'run',
      capabilities,
    });

    // Palette without database.* -> 0 databases created
    const noDbTarget = makeTarget('@shop/banner@1.0.0/hero/server', ['content.read']);
    const noDbEval = await evaluateCapabilities(noDbTarget, undefined);
    expect(noDbEval.databaseMode).toBe('none');
    const noDbGrant = await resolveActionDatabaseGrant({ target: noDbTarget, evaluation: noDbEval, projectId: project.id, databaseGrant });
    expect(noDbGrant).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();

    // Two palettes with database.write -> lazy creation and physical isolation
    const catalogV1 = makeTarget('@shop/catalog@1.0.0/items/server', ['database.write']);
    const cartV1 = makeTarget('@shop/cart@1.0.0/bag/server', ['database.write']);
    const cartV2 = makeTarget('@shop/cart@2.3.0/bag/server', ['database.write']);

    const catalogGrant = await resolveActionDatabaseGrant({ target: catalogV1, evaluation: await evaluateCapabilities(catalogV1, undefined), projectId: project.id, databaseGrant });
    const cartGrantV1 = await resolveActionDatabaseGrant({ target: cartV1, evaluation: await evaluateCapabilities(cartV1, undefined), projectId: project.id, databaseGrant });
    const cartGrantV2 = await resolveActionDatabaseGrant({ target: cartV2, evaluation: await evaluateCapabilities(cartV2, undefined), projectId: project.id, databaseGrant });
    // Strictly lazy until stub is actually requested
    expect(openSpy).not.toHaveBeenCalled();

    const catalogDb = catalogGrant!() as IDatabaseRpc;
    const cartDb1 = cartGrantV1!() as IDatabaseRpc;
    const cartDb2 = cartGrantV2!() as IDatabaseRpc;
    expect(opened.size).toBe(2);

    await catalogDb.migrate([{ name: '001', sql: 'CREATE TABLE items (name TEXT PRIMARY KEY)' }]);
    await catalogDb.query('INSERT INTO items (name) VALUES (?)', ['Sneakers']);

    await cartDb1.migrate([{ name: '001', sql: 'CREATE TABLE items (name TEXT PRIMARY KEY)' }]);
    await cartDb1.query('INSERT INTO items (name) VALUES (?)', ['CartItem']);

    // Isolation: catalog does not see cart's rows and vice versa
    expect((await catalogDb.query('SELECT name FROM items', [])).rows).toEqual([['Sneakers']]);
    expect((await cartDb1.query('SELECT name FROM items', [])).rows).toEqual([['CartItem']]);
    // Version stability: @shop/cart@2.3.0 shares the exact same DB as @shop/cart@1.0.0
    expect((await cartDb2.query('SELECT name FROM items', [])).rows).toEqual([['CartItem']]);

    // Read-only palette action (database.read only) blocks writes
    const catalogRead = makeTarget('@shop/catalog@1.0.0/items/server', ['database.read']);
    const readGrant = await resolveActionDatabaseGrant({ target: catalogRead, evaluation: await evaluateCapabilities(catalogRead, undefined), projectId: project.id, databaseGrant });
    const roDb = readGrant!() as IDatabaseRpc;
    expect((await roDb.query('SELECT name FROM items', [])).rows).toEqual([['Sneakers']]);
    await expect(roDb.query('INSERT INTO items (name) VALUES (?)', ['Hack'])).rejects.toMatchObject({ appErrorType: 'DATABASE_READ_ONLY', status: 403 });
    await expect(roDb.migrate([{ name: '002', sql: 'CREATE TABLE evil (id INT)' }])).rejects.toMatchObject({ appErrorType: 'DATABASE_READ_ONLY', status: 403 });
    expect((await catalogDb.query('SELECT name FROM items', [])).rows).toEqual([['Sneakers']]);
  });

  it('validates SQL read-only guard against mutating queries, multi-statements, and write pragmas', async () => {
    expect(isReadOnlySql('SELECT 1')).toBe(true);
    expect(isReadOnlySql('/* comment */ WITH x AS (SELECT 1) SELECT * FROM x;')).toBe(true);
    expect(isReadOnlySql('PRAGMA table_info(items)')).toBe(true);
    expect(isReadOnlySql('INSERT INTO items VALUES (1)')).toBe(false);
    expect(isReadOnlySql('UPDATE items SET a=1')).toBe(false);
    expect(isReadOnlySql('DELETE FROM items')).toBe(false);
    expect(isReadOnlySql('SELECT 1; DROP TABLE items')).toBe(false);
    expect(isReadOnlySql('PRAGMA journal_mode = WAL')).toBe(false);

    const ro = wrapReadOnlyDatabaseRpc(createSqliteRpc());
    await expect(ro.batch([{ sql: 'SELECT 1', params: [] }, { sql: 'DELETE FROM items', params: [] }]))
      .rejects.toMatchObject({ appErrorType: 'DATABASE_READ_ONLY', status: 403 });
  });

  it('wires per-palette lazy DB through hostExecutionOf without opening DBs for non-DB actions', async () => {
    const opened: string[] = [];
    const execute = hostExecutionOf(
      { callbackCaller: () => Promise.resolve(null), delegate: () => Promise.reject(new Error('unused')) },
      {
        projectId: project.id,
        databaseGrant: (dbId) => () => {
          opened.push(dbId);
          return createSqliteRpc();
        },
      },
      undefined,
    );
    const noDb = await execute(new Request('https://shop.test/api/server-action/@shop/ui@1.0.0/x/server/ping', { method: 'POST', body: '{}' }), {
      moduleId: '@shop/ui@1.0.0/x/server', source: { store: 'provider-private', path: 'x' }, endpoint: null, actionName: 'ping', capabilities: [],
    });
    expect(noDb).toMatchObject({ database: null });
    expect(opened).toEqual([]);
  });
});

describe('Unified Capabilities HTTP API and `token.scope ∩ RBAC`', () => {
  it('enforces `token.scope ∩ RBAC(person)` across snapshot, database, content, media, code, actions, and downscope', async () => {
    const dbs = new Map<string, IDatabaseRpc>();
    const openDatabase = (dbId: string) => {
      let rpc = dbs.get(dbId);
      if (!rpc) {
        rpc = createSqliteRpc();
        dbs.set(dbId, rpc);
      }
      return rpc;
    };
    const fetchImpl: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://content.test/manifest.json') return Promise.resolve(Response.json({ routes: [{ pattern: '/', name: 'home', rev: 1 }] }));
      if (url === 'https://priv.test/projects/shop/@shop/catalog@1.0.0/manifest.json') {
        return Promise.resolve(Response.json({ version: 1, pkg: '@shop/catalog', release: '1.0.0', entities: [] }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };

    const basePort = createCapabilitiesPort({
      project,
      providers,
      origin: 'https://shop.mosetta.dev',
      publicOrigin: 'https://shop.mosetta.dev',
      platformOrigin: 'https://platform.mosetta.dev',
      apiOrigin: 'https://api.mosetta.dev',
      listSecretNames: () => Promise.resolve([{ scope: 'shop', name: 'STRIPE_KEY' }]),
      openDatabase,
      fetchImpl,
    });
    const delegateSpy = vi.fn(() => Promise.resolve({ accessToken: 'downscoped.jwt.token', expiresAt: 1_900_000_000 }));
    const port = {
      ...basePort,
      delegate: delegateSpy,
      writeContent: () => Promise.resolve(Response.json({ written: true })),
      handleMedia: (req: Request, subpath: string) => Promise.resolve(Response.json({ method: req.method, subpath })),
      sharePreview: () => Promise.resolve(Response.json({ shared: true })),
      handleRepositories: () => Promise.resolve(Response.json({ repositories: [] })),
      handleAction: (_req: Request, subpath: string, opts: { readonly readOnly: boolean }) => Promise.resolve(Response.json({ subpath, readOnly: opts.readOnly })),
    };

    // Formula check: owner with read-only tokenScopes gets only *.read
    const ownerMay = [{ projectId: project.id, permission: '*', scopeId: '*' }];
    const readerMay = [{ projectId: project.id, permission: 'content.read', scopeId: 'common' }];
    const ownerReadOnly = resolveEffectiveCapabilities({
      projectId: project.id, scopeIds: ['common'], may: ownerMay, readOnly: true,
    });
    expect(ownerReadOnly.has('database.read')).toBe(true);
    expect(ownerReadOnly.has('database.write')).toBe(false);
    expect(ownerReadOnly.has('content.write')).toBe(false);

    // Reader requesting write tokenScopes still cannot exceed RBAC
    const readerEscalated = resolveEffectiveCapabilities({
      projectId: project.id, scopeIds: ['common'], may: readerMay, tokenScopes: ['content.write', 'database.write', 'content.read'],
    });
    expect([...readerEscalated]).toEqual(['content.read']);

    const ownerFull = resolveEffectiveCapabilities({ projectId: project.id, scopeIds: ['common'], may: ownerMay });

    // Snapshot & declared secrets (names only for owner, empty for non-owner)
    const snapRes = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}`), port, {
      capabilities: ownerFull, readOnly: false, owner: true, canManageSecrets: true,
    });
    expect(snapRes.status).toBe(200);
    const snap = await snapRes.json() as { palettes: { palette: string }[]; declaredSecrets: unknown[] };
    expect(snap.palettes.map((p) => p.palette)).toEqual(['@shop/catalog', '@shop/cart']);
    expect(snap.declaredSecrets).toEqual([{ scope: 'shop', name: 'STRIPE_KEY' }]);

    // Downscope endpoint delegates read-only token via IdentityDelegation with enforced :read-only suffix
    const downRes = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/downscope`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ via: 'cli:dev' }),
    }), port, { capabilities: ownerFull, readOnly: false, owner: true, canManageSecrets: true });
    expect(downRes.status).toBe(200);
    expect(await downRes.json()).toEqual({
      accessToken: 'downscoped.jwt.token',
      expiresAt: 1_900_000_000,
      readOnly: true,
      capabilities: ['content.read', 'media.read', 'code.read', 'database.read', 'actions.invoke'],
    });
    expect(delegateSpy).toHaveBeenCalledWith({ via: 'cli:dev:read-only', projects: [{ projectId: project.id, permissions: ['content.read'] }] });

    // Per-palette database HTTP API: list, migrate, write, isolate, and enforce read-only
    const listDbRes = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/database`), port, {
      capabilities: ownerFull, readOnly: false, owner: true, canManageSecrets: true,
    });
    expect(listDbRes.status).toBe(200);
    expect(await listDbRes.json()).toMatchObject({ writable: true, palettes: [{ palette: '@shop/catalog', hasDatabase: true }, { palette: '@shop/cart', hasDatabase: true }] });

    const encCart = encodeURIComponent('@shop/cart');
    const encCatalog = encodeURIComponent('@shop/catalog');
    const migRes = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/database/${encCart}/migrate`, {
      method: 'POST', body: JSON.stringify({ migrations: [{ name: '001', sql: 'CREATE TABLE lines (sku TEXT PRIMARY KEY)' }] }),
    }), port, { capabilities: ownerFull, readOnly: false, owner: true, canManageSecrets: true });
    expect(migRes.status).toBe(200);
    const insRes = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/database/${encCart}/query`, {
      method: 'POST', body: JSON.stringify({ sql: 'INSERT INTO lines (sku) VALUES (?)', params: ['SKU-1'] }),
    }), port, { capabilities: ownerFull, readOnly: false, owner: true, canManageSecrets: true });
    expect(insRes.status).toBe(200);

    // Read-only actor can SELECT from @shop/cart but cannot INSERT or migrate
    const roSelect = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/database/${encCart}/query`, {
      method: 'POST', body: JSON.stringify({ sql: 'SELECT sku FROM lines' }),
    }), port, { capabilities: ownerReadOnly, readOnly: true, owner: true, canManageSecrets: true });
    expect(roSelect.status).toBe(200);
    expect((await roSelect.json() as { rows: unknown[][] }).rows).toEqual([['SKU-1']]);

    const roWrite = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/database/${encCart}/query`, {
      method: 'POST', body: JSON.stringify({ sql: 'INSERT INTO lines (sku) VALUES (?)', params: ['SKU-2'] }),
    }), port, { capabilities: ownerReadOnly, readOnly: true, owner: true, canManageSecrets: true });
    expect(roWrite.status).toBe(403);
    expect(await roWrite.json()).toMatchObject({ error: { code: 'DATABASE_READ_ONLY', capability: 'database.write' } });

    // @shop/catalog DB is physically isolated from @shop/cart
    const catCheck = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/database/${encCatalog}/query`, {
      method: 'POST', body: JSON.stringify({ sql: 'SELECT name FROM sqlite_master WHERE type=\'table\' AND name=\'lines\'' }),
    }), port, { capabilities: ownerReadOnly, readOnly: true, owner: true, canManageSecrets: true });
    expect((await catCheck.json() as { rows: unknown[][] }).rows).toEqual([]);

    // Content read & read-only write block
    const contentGet = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/content/manifest.json`), port, {
      capabilities: ownerReadOnly, readOnly: true, owner: true, canManageSecrets: true,
    });
    expect(contentGet.status).toBe(200);
    const contentPostBlocked = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/content/commands`, {
      method: 'POST', body: '{}',
    }), port, { capabilities: ownerReadOnly, readOnly: true, owner: true, canManageSecrets: true });
    expect(contentPostBlocked.status).toBe(403);

    // Code read & traversal rejection
    const codeOk = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/code/shop/@shop/catalog@1.0.0/manifest.json`), port, {
      capabilities: ownerReadOnly, readOnly: true, owner: true, canManageSecrets: true,
    });
    expect(codeOk.status).toBe(200);
    const codeTraversal = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/code/shop/%252e%252e/secret.json`), port, {
      capabilities: ownerReadOnly, readOnly: true, owner: true, canManageSecrets: true,
    });
    expect(codeTraversal.status).toBe(404);
    const foreignPalette = await handleCapabilitiesHttp(new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/code/shop/@evil/other@1.0.0/manifest.json`), port, {
      capabilities: ownerReadOnly, readOnly: true, owner: true, canManageSecrets: true,
    });
    expect(foreignPalette.status).toBe(404);

    // serveProjectCapabilities blocks mutating actions in read-only mode while allowing readOnly actions
    const projectConfig = {
      projectId: project.id,
      scopeIds: ['common'],
      people: new Map([['u1', ownerMay]]),
      capabilitiesApi: basePort,
      identity: { caller: () => Promise.resolve({ proof: { via: ['capabilities:read-only'] } }) },
    } as unknown as IProjectConfig;
    const again = vi.fn((req: Request) => {
      if (new URL(req.url).pathname === '/api/server-action/') {
        return Promise.resolve(Response.json({
          modules: [{
            module: '@shop/catalog@1.0.0/items/server',
            actions: [
              { name: 'list', readOnly: true },
              { name: 'create', readOnly: false },
            ],
          }],
        }));
      }
      return Promise.resolve(Response.json({ invoked: new URL(req.url).pathname }));
    });
    const session = { sub: 'u1', via: 'oidc', login: 'owner', iat: 1, exp: 2_000_000_000 };
    const roActionOk = await serveProjectCapabilities({
      request: new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/actions/@shop/catalog@1.0.0/items/server/list`, { method: 'POST', body: '{}' }),
      config: projectConfig,
      session,
      again,
    });
    expect(roActionOk.status).toBe(200);
    const roActionBlocked = await serveProjectCapabilities({
      request: new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/actions/@shop/catalog@1.0.0/items/server/create`, { method: 'POST', body: '{}' }),
      config: projectConfig,
      session,
      again,
    });
    expect(roActionBlocked.status).toBe(403);
    expect(await roActionBlocked.json()).toMatchObject({ error: { code: 'READ_ONLY_MODE' } });
  });

  it('normalizes every downscope via label to a <=64-char :read-only marker', () => {
    const cases: readonly [unknown, string][] = [
      [undefined, 'capabilities:read-only'],
      [null, 'capabilities:read-only'],
      ['', 'capabilities:read-only'],
      ['   ', 'capabilities:read-only'],
      [':read-only', 'capabilities:read-only'],
      ['  :read-only  ', 'capabilities:read-only'],
      ['qa-cli', 'qa-cli:read-only'],
      ['cli:dev', 'cli:dev:read-only'],
      ['qa-cli:read-only', 'qa-cli:read-only'],
      ['capabilities:read-only', 'capabilities:read-only'],
      ['qa\ncli', 'capabilities:read-only'],
      ['qa\0cli', 'capabilities:read-only'],
      ['a'.repeat(100), `${'a'.repeat(54)}:read-only`],
      [`${'b'.repeat(60)}:read-only`, `${'b'.repeat(54)}:read-only`],
    ];
    for (const [input, expected] of cases) {
      const normalized = normalizeReadOnlyVia(input);
      expect(normalized).toBe(expected);
      expect(normalized.length).toBeLessThanOrEqual(64);
      expect(isReadOnlyViaChain([normalized])).toBe(true);
    }
    expect(isReadOnlyViaChain(['qa-cli'])).toBe(false);
    expect(isReadOnlyViaChain(undefined)).toBe(false);

    const narrowed = resolveDownscopedReadOnlyCapabilities(project.id, new Set(['content.read', 'database.read', 'repositories.read']));
    expect(narrowed).toEqual(['content.read', 'database.read']);
  });

  it('enforces readOnly on tokens issued by POST /downscope even when client passes custom via without :read-only', async () => {
    const ownerMay = [{ projectId: project.id, permission: '*', scopeId: '*' }];
    const delegatedMay = [{ projectId: project.id, permission: 'content.read', scopeId: 'common' }];
    const basePort = createCapabilitiesPort({
      project,
      providers,
      origin: 'https://shop.mosetta.dev',
      publicOrigin: 'https://shop.mosetta.dev',
      platformOrigin: 'https://platform.mosetta.dev',
      apiOrigin: 'https://api.mosetta.dev',
    });
    const session = { sub: 'u1', via: 'oidc', login: 'owner', iat: 1, exp: 2_000_000_000 };

    for (const bodyText of [
      JSON.stringify({ via: 'qa-cli' }),
      JSON.stringify({ via: 'x'.repeat(80) }),
      JSON.stringify({ via: 'qa-cli:read-only' }),
      'null',
      '[]',
    ]) {
      let issuedVia = '';
      const ownerConfig = {
        projectId: project.id,
        scopeIds: ['common'],
        people: new Map([['u1', ownerMay]]),
        capabilitiesApi: basePort,
        identity: {
          caller: () => Promise.resolve({ proof: { via: [] } }),
          delegate: (selection: { readonly via: string }) => {
            issuedVia = selection.via;
            return Promise.resolve({ accessToken: 'delegated.token', expiresAt: 1_900_000_000 });
          },
        },
      } as unknown as IProjectConfig;

      const downRes = await serveProjectCapabilities({
        request: new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/downscope`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: bodyText,
        }),
        config: ownerConfig,
        session,
        again: vi.fn(),
      });
      expect(downRes.status).toBe(200);
      const downBody = await downRes.json() as { readonly readOnly: boolean; readonly capabilities: readonly string[] };
      expect(downBody.readOnly).toBe(true);
      expect(downBody.capabilities).toEqual(['content.read', 'media.read', 'code.read', 'database.read', 'actions.invoke']);
      expect(downBody.capabilities).not.toContain('repositories.read');
      expect(issuedVia.endsWith(':read-only')).toBe(true);
      expect(issuedVia.length).toBeLessThanOrEqual(64);

      // Present the issued delegated token back to serveProjectCapabilities without any read-only header.
      const invokedPaths: string[] = [];
      const again = vi.fn((req: Request) => {
        const pathname = new URL(req.url).pathname;
        invokedPaths.push(pathname);
        if (pathname === '/api/server-action/') {
          return Promise.resolve(Response.json({
            modules: [{
              module: '@shop/catalog@1.0.0/items/server',
              actions: [
                { name: 'list', readOnly: true },
                { name: 'create', readOnly: false },
              ],
            }],
          }));
        }
        return Promise.resolve(Response.json({ invoked: pathname }));
      });
      const delegatedConfig = {
        projectId: project.id,
        scopeIds: ['common'],
        people: new Map([['u1', delegatedMay]]),
        capabilitiesApi: basePort,
        identity: { caller: () => Promise.resolve({ proof: { via: [issuedVia] } }) },
      } as unknown as IProjectConfig;

      const snapRes = await serveProjectCapabilities({
        request: new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}`),
        config: delegatedConfig,
        session,
        again,
      });
      expect(snapRes.status).toBe(200);
      const snap = await snapRes.json() as { readonly readOnly: boolean; readonly capabilities: readonly string[] };
      expect(snap.readOnly).toBe(true);
      expect(snap.capabilities).toEqual(downBody.capabilities);
      expect(snap.capabilities).not.toContain('previews.share');

      const shareRes = await serveProjectCapabilities({
        request: new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/previews/share`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: '/', ttlHours: 1 }),
        }),
        config: delegatedConfig,
        session,
        again,
      });
      expect(shareRes.status).toBe(403);
      expect(await shareRes.json()).toMatchObject({ error: { code: 'CAPABILITY_DENIED', capability: 'previews.share' } });

      const mutatingRes = await serveProjectCapabilities({
        request: new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/actions/@shop/catalog@1.0.0/items/server/create`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        config: delegatedConfig,
        session,
        again,
      });
      expect(mutatingRes.status).toBe(403);
      expect(await mutatingRes.json()).toMatchObject({ error: { code: 'READ_ONLY_MODE', capability: 'actions.invoke' } });
      expect(invokedPaths).not.toContain('/api/server-action/@shop/catalog@1.0.0/items/server/create');

      const readOnlyActionRes = await serveProjectCapabilities({
        request: new Request(`https://shop.mosetta.dev${CAPABILITIES_API_PREFIX}/actions/@shop/catalog@1.0.0/items/server/list`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        config: delegatedConfig,
        session,
        again,
      });
      expect(readOnlyActionRes.status).toBe(200);
    }
  });
});
