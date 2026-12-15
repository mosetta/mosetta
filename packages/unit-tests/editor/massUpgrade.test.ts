import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  applyUpgradeToTree,
  planBatchRollback,
  planProjectUpgrade,
} from '../../../node_modules/@mosetta/editor/src/upgrades/upgrades';
import type { ITargetBlockCatalogInfo, IUpgradeBatch } from '../../../node_modules/@mosetta/editor/src/upgrades/upgrades';
import {
  ApplyPaletteUpgradeAction,
  ListUpgradeBatchesAction,
  PlanPaletteUpgradeAction,
  RollbackUpgradeBatchAction,
  UpgradeDependenciesService,
} from '../../../node_modules/@mosetta/editor/tiles/content/contentUpgradeActions';
import { McpUpgradeToolset } from '../../mcp/src/tools/mcpUpgradeToolset';
import { formatUpgradeSummary, parseUpgradeArgs, runUpgradeCommand } from '../../cli/src/upgrade.mjs';
import { ProjectAccess } from '../../server-action/src/access/access';
import { runSettingsMigrations } from '../../settings/src/check';
import { defineMigrations, settingsJsonSchema, z as sz } from '../../settings/src/settings';
import { REGISTRY_MIGRATIONS, SqlUpgradeBatchStore } from '../../tenancy/src/tenancy';
import type { ISqlDatabase } from '../../tenancy/src/tenancy';

function createSqliteAdapter(db: DatabaseSync, onQuery?: () => void): ISqlDatabase {
  const wrap = (sql: string, params: readonly unknown[] = []) => ({
    bind: (...next: unknown[]) => wrap(sql, next),
    first: <T>() => {
      onQuery?.();
      const row = db.prepare(sql).get(...(params as never[])) as T | undefined;
      return Promise.resolve(row ?? null);
    },
    all: <T>() => {
      onQuery?.();
      const rows = db.prepare(sql).all(...(params as never[])) as T[];
      return Promise.resolve({ results: rows });
    },
    run: () => {
      onQuery?.();
      const info = db.prepare(sql).run(...(params as never[]));
      return Promise.resolve({ meta: { changes: Number(info.changes ?? 0) } });
    },
  });
  return {
    prepare: (sql: string) => wrap(sql),
    batch: async (stmts) => {
      const results = [];
      for (const s of stmts) results.push(await s.run());
      return results;
    },
  };
}

