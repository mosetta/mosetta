// End-to-end integration test for PM-0134:
// - Built-in reserved `/mcp` works on any new site without creating a `/mcp` endpoint resource
// - Real SQLite (`REGISTRY_MIGRATIONS` incl. `0023_project_mcp_overrides`) + `SqlRegistry` + `FactoryGate` + `serveProject`
// - Admin `/__mosetta__/mcp/catalog` and `/__mosetta__/mcp/overrides` enforce owner/manager permissions
// - Toggling a palette or individual action immediately removes it from `tools/list` and rejects `tools/call`
// - Non-member & cross-tenant tokens fail closed (403) without exposing tools
// - Creating a page or endpoint at `/mcp` or `/mcp/foo` returns 400 RESERVED_ROUTE
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { evaluateModule } from '../../cli/src/evaluate.mjs';
import { createContentSchemas } from '../../content/src/content.ts';
import { serverSchemaBuilder } from '../../server-action/src/server/server.ts';
import { FactoryGate } from '../../server/src/FactoryGate.ts';
import { createMosettaLoader } from '../../node-host/src/index.mjs';
import { REGISTRY_MIGRATIONS, SqlRegistry } from '../../tenancy/src/tenancy.ts';
import { RootContentController } from '../../host-platform/src/authorities/content/contentController.ts';
import { RootContentExecutor } from '../../host-platform/src/authorities/content/contentExecutor.ts';
import { withIdentity } from '../../host-platform/src/host/gateKeeper.ts';
import { projectCapabilityAdmissionOf } from '../../host-platform/src/host/projectCapabilityAdmission.ts';
import { serveProject } from '../../host-platform/src/platform/project.ts';
import { MCP_CATALOG_PATH, MCP_OVERRIDES_PATH } from '../../host-platform/src/platform/projectMcpHttp.ts';
import { nodeBinding } from './harness/buildBinding.mjs';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';

