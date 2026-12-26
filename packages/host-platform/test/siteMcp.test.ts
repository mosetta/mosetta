import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { createContentSchemas } from '@mosetta/content';
import { IdentityError } from '@mosetta/identity';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IOfferingModule } from '@mosetta/server-action/mcp';
import type { FactoryGate } from '@mosetta/server/factoryGate';
import { MemoryRegistry, REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import type { IProjectMcpOverride, IProjectRecord } from '@mosetta/tenancy';
import { RootContentController } from '../src/authorities/content/contentController';
import { RootContentExecutor } from '../src/authorities/content/contentExecutor';
import { isManagedRoute } from '../src/authorities/content/managedRoutes';
import { assertNotReservedSiteRoute, isReservedSiteRoute, ReservedRouteError } from '../src/authorities/content/reservedRoutes';
import { WORKBENCH_EDITOR_SLOTS, WORKBENCH_RESERVED_SEGMENTS, workbenchTemplateEntries } from '../src/authorities/platform/platformWorkbenchSeed';
import { serveHost } from '../src/host/host';
import type { IHostConfig } from '../src/host/hostConfigTypes';
import { projectCapabilityAdmissionOf } from '../src/host/projectCapabilityAdmission';
import { handleSiteMcp, handleSiteMcpResourceMetadata } from '../src/host/siteMcp';
import { serveProject } from '../src/platform/project';
import type { IProjectConfig } from '../src/platform/project';
import {
  handleProjectMcpCatalog,
  handleProjectMcpOverrides,
  MCP_CATALOG_PATH,
  MCP_OVERRIDES_PATH,
} from '../src/platform/projectMcpHttp';
import type { IProjectMcpHere } from '../src/platform/projectMcpHttp';

const SHOP_MOD = '@acme/shop@1.0.0/orders/server';
const EDITOR_MOD = '@mosetta/editor@0.0.182/content/server';

const SAMPLE_MODULES: readonly IOfferingModule[] = [
  {
    module: SHOP_MOD,
    handlers: [],
    actions: [
      {
        name: 'listOrders',
        description: 'List recent orders',
        input: { type: 'object', properties: { limit: { type: 'number' } } },
        capabilities: [],
        mcp: { name: 'list_orders', description: 'List recent shop orders', readOnly: true },
      },
      {
        name: 'cancelOrder',
        description: 'Cancel an order',
        input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        capabilities: [],
        mcp: { name: 'cancel_order', description: 'Cancel a pending order', readOnly: false },
      },
    ],
  },
  {
    module: EDITOR_MOD,
    handlers: [],
    actions: [
      {
        name: 'toolListPages',
        description: 'List site pages',
        input: { type: 'object', properties: {} },
        capabilities: ['content.read'],
        tool: 'list_pages',
        readOnly: true,
      },
    ],
  },
];

function makeCaller(projectId: string, permissions: readonly string[], personId = 'u_owner') {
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

function makeHostConfig(options: {
  readonly caller: unknown;
  readonly callerError?: Error;
  readonly mcpOverrides?: readonly IProjectMcpOverride[];
  readonly authOrigin?: string | null;
}): IHostConfig {
  const snapshot = { id: 'proj-1', status: 'active', ready: true, mcpOverrides: options.mcpOverrides } as IProjectRecord;
  return {
    projectId: 'proj-1',
    providers: [],
    providerOrigin: 'https://code.test/',
    publicOrigin: 'https://shop.mosetta.dev',
    sessionSecret: null,
    authOrigin: options.authOrigin === undefined ? 'https://auth.mosetta.dev' : options.authOrigin,
    people: new Map(),
    scopeIds: ['common'],
    editPages: ['/workbench'],
    loader: null,
    translator: null,
    platformDomain: 'mosetta.dev',
    mcpOverrides: options.mcpOverrides,
    identity: {
      browserSession: () => Promise.resolve(null),
      caller: () => (options.callerError ? Promise.reject(options.callerError) : Promise.resolve(options.caller as never)),
      callbackCaller: () => Promise.resolve(options.caller as never),
      delegate: () => Promise.reject(new IdentityError('FORBIDDEN')),
    },
    actionCapabilityAdmission: projectCapabilityAdmissionOf(() => Promise.resolve(snapshot)),
  };
}

function mcpPost(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://shop.mosetta.dev/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-token', ...headers },
    body: JSON.stringify(body),
  });
}

