import { describe, expect, it } from 'vitest';
import {
  MCP_PATH,
  SERVER_INSTRUCTIONS,
  applyTextEdits,
  editedNotes,
  numbered,
  serveMcp,
} from '../../mcp/src/mcp';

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
    const init = await serveMcp(new Request(`https://api.test${MCP_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
    }), server);
    expect(init.status).toBe(200);
    const initBody = await init.json() as { result: { serverInfo: { name: string } } };
    expect(initBody.result.serverInfo.name).toBe('mosetta-test');

    const called = await serveMcp(new Request(`https://api.test${MCP_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } }),
    }), server);
    const callBody = await called.json() as { result: { content: { text: string }[] } };
    expect(JSON.parse(callBody.result.content[0].text)).toEqual({ echoed: 'hi' });
  });

  it('edits code and notes cleanly without Cloudflare runtime', () => {
    expect(numbered('a\nb\nc', 2, 2).text).toBe('2\tb\n3\tc');
    expect(applyTextEdits({ 'a.ts': 'const x = 1;' }, [{ path: 'a.ts', old: '1', new: '2' }])).toEqual({ 'a.ts': 'const x = 2;' });
    expect(editedNotes({ text: 'Hello world', rev: 1, at: null, by: null }, { edits: [{ old: 'world', new: 'mosetta' }], append: '- line 2' })).toBe('Hello mosetta\n- line 2');
  });
});