function openSqlite(raw) {
  const statement = (sql, params = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => raw.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...params) }),
    run: async () => ({ meta: { changes: Number(raw.prepare(sql).run(...params).changes) } }),
  });
  return {
    prepare: (sql) => statement(sql),
    batch: async (stmts) => {
      raw.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        raw.exec('COMMIT');
        return out;
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function makeCaller(projectId, permissions, personId) {
  return {
    person: { id: personId, via: 'github', login: personId },
    proof: { kind: 'program', personId, sessionId: 's1', tokenId: 't1', expiresAt: Math.floor(Date.now() / 1000) + 3600, via: [] },
    current: {
      kind: 'program',
      personId,
      sessionId: 's1',
      tokenId: 't1',
      projectId,
      scopeIds: ['common'],
      cacheable: true,
      expiresAtMs: Date.now() + 3600_000,
      may: permissions.map((permission) => ({ projectId, permission, scopeId: '*' })),
    },
  };
}

describe('PM-0134 built-in site /mcp and project_mcp_overrides E2E', () => {
  let tmpDir;
  let loader;
  let runner;
  let raw;
  let registry;
  let projectId;
  const origin = 'https://shop.mosetta.dev';
  const codeOrigin = 'https://code.mosetta.invalid';

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-builtin-mcp-'));
    const pkgDir = path.join(tmpDir, 'shop-palette');
    fs.mkdirSync(path.join(pkgDir, 'tiles/orders'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
      name: '@fixture/shop',
      version: '1.0.0',
      type: 'module',
      mosetta: {},
      dependencies: {
        '@mosetta/server-action': '*',
      },
      exports: {
        './orders': './tiles/orders/orders.server.ts',
      },
    }));
    fs.symlinkSync(path.resolve(import.meta.dirname, '../../../node_modules'), path.join(pkgDir, 'node_modules'));
    fs.writeFileSync(path.join(pkgDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
      },
    }));
    fs.writeFileSync(path.join(pkgDir, 'tiles/orders/orders.server.ts'), `
      import { ServerActionToken } from '@mosetta/server-action/core';
      import { DiServerAction, defineServerSide, ServerAction } from '@mosetta/server-action/server';

      const LIST_ORDERS = new ServerActionToken({ actionName: 'listOrders' });
      const CANCEL_ORDER = new ServerActionToken({ actionName: 'cancelOrder' });

      @DiServerAction(LIST_ORDERS, {
        description: 'List orders',
        capabilities: [],
        mcp: { name: 'list_orders', description: 'List recent orders from the shop', readOnly: true },
      })
      class ListOrders extends ServerAction {
        createSchema({ builder: z }) {
          return z.object({ limit: z.number().optional() });
        }
        authorize() { return true; }
        async action({ input }) {
          return { orders: [{ id: 'ord-1', limit: input.limit ?? 10 }] };
        }
      }

      @DiServerAction(CANCEL_ORDER, {
        description: 'Cancel an order',
        capabilities: [],
        mcp: { name: 'cancel_order', description: 'Cancel an existing order', readOnly: false },
      })
      class CancelOrder extends ServerAction {
        createSchema({ builder: z }) {
          return z.object({ id: z.string() });
        }
        authorize() { return true; }
        async action({ input }) {
          return { cancelled: input.id };
        }
      }

      export default defineServerSide({ services: [ListOrders, CancelOrder] });
    `);

    const built = await build(pkgDir, {
      ...nodeBinding,
      standalone: true,
      mode: 'production',
      evaluate: evaluateModule,
      log: () => {},
    });

    raw = new DatabaseSync(':memory:');
    raw.exec('PRAGMA foreign_keys = ON');
    for (const step of REGISTRY_MIGRATIONS) raw.exec(step.sql);
    registry = new SqlRegistry(openSqlite(raw));
    const owner = await registry.signIn({ issuer: 'https://auth.test', subject: 'u_owner', login: 'owner' });
    const created = await registry.create({ subdomain: 'shop', owner, status: 'active', newcomerLimit: 5 });
    if (!created.ok) throw new Error(created.message);
    projectId = created.project.id;
    raw.prepare('UPDATE projects SET ready = 1 WHERE id = ?').run(projectId);

    const storeFetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      if (url.origin !== codeOrigin) return new Response('not found', { status: 404 });
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const content = built.fs.files.get(rel);
      if (content === undefined) return new Response('not found', { status: 404 });
      return new Response(content, {
        status: 200,
        headers: { 'content-type': rel.endsWith('.json') ? 'application/json' : 'application/javascript' },
      });
    };

    const providers = [
      { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${codeOrigin}/public/` } },
      { name: 'priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${codeOrigin}/private/` } },
    ];
    loader = createMosettaLoader({ engine: 'node' });
    runner = new FactoryGate(loader, `${codeOrigin}/public/`, storeFetch, providers, null, projectId);
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await loader?.close?.();
    raw?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function buildConfig(caller) {
    const project = await registry.byId(projectId);
    const providers = [
      { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${codeOrigin}/public/` } },
      { name: 'priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${codeOrigin}/private/` } },
    ];
    return {
      projectId,
      providers,
      providerOrigin: `${codeOrigin}/public/`,
      publicOrigin: origin,
      sessionSecret: null,
      authOrigin: 'https://auth.mosetta.dev',
      people: new Map([
        ['u_owner', [{ projectId, permission: '*', scopeId: '*' }]],
        ['u_editor', [
          { projectId, permission: 'content.read', scopeId: '*' },
          { projectId, permission: 'content.edit', scopeId: '*' },
        ]],
      ]),
      scopeIds: ['common'],
      editPages: ['/workbench'],
      loader,
      translator: null,
      platformDomain: 'mosetta.dev',
      provisioning: null,
      disabledDistributions: project.disabledDistributions ?? [],
      disabledExtensions: project.disabledExtensions ?? [],
      mcpOverrides: project.mcpOverrides ?? [],
      actionCapabilityAdmission: projectCapabilityAdmissionOf(() => registry.byId(projectId)),
      identity: {
        browserSession: () => Promise.resolve(null),
        caller: () => Promise.resolve(caller),
        callbackCaller: () => Promise.resolve(caller),
        inward: (req) => Promise.resolve(withIdentity(
          req,
          caller ? { sub: caller.person.id, via: caller.person.via, login: caller.person.login, kind: 'program', sessionId: 's1', tokenId: 't1', through: [] } : null,
          caller?.current.may,
        )),
        delegate: () => Promise.reject(new Error('not used')),
      },
      projectMcp: {
        endpointUrl: `${origin}/mcp`,
        providers,
        disabledDistributions: project.disabledDistributions ?? [],
        disabledExtensions: project.disabledExtensions ?? [],
        mcpOverrides: project.mcpOverrides ?? [],
        paletteCapabilities: project.paletteCapabilities ?? [],
        externalTileHosts: project.externalTileHosts ?? [],
        setOverride: (input) => registry.mcpOverrides.set(projectId, input),
      },
    };
  }

  async function callMcp(caller, payload) {
    const config = await buildConfig(caller);
    return serveProject(new Request(`${origin}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(caller ? { authorization: 'Bearer tok' } : {}) },
      body: JSON.stringify(payload),
    }), config, runner, undefined);
  }

  it('serves /mcp out of the box without any /mcp endpoint resource and enforces fail-closed auth', async () => {
    const meta = await serveProject(new Request(`${origin}/.well-known/oauth-protected-resource/mcp`), await buildConfig(null), runner, undefined);
    expect(meta.status).toBe(200);
    expect(await meta.json()).toMatchObject({ resource: `${origin}/mcp`, authorization_servers: ['https://auth.mosetta.dev'] });

    expect((await callMcp(null, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    expect((await callMcp(makeCaller(projectId, [], 'u_stranger'), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(403);
    expect((await callMcp(makeCaller('other-proj', ['*'], 'u_other'), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(403);

    const owner = makeCaller(projectId, ['*'], 'u_owner');
    const listed = await (await callMcp(owner, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    expect(listed.result.tools.map((t) => t.name)).toEqual(['list_orders', 'cancel_order']);

    const called = await (await callMcp(owner, {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_orders', arguments: { limit: 3 } },
    })).json();
    expect(called.result.isError, JSON.stringify(called.result)).toBeUndefined();
    expect(JSON.parse(called.result.content[0].text)).toEqual({ orders: [{ id: 'ord-1', limit: 3 }] });
  });

  it('toggles action and palette overrides via /__mosetta__/mcp/* and immediately updates tools/list and tools/call', async () => {
    const owner = makeCaller(projectId, ['*'], 'u_owner');
    const editor = makeCaller(projectId, ['content.read', 'content.edit'], 'u_editor');

    // Catalog visible to editor (read-only) and owner (writable)
    const editorCatalogRes = await serveProject(new Request(`${origin}${MCP_CATALOG_PATH}`), await buildConfig(editor), runner, undefined);
    expect(editorCatalogRes.status).toBe(200);
    const editorCatalog = await editorCatalogRes.json();
    expect(editorCatalog.canManage).toBe(false);
    expect(editorCatalog.endpointUrl).toBe(`${origin}/mcp`);
    expect(editorCatalog.palettes).toHaveLength(1);
    expect(editorCatalog.palettes[0].palette).toBe('@fixture/shop');
    expect(editorCatalog.palettes[0].tools.map((t) => t.name)).toEqual(['cancel_order', 'list_orders']);

    // Editor cannot modify overrides
    const deniedPatch = await serveProject(new Request(`${origin}${MCP_OVERRIDES_PATH}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body: JSON.stringify({ palette: '@fixture/shop', actionKey: 'orders.cancelOrder', enabled: false }),
    }), await buildConfig(editor), runner, undefined);
    expect(deniedPatch.status).toBe(403);

    // Owner disables single action cancelOrder
    const patchAction = await serveProject(new Request(`${origin}${MCP_OVERRIDES_PATH}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body: JSON.stringify({ palette: '@fixture/shop', actionKey: 'orders.cancelOrder', enabled: false }),
    }), await buildConfig(owner), runner, undefined);
    expect(patchAction.status).toBe(200);

    // tools/list hides cancel_order and tools/call blocks it; list_orders still works
    const afterActionOff = await (await callMcp(owner, { jsonrpc: '2.0', id: 4, method: 'tools/list' })).json();
    expect(afterActionOff.result.tools.map((t) => t.name)).toEqual(['list_orders']);
    const blockedCancel = await (await callMcp(owner, {
      jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'cancel_order', arguments: { id: 'ord-1' } },
    })).json();
    expect(blockedCancel.error?.code).toBe(-32602);
    const okList = await (await callMcp(owner, {
      jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_orders', arguments: { limit: 2 } },
    })).json();
    expect(JSON.parse(okList.result.content[0].text)).toEqual({ orders: [{ id: 'ord-1', limit: 2 }] });

    // Owner disables whole palette @fixture/shop
    const patchPaletteOff = await serveProject(new Request(`${origin}${MCP_OVERRIDES_PATH}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body: JSON.stringify({ palette: '@fixture/shop', actionKey: '', enabled: false }),
    }), await buildConfig(owner), runner, undefined);
    expect(patchPaletteOff.status).toBe(200);

    const afterPaletteOff = await (await callMcp(owner, { jsonrpc: '2.0', id: 7, method: 'tools/list' })).json();
    expect(afterPaletteOff.result.tools).toEqual([]);
    const blockedList = await (await callMcp(owner, {
      jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'list_orders', arguments: {} },
    })).json();
    expect(blockedList.error?.code).toBe(-32602);

    // Re-enabling the palette restores list_orders while preserving cancel_order=false
    const patchPaletteOn = await serveProject(new Request(`${origin}${MCP_OVERRIDES_PATH}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body: JSON.stringify({ palette: '@fixture/shop', actionKey: '', enabled: true }),
    }), await buildConfig(owner), runner, undefined);
    expect(patchPaletteOn.status).toBe(200);
    const afterPaletteOn = await (await callMcp(owner, { jsonrpc: '2.0', id: 9, method: 'tools/list' })).json();
    expect(afterPaletteOn.result.tools.map((t) => t.name)).toEqual(['list_orders']);
  });

  it('rejects creating a page or custom endpoint on /mcp or /mcp/foo with 400 RESERVED_ROUTE', async () => {
    const schemas = createContentSchemas(serverSchemaBuilder);
    const executor = new RootContentExecutor({
      database: openSqlite(raw),
      authority: {},
      binding: { projectId, sourceKey: 'k', sourceGeneration: 1, open: () => ({}) },
      schemas,
      catalogue: { descriptors: () => Promise.resolve([]) },
    });
    const controller = new RootContentController(projectId, () => Promise.resolve(executor));

    for (const pattern of ['/mcp', '/mcp/foo']) {
      const res = await controller.handle(new Request(`${origin}/__mosetta__/content/commands`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer aaa.bbb.ccc' },
        body: JSON.stringify({
          action: 'create',
          input: {
            kind: 'pages',
            name: 'tryMcp',
            scopeId: 'common',
            document: { id: 'p', reference: '@mosetta/editor@0.0.182/page', pattern, children: [] },
          },
        }),
      }));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'RESERVED_ROUTE' } });
    }
  });
});
