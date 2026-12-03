import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityError } from '@mosetta/identity';
import {
  MCP_PATH,
  MCP_PROTOCOL_VERSIONS,
  McpProtocolError,
  McpProtocolServer,
  McpToolError,
  McpToolPictures,
  PICTURES,
} from '../src/mcp';
import type { IMcpServer, IMcpTool, IToolPicture } from '../src/mcp';

const ALICE = { id: 'u_alice', via: 'oidc', login: 'alice' };

function makeServer(overrides: Partial<IMcpServer> = {}): McpProtocolServer {
  return new McpProtocolServer({
    name: 'mosetta-mcp',
    version: '1.2.3',
    instructions: 'Be helpful',
    authenticate: () => Promise.resolve(ALICE),
    tools: () => [],
    ...overrides,
  });
}

function postJson(body: unknown): Request {
  return new Request(`https://api.example${MCP_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('McpToolPictures', () => {
  it('extracts attached pictures from symbol property and ignores invalid inputs', () => {
    const picture: IToolPicture = {
      url: '/media/1',
      caption: 'first screen',
      type: 'image/png',
      bytes: new Uint8Array([1, 2, 3, 4]).buffer,
    };
    expect(McpToolPictures.picturesOf({ ok: true, [PICTURES]: [picture] })).toEqual([picture]);
    expect(McpToolPictures.picturesOf({ ok: true })).toEqual([]);
    expect(McpToolPictures.picturesOf({ [PICTURES]: 'not-an-array' })).toEqual([]);
    expect(McpToolPictures.picturesOf(null)).toEqual([]);
    expect(McpToolPictures.picturesOf('text')).toEqual([]);
  });

  it('encodes empty, small, and multi-chunk binary buffers to base64', () => {
    expect(McpToolPictures.base64Of(new ArrayBuffer(0))).toBe('');
    const hello = new TextEncoder().encode('hello mcp').buffer;
    expect(McpToolPictures.base64Of(hello)).toBe(btoa('hello mcp'));

    // Exceeds the 0x8000 chunk size to exercise multi-chunk encoding.
    const large = new Uint8Array(0x8000 + 17);
    large.fill(65);
    const encoded = McpToolPictures.base64Of(large.buffer);
    expect(atob(encoded).length).toBe(large.length);
  });
});

describe('McpProtocolServer', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rejects non-POST methods with 405 and Allow: POST', async () => {
    const server = makeServer();
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await server.serve(new Request(`https://api.example${MCP_PATH}`, { method }));
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
    }
  });

  it('handles initialize version negotiation, ping, and tools/list', async () => {
    const tool: IMcpTool = {
      name: 'inspect',
      title: 'Inspect',
      description: 'Inspects state',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      call: () => Promise.resolve({ ok: true }),
    };
    const minimalTool: IMcpTool = {
      name: 'plain',
      description: 'Plain tool',
      inputSchema: { type: 'object' },
      call: () => Promise.resolve('ok'),
    };
    const server = makeServer({ tools: () => [tool, minimalTool] });

    const negotiated = await (await server.serve(postJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    }))).json() as { result: Record<string, unknown> };
    expect(negotiated.result).toEqual({
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'mosetta-mcp', version: '1.2.3' },
      instructions: 'Be helpful',
    });

    const fallbackServer = makeServer({ instructions: undefined });
    const fallback = await (await fallbackServer.serve(postJson({
      jsonrpc: '2.0',
      id: 'init-2',
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    }))).json() as { result: Record<string, unknown> };
    expect(fallback.result.protocolVersion).toBe(MCP_PROTOCOL_VERSIONS[0]);
    expect(fallback.result).not.toHaveProperty('instructions');

    const ping = await (await server.serve(postJson({ jsonrpc: '2.0', id: 2, method: 'ping' }))).json();
    expect(ping).toEqual({ jsonrpc: '2.0', id: 2, result: {} });

    const listed = await (await server.serve(postJson({ jsonrpc: '2.0', id: 3, method: 'tools/list' }))).json() as {
      result: { tools: Record<string, unknown>[] };
    };
    expect(listed.result.tools).toEqual([
      {
        name: 'inspect',
        title: 'Inspect',
        description: 'Inspects state',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'plain',
        description: 'Plain tool',
        inputSchema: { type: 'object' },
      },
    ]);
  });

  it('caps streamed bytes and batch size before dispatch, and preserves ordered replies with bounded parallelism', async () => {
    let calls = 0;
    let active = 0;
    let peak = 0;
    const server = makeServer({ tools: () => [{
      name: 'echo', description: 'Echo', inputSchema: {},
      call: async () => {
        calls++;
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active--;
        return 'ok';
      },
    }] });
    const batch = Array.from({ length: 33 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'echo' } }));
    expect((await server.serve(postJson(batch))).status).toBe(413);
    expect((await server.serve(postJson(' '.repeat(16 * 1024 * 1024 + 1)))).status).toBe(413);
    expect(calls).toBe(0);
    const accepted = batch.slice(0, 12);
    const answers = await (await server.serve(postJson(accepted))).json() as { id: number }[];
    expect(answers.map((answer) => answer.id)).toEqual(accepted.map((message) => message.id));
    expect(peak).toBe(4);
  });

  it('handles JSON-RPC parse errors, invalid requests, batches, notifications, and unknown methods/tools', async () => {
    const server = makeServer();

    const invalidJson = await server.serve(postJson('{bad'));
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'the body is not JSON' },
    });

    const emptyBatch = await server.serve(postJson([]));
    expect(emptyBatch.status).toBe(400);
    expect(await emptyBatch.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'an empty batch' },
    });

    const badVersion = await (await server.serve(postJson({ jsonrpc: '1.0', id: 9, method: 'ping' }))).json();
    expect(badVersion).toEqual({
      jsonrpc: '2.0',
      id: 9,
      error: { code: -32600, message: 'not a JSON-RPC 2.0 message' },
    });

    const notificationOnly = await server.serve(postJson({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    expect(notificationOnly.status).toBe(202);
    expect(await notificationOnly.text()).toBe('');

    const clientReplyOnly = await server.serve(postJson({ jsonrpc: '2.0', id: 1, result: {} }));
    expect(clientReplyOnly.status).toBe(202);

    const unknownMethod = await (await server.serve(postJson({ jsonrpc: '2.0', id: 4, method: 'prompts/list' }))).json();
    expect(unknownMethod).toEqual({
      jsonrpc: '2.0',
      id: 4,
      error: { code: -32601, message: 'prompts/list is not served here' },
    });

    const unknownTool = await (await server.serve(postJson({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'missing' } }))).json();
    expect(unknownTool).toEqual({
      jsonrpc: '2.0',
      id: 5,
      error: { code: -32602, message: 'no tool missing' },
    });

    const unnamedTool = await (await server.serve(postJson({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: {} }))).json();
    expect(unnamedTool).toEqual({
      jsonrpc: '2.0',
      id: 6,
      error: { code: -32602, message: 'no tool (unnamed)' },
    });

    const batch = await (await server.serve(postJson([
      { jsonrpc: '2.0', id: 10, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/progress' },
      { jsonrpc: '2.0', id: 11, method: 'ping' },
    ]))).json();
    expect(batch).toEqual([
      { jsonrpc: '2.0', id: 10, result: {} },
      { jsonrpc: '2.0', id: 11, result: {} },
    ]);
  });

  it('attaches tool pictures as MCP image blocks and handles string results directly', async () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const pictureTool: IMcpTool = {
      name: 'snap',
      description: 'Takes a picture',
      inputSchema: { type: 'object' },
      call: () => Promise.resolve({
        caption: 'home',
        [PICTURES]: [{ url: '/img/1', caption: 'home', type: 'image/png', bytes: png.buffer }],
      }),
    };
    const stringTool: IMcpTool = {
      name: 'say',
      description: 'Says text',
      inputSchema: { type: 'object' },
      call: () => Promise.resolve('plain text'),
    };

    const withPic = await McpProtocolServer.callTool(pictureTool, {});
    expect(withPic.isError).toBeUndefined();
    expect(withPic.content).toEqual([
      { type: 'text', text: JSON.stringify({ caption: 'home' }, null, 2) },
      { type: 'image', data: McpToolPictures.base64Of(png.buffer), mimeType: 'image/png' },
    ]);

    const plain = await McpProtocolServer.callTool(stringTool, {});
    expect(plain).toEqual({ content: [{ type: 'text', text: 'plain text' }] });
  });

  it('translates IdentityError to HTTP auth failures and McpToolError/AppError/unexpected errors safely', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const unauthServer = makeServer({
      authenticate: () => Promise.reject(new IdentityError('INVALID_PASS')),
    });
    const unauth = await unauthServer.serve(postJson({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    expect(unauth.status).toBe(401);

    const tools: IMcpTool[] = [
      {
        name: 'auth_fail',
        description: 'auth fail',
        inputSchema: { type: 'object' },
        call: () => Promise.reject(new IdentityError('FORBIDDEN')),
      },
      {
        name: 'tool_simple',
        description: 'tool simple',
        inputSchema: { type: 'object' },
        call: () => Promise.reject(new McpToolError('bad argument')),
      },
      {
        name: 'tool_details',
        description: 'tool details',
        inputSchema: { type: 'object' },
        call: () => Promise.reject(new McpToolError('invalid', { field: 'name' })),
      },
      {
        name: 'app_public',
        description: 'public app error',
        inputSchema: { type: 'object' },
        call: () => Promise.reject(new McpProtocolError('rate limited', {
          exposure: 'public',
          status: 429,
          details: { retryAfter: 5 },
        })),
      },
      {
        name: 'app_internal',
        description: 'internal app error',
        inputSchema: { type: 'object' },
        call: () => Promise.reject(new McpProtocolError('secret sql detail', {
          exposure: 'internal',
        })),
      },
      {
        name: 'raw_crash',
        description: 'unexpected error',
        inputSchema: { type: 'object' },
        call: () => Promise.reject(new Error('secret db password')),
      },
    ];
    const server = makeServer({ tools: () => tools });

    const forbidden = await server.serve(postJson({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'auth_fail' } }));
    expect(forbidden.status).toBe(403);

    const simple = await McpProtocolServer.callTool(tools[1], {});
    expect(simple).toEqual({ content: [{ type: 'text', text: 'bad argument' }], isError: true });

    const detailed = await McpProtocolServer.callTool(tools[2], {});
    expect(detailed.isError).toBe(true);
    expect(JSON.parse((detailed.content[0] as { text: string }).text)).toEqual({
      error: 'invalid',
      details: { field: 'name' },
    });

    const pub = await McpProtocolServer.callTool(tools[3], {});
    expect(pub.isError).toBe(true);
    expect(JSON.parse((pub.content[0] as { text: string }).text)).toEqual({
      error: 'app_public failed on the platform\'s side: rate limited',
      details: { retryAfter: 5 },
    });

    const internal = await McpProtocolServer.callTool(tools[4], {});
    expect(internal).toEqual({
      content: [{ type: 'text', text: 'app_internal failed on the platform\'s side: internal error' }],
      isError: true,
    });

    const raw = await McpProtocolServer.callTool(tools[5], {});
    expect(raw).toEqual({
      content: [{ type: 'text', text: 'raw_crash failed on the platform\'s side: internal error' }],
      isError: true,
    });
    expect((raw.content[0] as { text: string }).text).not.toContain('password');
    expect(errSpy).toHaveBeenCalledTimes(3);

    const nonIdentityFailure = makeServer({
      authenticate: () => Promise.reject(new Error('auth backend down')),
    });
    await expect(nonIdentityFailure.serve(postJson({ jsonrpc: '2.0', id: 1, method: 'ping' }))).rejects.toThrow('auth backend down');
  });
});