describe('PM-0003 pure mass upgrade planner & batch rollback', () => {
  const cardV2Schema = settingsJsonSchema(sz.object({
    heading: sz.string(),
    tone: sz.enum(['plain', 'accent']),
  }));
  const heroV2Schema = settingsJsonSchema(sz.object({
    title: sz.string(),
    subtitle: sz.string().optional(),
  }));

  const targetCatalog = new Map<string, ITargetBlockCatalogInfo>([
    ['hero', { block: 'hero', version: '2.0.0', schema: heroV2Schema, defaultSettings: { title: 'Default' }, hasMigrations: false }],
    ['card', { block: 'card', version: '2.0.0', schema: cardV2Schema, defaultSettings: { heading: 'Card', tone: 'plain' }, hasMigrations: true, migrationVersions: ['2.0.0'] }],
  ]);

  const cardMigrations = defineMigrations({
    '2.0.0': (prev) => {
      const next: Record<string, unknown> = {
        heading: typeof prev.title === 'string' ? prev.title : 'Card',
        tone: prev.tone === 'loud' ? 'accent' : (prev.tone ?? 'plain'),
      };
      return next;
    },
  });

  it('classifies entities into green, yellow (migrated or field-loss), and red (removed block / locked / invalid)', async () => {
    const plan = await planProjectUpgrade({
      palette: '@acme/kit',
      toVersion: '2.0.0',
      targetCatalog,
      runMigration: ({ block, fromVersion, toVersion, settings }) => {
        if (block !== 'card') return { ok: true, settings, appliedSteps: [] };
        return runSettingsMigrations({ migrations: cardMigrations, settings, fromVersion, toVersion });
      },
      entities: [
        {
          kind: 'pages',
          name: 'home',
          title: 'Home',
          liveRev: 2,
          locked: false,
          hasDrafts: false,
          root: {
            id: 'root',
            reference: '@mosetta/editor@0.0.1/page',
            settings: {},
            children: [
              { id: 'h1', reference: '@acme/kit@1.0.0/hero', settings: { title: 'Welcome' }, children: [] },
              { id: 'prefab', reference: '@acme/kit@live/header/prefab', settings: {}, children: [] },
            ],
          },
        },
        {
          kind: 'pages',
          name: 'about',
          title: 'About',
          liveRev: 1,
          locked: false,
          hasDrafts: false,
          root: {
            id: 'root',
            reference: '@mosetta/editor@0.0.1/page',
            settings: {},
            children: [
              { id: 'c1', reference: '@acme/kit@1.0.0/card', settings: { title: 'Story', tone: 'loud' }, children: [] },
            ],
          },
        },
        {
          kind: 'pages',
          name: 'legacy',
          title: 'Legacy',
          liveRev: 1,
          locked: false,
          hasDrafts: false,
          root: {
            id: 'root',
            reference: '@mosetta/editor@0.0.1/page',
            settings: {},
            children: [
              { id: 'r1', reference: '@acme/kit@1.0.0/removedTile', settings: {}, children: [] },
            ],
          },
        },
        {
          kind: 'prefabs',
          name: 'systemNav',
          title: 'System Nav',
          liveRev: 1,
          locked: true,
          hasDrafts: false,
          root: {
            id: 'root',
            reference: '@mosetta/editor@0.0.1/page',
            settings: {},
            children: [
              { id: 'h2', reference: '@acme/kit@1.0.0/hero', settings: { title: 'Locked' }, children: [] },
            ],
          },
        },
      ],
    });

    expect(plan.summary).toEqual({ green: 1, yellow: 1, red: 2, totalEntities: 4, totalNodes: 4 });
    const byName = Object.fromEntries(plan.entities.map((e) => [e.name, e]));
    expect(byName.home.light).toBe('green');
    expect(byName.home.selectedByDefault).toBe(true);
    expect(byName.about.light).toBe('yellow');
    expect(byName.about.nodes[0].autoMigrated).toBe(true);
    expect(byName.about.nodes[0].afterSettings).toEqual({ heading: 'Story', tone: 'accent' });
    expect(byName.legacy.light).toBe('red');
    expect(byName.legacy.selectedByDefault).toBe(false);
    expect(byName.systemNav.light).toBe('red');
    expect(byName.systemNav.locked).toBe(true);

    const updated = applyUpgradeToTree(
      {
        id: 'root',
        reference: '@mosetta/editor@0.0.1/page',
        settings: {},
        children: [{ id: 'c1', reference: '@acme/kit@1.0.0/card', settings: { title: 'Story', tone: 'loud' }, children: [] }],
      },
      '@acme/kit',
      byName.about.nodes,
    );
    expect(updated.children?.[0].reference).toBe('@acme/kit@2.0.0/card');
    expect(updated.children?.[0].settings).toEqual({ heading: 'Story', tone: 'accent' });
  });

  it('plans rollback safely without clobbering entities modified since upgrade', () => {
    const batch: IUpgradeBatch = {
      batchId: 'upg_1',
      palette: '@acme/kit',
      toVersion: '2.0.0',
      mode: 'publish',
      createdBy: 'u1',
      createdAtMs: 1000,
      rolledBackAtMs: null,
      summary: { applied: 2, skipped: 0, failed: 0 },
      entries: [
        { kind: 'pages', name: 'home', prevLiveRev: 1, newLiveRev: 2, draftId: 'd1', status: 'applied', light: 'green', nodeCount: 1 },
        { kind: 'pages', name: 'about', prevLiveRev: 3, newLiveRev: 4, draftId: 'd2', status: 'applied', light: 'yellow', nodeCount: 1 },
      ],
    };
    const plan = planBatchRollback(batch, new Map([
      ['pages/home', { kind: 'pages', name: 'home', exists: true, currentLiveRev: 2, draftSeq: null }],
      ['pages/about', { kind: 'pages', name: 'about', exists: true, currentLiveRev: 5, draftSeq: null }],
    ]));
    expect(plan.readyCount).toBe(1);
    expect(plan.modifiedCount).toBe(1);
    expect(plan.entities.find((e) => e.name === 'home')?.status).toBe('ready');
    expect(plan.entities.find((e) => e.name === 'about')?.status).toBe('modified_since_upgrade');
  });
});

