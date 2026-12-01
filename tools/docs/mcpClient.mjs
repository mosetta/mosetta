// Minimal MCP HTTP JSON-RPC client using the CLI's stored OAuth sign-in (`mosetta login`).
import { tokenFor as currentTokenFor } from '../../packages/cli/src/login.mjs';

export async function tokenFor(cabinet, destination = cabinet) {
  const held = await currentTokenFor(cabinet, { destination });
  if (!held) throw new Error(`not signed in to ${cabinet} — run mosetta login there first`);
  return held.token;
}

export function mcpClient(api, token) {
  let id = 0;
  async function rpc(method, params) {
    const bearer = typeof token === 'function' ? await token() : token;
    const res = await fetch(`${api}/mcp`, {
      redirect: 'manual',
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method}: ${res.status} ${text.slice(0, 300)}`);
    const data = text.trimStart().startsWith('{') ? text : text.split('\n').find((line) => line.startsWith('data:'))?.slice(5);
    const answer = JSON.parse(data ?? '{}');
    if (answer.error) throw new Error(`${method}: ${answer.error.message ?? JSON.stringify(answer.error)}`);
    return answer.result;
  }
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  return {
    initialize: () => rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mosetta-docs-compose', version: '0.1.0' } }),
    tools: async () => (await rpc('tools/list', {})).tools,
    call,
    async json(name, args) {
      const result = await call(name, args);
      const text = (result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      if (result.isError) throw new Error(`${name}: ${text.slice(0, 500)}`);
      return JSON.parse(text);
    },
  };
}