describe('built-in reserved site /mcp endpoint', () => {
  it('serves RFC 9728 protected-resource metadata for /mcp', async () => {
    const res = handleSiteMcpResourceMetadata(
      new Request('https://shop.mosetta.dev/.well-known/oauth-protected-resource/mcp'),
      { authOrigin: 'https://auth.mosetta.dev' },
    );
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({
      resource: 'https://shop.mosetta.dev/mcp',
      authorization_servers: ['https://auth.mosetta.dev'],
      bearer_methods_supported: ['header'],
    });
    const methodNotAllowed = handleSiteMcpResourceMetadata(
      new Request('https://shop.mosetta.dev/.well-known/oauth-protected-resource/mcp', { method: 'POST' }),
      { authOrigin: 'https://auth.mosetta.dev' },
    );
    expect(methodNotAllowed?.status).toBe(405);
  });

  it('rejects non-POST, anonymous, invalid-token, non-member, cross-tenant, and cross-origin cookie requests fail-closed', async () => {
    const dispatch = vi.fn(() => Promise.resolve(Response.json({ modules: SAMPLE_MODULES })));

    const getRes = await handleSiteMcp({
      request: new Request('https://shop.mosetta.dev/mcp', { method: 'GET' }),
      config: makeHostConfig({ caller: makeCaller('proj-1', ['*']) }),
      dispatchInternal: dispatch,
    });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    const anonRes = await handleSiteMcp({
      request: mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {}),
      config: makeHostConfig({ caller: null }),
      dispatchInternal: dispatch,
    });
    expect(anonRes.status).toBe(401);
    expect(anonRes.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp');

    const badTokenRes = await handleSiteMcp({
      request: mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      config: makeHostConfig({ caller: null, callerError: new IdentityError('INVALID_PASS') }),
      dispatchInternal: dispatch,
    });
    expect(badTokenRes.status).toBe(401);
    expect(badTokenRes.headers.get('www-authenticate')).toContain('invalid_token');

    const nonMemberRes = await handleSiteMcp({
      request: mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      config: makeHostConfig({ caller: makeCaller('proj-1', [], 'u_stranger') }),
      dispatchInternal: dispatch,
    });
    expect(nonMemberRes.status).toBe(403);

    const crossTenantRes = await handleSiteMcp({
      request: mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      config: makeHostConfig({ caller: makeCaller('proj-other', ['*'], 'u_other') }),
      dispatchInternal: dispatch,
    });
    expect(crossTenantRes.status).toBe(403);

    const csrfRes = await handleSiteMcp({
      request: new Request('https://shop.mosetta.dev/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie: 'mosetta-session=abc' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      config: makeHostConfig({ caller: makeCaller('proj-1', ['*']) }),
      dispatchInternal: dispatch,
    });
    expect(csrfRes.status).toBe(403);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('takes priority over legacy /mcp resources, lists/calls tools, and enforces mcpOverrides on tools/list and tools/call', async () => {
    const calledPaths: string[] = [];
    const runner = {
      fetch: vi.fn((req: Request) => {
        const pathname = new URL(req.url).pathname;
        calledPaths.push(pathname);
        if (pathname === '/mcp') {
          return Promise.reject(new Error('Legacy /mcp resource must never be invoked'));
        }
        if (pathname === '/api/server-action/') {
          return Promise.resolve(Response.json({ modules: SAMPLE_MODULES }));
        }
        if (pathname === `/api/server-action/${SHOP_MOD}/listOrders`) {
          return Promise.resolve(Response.json({ orders: [{ id: 'ord-1' }] }));
        }
        if (pathname === `/api/server-action/${SHOP_MOD}/cancelOrder`) {
          return Promise.resolve(Response.json({ cancelled: true }));
        }
        return Promise.resolve(new Response('not found', { status: 404 }));
      }),
    } as unknown as FactoryGate;

    // 1. Default: all tools available without any /mcp endpoint resource
    const baseConfig = makeHostConfig({ caller: makeCaller('proj-1', ['*']) });
    const initRes = await serveHost(mcpPost({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }), baseConfig, runner, undefined);
    expect(initRes.status).toBe(200);
    const initJson = await initRes.json() as { result: { serverInfo: { name: string }; instructions?: string } };
    expect(initJson.result.serverInfo.name).toBe('shop.mosetta.dev');
    expect(initJson.result.instructions).toContain('read_page');

    const listAll = await (await serveHost(mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), baseConfig, runner, undefined)).json() as {
      result: { tools: { name: string }[] };
    };
    expect(listAll.result.tools.map((t) => t.name)).toEqual(['list_orders', 'cancel_order', 'list_pages']);

    const callOk = await (await serveHost(
      mcpPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_orders', arguments: { limit: 5 } } }),
      baseConfig,
      runner,
      undefined,
    )).json() as { result: { content: { text: string }[]; isError?: boolean } };
    expect(callOk.result.isError).toBeUndefined();
    expect(JSON.parse(callOk.result.content[0].text)).toEqual({ orders: [{ id: 'ord-1' }] });
    expect(calledPaths).not.toContain('/mcp');

    // 2. Action-level override disables cancel_order in both tools/list and tools/call
    const actionOffConfig = makeHostConfig({
      caller: makeCaller('proj-1', ['*']),
      mcpOverrides: [{ source: 'host', palette: '@acme/shop', actionKey: 'orders.cancelOrder', enabled: false }],
    });
    const listFiltered = await (await serveHost(mcpPost({ jsonrpc: '2.0', id: 4, method: 'tools/list' }), actionOffConfig, runner, undefined)).json() as {
      result: { tools: { name: string }[] };
    };
    expect(listFiltered.result.tools.map((t) => t.name)).toEqual(['list_orders', 'list_pages']);

    const callBlocked = await (await serveHost(
      mcpPost({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'cancel_order', arguments: { id: 'ord-1' } } }),
      actionOffConfig,
      runner,
      undefined,
    )).json() as { error?: { code: number; message: string } };
    expect(callBlocked.error?.code).toBe(-32602);

    // 3. Palette-level override disables the entire @acme/shop palette
    const paletteOffConfig = makeHostConfig({
      caller: makeCaller('proj-1', ['*']),
      mcpOverrides: [{ source: 'host', palette: '@acme/shop', actionKey: '', enabled: false }],
    });
    const listPaletteOff = await (await serveHost(mcpPost({ jsonrpc: '2.0', id: 6, method: 'tools/list' }), paletteOffConfig, runner, undefined)).json() as {
      result: { tools: { name: string }[] };
    };
    expect(listPaletteOff.result.tools.map((t) => t.name)).toEqual(['list_pages']);
    const callPaletteOff = await (await serveHost(
      mcpPost({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_orders', arguments: {} } }),
      paletteOffConfig,
      runner,
      undefined,
    )).json() as { error?: { code: number } };
    expect(callPaletteOff.error?.code).toBe(-32602);
  });
});

describe('admin /__mosetta__/mcp/* endpoints and permissions', () => {
  it('serves catalog to members and restricts override writes to owner or palettes.manage', async () => {
    const registry = new MemoryRegistry({ now: () => '2026-12-26T00:00:00.000Z' });
    const owner = await registry.signIn({ issuer: 'https://auth.test', subject: 'u_owner', login: 'owner' });
    const created = await registry.create({ subdomain: 'shop', owner, status: 'active', newcomerLimit: 5 });
    if (!created.ok) throw new Error('expected project');
    const projectId = created.project.id;

    const makeMcpHere = async (): Promise<IProjectMcpHere> => {
      const current = await registry.byId(projectId);
      return {
        endpointUrl: 'https://shop.mosetta.dev/mcp',
        providers: [],
        disabledDistributions: [],
        disabledExtensions: [],
        mcpOverrides: current?.mcpOverrides ?? [],
        paletteCapabilities: [],
        externalTileHosts: [],
        listOffers: () => Promise.resolve(SAMPLE_MODULES),
        setOverride: (input) => registry.mcpOverrides.set(projectId, input),
      };
    };

    const runner = { fetch: vi.fn(() => Promise.resolve(Response.json({ modules: SAMPLE_MODULES }))) } as unknown as FactoryGate;
    const projectConfig = async (caller: unknown): Promise<IProjectConfig> => ({
      ...makeHostConfig({ caller }),
      projectId,
      provisioning: null,
      projectMcp: await makeMcpHere(),
    });

    // Anonymous gets 401
    expect((await serveProject(new Request(`https://shop.mosetta.dev${MCP_CATALOG_PATH}`), await projectConfig(null), runner, undefined)).status).toBe(401);

    // Editor without palettes.manage sees catalog (canManage: false) and gets 403 on PATCH
    const editorCaller = makeCaller(projectId, ['content.read', 'content.edit'], 'u_editor');
    const editorCatRes = await serveProject(new Request(`https://shop.mosetta.dev${MCP_CATALOG_PATH}`), await projectConfig(editorCaller), runner, undefined);
    expect(editorCatRes.status).toBe(200);
    const editorCat = await editorCatRes.json() as { canManage: boolean; endpointUrl: string; palettes: { palette: string; tools: { name: string }[] }[] };
    expect(editorCat.canManage).toBe(false);
    expect(editorCat.endpointUrl).toBe('https://shop.mosetta.dev/mcp');
    expect(editorCat.palettes.map((p) => p.palette)).toEqual(['@mosetta/editor', '@acme/shop']);

    const editorPatch = await serveProject(new Request(`https://shop.mosetta.dev${MCP_OVERRIDES_PATH}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body: JSON.stringify({ palette: '@acme/shop', actionKey: 'orders.cancelOrder', enabled: false }),
    }), await projectConfig(editorCaller), runner, undefined);
    expect(editorPatch.status).toBe(403);

    // Owner can PATCH both action-level and palette-level overrides
    const ownerCaller = makeCaller(projectId, ['*'], 'u_owner');
    const ownerPatch = await serveProject(new Request(`https://shop.mosetta.dev${MCP_OVERRIDES_PATH}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body: JSON.stringify({ palette: '@acme/shop', actionKey: 'orders.cancelOrder', enabled: false }),
    }), await projectConfig(ownerCaller), runner, undefined);
    expect(ownerPatch.status).toBe(200);
    expect(await ownerPatch.json()).toMatchObject({
      ok: true,
      override: { source: 'host', palette: '@acme/shop', actionKey: 'orders.cancelOrder', enabled: false },
    });

    // Manager with palettes.manage can also toggle
    const managerCaller = makeCaller(projectId, ['palettes.manage'], 'u_mgr');
    const mgrPatch = await serveProject(new Request(`https://shop.mosetta.dev${MCP_OVERRIDES_PATH}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body: JSON.stringify({ palette: '@acme/shop', enabled: false }),
    }), await projectConfig(managerCaller), runner, undefined);
    expect(mgrPatch.status).toBe(200);

    // Invalid payload returns 400
    const badRes = await handleProjectMcpOverrides(
      new Request(`https://shop.mosetta.dev${MCP_OVERRIDES_PATH}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ palette: 'not a valid package!', enabled: false }),
      }),
      await makeMcpHere(),
      true,
    );
    expect(badRes.status).toBe(400);

    // Method checks
    expect((await handleProjectMcpCatalog(new Request(`https://shop.mosetta.dev${MCP_CATALOG_PATH}`, { method: 'POST' }), await makeMcpHere(), { canManage: true })).status).toBe(405);
    expect((await handleProjectMcpOverrides(new Request(`https://shop.mosetta.dev${MCP_OVERRIDES_PATH}`, { method: 'GET' }), await makeMcpHere(), true)).status).toBe(405);
  });
});

describe('reserved /mcp and /mcp/* route validation (400 RESERVED_ROUTE) and bootstrap cleanup', () => {
  it('classifies /mcp and /mcp/* as reserved and allows non-colliding sibling routes', () => {
    for (const route of ['/mcp', '/MCP', '/mcp/', '/mcp/foo', '/mcp/{slug}', '/mcp/{...rest}', '/mcp?x=1']) {
      expect(isReservedSiteRoute(route), route).toBe(true);
      expect(isManagedRoute(route), route).toBe(false);
      expect(() => assertNotReservedSiteRoute(route)).toThrow(ReservedRouteError);
    }
    for (const allowed of ['/mcp-all', '/my-mcp', '/docs/mcp', '/api/mcp', '/']) {
      expect(isReservedSiteRoute(allowed), allowed).toBe(false);
    }
  });

  it('rejects creating pages or custom endpoints on /mcp and /mcp/* via RootContentController with 400 RESERVED_ROUTE', async () => {
    const raw = new DatabaseSync(':memory:');
    try {
      raw.exec('PRAGMA foreign_keys = ON');
      for (const step of REGISTRY_MIGRATIONS) raw.exec(step.sql);
      const schemas = createContentSchemas(serverSchemaBuilder);
      const executor = new RootContentExecutor({
        database: {} as never,
        authority: {} as never,
        binding: { projectId: 'p1', sourceKey: 'k', sourceGeneration: 1, open: () => ({} as never) },
        schemas,
        catalogue: { descriptors: () => Promise.resolve([]) },
      });
      const controller = new RootContentController('p1', () => Promise.resolve(executor));
      const post = (action: string, input: Record<string, unknown>) => controller.handle(new Request('https://shop.test/__mosetta__/content/commands', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer aaa.bbb.ccc' },
        body: JSON.stringify({ action, input }),
      }));

      for (const pattern of ['/mcp', '/mcp/foo']) {
        const pageRes = await post('create', {
          kind: 'pages',
          name: 'customMcp',
          scopeId: 'common',
          document: { id: 'p', reference: '@mosetta/editor@0.0.182/page', pattern, children: [] },
        });
        expect(pageRes.status).toBe(400);
        expect(await pageRes.json()).toMatchObject({ error: { code: 'RESERVED_ROUTE' } });

        const endpointRes = await post('create', {
          kind: 'pages',
          name: 'customMcpEndpoint',
          scopeId: 'common',
          document: {
            id: 'e',
            reference: '@acme/shop@1.0.0/orders/server',
            pattern,
            endpoint: { kind: 'handler', handler: 'mcp' },
            children: [],
          },
        });
        expect(endpointRes.status).toBe(400);
        expect(await endpointRes.json()).toMatchObject({ error: { code: 'RESERVED_ROUTE' } });
      }
    } finally {
      raw.close();
    }
  });

  it('omits legacy mcp page from mosetta-template-v1 bootstrap and registers workbenchMcp slot', () => {
    expect(WORKBENCH_RESERVED_SEGMENTS.has('mcp')).toBe(true);
    expect(WORKBENCH_EDITOR_SLOTS.get('workbenchMcp')).toBe('/workbench/mcp');
    const filtered = workbenchTemplateEntries({
      configurationId: 'mosetta-template-v1',
      templateEntities: [
        { kind: 'pages', name: 'home', locked: false },
        { kind: 'pages', name: 'mcp', locked: false },
        { kind: 'pages', name: 'workbench', locked: true },
        { kind: 'pages', name: 'workbenchMcp', locked: true },
      ],
    });
    expect(filtered.map((entry) => entry.name)).toEqual(['home', 'workbench', 'workbenchMcp']);
  });
});