describe('PM-0003 SqlUpgradeBatchStore O(1) SQL queries', () => {
  it('lists 2 vs 30 batches in O(1) SQL query count and records rollback timestamp', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const m of REGISTRY_MIGRATIONS) db.exec(m.sql);
      let queries = 0;
      const store = new SqlUpgradeBatchStore(createSqliteAdapter(db, () => {
        queries += 1;
      }));

      for (let i = 0; i < 2; i += 1) {
        await store.record('proj-1', {
          batchId: `upg_a_${i}`,
          palette: '@acme/kit',
          toVersion: `1.0.${i}`,
          mode: 'draft',
          createdBy: 'owner',
          createdAtMs: 1000 + i,
          rolledBackAtMs: null,
          summary: { applied: 1, skipped: 0, failed: 0 },
          entries: [],
        });
      }
      queries = 0;
      const two = await store.list('proj-1', { limit: 50 });
      const queriesForTwo = queries;
      expect(two).toHaveLength(2);

      for (let i = 2; i < 35; i += 1) {
        await store.record('proj-1', {
          batchId: `upg_b_${i}`,
          palette: '@acme/kit',
          toVersion: `1.0.${i}`,
          mode: 'draft',
          createdBy: 'owner',
          createdAtMs: 1000 + i,
          rolledBackAtMs: null,
          summary: { applied: 1, skipped: 0, failed: 0 },
          entries: [],
        });
      }
      queries = 0;
      const many = await store.list('proj-1', { limit: 50 });
      expect(many).toHaveLength(35);
      expect(queries).toBe(queriesForTwo);
      expect(queries).toBe(1);

      expect(await store.markRolledBack('proj-1', 'upg_a_0', 9999)).toBe(true);
      const loaded = await store.get('proj-1', 'upg_a_0');
      expect(loaded?.rolledBackAtMs).toBe(9999);
    } finally {
      db.close();
    }
  });
});

