import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { PageEditError } from '@mosetta/content/pageEdits';
import {
  MCP_PATH,
  McpCodeToolset,
  McpContentToolset,
  McpMemoryToolset,
  McpNotesToolset,
  McpProtocolError,
  McpProtocolServer,
  McpSiteCaller,
  McpTextEditor,
  McpToolError,
  McpToolPictures,
  SERVER_INSTRUCTIONS,
} from '../src/mcp';

describe('@mosetta/mcp standalone package (no Cloudflare)', () => {
  it('serves JSON-RPC initialize, tools/list, and tools/call over plain HTTP', async () => {
    const server = {
      name: 'mosetta-test',
      version: '0.0.1',
      instructions: SERVER_INSTRUCTIONS,
      authenticate: () => Promise.resolve({ id: 'u1', via: 'oidc', login: 'alice', email: 'alice@example.com' }),
      tools: () => [{
        name: 'echo',
        description: 'Echoes text',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        call: (args: Readonly<Record<string, unknown>>) => Promise.resolve({ echoed: args.text }),
      }],
    };
    const protocolServer = new McpProtocolServer(server);
    const init = await protocolServer.serve(new Request(`https://api.test${MCP_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    }));
    expect(init.status).toBe(200);
    const initBody = await init.json() as { result: { serverInfo: { name: string } } };
    expect(initBody.result.serverInfo.name).toBe('mosetta-test');

    const called = await protocolServer.serve(new Request(`https://api.test${MCP_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } }),
    }));
    const callBody = await called.json() as { result: { content: { text: string }[] } };
    expect(JSON.parse(callBody.result.content[0].text)).toEqual({ echoed: 'hi' });
  });

  it('edits code and notes cleanly without Cloudflare runtime', () => {
    expect(McpTextEditor.numbered('a\nb\nc', 2, 2).text).toBe('2\tb\n3\tc');
    expect(McpTextEditor.applyTextEdits({ 'a.ts': 'const x = 1;' }, [{ path: 'a.ts', old: '1', new: '2' }])).toEqual({ 'a.ts': 'const x = 2;' });
    expect(McpNotesToolset.editedNotes({ text: 'Hello world', rev: 1, at: null, by: null }, { edits: [{ old: 'world', new: 'mosetta' }], append: '- line 2' })).toBe('Hello mosetta\n- line 2');
  });

  it('exports OOP classes and preserves McpToolError / McpProtocolError hierarchies', () => {
    expect(McpProtocolServer).toBeTypeOf('function');
    expect(McpToolPictures).toBeTypeOf('function');
    expect(McpSiteCaller).toBeTypeOf('function');
    expect(McpContentToolset).toBeTypeOf('function');
    expect(McpCodeToolset).toBeTypeOf('function');
    expect(McpTextEditor).toBeTypeOf('function');
    expect(McpMemoryToolset).toBeTypeOf('function');
    expect(McpNotesToolset).toBeTypeOf('function');

    const toolError = new McpToolError('invalid input', ['field']);
    expect(toolError).toBeInstanceOf(McpToolError);
    expect(toolError).toBeInstanceOf(PageEditError);

    const protocolError = McpProtocolError.catalogUnavailable(503);
    expect(protocolError).toBeInstanceOf(McpProtocolError);
    expect(protocolError).toBeInstanceOf(AppError);
    expect(AppError.isAppError(protocolError, 'MCP_CATALOG_UNAVAILABLE')).toBe(true);
    expect(protocolError.status).toBe(502);
    expect(protocolError.retryable).toBe(true);
  });

  it('reuses cached components in pageRootOf and skips extra loadPageDraft when createPage returns doc', async () => {
    const calls: string[] = [];
    const rootId = '_ns_shop_t_component_n_page_v_1_0_0';
    const createdDoc = { id: 'about', reference: rootId, pattern: '/about', ssr: true, children: [] };
    const reach = {
      projectsDomain: 'mosetta.app',
      sitesOf: () => Promise.resolve([]),
      contentModule: () => Promise.resolve('_ns_mosetta-editor_t_server_n_content_v_1_0_0'),
      fetch: (request: Request) => {
        const pathname = new URL(request.url).pathname;
        calls.push(pathname);
        if (pathname.endsWith('/listComponents')) {
          return Promise.resolve(Response.json({
            ok: true,
            components: [{ id: rootId, reference: { namespace: 'shop', name: 'page', type: 'component', version: '1.0.0' }, isRoot: true }],
          }));
        }
        if (pathname.endsWith('/createPage')) {
          return Promise.resolve(Response.json({
            ok: true,
            draftId: 'd-000001',
            target: { resourceId: 'r1', incarnation: 'i1', accessVersion: 1 },
            started: 'pagePreset',
            doc: createdDoc,
          }));
        }
        if (pathname === '/__mosetta__/preview/share') {
          return Promise.resolve(Response.json({ url: 'https://shop.mosetta.app/about?previewToken=about.d-000001&previewGrant=g' }));
        }
        return Promise.resolve(Response.json({ ok: false, code: 'UNEXPECTED', message: pathname }, { status: 404 }));
      },
    };
    const tools = McpContentToolset.forReach(reach, { id: 'u1', via: 'oidc', login: 'alice' }, {}).tools();
    const createPage = tools.find((tool) => tool.name === 'create_page')!;
    const result = await createPage.call({ site: 'shop', scopeId: 'common', name: 'about', pattern: '/about' }) as { draftId: string; preview: string };
    expect(result.draftId).toBe('d-000001');
    expect(result.preview).toContain('previewGrant=g');
    expect(calls.filter((path) => path.endsWith('/listComponents'))).toHaveLength(1);
    expect(calls.filter((path) => path.endsWith('/loadPageDraft'))).toHaveLength(0);
  });
});