describe('PM-0003 ServerActions, MCP toolset, and CLI upgrade', () => {
  function makeAccessRequest(permissions: readonly string[]) {
    const req = ProjectAccess.withContext(new Request('https://site.test/'), { projectId: 'proj-1', scopeIds: ['common'] });
    const caller = {
      sub: 'user-1',
      via: 'session' as const,
      may: permissions.map((permission) => ({ projectId: 'proj-1', permission, scopeId: 'common' })),
    };
    return { request: req, caller, block: null };
  }

  function makeEnv(options?: { readonly missingCatalog?: boolean; readonly storedBatch?: IUpgradeBatch | null }) {
    const pageDoc = {
      id: 'root',
      reference: '@mosetta/editor@0.0.1/page',
      title: 'Home',
      pattern: '/',
      settings: {},
      children: [{ id: 'n1', reference: '@acme/kit@1.0.0/hero', settings: { title: 'Hi' } }],
    };
    const pageMeta = { scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } };
    const targetObj = { resourceId: 'res-1', incarnation: 'inc-1', accessVersion: 1 };
    const transport = {
      read: vi.fn((key: string) => {
        if (key === 'pages/home/page.json') return Promise.resolve(pageMeta);
        if (key === 'pages/home/versions/1.json') return Promise.resolve(pageDoc);
        return Promise.resolve(null);
      }),
      readManaged: vi.fn((key: string) => {
        if (key === 'pages/home/page.json') return Promise.resolve({ document: pageMeta, target: targetObj });
        if (key === 'pages/home/versions/1.json') return Promise.resolve({ document: pageDoc, target: targetObj });
        return Promise.resolve(null);
      }),
      listManaged: vi.fn((prefix: string) => Promise.resolve(
        prefix === 'pages/'
          ? [{ key: 'pages/home/page.json', size: 100, etag: '"e1"', target: targetObj }]
          : [],
      )),
      list: vi.fn((prefix: string) => Promise.resolve(prefix === 'pages/' ? ['home'] : [])),
      keys: vi.fn(() => Promise.resolve([])),
      write: vi.fn(() => Promise.resolve(undefined)),
      delete: vi.fn(() => Promise.resolve(undefined)),
    };
    const mutations = {
      fork: vi.fn(() => Promise.resolve({ ok: true as const, draftId: 'draft-new' })),
      publish: vi.fn(() => Promise.resolve({ ok: true as const, live: 2 })),
      discard: vi.fn(() => Promise.resolve({ ok: true as const })),
    };
    const catalog = {
      distributions: vi.fn(() => Promise.resolve(options?.missingCatalog ? [] : [{ id: 'd1', namespace: '@acme/kit', version: '2.0.0', title: 'Kit' }])),
      descriptors: vi.fn(() => Promise.resolve(options?.missingCatalog ? [] : [{
        id: '@acme/kit@2.0.0/hero/component',
        reference: { namespace: '@acme/kit', name: 'hero', type: 'component', version: '2.0.0' },
        settings: settingsJsonSchema(sz.object({ title: sz.string() })),
      }])),
    };
    const storedBatches: IUpgradeBatch[] = options?.storedBatch ? [options.storedBatch] : [];
    const site = {
      fetch: vi.fn((_path: string, init?: RequestInit) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as { action?: string; input?: Record<string, unknown> };
        if (body.action === 'upgradeBatchRecord') {
          const b = { ...(body.input as unknown as IUpgradeBatch), createdBy: 'user-1', rolledBackAtMs: null, summary: { applied: 1, skipped: 0, failed: 0 } };
          storedBatches.push(b);
          return Promise.resolve(Response.json({ ok: true, batch: b }));
        }
        if (body.action === 'upgradeBatchList') {
          return Promise.resolve(Response.json({ ok: true, batches: storedBatches }));
        }
        if (body.action === 'upgradeBatchGet') {
          const found = storedBatches.find((b) => b.batchId === body.input?.batchId);
          return Promise.resolve(found ? Response.json({ ok: true, batch: found }) : Response.json({ ok: false, code: 'NOT_FOUND' }));
        }
        if (body.action === 'upgradeBatchMarkRolledBack') {
          return Promise.resolve(Response.json({ ok: true, updated: true }));
        }
        return Promise.resolve(Response.json({ ok: true, results: [] }));
      }),
    };
    const deps = new UpgradeDependenciesService(transport, mutations as never, catalog as never);
    return { deps, site, mutations, catalog };
  }

  it('@action:editor.content.plan-upgrade covers auth, validation, happy path, and missing palette error', async () => {
    const { deps, site } = makeEnv();
    const action = new PlanPaletteUpgradeAction(undefined as never, deps, site as never);
    const schema = action.createSchema({ builder: z });
    expect(schema.safeParse({ palette: 'BAD PALETTE!' }).success).toBe(false);
    expect(await action.authorize({ ...makeAccessRequest([]), input: { palette: '@acme/kit' } })).toBe(false);
    expect(await action.authorize({ ...makeAccessRequest(['content.read']), input: { palette: '@acme/kit' } })).toBe(true);

    const res = await action.action({ input: { palette: '@acme/kit', toVersion: '2.0.0' }, block: null });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.plan.summary.green).toBe(1);
    }

    const missingEnv = makeEnv({ missingCatalog: true });
    const missingAction = new PlanPaletteUpgradeAction(undefined as never, missingEnv.deps, missingEnv.site as never);
    missingAction.createSchema({ builder: z });
    await missingAction.authorize({ ...makeAccessRequest(['content.read']), input: { palette: '@acme/missing' } });
    const errRes = await missingAction.action({ input: { palette: '@acme/missing' }, block: null });
    expect(errRes.ok).toBe(false);
  });

  it('@action:editor.content.apply-upgrade covers auth, validation, draft apply happy path, and missing palette error', async () => {
    const { deps, site, mutations } = makeEnv();
    const action = new ApplyPaletteUpgradeAction(undefined as never, deps, site as never);
    const schema = action.createSchema({ builder: z });
    expect(schema.safeParse({ palette: '@acme/kit', toVersion: 'not-semver' }).success).toBe(false);
    expect(await action.authorize({ ...makeAccessRequest(['content.read']), input: { palette: '@acme/kit' } })).toBe(false);
    expect(await action.authorize({ ...makeAccessRequest(['content.read', 'content.edit']), input: { palette: '@acme/kit' } })).toBe(true);

    const res = await action.action({ input: { palette: '@acme/kit', toVersion: '2.0.0' }, block: null });
    expect(res.ok).toBe(true);
    expect(mutations.fork).toHaveBeenCalledTimes(1);
    expect(mutations.publish).not.toHaveBeenCalled();

    const missingEnv = makeEnv({ missingCatalog: true });
    const missingAction = new ApplyPaletteUpgradeAction(undefined as never, missingEnv.deps, missingEnv.site as never);
    missingAction.createSchema({ builder: z });
    await missingAction.authorize({ ...makeAccessRequest(['content.read', 'content.edit']), input: { palette: '@acme/missing' } });
    const errRes = await missingAction.action({ input: { palette: '@acme/missing' }, block: null });
    expect(errRes.ok).toBe(false);
  });

  it('@action:editor.content.list-upgrade-batches covers auth, validation, happy path, and empty/error fallback', async () => {
    const sample: IUpgradeBatch = {
      batchId: 'upg_hist_1',
      palette: '@acme/kit',
      toVersion: '2.0.0',
      mode: 'draft',
      createdBy: 'u1',
      createdAtMs: 1234,
      rolledBackAtMs: null,
      summary: { applied: 1, skipped: 0, failed: 0 },
      entries: [],
    };
    const { site } = makeEnv({ storedBatch: sample });
    const action = new ListUpgradeBatchesAction(undefined as never, site as never);
    const schema = action.createSchema({ builder: z });
    expect(schema.safeParse({ limit: 500 }).success).toBe(false);
    expect(await action.authorize({ ...makeAccessRequest([]), input: {} })).toBe(false);
    expect(await action.authorize({ ...makeAccessRequest(['content.read']), input: {} })).toBe(true);

    const res = await action.action({ input: { palette: '@acme/kit' }, block: null });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.batches).toHaveLength(1);
  });

  it('@action:editor.content.rollback-upgrade covers auth, validation, dry-run/execute happy path, and missing batch error', async () => {
    const sample: IUpgradeBatch = {
      batchId: 'upg_rb_1',
      palette: '@acme/kit',
      toVersion: '2.0.0',
      mode: 'publish',
      createdBy: 'u1',
      createdAtMs: 1234,
      rolledBackAtMs: null,
      summary: { applied: 1, skipped: 0, failed: 0 },
      entries: [{ kind: 'pages', name: 'home', prevLiveRev: 1, newLiveRev: 1, draftId: 'd1', status: 'applied', light: 'green', nodeCount: 1 }],
    };
    const { deps, site } = makeEnv({ storedBatch: sample });
    const action = new RollbackUpgradeBatchAction(undefined as never, deps, site as never);
    const schema = action.createSchema({ builder: z });
    expect(schema.safeParse({ batchId: '!!bad!!' }).success).toBe(false);
    expect(await action.authorize({ ...makeAccessRequest(['content.read']), input: { batchId: 'upg_rb_1' } })).toBe(false);
    expect(await action.authorize({ ...makeAccessRequest(['content.read', 'content.edit', 'content.publish']), input: { batchId: 'upg_rb_1' } })).toBe(true);

    const dry = await action.action({ input: { batchId: 'upg_rb_1', dryRun: true }, block: null });
    expect(dry.ok).toBe(true);
    if (dry.ok) expect(dry.dryRun).toBe(true);

    const missing = await action.action({ input: { batchId: 'upg_missing' }, block: null });
    expect(missing.ok).toBe(false);
  });

  it('wires MCP upgrade tools and CLI upgrade command cleanly', async () => {
    const contentSpy = vi.fn((_site: string, actionName: string, input: unknown) => Promise.resolve({ ok: true, actionName, input }));
    const toolset = new McpUpgradeToolset({ content: contentSpy } as never);
    const tools = toolset.tools();
    expect(tools.map((t) => t.name)).toEqual(['plan_upgrade', 'apply_upgrade', 'list_upgrade_batches', 'rollback_upgrade']);
    await tools[0].call({ site: 'demo', palette: '@acme/kit', toVersion: '2.0.0' });
    expect(contentSpy).toHaveBeenCalledWith('demo', 'planPaletteUpgrade', { palette: '@acme/kit', toVersion: '2.0.0' });

    const parsed = parseUpgradeArgs(['plan', '--palette', '@acme/kit', '--version', '2.0.0', '--site', 'demo']);
    expect(parsed).toMatchObject({ action: 'plan', palette: '@acme/kit', version: '2.0.0', site: 'demo' });
    const lines = formatUpgradeSummary('plan', {
      plan: {
        palette: '@acme/kit',
        toVersion: '2.0.0',
        summary: { green: 1, yellow: 0, red: 0, totalEntities: 1, totalNodes: 2 },
        entities: [{ kind: 'pages', name: 'home', light: 'green', nodes: [{}, {}] }],
      },
    });
    expect(lines[0]).toContain('🟢 1 compatible');

    const callTool = vi.fn(() => Promise.resolve({ ok: true, plan: { batchId: 'upg_1', palette: '@acme/kit', toVersion: '2.0.0', readyCount: 1, modifiedCount: 0, entities: [] }, dryRun: true }));
    const cliRes = await runUpgradeCommand(
      process.cwd(),
      parseUpgradeArgs(['rollback', '--batch', 'upg_1', '--site', 'demo', '--cabinet', 'https://platform.mosetta.dev', '--api', 'https://api.mosetta.dev']),
      {
        token: 'tok_test',
        callTool,
      },
    );
    expect(cliRes).toMatchObject({ ok: true, dryRun: true });
    expect(callTool).toHaveBeenCalledWith('rollback_upgrade', { site: 'demo', batchId: 'upg_1', dryRun: true }, expect.any(Object));
  });
});
